import type { FFmpeg } from '@ffmpeg/ffmpeg';
import {
  FFMPEG_TIMEOUT_MS,
  PLAYLIST_TIMEOUT_MS,
  SEGMENT_CONCURRENCY,
  SEGMENT_TIMEOUT_MS,
} from '../lib/model';
import type { CapturedHeaders, CapturedStream, JobPhase, JobProgress } from '../lib/model';
import { MediaError, httpFailure, networkFailure } from '../lib/errors';
import { fetchableHeaders, withSiteFallback } from '../lib/headers';
import { blockReason, parseM3u8, planSegments, selectFromMaster } from '../lib/hls';
import type { ParsedPlaylist, PlannedPiece, PlaylistSecurity } from '../lib/hls';
import { hostnameOf, mediaFilename } from '../lib/urls';
import type { CommandResult } from '../shared/protocol';
import { getFfmpeg } from './ffmpeg-session';
import { saveBlob } from './save-file';

/** 新任务把编号加一。旧任务的 finally 发现编号变了，就不再清掉新任务的请求头规则。 */
let activeMux = 0;

export interface MuxReport {
  phase: JobPhase;
  message: string;
  error?: string;
  progress?: JobProgress;
  warnings: string[];
}

type Report = (update: MuxReport) => void;
type ContainerKind = 'ts' | 'mp4' | 'aac';

interface SavedFile {
  name: string;
  container: ContainerKind;
}

/**
 * 下载 HLS 分片并用 ffmpeg -c copy 封装。
 * 不在这里做 AES 解密，也不处理 DRM。分片只作为 ffmpeg 的输入文件，不会首尾拼接后直接另存。
 */
export async function runMux(stream: CapturedStream, signal: AbortSignal, report: Report): Promise<void> {
  const token = ++activeMux;
  const headers = withSiteFallback(stream.headers, stream.site, stream.pageUrl);
  const warnings: string[] = [];
  if (!stream.headers.referer && headers.referer) warnings.push(`未捕获到原始 Referer，已改用 ${headers.referer}`);
  const tell = (phase: JobPhase, message: string, progress?: JobProgress) => {
    report({ phase, message, progress, warnings: [...warnings] });
  };

  tell('fetching-playlist', '正在加载 ffmpeg.wasm…');
  let ffmpeg: FFmpeg | null = null;
  try {
    ffmpeg = await getFfmpeg();
    throwIfAborted(signal);
    await clearWorkspace(ffmpeg);

    tell('fetching-playlist', '正在获取播放列表…');
    const loaded = await loadPlayable(stream.url, headers, signal, warnings, tell);
    const videoPlan = planSegments(loaded.video.segments);
    warnings.push(...videoPlan.warnings);
    if (loaded.video.segments.length === 0) throw new MediaError('UNSUPPORTED', '播放列表里没有分片');
    if (videoPlan.initChanged) {
      throw new MediaError('UNSUPPORTED', 'EXT-X-MAP 中途变了，第一版不拆成多段重封装。');
    }

    const videoFiles = await downloadPlan(ffmpeg, videoPlan, headers, signal, 'v', '视频', warnings, tell);
    let audioFiles: SavedFile[] | undefined;
    if (loaded.audio) {
      const audioPlan = planSegments(loaded.audio.segments);
      warnings.push(...audioPlan.warnings);
      if (audioPlan.initChanged) throw new MediaError('UNSUPPORTED', '音轨的 EXT-X-MAP 中途变了，已停止。');
      audioFiles = await downloadPlan(ffmpeg, audioPlan, headers, signal, 'a', '音频', warnings, tell);
    }

    tell('muxing', audioFiles ? '正在分别封装视频和音频，再混成一个文件…' : '正在用 ffmpeg 封装，不转码…');
    const finalName = await muxAll(ffmpeg, videoFiles, audioFiles, signal);
    tell('saving', '正在交给浏览器下载…');
    const raw = await ffmpeg.readFile(finalName);
    if (!(raw instanceof Uint8Array)) throw new MediaError('FFMPEG', 'ffmpeg 没有写出二进制成片');
    const bytes = new Uint8Array(raw.byteLength);
    bytes.set(raw);
    const extension = finalName.endsWith('.m4a') ? '.m4a' : '.mp4';
    const filename = mediaFilename(stream.pageTitle || stream.label || 'stream', extension);
    await saveBlob(new Blob([bytes], { type: extension === '.m4a' ? 'audio/mp4' : 'video/mp4' }), filename);
    report({
      phase: 'done',
      message: `已开始下载 ${filename}`,
      warnings: [...warnings],
    });
  } finally {
    if (ffmpeg) await clearWorkspace(ffmpeg).catch(() => undefined);
    if (token === activeMux) {
      await chrome.runtime.sendMessage({ type: 'CLEAR_DOWNLOAD_RULE' }).catch(() => undefined);
    }
  }
}

