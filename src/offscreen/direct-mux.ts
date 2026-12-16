import type { FFmpeg } from '@ffmpeg/ffmpeg';
import { FFMPEG_TIMEOUT_MS } from '../lib/model';
import type { CapturedHeaders, CapturedStream, DirectTrack, TrackRole } from '../lib/model';
import { MediaError, httpFailure, networkFailure } from '../lib/errors';
import { fetchableHeaders, withSiteFallback } from '../lib/headers';
import { fileStamp, hostnameOf, safeFilename } from '../lib/urls';
import type { CommandResult } from '../shared/protocol';
import type { MuxReport } from './pipeline';
import { getFfmpeg } from './ffmpeg-session';
import { saveBlob } from './save-file';

const FILE_TIMEOUT_MS = 180_000;

/**
 * 下载站点已经给出的整段视频/音频，再用 ffmpeg -c copy 混流。
 * 不还原签名，也不解密。文件会先进内存，超长视频可能把 wasm 内存撑满。
 */
export async function runDirectMux(
  stream: CapturedStream,
  signal: AbortSignal,
  report: (update: MuxReport) => void,
): Promise<void> {
  const tracks = stream.tracks ?? [];
  if (tracks.length === 0) throw new MediaError('UNSUPPORTED', '没有可下载的音视频地址');
  const headers = withSiteFallback(stream.headers, stream.site, stream.pageUrl);
  const warnings = ['成片会先进入内存再交给 ffmpeg。超长视频如果内存不够，请改用 MediaRecorder。'];
  if (!stream.headers.referer && headers.referer) warnings.push(`未捕获到原始 Referer，已改用 ${headers.referer}`);
  const tell = (update: Omit<MuxReport, 'warnings'>) => report({ ...update, warnings: [...warnings] });

  tell({ phase: 'fetching-playlist', message: '正在加载 ffmpeg.wasm…' });
  const ffmpeg = await getFfmpeg();
  throwIfAborted(signal);
  await clearWorkspace(ffmpeg);
  try {
    await syncRule(tracks.flatMap(trackUrls), headers, warnings);
    const files: Array<{ name: string; role: TrackRole; mimeType?: string }> = [];
    for (let index = 0; index < tracks.length; index += 1) {
      throwIfAborted(signal);
      const track = tracks[index];
      tell({
        phase: 'downloading',
        message: `正在下载${roleName(track.role)} ${index + 1}/${tracks.length}`,
        progress: { done: index, total: tracks.length },
      });
      const bytes = await downloadTrack(track, headers, signal);
      const name = `part${index}.${extensionFor(track)}`;
      await ffmpeg.writeFile(name, copyBytes(bytes));
      files.push({ name, role: track.role, mimeType: track.mimeType });
    }

    const resolved = await resolveRoles(ffmpeg, files);
    tell({ phase: 'muxing', message: '正在用 ffmpeg 封装，不转码…' });
    const output = outputName(resolved);
    await muxResolved(ffmpeg, resolved, output, signal);
    tell({ phase: 'saving', message: '正在交给浏览器下载…' });
    const raw = await ffmpeg.readFile(output);
    if (!(raw instanceof Uint8Array)) throw new MediaError('FFMPEG', 'ffmpeg 没有写出二进制成片');
    const bytes = new Uint8Array(raw.byteLength);
    bytes.set(raw);
    const filename = `stream-sniffer/${safeFilename(stream.pageTitle || stream.label || 'stream')}-${fileStamp()}${output.slice(output.lastIndexOf('.'))}`;
    await saveBlob(new Blob([bytes], { type: output.endsWith('.webm') ? 'video/webm' : 'video/mp4' }), filename);
    report({ phase: 'done', message: `已开始下载 ${filename}`, warnings: [...warnings] });
  } finally {
    await clearWorkspace(ffmpeg).catch(() => undefined);
    await chrome.runtime.sendMessage({ type: 'CLEAR_DOWNLOAD_RULE' }).catch(() => undefined);
  }
}

async function resolveRoles(
  ffmpeg: FFmpeg,
  files: Array<{ name: string; role: TrackRole; mimeType?: string }>,
): Promise<Array<{ name: string; role: TrackRole; mimeType?: string }>> {
  if (files.every((file) => file.role !== 'unknown')) return files;
  if (files.length === 1) return [{ ...files[0], role: files[0].role === 'unknown' ? 'muxed' : files[0].role }];
  const resolved = [];
  for (const file of files) {
    if (file.role !== 'unknown') {
      resolved.push(file);
      continue;
    }
    resolved.push({ ...file, role: await probeRole(ffmpeg, file.name) });
  }
  return resolved;
}

async function probeRole(ffmpeg: FFmpeg, name: string): Promise<TrackRole> {
  try {
    await ffmpeg.ffprobe(['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', name, '-o', 'probe.txt']);
    const data = await ffmpeg.readFile('probe.txt', 'utf8');
    const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
    const hasVideo = text.includes('video');
    const hasAudio = text.includes('audio');
    if (hasVideo && hasAudio) return 'muxed';
    if (hasAudio && !hasVideo) return 'audio';
    return 'video';
  } catch {
    return 'muxed';
  }
}

async function muxResolved(
  ffmpeg: FFmpeg,
  files: Array<{ name: string; role: TrackRole; mimeType?: string }>,
  output: string,
  signal: AbortSignal,
): Promise<void> {
  const muxed = files.find((file) => file.role === 'muxed');
  const video = files.find((file) => file.role === 'video');
  const audio = files.find((file) => file.role === 'audio');
  const faststart = output.endsWith('.mp4') ? ['-movflags', '+faststart'] : [];
  if (video && audio) {
    await execCopy(ffmpeg, ['-i', video.name, '-i', audio.name, '-c', 'copy', '-map', '0:v:0', '-map', '1:a:0', '-shortest', ...faststart, output], signal);
    return;
  }
  const only = muxed ?? video ?? audio ?? files[0];
  await execCopy(ffmpeg, ['-i', only.name, '-c', 'copy', ...faststart, output], signal);
}

