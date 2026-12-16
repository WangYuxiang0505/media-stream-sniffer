/** 同时下载的分片数。太大容易把 CDN 打出 403/429，太小则合成前等待过长。 */
export const SEGMENT_CONCURRENCY = 4;

/** 弹窗里最多保留的地址条数，避免 chrome.storage.local 被刷新的直播列表撑满。 */
export const MAX_STREAMS = 50;

export const PLAYLIST_TIMEOUT_MS = 20_000;
export const SEGMENT_TIMEOUT_MS = 30_000;

/** ffmpeg.wasm 单次 exec 的上限。超时后把退出信息展示到弹窗，而不是一直转圈。 */
export const FFMPEG_TIMEOUT_MS = 10 * 60 * 1000;

export type StreamKind = 'hls' | 'dash' | 'direct';

export type SiteId = 'bilibili' | 'youtube' | 'iqiyi' | 'tencent' | 'netflix';

export type TrackRole = 'video' | 'audio' | 'muxed' | 'unknown';

/** 页面播放器或网络请求里已经能直接下载的一条音视频。不是 m3u8 分片。 */
export interface DirectTrack {
  url: string;
  role: TrackRole;
  bandwidth?: number;
  width?: number;
  height?: number;
  mimeType?: string;
  codecs?: string;
  /**
   * 同一文件的备用 CDN。主地址返回 403 时按顺序再试。
   * 只使用播放器已经给出的地址，不重新签名。
   */
  backups?: string[];
}

/** 页面脚本读到的轨道优先于网络请求里零散的分片。 */
export type TrackSource = 'page' | 'network';

export type JobPhase =
  | 'idle'
  | 'fetching-playlist'
  | 'parsing'
  | 'downloading'
  | 'muxing'
  | 'recording'
  | 'saving'
  | 'done'
  | 'error';

/** 从页面请求里留存的头。值只放在本机 storage，弹窗只显示头名称。 */
export interface CapturedHeaders {
  referer?: string;
  origin?: string;
  cookie?: string;
  authorization?: string;
  userAgent?: string;
  /** 站点自定义鉴权头，例如 x-api-key。不保存 Accept-Encoding 这类传输头。 */
  extra: Record<string, string>;
}

export interface VideoSnapshot {
  currentSrc: string;
  duration: number;
  videoWidth: number;
  videoHeight: number;
  paused: boolean;
  /** 该元素已经挂上 mediaKeys，或收到过 encrypted 事件。 */
  eme: boolean;
}

export interface CapturedStream {
  id: string;
  kind: StreamKind;
  url: string;
  pageUrl: string;
  pageTitle: string;
  tabId: number;
  headers: CapturedHeaders;
  /**
   * 只有内容脚本从 performance 里补到地址、webRequest 没看到请求头时为 true。
   * 这种条目去拉流很容易 403，弹窗要提前说明。
   */
  headersIncomplete: boolean;
  /** 页面上的视频元素走了 EME。合成入口会直接终止，不会去绕过。 */
  emeDetected: boolean;
  videoInfo?: VideoSnapshot;
  capturedAt: number;
  /** 常见站点的播放地址不是 m3u8/mpd，用这个字段归到同一条片子。 */
  site?: SiteId;
  /** 弹窗上的短标题，例如「B站 · 1080P」。 */
  label?: string;
  /** 已经分开的视频/音频文件。有它就直接下载后交给 ffmpeg，不再按 HLS 解析。 */
  tracks?: DirectTrack[];
  trackSource?: TrackSource;
  /**
   * 站点用了 DRM、SABR 或私有加密参数时写在这里。
   * 合成按钮只把这段话展示出来，不去解密。
   */
  blockedReason?: string;
}

export interface JobProgress {
  done: number;
  total: number;
  /** 0 到 1。大文件按已下载字节计算，避免整段下完进度才动一格。 */
  ratio?: number;
}

export interface JobState {
  /** 用来丢掉过期任务的进度事件。取消或新任务会换一个 id。 */
  id: string;
  streamId?: string;
  phase: JobPhase;
  message: string;
  error?: string;
  progress?: JobProgress;
  warnings: string[];
  updatedAt: number;
}

export function emptyHeaders(): CapturedHeaders {
  return { extra: {} };
}

export function emptyJob(): JobState {
  return {
    id: 'idle',
    phase: 'idle',
    message: '还没有任务',
    warnings: [],
    updatedAt: Date.now(),
  };
}

/** 这些阶段里不能再开第二个合成或录制。 */
export function isActivePhase(phase: JobPhase): boolean {
  return (
    phase === 'fetching-playlist' ||
    phase === 'parsing' ||
    phase === 'downloading' ||
    phase === 'muxing' ||
    phase === 'recording' ||
    phase === 'saving'
  );
}
