import type { DirectTrack, SiteId, TrackRole } from './model';
import { IQIYI_API_BLOCK, NETFLIX_BLOCK, TENCENT_API_BLOCK, YOUTUBE_SABR_BLOCK } from './texts';

export interface SiteRequestHit {
  site: SiteId;
  label: string;
  tracks: DirectTrack[];
  blockedReason?: string;
}

const YOUTUBE_DROP_PARAMS = ['range', 'rn', 'rbuf', 'ump', 'srfvp', 'cps', 'met', 'sq'];
const YOUTUBE_AUDIO_ITAGS = new Set(['139', '140', '141', '171', '249', '250', '251', '256', '258', '325', '328']);

const MEDIA_EXT = /\.(mp4|m4s|m4a|ts|flv|f4v|webm|mkv)(\?|$)/i;

/**
 * 把常见站点的媒体请求收成一条片子。
 * m3u8/mpd 仍交给原来的分类，这里返回 null，避免和 HLS 流程抢同一条地址。
 * 不解析 YouTube 签名、爱奇艺/腾讯的私有参数，也不处理 DRM。
 */
export function classifySiteRequest(raw: string): SiteRequestHit | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const path = url.pathname.toLowerCase();
  if (path.endsWith('.m3u8') || path.endsWith('.mpd')) return null;

  const youtube = classifyYoutube(url);
  if (youtube) return youtube;
  const bilibili = classifyBilibili(url);
  if (bilibili) return bilibili;
  const netflix = classifyNetflix(url);
  if (netflix) return netflix;
  const iqiyi = classifyIqiyi(url);
  if (iqiyi) return iqiyi;
  const tencent = classifyTencent(url);
  if (tencent) return tencent;
  return null;
}

/** 同一标签页、同一站点只留一条记录，避免每个分片都占一行。 */
export function siteStreamId(site: SiteId, tabId: number, fallbackUrl: string): string {
  if (tabId >= 0) return `site:${site}:${tabId}`;
  return `site:${site}:${fallbackUrl.slice(0, 80)}`;
}

export function preferTracks(tracks: DirectTrack[]): DirectTrack[] {
  const muxed = highest(tracks.filter((track) => track.role === 'muxed'));
  if (muxed) return [muxed];
  const video = highest(tracks.filter((track) => track.role === 'video'));
  const audio = highest(tracks.filter((track) => track.role === 'audio'));
  return [video, audio].filter((track): track is DirectTrack => Boolean(track));
}

function classifyYoutube(url: URL): SiteRequestHit | null {
  if (!url.hostname.endsWith('googlevideo.com')) return null;
  const path = url.pathname.toLowerCase();
  const sabr = path.includes('/sabr') || path.includes('initplayback') || url.searchParams.get('ump') === '1';
  if (sabr) return { site: 'youtube', label: 'YouTube', tracks: [], blockedReason: YOUTUBE_SABR_BLOCK };
  if (!path.includes('videoplayback')) return null;
  if (url.searchParams.has('sq')) return null;

  const mime = decodeURIComponent(url.searchParams.get('mime') ?? '');
  const itag = url.searchParams.get('itag') ?? '';
  let role: TrackRole = 'unknown';
  if (mime.startsWith('audio/')) role = 'audio';
  else if (mime.startsWith('video/')) role = 'video';
  else if (YOUTUBE_AUDIO_ITAGS.has(itag)) role = 'audio';
  else if (itag) role = 'video';
  else return null;

  for (const key of YOUTUBE_DROP_PARAMS) url.searchParams.delete(key);
  const bandwidth = numberParam(url, 'clen');
  return {
    site: 'youtube',
    label: `YouTube · ${role === 'audio' ? '音频' : '视频'}`,
    tracks: [{ url: url.href, role, mimeType: mime || undefined, bandwidth }],
  };
}

function classifyBilibili(url: URL): SiteRequestHit | null {
  if (!url.hostname.endsWith('bilivideo.com') && !url.hostname.endsWith('bilivideo.cn')) return null;
  const path = url.pathname.toLowerCase();
  if (!MEDIA_EXT.test(path) && !path.endsWith('.m4s')) return null;
  return {
    site: 'bilibili',
    label: 'B站',
    tracks: [{ url: url.href, role: 'unknown', mimeType: mimeFromPath(path) }],
  };
}

function classifyNetflix(url: URL): SiteRequestHit | null {
  if (!url.hostname.endsWith('nflxvideo.net')) return null;
  return { site: 'netflix', label: 'Netflix', tracks: [], blockedReason: NETFLIX_BLOCK };
}

function classifyIqiyi(url: URL): SiteRequestHit | null {
  const host = url.hostname;
  const onIqiyi = host.endsWith('iqiyi.com') || host.endsWith('iq.com') || host.endsWith('qy.net') || host.endsWith('71edge.com');
  if (!onIqiyi) return null;
  const path = url.pathname.toLowerCase();
  if (MEDIA_EXT.test(path)) {
    return {
      site: 'iqiyi',
      label: '爱奇艺',
      tracks: [{ url: url.href, role: 'unknown', mimeType: mimeFromPath(path) }],
    };
  }
  if (path.includes('/videos/') || path.includes('dash') || host.startsWith('cache.') || host.startsWith('data.')) {
    return { site: 'iqiyi', label: '爱奇艺', tracks: [], blockedReason: IQIYI_API_BLOCK };
  }
  return null;
}

function classifyTencent(url: URL): SiteRequestHit | null {
  const host = url.hostname;
  const onTencent =
    host.endsWith('video.qq.com') ||
    host.endsWith('tc.qq.com') ||
    host.includes('smtcdns.com') ||
    host.endsWith('gtimg.com') ||
    host.endsWith('gtimg.cn');
  if (!onTencent) return null;
  const path = url.pathname.toLowerCase();
  if (MEDIA_EXT.test(path)) {
    return {
      site: 'tencent',
      label: '腾讯视频',
      tracks: [{ url: url.href, role: 'unknown', mimeType: mimeFromPath(path) }],
    };
  }
  if (path.includes('getinfo') || path.includes('getvinfo') || path.includes('proxyhttp')) {
    return { site: 'tencent', label: '腾讯视频', tracks: [], blockedReason: TENCENT_API_BLOCK };
  }
  return null;
}

function highest(tracks: DirectTrack[]): DirectTrack | undefined {
  return tracks.reduce<DirectTrack | undefined>((best, track) => {
    if (!best) return track;
    return (track.bandwidth ?? 0) > (best.bandwidth ?? 0) ? track : best;
  }, undefined);
}

function numberParam(url: URL, key: string): number | undefined {
  const value = Number(url.searchParams.get(key));
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

function mimeFromPath(path: string): string | undefined {
  if (path.endsWith('.webm')) return 'video/webm';
  if (path.endsWith('.flv') || path.endsWith('.f4v')) return 'video/x-flv';
  if (path.endsWith('.m4a')) return 'audio/mp4';
  if (MEDIA_EXT.test(path)) return 'video/mp4';
  return undefined;
}
