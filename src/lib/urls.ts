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

/** 下载文件名去掉 Windows 不允许的字符，并限制长度，避免 chrome.downloads 直接拒绝。 */
export function safeFilename(title: string): string {
  const cleaned = title
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
  return cleaned || 'stream';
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
