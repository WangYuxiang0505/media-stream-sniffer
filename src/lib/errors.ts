export type MediaErrorCode =
  | 'HTTP'
  | 'CORS'
  | 'EXPIRED'
  | 'DRM'
  | 'AES'
  | 'FFMPEG'
  | 'UNSUPPORTED'
  | 'NETWORK'
  | 'CANCELLED';

/** 弹窗直接展示 message。code 用来区分过期、CORS 和 ffmpeg，避免全部变成“失败”。 */
export class MediaError extends Error {
  constructor(
    readonly code: MediaErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'MediaError';
  }
}

export function toUserMessage(error: unknown): string {
  if (error instanceof MediaError) return error.message;
  if (error instanceof Error) return error.message || error.name;
  return String(error);
}

export function httpFailure(status: number, url: string): MediaError {
  const target = shorten(url);
  if (status === 401 || status === 403) {
    return new MediaError(
      'HTTP',
      `HTTP ${status}：服务器拒绝了 ${target}。链接可能已过期，或仍需要原来的 Referer / Cookie。`,
      status,
    );
  }
  if (status === 404 || status === 410) {
    return new MediaError('EXPIRED', `HTTP ${status}：${target} 已失效或过期。`, status);
  }
  if (status === 429) {
    return new MediaError('HTTP', `HTTP 429：请求过于频繁，${target} 被限流。`, status);
  }
  // 567/568/475 是 B 站 CDN 自己的拒绝码，不是文件地址写错。换线路或去掉 Origin 后再试。
  if (status === 567 || status === 568 || status === 475) {
    return new MediaError('HTTP', `HTTP ${status}：B 站 CDN 节点拒绝了 ${target}。`, status);
  }
  return new MediaError('HTTP', `HTTP ${status}：无法获取 ${target}。`, status);
}

/** Failed to fetch 在扩展里通常是断网、被拦截，或 host 权限没覆盖到该地址。 */
export function networkFailure(error: unknown, url: string): MediaError {
  if (error instanceof MediaError) return error;
  // 不直接引用 DOMException：这段也要能被 Node CLI 的 tsconfig 检查。
  if (isNamedError(error, 'AbortError') || isNamedError(error, 'TimeoutError')) {
    return new MediaError('NETWORK', `请求超时或已取消：${shorten(url)}`);
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/failed to fetch|networkerror|cors|load failed/i.test(message)) {
    return new MediaError(
      'CORS',
      `请求失败：${shorten(url)}。常见原因是网络中断、CORS，或浏览器拦截了扩展请求。`,
    );
  }
  return new MediaError('NETWORK', message || `无法请求 ${shorten(url)}`);
}

function isNamedError(error: unknown, name: string): boolean {
  return typeof error === 'object' && error !== null && (error as { name?: string }).name === name;
}

function shorten(url: string): string {
  try {
    const parsed = new URL(url);
    const name = parsed.pathname.split('/').filter(Boolean).pop();
    return name || parsed.hostname;
  } catch {
    return url.length > 80 ? `${url.slice(0, 80)}…` : url;
  }
}
