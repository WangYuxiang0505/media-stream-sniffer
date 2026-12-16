import type { DirectTrack, SiteId } from './model';
import { preferTracks } from './sites';

export interface PageMediaSnapshot {
  site: SiteId;
  label: string;
  tracks: DirectTrack[];
}

const BILIBILI_QUALITY: Record<number, string> = {
  127: '8K',
  126: '杜比视界',
  125: 'HDR',
  120: '4K',
  116: '1080P60',
  112: '1080P+',
  80: '1080P',
  64: '720P',
  32: '480P',
  16: '360P',
};

/**
 * 读 B 站页面上已经放好的 __playinfo__。
 * 只取 baseUrl，不计算 wbi 签名，也不改播放器请求。
 */
export function readBilibiliPlayinfo(payload: unknown): PageMediaSnapshot | null {
  const data = unwrapData(payload);
  if (!data) return null;
  const dash = asRecord(data.dash);
  if (dash) {
    const videos = asArray(dash.video).map((item) => biliTrack(item, 'video')).filter(isTrack);
    const audios = [...asArray(dash.audio), ...dolbyAudio(dash)].map((item) => biliTrack(item, 'audio')).filter(isTrack);
    const tracks = preferTracks([...videos, ...audios]);
    if (tracks.length === 0) return null;
    const video = tracks.find((track) => track.role === 'video');
    const labelQuality = qualityIdFromTrack(asArray(dash.video), video?.url);
    return {
      site: 'bilibili',
      label: `B站 · ${BILIBILI_QUALITY[labelQuality] ?? '当前清晰度'}`,
      tracks,
    };
  }

  const durl = asArray(data.durl);
  const first = asRecord(durl[0]);
  const url = stringField(first, 'url');
  if (!url) return null;
  return {
    site: 'bilibili',
    label: 'B站 · 整段',
    tracks: [{ url, role: 'muxed' }],
  };
}

/**
 * 读 YouTube 播放器已经解出的 url。
 * 只有 signatureCipher、没有 url 时返回 null，交给 webRequest 观察真正发出的 videoplayback。
 * 这里不实现 n 参数或签名还原。
 */
export function readYoutubePlayerResponse(payload: unknown): PageMediaSnapshot | null {
  const root = asRecord(payload);
  const streaming = asRecord(root?.streamingData);
  if (!streaming) return null;
  const muxed = asArray(streaming.formats).map((item) => youtubeTrack(item, 'muxed')).filter(isTrack);
  const adaptive = asArray(streaming.adaptiveFormats)
    .map((item) => youtubeTrack(item, null))
    .filter(isTrack);
  // 自适应流通常比整段渐进格式更清晰。只有拿不到视频轨时才退回整段地址。
  const split = preferTracks(adaptive);
  const tracks = split.some((track) => track.role === 'video') ? split : preferTracks(muxed);
  if (tracks.length === 0) return null;
  const video = tracks.find((track) => track.role === 'video' || track.role === 'muxed');
  const size = video?.height ? `${video.height}p` : '当前清晰度';
  return { site: 'youtube', label: `YouTube · ${size}`, tracks };
}

function biliTrack(value: unknown, role: 'video' | 'audio'): DirectTrack | null {
  const record = asRecord(value);
  const url = stringField(record, 'baseUrl') ?? stringField(record, 'base_url');
  if (!url) return null;
  const backups = [...urlList(record, 'backupUrl'), ...urlList(record, 'backup_url')].filter((item) => item !== url);
  return {
    url,
    role,
    bandwidth: numberField(record, 'bandwidth') ?? numberField(record, 'id'),
    width: numberField(record, 'width'),
    height: numberField(record, 'height'),
    codecs: textField(record, 'codecs'),
    mimeType: textField(record, 'mimeType') ?? textField(record, 'mime_type'),
    backups: backups.length > 0 ? backups : undefined,
  };
}

function youtubeTrack(value: unknown, forced: 'muxed' | null): DirectTrack | null {
  const record = asRecord(value);
  const url = stringField(record, 'url');
  if (!url) return null;
  const mime = stringField(record, 'mimeType') ?? '';
  let role: DirectTrack['role'] = forced ?? 'unknown';
  if (!forced) {
    if (mime.startsWith('audio/')) role = 'audio';
    else if (mime.startsWith('video/')) role = 'video';
    else return null;
  }
  return {
    url,
    role,
    bandwidth: numberField(record, 'bitrate'),
    width: numberField(record, 'width'),
    height: numberField(record, 'height'),
    mimeType: mime || undefined,
  };
}

function qualityIdFromTrack(videos: unknown[], mediaUrl: string | undefined): number {
  if (!mediaUrl) return 0;
  for (const item of videos) {
    const record = asRecord(item);
    const url = stringField(record, 'baseUrl') ?? stringField(record, 'base_url');
    if (url === mediaUrl) return numberField(record, 'id') ?? 0;
  }
  return 0;
}

function dolbyAudio(dash: Record<string, unknown>): unknown[] {
  const dolby = asRecord(dash.dolby);
  if (!dolby) return [];
  return asArray(dolby.audio);
}

function unwrapData(payload: unknown): Record<string, unknown> | null {
  const root = asRecord(payload);
  if (!root) return null;
  return asRecord(root.data) ?? asRecord(root.result) ?? root;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function urlList(record: Record<string, unknown> | null, key: string): string[] {
  const value = record?.[key];
  if (typeof value === 'string') return value.startsWith('http') ? [value] : [];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.startsWith('http'));
}

function stringField(record: Record<string, unknown> | null, key: string): string | undefined {
  const value = textField(record, key);
  return value?.startsWith('http') ? value : undefined;
}

function textField(record: Record<string, unknown> | null, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function numberField(record: Record<string, unknown> | null, key: string): number | undefined {
  const value = record?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function isTrack(track: DirectTrack | null): track is DirectTrack {
  return track !== null;
}
