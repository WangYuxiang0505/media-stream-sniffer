import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { blockReason, describeVariant, parseM3u8, planSegments, selectFromMaster } from '../src/lib/hls';
import { mediaFilename, pageKey } from '../src/lib/urls';
import { readBilibiliPlayinfo } from '../src/lib/page-media';
import { classifySiteRequest } from '../src/lib/sites';
import type { ParsedPlaylist } from '../src/lib/hls';

/**
 * 本地查看 m3u8 解析结果。不下载分片，不调用 ffmpeg。
 * 用法：
 *   npm run cli -- cli/fixtures/master.m3u8
 *   npm run cli -- https://example.com/index.m3u8 --header "Referer: https://example.com/"
 *   npm run cli -- --check
 */
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.length === 0) {
    printHelp();
    return;
  }
  if (args.includes('--check')) {
    await runChecks();
    console.log('解析自检通过');
    return;
  }

  const json = args.includes('--json');
  const { headers, positional } = readArgs(args.filter((arg) => arg !== '--json'));
  const target = positional[0];
  if (!target) {
    printHelp();
    process.exitCode = 1;
    return;
  }
  const loaded = await loadSource(target, headers);
  const parsed = parseM3u8(loaded.text, loaded.baseUrl);
  if (json) {
    console.log(JSON.stringify(summarize(parsed), null, 2));
    return;
  }
  printHuman(parsed);
}

function printHelp(): void {
  console.log(`用法
  tsx cli/parse-m3u8.ts <本地文件或 http(s) 地址> [--header "Name: Value"] [--json]
  tsx cli/parse-m3u8.ts --check

只解析播放列表，打印 master/media、分片数量、独立音轨和加密标记。
检测到 AES-128 或 DRM 时给出和扩展相同的停止说明，不会解密。`);
}

async function loadSource(target: string, headers: Record<string, string>): Promise<{ text: string; baseUrl: string }> {
  if (/^https?:\/\//i.test(target)) {
    const response = await fetch(target, { headers, redirect: 'follow' });
    if (!response.ok) throw new Error(`HTTP ${response.status}：${target}`);
    const text = await response.text();
    return { text, baseUrl: response.url || target };
  }
  const absolute = path.resolve(target);
  const text = await readFile(absolute, 'utf8');
  return { text, baseUrl: pathToFileURL(absolute).href };
}

function readArgs(args: string[]): { headers: Record<string, string>; positional: string[] } {
  const headers: Record<string, string> = {};
  const positional: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--header') {
      const raw = args[index + 1] ?? '';
      index += 1;
      const split = raw.indexOf(':');
      if (split <= 0) throw new Error('--header 需要 "Name: Value"');
      headers[raw.slice(0, split).trim()] = raw.slice(split + 1).trim();
      continue;
    }
    positional.push(arg);
  }
  return { headers, positional };
}

function summarize(parsed: ParsedPlaylist) {
  const selection = parsed.kind === 'master' && parsed.variants.length > 0 ? selectFromMaster(parsed) : undefined;
  const plan = parsed.kind === 'media' ? planSegments(parsed.segments) : undefined;
  return {
    kind: parsed.kind,
    url: parsed.url,
    endList: parsed.endList,
    security: parsed.security,
    blockReason: blockReason(parsed.security),
    warnings: parsed.warnings,
    selection: selection
      ? {
          note: selection.note,
          variant: selection.variant,
          audio: selection.audio ?? null,
        }
      : null,
    variants: parsed.variants,
    audio: parsed.audio,
    segmentCount: parsed.segments.length,
    segments: parsed.segments,
    plan: plan ?? null,
  };
}

