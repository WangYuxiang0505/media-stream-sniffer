import { classifySiteRequest } from '../lib/sites';
import { kindFromUrl } from '../lib/urls';
import type { VideoSnapshot } from '../lib/model';

const watched = new WeakSet<HTMLMediaElement>();
const encrypted = new WeakSet<HTMLMediaElement>();
let scheduled = 0;
let lastSignature = '';

/**
 * 内容脚本只读页面上的 video/audio，把地址和 EME 状态交回 background。
 * 它不下载、不改播放器。
 */
function install(): void {
  scan();
  const observer = new MutationObserver(() => schedule());
  observer.observe(document.documentElement, { childList: true, subtree: true });
  window.addEventListener('pageshow', () => schedule());
}

function schedule(): void {
  window.clearTimeout(scheduled);
  scheduled = window.setTimeout(scan, 700);
}

function scan(): void {
  const elements = [...document.querySelectorAll('video, audio')].filter(
    (node): node is HTMLMediaElement => node instanceof HTMLMediaElement,
  );
  for (const element of elements) watch(element);
  const videos = elements.map(snapshot);
  const resourceUrls = performance
    .getEntriesByType('resource')
    .map((entry) => entry.name)
    .filter((url) => kindFromUrl(url) !== null || classifySiteRequest(url) !== null)
    .slice(-40);
  const signature = JSON.stringify({
    title: document.title,
    href: location.href,
    videos: videos.map((video) => [video.currentSrc, video.eme, video.videoWidth, video.videoHeight]),
    resourceUrls,
  });
  if (signature === lastSignature) return;
  lastSignature = signature;
  void chrome.runtime.sendMessage({
    type: 'VIDEO_INFO',
    pageUrl: location.href,
    pageTitle: document.title,
    videos,
    resourceUrls,
  }).catch(() => undefined);
}

function watch(element: HTMLMediaElement): void {
  if (watched.has(element)) return;
  watched.add(element);
  element.addEventListener('encrypted', () => {
    encrypted.add(element);
    schedule();
  });
  element.addEventListener('loadedmetadata', () => schedule());
}

function snapshot(element: HTMLMediaElement): VideoSnapshot {
  const legacy = element as HTMLMediaElement & { webkitKeys?: unknown };
  const video = element instanceof HTMLVideoElement ? element : null;
  return {
    currentSrc: element.currentSrc || (typeof element.src === 'string' ? element.src : ''),
    duration: Number.isFinite(element.duration) ? element.duration : 0,
    videoWidth: video?.videoWidth ?? 0,
    videoHeight: video?.videoHeight ?? 0,
    paused: element.paused,
    eme: encrypted.has(element) || Boolean(element.mediaKeys || legacy.webkitKeys),
  };
}

document.addEventListener('stream-sniffer-site', (event) => {
  const detail = (event as CustomEvent<{ site?: string; label?: string; tracks?: unknown }>).detail;
  if (!detail || !Array.isArray(detail.tracks) || detail.tracks.length === 0) return;
  if (detail.site !== 'bilibili' && detail.site !== 'youtube' && detail.site !== 'iqiyi' && detail.site !== 'tencent' && detail.site !== 'netflix') {
    return;
  }
  void chrome.runtime.sendMessage({
    type: 'SITE_MEDIA',
    site: detail.site,
    label: typeof detail.label === 'string' ? detail.label : detail.site,
    tracks: detail.tracks,
    emeDetected: pageUsesEme(),
    pageUrl: location.href,
    pageTitle: document.title,
  }).catch(() => undefined);
});

function pageUsesEme(): boolean {
  return [...document.querySelectorAll('video, audio')].some((node) => {
    if (!(node instanceof HTMLMediaElement)) return false;
    const legacy = node as HTMLMediaElement & { webkitKeys?: unknown };
    return encrypted.has(node) || Boolean(node.mediaKeys || legacy.webkitKeys);
  });
}

install();
