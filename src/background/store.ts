import { MAX_STREAMS, emptyJob } from '../lib/model';
import type { CapturedStream, DirectTrack, JobState } from '../lib/model';
import { hasReplayableHeaders, headersEqual } from '../lib/headers';
import { preferTracks } from '../lib/sites';
import { pageKey } from '../lib/urls';
import { DASH_TIP } from '../lib/texts';

const STREAMS_KEY = 'capturedStreams';
const JOB_KEY = 'currentJob';

let writeChain: Promise<unknown> = Promise.resolve();

/**
 * webRequest 会并发进来。storage 没有事务，必须串行读写，否则后写入的旧列表会盖掉新地址。
 */
function serialized<T>(task: () => Promise<T>): Promise<T> {
  const run = writeChain.then(task, task);
  writeChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export function getStreams(): Promise<CapturedStream[]> {
  return serialized(async () => readStreams());
}

export function getJob(): Promise<JobState> {
  return serialized(async () => readJob());
}

export function setJob(job: JobState): Promise<void> {
  return serialized(async () => {
    await chrome.storage.local.set({ [JOB_KEY]: job });
  });
}

export function clearStreams(): Promise<void> {
  return serialized(async () => {
    await writeStreams([]);
  });
}

/**
 * 标签页打开了另一部片子或另一个文档时，丢掉这一页之前捕获的地址。
 * 同一部片子只是多了进度、来源参数时保留。
 */
export function forgetOtherPages(tabId: number, url: string): Promise<void> {
  return serialized(async () => {
    if (tabId < 0) return;
    const nextKey = pageKey(url);
    const streams = await readStreams();
    const kept = streams.filter((stream) => stream.tabId !== tabId || (stream.pageUrl && pageKey(stream.pageUrl) === nextKey));
    if (kept.length === streams.length) return;
    await writeStreams(kept);
  });
}

/** 标签页关掉后，它上面的地址不再显示。 */
export function forgetTab(tabId: number): Promise<void> {
  return serialized(async () => {
    const streams = await readStreams();
    const kept = streams.filter((stream) => stream.tabId !== tabId);
    if (kept.length === streams.length) return;
    await writeStreams(kept);
  });
}

export function removeStream(streamId: string): Promise<void> {
  return serialized(async () => {
    const streams = await readStreams();
    await writeStreams(streams.filter((stream) => stream.id !== streamId));
  });
}

/**
 * 按 URL 合并。已有请求头时，不用内容脚本的空头覆盖。
 * 播放器短时间重复请求同一条列表时跳过写入。
 */
export function upsertStream(incoming: CapturedStream): Promise<void> {
  return serialized(async () => {
    const streams = await readStreams();
    const index = streams.findIndex((stream) => stream.url === incoming.url);
    if (index === -1) {
      if (incoming.kind === 'dash') console.info(`[stream-sniffer] ${DASH_TIP} ${incoming.url}`);
      streams.unshift(incoming);
      await writeStreams(streams.slice(0, MAX_STREAMS));
      return;
    }

    const current = streams[index];
    const incomingUseful = hasReplayableHeaders(incoming.headers);
    const headerUpgrade =
      incomingUseful && (current.headersIncomplete || !headersEqual(current.headers, incoming.headers));
    const next: CapturedStream = {
      ...current,
      pageUrl: incoming.pageUrl || current.pageUrl,
      pageTitle: incoming.pageTitle || current.pageTitle,
      tabId: incoming.tabId >= 0 ? incoming.tabId : current.tabId,
      emeDetected: current.emeDetected || incoming.emeDetected,
      videoInfo: incoming.videoInfo ?? current.videoInfo,
      headers: headerUpgrade ? incoming.headers : current.headers,
      headersIncomplete: headerUpgrade ? false : current.headersIncomplete,
      capturedAt: headerUpgrade ? incoming.capturedAt : current.capturedAt,
    };
    const unchanged =
      !headerUpgrade &&
      next.emeDetected === current.emeDetected &&
      next.pageTitle === current.pageTitle &&
      next.pageUrl === current.pageUrl &&
      next.tabId === current.tabId &&
      sameVideo(next.videoInfo, current.videoInfo);
    if (unchanged) return;
    streams[index] = next;
    await writeStreams(streams);
  });
}

/**
 * 同一标签页、同一站点合并成一条。
 * 页面播放器给出的音视频优先；之后的网络请求只补请求头，避免用单个分片覆盖整段地址。
 * 只有接口、没有成片的说明卡，在真正的媒体地址出现后删掉。
 */
export function upsertSiteStream(incoming: CapturedStream): Promise<void> {
  return serialized(async () => {
    const streams = await readStreams();
    const useful = hasPlayableMedia(incoming);
    if (!useful && streams.some((stream) => sameSiteTab(stream, incoming) && hasPlayableMedia(stream))) return;

    let index = streams.findIndex((stream) => sameSiteTab(stream, incoming));
    if (index === -1) index = streams.findIndex((stream) => stream.id === incoming.id);

    if (useful) {
      for (let cursor = streams.length - 1; cursor >= 0; cursor -= 1) {
        const stream = streams[cursor];
        if (sameSiteTab(stream, incoming) && !hasPlayableMedia(stream)) streams.splice(cursor, 1);
      }
      index = streams.findIndex((stream) => sameSiteTab(stream, incoming));
    }

    if (index === -1) {
      console.info(`[stream-sniffer] 识别到 ${incoming.label ?? incoming.site}`);
      streams.unshift(incoming);
      await writeStreams(streams.slice(0, MAX_STREAMS));
      return;
    }

    const current = streams[index];
    const incomingUseful = hasReplayableHeaders(incoming.headers);
    const headerUpgrade = incomingUseful && (current.headersIncomplete || !headersEqual(current.headers, incoming.headers));
    const pageWins = incoming.trackSource === 'page' && (incoming.tracks?.length ?? 0) > 0;
    // 播放器实际请求到的地址带新签名。路径相同就换上它，避免继续用页面里已经 403 的镜像。
    const tracks = pageWins
      ? refreshSameFile(incoming.tracks, current.trackSource === 'network' ? current.tracks : undefined)
      : current.trackSource === 'page'
        ? refreshSameFile(current.tracks, incoming.tracks)
        : mergeTracks(current.tracks, incoming.tracks, false);
    const next: CapturedStream = {
      ...current,
      url: tracks?.[0]?.url || incoming.url || current.url,
      pageUrl: incoming.pageUrl || current.pageUrl,
      pageTitle: incoming.pageTitle || current.pageTitle,
      label: pageWins ? incoming.label ?? current.label : current.label ?? incoming.label,
      tracks,
      trackSource: pageWins ? 'page' : current.trackSource ?? incoming.trackSource,
      blockedReason: tracks && tracks.length > 0 ? undefined : current.blockedReason ?? incoming.blockedReason,
      emeDetected: current.emeDetected || incoming.emeDetected,
      headers: headerUpgrade ? incoming.headers : current.headers,
      headersIncomplete: headerUpgrade ? false : current.headersIncomplete,
      capturedAt: Date.now(),
    };
    const sameTracks = JSON.stringify(current.tracks ?? []) === JSON.stringify(next.tracks ?? []);
    if (sameTracks && !headerUpgrade && next.label === current.label && next.blockedReason === current.blockedReason && next.emeDetected === current.emeDetected) {
      return;
    }
    streams[index] = next;
    await writeStreams(streams);
  });
}

/** 给同一标签页补视频信息和 EME 标记。blob 地址对不上 m3u8 时，EME 仍然要拦住这个标签下的合成。 */
export function applyPageObservation(input: {
  tabId: number;
  pageUrl: string;
  pageTitle: string;
  eme: boolean;
  video?: CapturedStream['videoInfo'];
  matchedUrl?: string;
}): Promise<void> {
  return serialized(async () => {
    const streams = await readStreams();
    let changed = false;
    for (const stream of streams) {
      if (stream.tabId !== input.tabId && stream.pageUrl !== input.pageUrl) continue;
      if (input.pageTitle && stream.pageTitle !== input.pageTitle) {
        stream.pageTitle = input.pageTitle;
        changed = true;
      }
      if (input.eme && !stream.emeDetected) {
        stream.emeDetected = true;
        changed = true;
      }
      if (input.video && input.matchedUrl && stream.url === input.matchedUrl && !sameVideo(stream.videoInfo, input.video)) {
        stream.videoInfo = input.video;
        changed = true;
      }
    }
    if (input.video && !input.matchedUrl) {
      const related = streams.filter((stream) => stream.tabId === input.tabId || stream.pageUrl === input.pageUrl);
      if (related.length === 1 && !sameVideo(related[0].videoInfo, input.video)) {
        related[0].videoInfo = input.video;
        changed = true;
      }
    }
    if (changed) await writeStreams(streams);
  });
}

function sameVideo(a: CapturedStream['videoInfo'], b: CapturedStream['videoInfo']): boolean {
  if (!a || !b) return !a && !b;
  return (
    a.currentSrc === b.currentSrc &&
    a.videoWidth === b.videoWidth &&
    a.videoHeight === b.videoHeight &&
    a.eme === b.eme &&
    Math.abs(a.duration - b.duration) < 0.5
  );
}

function sameSiteTab(stream: CapturedStream, incoming: CapturedStream): boolean {
  return Boolean(stream.site && stream.site === incoming.site && stream.tabId >= 0 && stream.tabId === incoming.tabId);
}

function hasPlayableMedia(stream: CapturedStream): boolean {
  return stream.kind === 'hls' || (stream.tracks?.length ?? 0) > 0;
}

function refreshSameFile(pageTracks: DirectTrack[] | undefined, networkTracks: DirectTrack[] | undefined): DirectTrack[] | undefined {
  if (!pageTracks || pageTracks.length === 0) return pageTracks;
  return pageTracks.map((track) => {
    const path = pathnameOf(track.url);
    const fresh = (networkTracks ?? []).find((item) => pathnameOf(item.url) === path);
    if (!fresh || fresh.url === track.url) return track;
    return { ...track, url: fresh.url };
  });
}

function pathnameOf(raw: string): string {
  try {
    return new URL(raw).pathname;
  } catch {
    return raw;
  }
}

function mergeTracks(current: DirectTrack[] | undefined, incoming: DirectTrack[] | undefined, replace: boolean): DirectTrack[] | undefined {
  if (replace && incoming && incoming.length > 0) return incoming;
  const combined = [...(current ?? [])];
  for (const track of incoming ?? []) {
    if (combined.some((item) => item.url === track.url)) continue;
    combined.push(track);
  }
  const known = preferTracks(combined.filter((track) => track.role !== 'unknown'));
  if (known.length > 0) return known;
  const unknown = combined.filter((track) => track.role === 'unknown').slice(0, 2);
  return unknown.length > 0 ? unknown : current;
}

async function writeStreams(streams: CapturedStream[]): Promise<void> {
  await chrome.storage.local.set({ [STREAMS_KEY]: streams });
  await paintBadge(streams.length);
}

/** 扩展刚启动时，用已经记下的条数把工具栏数字补上。 */
export async function refreshBadge(): Promise<void> {
  const streams = await readStreams();
  await paintBadge(streams.length);
}

async function paintBadge(count: number): Promise<void> {
  const text = count > 0 ? String(Math.min(count, 99)) : '';
  await chrome.action.setBadgeText({ text });
  if (text) await chrome.action.setBadgeBackgroundColor({ color: '#0f6e56' });
}

async function readStreams(): Promise<CapturedStream[]> {
  const stored = await chrome.storage.local.get(STREAMS_KEY);
  const value = stored[STREAMS_KEY];
  return Array.isArray(value) ? (value as CapturedStream[]) : [];
}

async function readJob(): Promise<JobState> {
  const stored = await chrome.storage.local.get(JOB_KEY);
  const value = stored[JOB_KEY] as JobState | undefined;
  if (!value || typeof value.phase !== 'string' || typeof value.id !== 'string') return emptyJob();
  return { ...emptyJob(), ...value, warnings: value.warnings ?? [] };
}