async function loadPlayable(
  url: string,
  headers: CapturedHeaders,
  signal: AbortSignal,
  warnings: string[],
  tell: (phase: JobPhase, message: string) => void,
): Promise<{ video: ParsedPlaylist; audio?: ParsedPlaylist }> {
  await syncRule([url], headers, warnings);
  const first = await fetchText(url, headers, signal, PLAYLIST_TIMEOUT_MS);
  const parsed = parseM3u8(first.text, first.url);
  warnings.push(...parsed.warnings);
  assertPlayable(parsed.security);
  if (parsed.kind === 'media') return { video: parsed };

  const selection = selectFromMaster(parsed);
  warnings.push(selection.note);
  tell('parsing', selection.note);
  const nextUrls = [selection.variant.url, selection.audio?.url].filter((item): item is string => Boolean(item));
  await syncRule(nextUrls, headers, warnings);
  const mediaText = await fetchText(selection.variant.url, headers, signal, PLAYLIST_TIMEOUT_MS);
  const media = parseM3u8(mediaText.text, mediaText.url);
  warnings.push(...media.warnings);
  assertPlayable(media.security);
  // 有的 CDN 先给一层 master，再给真正的媒体列表。再深就停，避免循环跳转。
  if (media.kind !== 'media') throw new MediaError('UNSUPPORTED', '媒体播放列表仍然是 master，第一版只向下解析一层');

  if (!selection.audio) return { video: media };
  const audioText = await fetchText(selection.audio.url, headers, signal, PLAYLIST_TIMEOUT_MS);
  const audio = parseM3u8(audioText.text, audioText.url);
  warnings.push(...audio.warnings);
  assertPlayable(audio.security);
  if (audio.segments.length === 0) throw new MediaError('UNSUPPORTED', '独立音轨播放列表里没有分片');
  return { video: media, audio };
}

function assertPlayable(security: PlaylistSecurity): void {
  const reason = blockReason(security);
  if (!reason) return;
  throw new MediaError(security.drm ? 'DRM' : 'AES', reason);
}

async function downloadPlan(
  ffmpeg: FFmpeg,
  plan: ReturnType<typeof planSegments>,
  headers: CapturedHeaders,
  signal: AbortSignal,
  prefix: string,
  label: string,
  warnings: string[],
  tell: (phase: JobPhase, message: string, progress?: JobProgress) => void,
): Promise<SavedFile[]> {
  const urls = [plan.init?.url, ...plan.segments.map((segment) => segment.url)].filter(
    (item): item is string => Boolean(item),
  );
  await syncRule(urls, headers, warnings);
  const files: SavedFile[] = [];

  if (plan.init) {
    tell('downloading', `正在下载${label}初始化段…`);
    const bytes = await withRetry(3, signal, () => downloadPiece(plan.init as PlannedPiece, headers, signal));
    const container = sniff(bytes, plan.init.url);
    const name = `${prefix}-init.${extensionFor(container)}`;
    await ffmpeg.writeFile(name, copyBytes(bytes));
    files.push({ name, container });
  }

  let finished = 0;
  let stopped = false;
  const downloaded = await mapPool(plan.segments, SEGMENT_CONCURRENCY, signal, async (piece) => {
    try {
      const bytes = await withRetry(3, signal, () => downloadPiece(piece, headers, signal));
      if (!stopped && !signal.aborted) {
        finished += 1;
        tell('downloading', `正在下载${label}分片 ${finished}/${plan.segments.length}`, {
          done: finished,
          total: plan.segments.length,
          ratio: finished / plan.segments.length,
        });
      }
      return { url: piece.url, bytes };
    } catch (error) {
      stopped = true;
      throw error;
    }
  });

  // 并发下载完成后按播放列表顺序写入。ffmpeg 的 concat 依赖这个顺序，不能按完成先后排。
  for (let index = 0; index < downloaded.length; index += 1) {
    throwIfAborted(signal);
    const item = downloaded[index];
    const container = sniff(item.bytes, item.url);
    const name = `${prefix}${String(index).padStart(5, '0')}.${extensionFor(container)}`;
    await ffmpeg.writeFile(name, copyBytes(item.bytes));
    files.push({ name, container });
  }
  return files;
}

