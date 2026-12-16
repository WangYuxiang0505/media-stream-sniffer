import type { CapturedHeaders } from '../lib/model';
import { toUserMessage } from '../lib/errors';

/** 固定会话规则。任务结束就删掉，避免 Referer 一直挂在后续请求上。 */
const DOWNLOAD_RULE_ID = 87021;

/**
 * 给发往媒体 CDN 的请求补 Referer / Origin / User-Agent。
 * 不按标签页或扩展 ID 过滤：Edge 里 offscreen 的 fetch 不是 tabId -1，
 * 加上这个限制后规则匹配不到，CDN 仍看到 chrome-extension 来源并返回 403。
 * 规则在任务结束时删掉。Cookie 仍交给浏览器按域名附带，不把页面 Cookie 写到别的域。
 */
export async function setDownloadRule(domains: string[], headers: CapturedHeaders): Promise<string | undefined> {
  if (!chrome.declarativeNetRequest?.updateSessionRules) {
    return '当前浏览器不能设置下载请求头，Referer 可能带不上。';
  }
  const requestDomains = expandDomains(domains);
  if (requestDomains.length === 0) return '没有媒体域名，跳过 Referer/Origin。';
  const requestHeaders = playbackHeaders(headers, requestDomains);
  if (requestHeaders.length === 0) {
    await clearDownloadRule();
    return undefined;
  }

  const action: chrome.declarativeNetRequest.RuleAction = {
    type: chrome.declarativeNetRequest.RuleActionType.MODIFY_HEADERS,
    requestHeaders,
  };
  // 不写 tabIds。offscreen 里的 fetch 在 Edge 上不是 -1，写了就匹配不到。
  const condition: chrome.declarativeNetRequest.RuleCondition = {
    requestDomains,
    resourceTypes: [
      chrome.declarativeNetRequest.ResourceType.XMLHTTPREQUEST,
      chrome.declarativeNetRequest.ResourceType.MEDIA,
      chrome.declarativeNetRequest.ResourceType.OTHER,
      chrome.declarativeNetRequest.ResourceType.OBJECT,
    ],
  };
  try {
    await writeRule(action, condition);
    return undefined;
  } catch (error) {
    // User-Agent 在个别版本里不能改。去掉后再试，至少把 Referer 加上。
    const safer = requestHeaders.filter(
      (item) => item.header.toLowerCase() !== 'user-agent' && item.operation !== chrome.declarativeNetRequest.HeaderOperation.REMOVE,
    );
    if (safer.length === 0 || safer.length === requestHeaders.length) {
      return `未能附加 Referer/Origin：${toUserMessage(error)}`;
    }
    try {
      await writeRule({ ...action, requestHeaders: safer }, condition);
      return 'Referer 已加上。当前浏览器不允许改 User-Agent 或删除 Origin。';
    } catch (second) {
      return `未能附加 Referer/Origin：${toUserMessage(second)}`;
    }
  }
}

export async function clearDownloadRule(): Promise<void> {
  if (!chrome.declarativeNetRequest?.updateSessionRules) return;
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [DOWNLOAD_RULE_ID] });
}

function playbackHeaders(
  headers: CapturedHeaders,
  domains: string[],
): chrome.declarativeNetRequest.ModifyHeaderInfo[] {
  const set = chrome.declarativeNetRequest.HeaderOperation.SET;
  const items: chrome.declarativeNetRequest.ModifyHeaderInfo[] = [];
  if (headers.referer) items.push({ header: 'Referer', operation: set, value: headers.referer });
  // upos 看到扩展加上的 Origin 会回 567。播放器拉 m4s 时不带这个头，这里删掉，只留 Referer。
  if (domains.some(isBilibiliCdn)) {
    items.push({ header: 'Origin', operation: chrome.declarativeNetRequest.HeaderOperation.REMOVE });
  } else if (headers.origin) {
    items.push({ header: 'Origin', operation: set, value: headers.origin });
  }
  if (headers.userAgent) items.push({ header: 'User-Agent', operation: set, value: headers.userAgent });
  return items;
}

function isBilibiliCdn(domain: string): boolean {
  return domain === 'bilivideo.com' || domain.endsWith('.bilivideo.com') || domain === 'bilivideo.cn' || domain.endsWith('.bilivideo.cn');
}

/** 跳转后的镜像站也要带上同样的 Referer，否则主地址 302 过去仍会 403。 */
function expandDomains(domains: string[]): string[] {
  const expanded = new Set(domains.map((domain) => domain.trim()).filter(Boolean));
  for (const domain of [...expanded]) {
    for (const suffix of ['bilivideo.com', 'bilivideo.cn', 'googlevideo.com']) {
      if (domain === suffix || domain.endsWith(`.${suffix}`)) expanded.add(suffix);
    }
  }
  return [...expanded];
}

function writeRule(
  action: chrome.declarativeNetRequest.RuleAction,
  condition: chrome.declarativeNetRequest.RuleCondition,
): Promise<void> {
  return chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [DOWNLOAD_RULE_ID],
    addRules: [{ id: DOWNLOAD_RULE_ID, priority: 1, action, condition }],
  });
}