function printHuman(parsed: ParsedPlaylist): void {
  console.log(`类型: ${parsed.kind}`);
  console.log(`地址: ${parsed.url}`);
  if (parsed.kind === 'master') {
    console.log('结束标记: master 本身通常没有 EXT-X-ENDLIST，结束标记在选中的媒体列表上');
  } else {
    console.log(`结束标记: ${parsed.endList ? '有 EXT-X-ENDLIST' : '没有，当前只是窗口内的分片'}`);
  }
  console.log(`DRM: ${parsed.security.drm ? '是' : '否'}    AES-128: ${parsed.security.aes128 ? '是' : '否'}`);
  const reason = blockReason(parsed.security);
  if (reason) console.log(`处理: ${reason}`);
  if (parsed.security.hints.length > 0) console.log(`命中: ${parsed.security.hints.join(' | ')}`);
  for (const warning of parsed.warnings) console.log(`提示: ${warning}`);

  if (parsed.kind === 'master') {
    console.log(`码率档 ${parsed.variants.length} 个:`);
    for (const variant of parsed.variants) {
      console.log(`  - ${describeVariant(variant)} ${variant.codecs ?? ''} ${variant.url}`);
    }
    console.log(`独立音轨 ${parsed.audio.length} 个:`);
    for (const audio of parsed.audio) {
      console.log(`  - ${audio.default ? '默认' : '可选'} ${audio.name} ${audio.url}`);
    }
    if (parsed.variants.length > 0) console.log(`选择: ${selectFromMaster(parsed).note}`);
    return;
  }

  const plan = planSegments(parsed.segments);
  console.log(`分片: ${parsed.segments.length}`);
  if (plan.init) console.log(`初始化段: ${plan.init.url}`);
  for (const warning of plan.warnings) console.log(`提示: ${warning}`);
  const preview = parsed.segments.slice(0, 5);
  for (const segment of preview) {
    const range = segment.range ? ` bytes=${segment.range.offset ?? '?'}-${(segment.range.offset ?? 0) + segment.range.length - 1}` : '';
    console.log(`  - ${segment.url}${range}`);
  }
  if (parsed.segments.length > preview.length) console.log(`  … 其余 ${parsed.segments.length - preview.length} 个分片省略`);
}

