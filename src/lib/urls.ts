import type { StreamKind } from './model';

/** 只认路径结尾，避免查询参数里偶然出现 m3u8 字样就记一条。 */
export function kindFromUrl(raw: string): StreamKind | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const path = url.pathname.toLowerCase();
  if (path.endsWith('.m3u8')) return 'hls';
  if (path.endsWith('.mpd')) return 'dash';
  return null;
}

/** 有些播放列表没有后缀，只能看响应的 Content-Type。 */
export function kindFromContentType(contentType: string | undefined): StreamKind | null {
  if (!contentType) return null;
  const value = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (
    value === 'application/vnd.apple.mpegurl' ||
    value === 'application/x-mpegurl' ||
    value === 'audio/mpegurl' ||
    value === 'audio/x-mpegurl'
  ) {
    return 'hls';
  }
  if (value === 'application/dash+xml') return 'dash';
  return null;
}

export function headerValue(
  headers: Array<{ name: string; value?: string }> | undefined,
  name: string,
): string | undefined {
  const found = headers?.find((header) => header.name.toLowerCase() === name.toLowerCase());
  return found?.value;
}

export function hostnameOf(raw: string): string | null {
  try {
    return new URL(raw).hostname;
  } catch {
    return null;
  }
}

export function resolveAgainst(baseUrl: string, relative: string): string {
  return new URL(relative, baseUrl).href;
}

/**
 * 同一标签页里判断是不是还停在原来的片子上。
 * 忽略锚点和统计参数，避免进度、来源参数一变就把刚捕获的地址清掉。
 */
export function pageKey(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return raw;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return raw;
  const host = url.hostname;
  if (host === 'youtu.be') {
    const id = url.pathname.split('/').filter(Boolean)[0];
    if (id) return `youtube:${id}`;
  }
  if (host.endsWith('youtube.com') || host.endsWith('youtube-nocookie.com')) {
    if (url.pathname === '/watch') {
      const id = url.searchParams.get('v');
      if (id) return `youtube:${id}`;
    }
    const shorts = url.pathname.match(/^\/shorts\/([^/]+)/);
    if (shorts) return `youtube:${shorts[1]}`;
  }
  if (host.endsWith('bilibili.com') || host.endsWith('b23.tv')) {
    const video = url.pathname.match(/\/video\/(BV[0-9A-Za-z]+|av\d+)/i);
    if (video) return `bilibili:${video[1].toLowerCase()}`;
    const episode = url.pathname.match(/\/(ep\d+|ss\d+)/i);
    if (episode) return `bilibili:${episode[1].toLowerCase()}`;
  }
  if (host.endsWith('iqiyi.com') || host.endsWith('iq.com')) {
    const id = url.pathname.match(/\/(v_[0-9a-z]+)/i);
    if (id) return `iqiyi:${id[1].toLowerCase()}`;
  }
  if (host.endsWith('v.qq.com')) {
    const id = url.pathname.match(/\/([a-z0-9]+)\.html/i);
    if (id) return `tencent:${id[1].toLowerCase()}`;
  }
  if (host.endsWith('netflix.com')) {
    const watch = url.pathname.match(/\/watch\/(\d+)/);
    if (watch) return `netflix:${watch[1]}`;
  }
  const path = url.pathname.replace(/\/$/, '');
  return `${url.origin}${path}`;
}

const TITLE_SUFFIX = [
  /\s*[|_]\s*哔哩哔哩.*$/i,
  /\s*[-_|]\s*bilibili\s*$/i,
  /\s*-\s*YouTube\s*$/i,
  /\s*[-_|]\s*爱奇艺.*$/i,
  /\s*[-_|]\s*腾讯视频.*$/i,
  /\s*-\s*Netflix\s*$/i,
];

/** 页面标题去掉站点后缀，供列表和下载文件名共用。 */
export function cleanTitle(title: string): string {
  let name = title.replace(/\s+/g, ' ').trim();
  for (const pattern of TITLE_SUFFIX) name = name.replace(pattern, '').trim();
  return name;
}

/** 用页面 document.title 生成文件名，去掉站点后缀和 Windows 不允许的字符。 */
export function mediaFilename(title: string, extension: string): string {
  const ext = extension.startsWith('.') ? extension : `.${extension}`;
  return `${safeFilename(cleanTitle(title) || title)}${ext}`;
}

/** 下载文件名去掉 Windows 不允许的字符，并限制长度，避免 chrome.downloads 直接拒绝。 */
export function safeFilename(title: string): string {
  const cleaned = [...title.normalize('NFC')]
    .filter((char) => {
      const code = char.codePointAt(0) ?? 0;
      if (code < 32 || code === 127) return false;
      return !'<>:"/\\|?*'.includes(char);
    })
    .join('')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .trim();
  const limited = [...cleaned].slice(0, 80).join('').replace(/[. ]+$/g, '');
  return limited || 'stream';
}

export function fileStamp(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '-',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join('');
}

/** 同一条 URL 在列表里保持稳定 id，后续请求只更新这条记录。 */
export function stableId(url: string): string {
  let hash = 2166136261;
  for (let index = 0; index < url.length; index += 1) {
    hash ^= url.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}