function outputName(files: Array<{ mimeType?: string; name: string }>): string {
  const text = files.map((file) => `${file.mimeType ?? ''} ${file.name}`).join(' ').toLowerCase();
  const webm = text.includes('webm') || text.includes('vp9') || text.includes('vp09');
  const mp4 = text.includes('mp4') || text.includes('avc') || text.includes('m4s') || text.includes('.mp4');
  if (webm && mp4) return 'out.mkv';
  if (webm) return 'out.webm';
  return 'out.mp4';
}

/** 主 CDN 403 时换播放器给出的备用地址，签名参数保持原样。 */
async function downloadTrack(track: DirectTrack, headers: CapturedHeaders, signal: AbortSignal): Promise<Uint8Array> {
  const urls = trackUrls(track);
  let last: unknown;
  for (let index = 0; index < urls.length; index += 1) {
    try {
      return await downloadFile(urls[index], headers, signal);
    } catch (error) {
      last = error;
      const status = error instanceof MediaError ? error.status : undefined;
      const retryable = status === 401 || status === 403 || status === 410;
      if (!retryable || index === urls.length - 1) throw error;
    }
  }
  throw last;
}

function trackUrls(track: DirectTrack): string[] {
  const urls = [track.url, ...(track.backups ?? [])];
  return urls.filter((url, index) => url.startsWith('http') && urls.indexOf(url) === index);
}

async function downloadFile(url: string, headers: CapturedHeaders, signal: AbortSignal): Promise<Uint8Array> {
  const response = await fetchWithTimeout(url, { headers: fetchableHeaders(headers) }, signal);
  if (!response.ok) throw httpFailure(response.status, url);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength === 0) throw new MediaError('NETWORK', `媒体文件是空的：${url}`);
  return bytes;
}

async function fetchWithTimeout(url: string, init: RequestInit, parent: AbortSignal): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FILE_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  if (parent.aborted) controller.abort();
  else parent.addEventListener('abort', onAbort, { once: true });
  try {
    return await fetch(url, {
      ...init,
      credentials: 'include',
      cache: 'no-store',
      redirect: 'follow',
      signal: controller.signal,
    });
  } catch (error) {
    if (parent.aborted) throw error;
    if (isAbort(error)) throw new MediaError('NETWORK', `请求超时：${url}`);
    throw networkFailure(error, url);
  } finally {
    clearTimeout(timer);
    parent.removeEventListener('abort', onAbort);
  }
}

async function syncRule(urls: string[], headers: CapturedHeaders, warnings: string[]): Promise<void> {
  const domains = [...new Set(urls.map((url) => hostnameOf(url)).filter((item): item is string => Boolean(item)))];
  const result = (await chrome.runtime.sendMessage({ type: 'SET_DOWNLOAD_RULE', domains, headers })) as CommandResult | undefined;
  if (result?.warning && !warnings.includes(result.warning)) warnings.push(result.warning);
  if (result && result.ok === false) throw new MediaError('NETWORK', result.error || '无法设置下载请求头');
}

async function execCopy(ffmpeg: FFmpeg, args: string[], signal: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  const logs: string[] = [];
  const onLog = ({ message }: { message: string }) => {
    if (!message.trim()) return;
    logs.push(message.trim());
    if (logs.length > 24) logs.shift();
  };
  ffmpeg.on('log', onLog);
  try {
    const code = await ffmpeg.exec(args, FFMPEG_TIMEOUT_MS, { signal });
    if (code !== 0) {
      const tail = logs.join('\n');
      throw new MediaError('FFMPEG', `ffmpeg 退出码 ${code}${tail ? `\n${tail}` : ''}`);
    }
  } catch (error) {
    if (error instanceof MediaError) throw error;
    if (signal.aborted) throw error;
    const tail = logs.join('\n');
    throw new MediaError('FFMPEG', `ffmpeg 执行失败：${error instanceof Error ? error.message : String(error)}${tail ? `\n${tail}` : ''}`);
  } finally {
    ffmpeg.off('log', onLog);
  }
}

async function clearWorkspace(ffmpeg: FFmpeg): Promise<void> {
  for (const dir of ['/', '.']) {
    try {
      const entries = await ffmpeg.listDir(dir);
      for (const entry of entries) {
        if (entry.name === '.' || entry.name === '..' || entry.isDir) continue;
        await ffmpeg.deleteFile(entry.name).catch(() => undefined);
      }
      return;
    } catch {
      // 不同构建里根目录可能是 / 或 .
    }
  }
}

function extensionFor(track: DirectTrack): string {
  const text = `${track.mimeType ?? ''} ${track.url}`.toLowerCase();
  if (text.includes('webm')) return 'webm';
  if (text.includes('.flv') || text.includes('x-flv')) return 'flv';
  if (text.includes('audio/mp4') || text.includes('.m4a')) return 'm4a';
  return 'mp4';
}

function roleName(role: TrackRole): string {
  if (role === 'audio') return '音频';
  if (role === 'video') return '视频';
  if (role === 'muxed') return '整段';
  return '媒体';
}

function copyBytes(bytes: Uint8Array): Uint8Array {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new DOMException('cancelled', 'AbortError');
}

function isAbort(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { name?: string }).name === 'AbortError';
}
