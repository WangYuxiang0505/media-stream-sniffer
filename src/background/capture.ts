import { emptyHeaders } from '../lib/model';
import type { CapturedStream } from '../lib/model';
import { pickHeaders } from '../lib/headers';
import { classifySiteRequest, siteStreamId } from '../lib/sites';
import { headerValue, kindFromContentType, kindFromUrl, stableId } from '../lib/urls';
import { upsertSiteStream, upsertStream } from './store';

interface Inflight {
  url: string;
  tabId: number;
  /** 发起页面的源。webRequest 类型里没有完整 documentUrl，页面地址再由 tabs.get 补。 */
  initiator?: string;
  headers: ReturnType<typeof pickHeaders>;
}

const inflight = new Map<string, Inflight>();

/**
 * 只注册观察监听。回调不返回 cancel，也不改请求头。
 * 必须在 service worker 启动时同步注册，浏览器才会在事件到达时唤醒它。
 */
export function registerCapture(): void {
  const filter: chrome.webRequest.RequestFilter = { urls: ['<all_urls>'] };

  chrome.webRequest.onSendHeaders.addListener(
    (details) => {
      safe(() => remember(details));
    },
    filter,
    ['requestHeaders', 'extraHeaders'],
  );

  chrome.webRequest.onResponseStarted.addListener(
    (details) => {
      safe(() => {
        const contentType = headerValue(details.responseHeaders, 'content-type');
        const kind = kindFromUrl(details.url) ?? kindFromContentType(contentType);
        const seen = inflight.get(details.requestId);
        if (kind === 'hls' || kind === 'dash') {
          void persist(details.requestId, details.url, details.tabId, seen?.initiator, kind);
          return;
        }
        if (!rememberSite(details.url, details.tabId, seen?.initiator, seen?.headers)) {
          inflight.delete(details.requestId);
        }
      });
    },
    filter,
    ['responseHeaders'],
  );

  chrome.webRequest.onCompleted.addListener((details) => {
    inflight.delete(details.requestId);
  }, filter);
  chrome.webRequest.onErrorOccurred.addListener((details) => {
    inflight.delete(details.requestId);
  }, filter);
}

function remember(details: chrome.webRequest.OnSendHeadersDetails): void {
  if (isOwnRequest(details.initiator)) return;
  if (!shouldInspect(details.url, details.type)) return;
  inflight.set(details.requestId, {
    url: details.url,
    tabId: details.tabId,
    initiator: details.initiator,
    headers: pickHeaders(details.requestHeaders),
  });
  trimInflight();
  // 路径已经能确定是播放列表或站点媒体时先记下来。只等 Content-Type 的话，播放器取消请求后地址会丢。
  const kind = kindFromUrl(details.url);
  if (kind === 'hls' || kind === 'dash') {
    void persist(details.requestId, details.url, details.tabId, details.initiator, kind);
    return;
  }
  rememberSite(details.url, details.tabId, details.initiator, details.requestHeaders && pickHeaders(details.requestHeaders));
}

async function persist(
  requestId: string,
  url: string,
  tabId: number,
  initiator: string | undefined,
  kind: 'hls' | 'dash',
): Promise<void> {
  if (url.length > 20_000) return;
  const seen = inflight.get(requestId);
  const page = await pageOf(tabId, initiator ?? seen?.initiator);
  const headers = seen?.headers ?? emptyHeaders();
  const stream: CapturedStream = {
    id: stableId(url),
    kind,
    url,
    pageUrl: page.url,
    pageTitle: page.title,
    tabId,
    headers,
    headersIncomplete: !seen,
    emeDetected: false,
    capturedAt: Date.now(),
  };
  await upsertStream(stream);
}

function rememberSite(
  url: string,
  tabId: number,
  initiator: string | undefined,
  headers: ReturnType<typeof pickHeaders> | undefined,
): boolean {
  const hit = classifySiteRequest(url);
  if (!hit) return false;
  void (async () => {
    const page = await pageOf(tabId, initiator);
    await upsertSiteStream({
      id: siteStreamId(hit.site, tabId, url),
      kind: 'direct',
      site: hit.site,
      label: hit.label,
      url: hit.tracks[0]?.url ?? url,
      pageUrl: page.url,
      pageTitle: page.title,
      tabId,
      headers: headers ?? emptyHeaders(),
      headersIncomplete: !headers,
      emeDetected: false,
      tracks: hit.tracks,
      trackSource: 'network',
      blockedReason: hit.blockedReason,
      capturedAt: Date.now(),
    });
  })();
  return true;
}

function shouldInspect(url: string, type: string): boolean {
  if (kindFromUrl(url) || classifySiteRequest(url)) return true;
  return type === 'xmlhttprequest' || type === 'media' || type === 'other' || type === 'object' || type === 'main_frame' || type === 'sub_frame';
}

function isOwnRequest(initiator: string | undefined): boolean {
  return initiator === `chrome-extension://${chrome.runtime.id}`;
}

async function pageOf(tabId: number, initiator?: string): Promise<{ title: string; url: string }> {
  if (tabId >= 0) {
    try {
      const tab = await chrome.tabs.get(tabId);
      return { title: tab.title ?? '', url: tab.url || initiator || '' };
    } catch {
      // 标签页可能已经关掉。退回到请求发起源，至少能看出是哪个站点。
    }
  }
  return { title: '', url: initiator ?? '' };
}

function trimInflight(): void {
  while (inflight.size > 1000) {
    const oldest = inflight.keys().next().value;
    if (!oldest) return;
    inflight.delete(oldest);
  }
}

function safe(task: () => void): void {
  try {
    task();
  } catch (error) {
    console.error('[stream-sniffer] 观察请求失败', error);
  }
}