async function muxAll(
  ffmpeg: FFmpeg,
  videoFiles: SavedFile[],
  audioFiles: SavedFile[] | undefined,
  signal: AbortSignal,
): Promise<string> {
  if (!audioFiles) {
    const onlyAudio = videoFiles.every((file) => file.container === 'aac');
    const finalName = onlyAudio ? 'out.m4a' : 'out.mp4';
    await muxSequence(ffmpeg, videoFiles, finalName, signal);
    return finalName;
  }
  await muxSequence(ffmpeg, videoFiles, 'video.mp4', signal);
  await muxSequence(ffmpeg, audioFiles, 'audio.m4a', signal);
  // 两条独立时间线长度经常差几帧。shortest 截到较短的一条，避免一条结束后另一条挂着。
  // -c copy 只重封装，不重新编码。
  await execCopy(
    ffmpeg,
    ['-i', 'video.mp4', '-i', 'audio.m4a', '-c', 'copy', '-map', '0:v:0', '-map', '1:a:0', '-shortest', '-movflags', '+faststart', 'out.mp4'],
    signal,
  );
  return 'out.mp4';
}

async function muxSequence(ffmpeg: FFmpeg, files: SavedFile[], outputName: string, signal: AbortSignal): Promise<void> {
  if (files.length === 0) throw new MediaError('UNSUPPORTED', '没有可封装的分片');
  const containers = new Set(files.map((file) => file.container));
  if (containers.size !== 1) {
    throw new MediaError('FFMPEG', `分片容器不一致（${[...containers].join('、')}）。已停止，不会把字节直接拼成文件。`);
  }
  const container = [...containers][0];
  if (container === 'mp4') {
    // fMP4 的初始化段和 moof 片段要按顺序喂给 ffmpeg 的 concat 协议，由它重封装成普通 mp4。
    const spec = `concat:${files.map((file) => file.name).join('|')}`;
    await execCopy(ffmpeg, ['-i', spec, '-c', 'copy', '-movflags', '+faststart', outputName], signal);
    return;
  }

  const list = ['ffconcat version 1.0', ...files.map((file) => `file '${file.name}'`)].join('\n');
  await ffmpeg.writeFile('list.txt', `${list}\n`);
  const plain = ['-f', 'concat', '-safe', '0', '-i', 'list.txt', '-c', 'copy', '-avoid_negative_ts', 'make_zero', '-movflags', '+faststart', outputName];
  try {
    // MPEG-TS 里的 AAC 常常要 adtstoasc 才能放进 mp4。已经是 ASC 时这个滤镜会失败，下面会再试一次。
    await execCopy(
      ffmpeg,
      ['-f', 'concat', '-safe', '0', '-i', 'list.txt', '-c', 'copy', '-bsf:a', 'aac_adtstoasc', '-avoid_negative_ts', 'make_zero', '-movflags', '+faststart', outputName],
      signal,
    );
  } catch (error) {
    if (signal.aborted) throw error;
    if (!(error instanceof MediaError) || error.code !== 'FFMPEG') throw error;
    await execCopy(ffmpeg, plain, signal);
  }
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
    throw new MediaError('FFMPEG', `ffmpeg 执行失败：${errorText(error)}${tail ? `\n${tail}` : ''}`);
  } finally {
    ffmpeg.off('log', onLog);
  }
}

async function downloadPiece(piece: PlannedPiece, headers: CapturedHeaders, signal: AbortSignal): Promise<Uint8Array> {
  const range = rangeHeader(piece.range);
  const response = await fetchWithTimeout(
    piece.url,
    { headers: fetchableHeaders(headers, range) },
    SEGMENT_TIMEOUT_MS,
    signal,
  );
  if (!response.ok) throw httpFailure(response.status, piece.url);
  let bytes = new Uint8Array(await response.arrayBuffer());
  // 服务器忽略 Range 时会把整文件返回。只留下播放列表点名的区间，避免每个分片都是完整文件。
  if (piece.range && response.status === 200 && piece.range.offset !== undefined && bytes.byteLength > piece.range.length) {
    const start = piece.range.offset;
    bytes = bytes.slice(start, start + piece.range.length);
  }
  if (bytes.byteLength === 0) throw new MediaError('NETWORK', `分片是空的：${piece.url}`);
  return bytes;
}

