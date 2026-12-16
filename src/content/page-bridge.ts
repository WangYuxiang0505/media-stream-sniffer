import { readBilibiliPlayinfo, readYoutubePlayerResponse } from '../lib/page-media';
import type { PageMediaSnapshot } from '../lib/page-media';

/**
 * 跑在页面主世界，只能读播放器已经放进 window 的数据。
 * 不改 fetch、不改请求头，也不计算各站的签名。
 */
let lastKey = '';

function publish(snapshot: PageMediaSnapshot): void {
  const key = JSON.stringify(snapshot);
  if (key === lastKey) return;
  lastKey = key;
  document.dispatchEvent(new CustomEvent('stream-sniffer-site', { detail: snapshot }));
}

function scan(): void {
  const host = location.hostname;
  if (host.endsWith('bilibili.com') || host.endsWith('b23.tv')) {
    const payload = (window as Window & { __playinfo__?: unknown }).__playinfo__;
    const snapshot = readBilibiliPlayinfo(payload);
    if (snapshot) publish(snapshot);
    return;
  }
  if (host.endsWith('youtube.com') || host.endsWith('youtube-nocookie.com')) {
    const player = document.getElementById('movie_player') as (HTMLElement & { getPlayerResponse?: () => unknown }) | null;
    const fromPlayer = player?.getPlayerResponse?.();
    const initial = (window as Window & { ytInitialPlayerResponse?: unknown }).ytInitialPlayerResponse;
    const snapshot = readYoutubePlayerResponse(fromPlayer) ?? readYoutubePlayerResponse(initial);
    if (snapshot) publish(snapshot);
  }
}

const originalPushState = history.pushState.bind(history);
history.pushState = (...args: Parameters<History['pushState']>) => {
  const result = originalPushState(...args);
  window.setTimeout(scan, 800);
  return result;
};
window.addEventListener('popstate', () => window.setTimeout(scan, 800));
window.setInterval(scan, 2000);
scan();