async function runChecks(): Promise<void> {
  const fixtureRoot = path.dirname(fileURLToPath(new URL('./fixtures/master.m3u8', import.meta.url)));

  const master = await readParsed(path.join(fixtureRoot, 'master.m3u8'));
  assert(master.kind === 'master', 'master 应识别为码率列表');
  const selected = selectFromMaster(master);
  assert(selected.variant.url.endsWith('high.m3u8'), '应选择带宽最高的 high.m3u8');
  assert(selected.variant.resolution?.width === 1280, '最高档分辨率应为 1280x720');
  assert(selected.audio?.name === 'English', '应选择默认英语音轨');
  assert(selected.audio?.url.endsWith('audio/en.m3u8') === true, '英语音轨地址应相对 master 补全');
  assert(blockReason(master.security) === null, '明码 master 不应被拦截');

  const clear = await readParsed(path.join(fixtureRoot, 'media-clear.m3u8'));
  assert(clear.kind === 'media', '媒体列表不应是 master');
  assert(clear.endList, '夹具应有结束标记');
  assert(clear.segments.length === 2, '应解析出两个分片');
  const clearPlan = planSegments(clear.segments);
  assert(clearPlan.init?.url.endsWith('init.mp4') === true, '应提取 EXT-X-MAP');
  assert(clearPlan.segments[0]?.url.endsWith('seg-0.m4s') === true, '分片相对地址应补全');
  assert(clearPlan.initChanged === false, '单一初始化段不应视为中途更换');

  const aes = await readParsed(path.join(fixtureRoot, 'media-aes128.m3u8'));
  assert(aes.security.aes128 && !aes.security.drm, 'AES-128 只标记为加密，不记成 DRM');
  assert(blockReason(aes.security)?.includes('AES-128') === true, 'AES-128 应给出停止说明');

  const drm = await readParsed(path.join(fixtureRoot, 'media-drm.m3u8'));
  assert(drm.security.drm, 'SAMPLE-AES / FairPlay 应识别为 DRM');
  assert(blockReason(drm.security)?.includes('DRM') === true, 'DRM 应给出终止说明');

  const ranged = parseM3u8(
    [
      '#EXTM3U',
      '#EXT-X-VERSION:4',
      '#EXT-X-TARGETDURATION:4',
      '#EXT-X-BYTERANGE:100@0',
      '#EXTINF:4,',
      'main.ts',
      '#EXT-X-BYTERANGE:50',
      '#EXTINF:4,',
      'main.ts',
      '#EXT-X-ENDLIST',
      '',
    ].join('\n'),
    'https://cdn.example/video/index.m3u8',
  );
  const rangedPlan = planSegments(ranged.segments);
  assert(rangedPlan.segments.length === 2, '字节区间夹具应有两个分片');
  assert(rangedPlan.segments[0]?.range?.offset === 0 && rangedPlan.segments[0]?.range?.length === 100, '第一段应从 0 开始，长度 100');
  assert(rangedPlan.segments[1]?.range?.offset === 100 && rangedPlan.segments[1]?.range?.length === 50, '缺省偏移应接在上一段后面');
  assert(rangedPlan.segments[0]?.url === 'https://cdn.example/video/main.ts', '分片应相对播放列表目录补全');

  const youtube = classifySiteRequest(
    'https://rr1---sn.googlevideo.com/videoplayback?expire=1700000000&mime=video%2Fmp4&range=0-100&itag=137&clen=20',
  );
  assert(youtube?.site === 'youtube' && youtube.tracks[0]?.role === 'video', 'YouTube videoplayback 应记成视频轨');
  assert(youtube?.tracks[0]?.url.includes('expire=1700000000') === true, '应保留 expire');
  assert(youtube?.tracks[0]?.url.includes('range=') === false, '应去掉 range，避免只存到一个分片');
  const sabr = classifySiteRequest('https://rr1---sn.googlevideo.com/videoplayback?ump=1&expire=1');
  assert(Boolean(sabr?.blockedReason), 'YouTube SABR/UMP 只提示，不下载');
  const bili = classifySiteRequest('https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/1.m4s?e=ig8');
  assert(bili?.site === 'bilibili' && (bili.tracks.length ?? 0) === 1, 'B站 m4s 应记成一条媒体');
  const netflix = classifySiteRequest('https://ipv4-c001-hkg001-ix.1.oca.nflxvideo.net/range/0-100');
  assert(Boolean(netflix?.blockedReason) && netflix?.tracks.length === 0, 'Netflix 只提示 DRM，不下载');
  assert(classifySiteRequest('https://cdn.example/index.m3u8') === null, 'm3u8 仍走原来的 HLS 分类');

  const playinfo = readBilibiliPlayinfo({
    data: {
      dash: {
        video: [
          { id: 32, baseUrl: 'https://upos.bilivideo.com/480.m4s', bandwidth: 800000 },
          { id: 80, baseUrl: 'https://upos.bilivideo.com/1080.m4s', bandwidth: 3000000 },
        ],
        audio: [{
          id: 30280,
          baseUrl: 'https://upos.bilivideo.com/audio.m4s',
          backupUrl: ['https://backup.bilivideo.com/audio.m4s'],
          bandwidth: 128000,
        }],
      },
    },
  });
  assert(playinfo?.tracks.some((track) => track.url.endsWith('/1080.m4s') && track.role === 'video') === true, '应选择带宽最高的 B站视频');
  assert(playinfo?.tracks.some((track) => track.role === 'audio') === true, '应同时保留一条音频');
  assert(playinfo?.label.includes('1080P') === true, '清晰度文案应来自视频 id');
  assert(playinfo?.tracks.find((track) => track.role === 'audio')?.backups?.[0]?.includes('backup.bilivideo.com') === true, '应保留备用 CDN');
  assert(pageKey('https://www.bilibili.com/video/BV1xx?p=1') === pageKey('https://www.bilibili.com/video/BV1xx?t=10'), '同一视频的查询参数变化仍算同一页');
  assert(pageKey('https://www.bilibili.com/video/BV1xx') !== pageKey('https://www.bilibili.com/video/BV2yy'), '换一部视频应算新页面');
  assert(mediaFilename('示例_哔哩哔哩_bilibili', '.mp4') === '示例.mp4', '下载文件名应使用标题，去掉站点后缀');
}

async function readParsed(file: string): Promise<ParsedPlaylist> {
  const text = await readFile(file, 'utf8');
  return parseM3u8(text, pathToFileURL(file).href);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

await main();
