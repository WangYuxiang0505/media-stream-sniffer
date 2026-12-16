import type { CapturedHeaders, SiteId } from './model';

const HEADER_VALUE_LIMIT = 16_384;

/** 这些头由浏览器自己管，重放它们只会让请求非法或暴露传输细节。 */
const SKIP_EXTRA =
  /^(accept|accept-encoding|accept-language|cache-control|connection|content-length|content-type|host|pragma|sec-|upgrade-insecure|te$|trailer|transfer-encoding|priority|range|cookie|referer|origin|user-agent|authorization)$/i;

export interface RequestHeader {
  name: string;
  value?: string;
}

/**
 * 从 webRequest 的请求头里挑出拉流可能用到的部分。
 * 观察阶段只保存，不改当前这次页面请求。
 */
export function pickHeaders(headers: RequestHeader[] | undefined): CapturedHeaders {
  const picked: CapturedHeaders = { extra: {} };
  for (const header of headers ?? []) {
    const value = header.value ?? '';
    if (!value || value.length > HEADER_VALUE_LIMIT) continue;
    const name = header.name.toLowerCase();
    if (name === 'referer') picked.referer = value;
    else if (name === 'origin') picked.origin = value;
    else if (name === 'cookie') picked.cookie = value;
    else if (name === 'authorization') picked.authorization = value;
    else if (name === 'user-agent') picked.userAgent = value;
    else if (!SKIP_EXTRA.test(name) && (name.startsWith('x-') || name.includes('auth') || name.includes('token'))) {
      picked.extra[header.name] = value;
    }
  }
  return picked;
}

export function hasReplayableHeaders(headers: CapturedHeaders): boolean {
  return Boolean(
    headers.referer ||
      headers.origin ||
      headers.cookie ||
      headers.authorization ||
      headers.userAgent ||
      Object.keys(headers.extra).length > 0,
  );
}

/** 弹窗只展示名称，避免把 Cookie / Authorization 原文画出来。 */
export function headerLabels(headers: CapturedHeaders): string[] {
  const labels: string[] = [];
  if (headers.referer) labels.push('Referer');
  if (headers.origin) labels.push('Origin');
  if (headers.cookie) labels.push('Cookie');
  if (headers.authorization) labels.push('Authorization');
  labels.push(...Object.keys(headers.extra));
  return labels;
}

/**
 * 页面没抓到 Referer 时，用当前页面地址，再用站点首页。
 * 扩展里的 fetch 默认会带上 chrome-extension 的 Referer / Origin，B 站 CDN 会直接 403。
 */
const SITE_HOME: Partial<Record<SiteId, string>> = {
  bilibili: 'https://www.bilibili.com/',
  youtube: 'https://www.youtube.com/',
  iqiyi: 'https://www.iqiyi.com/',
  tencent: 'https://v.qq.com/',
  netflix: 'https://www.netflix.com/',
};

export function withSiteFallback(headers: CapturedHeaders, site: SiteId | undefined, pageUrl: string): CapturedHeaders {
  const fromPage = pageReferer(pageUrl);
  const home = (site && SITE_HOME[site]) || '';
  const referer = firstHttp(headers.referer, fromPage.href, home);
  const origin = firstHttp(headers.origin, fromPage.origin, originOf(home));
  return {
    ...headers,
    referer,
    origin,
    extra: { ...headers.extra },
  };
}

/**
 * fetch 允许手工设置的头。
 * Cookie、Referer、Origin、User-Agent 是浏览器禁止头：Cookie 靠 credentials 按域名附带，
 * Referer、Origin、User-Agent 由后台的会话规则加在发往媒体域名的请求上。
 */
export function fetchableHeaders(headers: CapturedHeaders, range?: string): Record<string, string> {
  const out: Record<string, string> = { Accept: '*/*' };
  if (headers.authorization) out.Authorization = headers.authorization;
  for (const [name, value] of Object.entries(headers.extra)) out[name] = value;
  if (range) out.Range = range;
  return out;
}

export function headersEqual(a: CapturedHeaders, b: CapturedHeaders): boolean {
  return JSON.stringify(normalize(a)) === JSON.stringify(normalize(b));
}

function pageReferer(pageUrl: string): { href: string; origin: string } {
  try {
    const url = new URL(pageUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return { href: '', origin: '' };
    return { href: url.href, origin: url.origin };
  } catch {
    return { href: '', origin: '' };
  }
}

function originOf(raw: string): string {
  return pageReferer(raw).origin;
}

function firstHttp(...values: Array<string | undefined>): string | undefined {
  return values.find((value) => value?.startsWith('http://') || value?.startsWith('https://'));
}

function normalize(headers: CapturedHeaders): CapturedHeaders {
  const extra: Record<string, string> = {};
  for (const key of Object.keys(headers.extra).sort()) extra[key] = headers.extra[key];
  return {
    referer: headers.referer,
    origin: headers.origin,
    cookie: headers.cookie,
    authorization: headers.authorization,
    userAgent: headers.userAgent,
    extra,
  };
}