async function fetchText(
  url: string,
  headers: CapturedHeaders,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<{ url: string; text: string }> {
  const response = await fetchWithTimeout(url, { headers: fetchableHeaders(headers) }, timeoutMs, signal);
  if (!response.ok) throw httpFailure(response.status, url);
  const text = await response.text();
  if (!text.trim()) throw new MediaError('NETWORK', '播放列表是空的');
  // response.url 才是重定向之后的地址，相对分片要相对它补全。
  return { url: response.url || url, text };
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number, parent: AbortSignal): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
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

/** Referer / Origin 只能由后台的会话规则补上，而且要覆盖分片所在的 CDN 域名。 */
async function syncRule(urls: string[], headers: CapturedHeaders, warnings: string[]): Promise<void> {
  const domains = [...new Set(urls.map((url) => hostnameOf(url)).filter((item): item is string => Boolean(item)))];
  const result = (await chrome.runtime.sendMessage({
    type: 'SET_DOWNLOAD_RULE',
    domains,
    headers,
  })) as CommandResult | undefined;
  if (result?.warning && !warnings.includes(result.warning)) warnings.push(result.warning);
  if (result && result.ok === false) throw new MediaError('NETWORK', result.error || '无法设置下载请求头');
}

async function withRetry<T>(times: number, signal: AbortSignal, task: () => Promise<T>): Promise<T> {
  let last: unknown;
  for (let attempt = 1; attempt <= times; attempt += 1) {
    try {
      return await task();
    } catch (error) {
      last = error;
      if (signal.aborted || !shouldRetry(error) || attempt === times) break;
      await delay(400 * attempt, signal);
    }
  }
  throw last;
}

function shouldRetry(error: unknown): boolean {
  if (!(error instanceof MediaError)) return true;
  if (error.code === 'NETWORK' || error.code === 'CORS') return true;
  return typeof error.status === 'number' && error.status >= 500;
}

async function mapPool<T, R>(
  items: T[],
  limit: number,
  signal: AbortSignal,
  task: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  let rejected = false;
  const workers = Math.min(Math.max(limit, 1), items.length);
  async function worker(): Promise<void> {
    for (;;) {
      throwIfAborted(signal);
      if (rejected) return;
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      try {
        results[index] = await task(items[index], index);
      } catch (error) {
        rejected = true;
        throw error;
      }
    }
  }
  if (workers === 0) return results;
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return results;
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
      // 虚拟文件系统的根路径在不同构建里可能是 / 或 .
    }
  }
}

function sniff(bytes: Uint8Array, url: string): ContainerKind {
  if (bytes.length > 0 && bytes[0] === 0x47) return 'ts';
  if (bytes.length > 1 && bytes[0] === 0xff && (bytes[1] & 0xf0) === 0xf0) return 'aac';
  if (bytes.length > 2 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) return 'aac';
  if (bytes.length > 8) {
    const box = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
    if (box === 'ftyp' || box === 'moof' || box === 'styp' || box === 'moov' || box === 'sidx' || box === 'free') return 'mp4';
  }
  const path = url.toLowerCase();
  if (path.includes('.m4s') || path.includes('.mp4') || path.includes('.m4a') || path.includes('.cmf')) return 'mp4';
  if (path.includes('.aac')) return 'aac';
  // 认不出时按 MPEG-TS 交给 ffmpeg。失败会把日志带回弹窗，而不是在扩展里硬拼。
  return 'ts';
}

function extensionFor(container: ContainerKind): string {
  if (container === 'mp4') return 'mp4';
  if (container === 'aac') return 'aac';
  return 'ts';
}

function rangeHeader(range: PlannedPiece['range']): string | undefined {
  if (!range || range.offset === undefined) return undefined;
  return `bytes=${range.offset}-${range.offset + range.length - 1}`;
}

function copyBytes(bytes: Uint8Array): Uint8Array {
  // writeFile 会转移底层 ArrayBuffer。拷贝一份，避免把下载结果的缓冲区拆掉。
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortError();
}

function abortError(): DOMException {
  return new DOMException('cancelled', 'AbortError');
}

function isAbort(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { name?: string }).name === 'AbortError';
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
