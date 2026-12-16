import { isActivePhase } from '../lib/model';
import type { CapturedStream, JobState } from '../lib/model';
import { emptyHeaders } from '../lib/model';
import { toUserMessage } from '../lib/errors';
import { DASH_TIP, EME_TIP } from '../lib/texts';
import { classifySiteRequest, siteStreamId } from '../lib/sites';
import { kindFromUrl, stableId } from '../lib/urls';
import type { CommandResult, ExtensionState, RuntimeMessage } from '../shared/protocol';
import { registerCapture } from './capture';
import { clearDownloadRule, setDownloadRule } from './download-rule';
import { applyPageObservation, clearStreams, forgetOtherPages, forgetTab, getJob, getStreams, refreshBadge, removeStream, setJob, upsertSiteStream, upsertStream } from './store';

// 监听必须在 worker 启动时同步挂上，否则浏览器不会为了 webRequest 唤醒它。
registerCapture();
void clearDownloadRule().catch((error) => {
  console.error('[stream-sniffer] 清理下载请求头失败', error);
});
void refreshBadge().catch((error) => {
  console.error('[stream-sniffer] 刷新工具栏数字失败', error);
});

/**
 * Windows 上直接把中文名传给 downloads.download，文件名会被按系统代码页写坏。
 * 这里先记下文档标题，等浏览器询问最终文件名时再交回去。
 */
const pendingDownloadNames = new Map<string, string>();
chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  let filename = pendingDownloadNames.get(item.url) ?? pendingDownloadNames.get(item.finalUrl);
  // blob 地址在询问文件名时可能和传入的不一致。同一时刻只有一个保存任务时，仍用记下的标题。
  if (!filename && item.byExtensionId === chrome.runtime.id && pendingDownloadNames.size === 1) {
    filename = [...pendingDownloadNames.values()][0];
  }
  if (!filename) return;
  pendingDownloadNames.clear();
  suggest({ filename, conflictAction: 'uniquify' });
});
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!changeInfo.url) return;
  void forgetOtherPages(tabId, changeInfo.url);
});
chrome.tabs.onRemoved.addListener((tabId) => {
  void forgetTab(tabId);
});

let openingOffscreen: Promise<void> | null = null;

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!isRuntimeMessage(message)) return;
  const pending = handleMessage(message, sender);
  if (!pending) return;
  void pending.then(sendResponse, (error: unknown) => {
    sendResponse({ ok: false, error: toUserMessage(error) });
  });
  return true;
});

/**
 * 返回 Promise 的消息才会占用响应通道。
 * offscreen 自己处理的命令这里不回应，避免和 offscreen 抢 sendResponse。
 */
function handleMessage(
  message: RuntimeMessage,
  sender: chrome.runtime.MessageSender,
): Promise<CommandResult> | undefined {
  switch (message.type) {
    case 'GET_STATE':
      return readState();
    case 'VIDEO_INFO':
      return rememberPage(message, sender);
    case 'SITE_MEDIA':
      return rememberSiteMedia(message, sender);
    case 'CLEAR_STREAMS':
      return clearStreams().then(() => ({ ok: true }));
    case 'REMOVE_STREAM':
      return removeStream(message.streamId).then(() => ({ ok: true }));
    case 'START_MUX':
      return startMux(message.streamId);
    case 'CANCEL_JOB':
      return cancelJob();
    case 'START_RECORD':
      return startRecord(message.captureStreamId, message.pageTitle);
    case 'STOP_RECORD':
      return stopRecord();
    case 'SAVE_FILE':
      return saveDownload(message.url, message.filename, message.saveAs);
    case 'SET_DOWNLOAD_RULE':
      return setDownloadRule(message.domains, message.headers).then((warning) => ({ ok: true, warning }));
    case 'CLEAR_DOWNLOAD_RULE':
      return clearDownloadRule().then(() => ({ ok: true }));
    case 'JOB_EVENT':
      void acceptJob(message.job);
      return undefined;
    default:
      return undefined;
  }
}

/**
 * chrome.downloads 只在 service worker 里可用。offscreen 页面上这个对象是 undefined。
 * blob 地址由 offscreen 创建，下载开始前不能 revoke。
 */
function saveDownload(url: string, filename: string, saveAs: boolean): Promise<CommandResult> {
  return new Promise((resolve) => {
    if (!chrome.downloads?.download) {
      resolve({ ok: false, error: '当前浏览器没有开放下载接口' });
      return;
    }
    const extension = filename.includes('.') ? filename.slice(filename.lastIndexOf('.')) : '';
    pendingDownloadNames.set(url, filename);
    // 先给一个纯英文占位名。真正的文档标题在 onDeterminingFilename 里写入，避免中文被写乱。
    chrome.downloads.download({ url, filename: `stream${extension}`, saveAs, conflictAction: 'uniquify' }, (id) => {
      const message = chrome.runtime.lastError?.message;
      if (message || typeof id !== 'number') {
        pendingDownloadNames.delete(url);
        resolve({ ok: false, error: message || '浏览器没有开始下载' });
      } else {
        resolve({ ok: true });
      }
    });
  });
}

async function readState(): Promise<CommandResult> {
  const state: ExtensionState = { streams: await getStreams(), job: await getJob() };
  return { ok: true, state };
}

async function rememberPage(
  message: Extract<RuntimeMessage, { type: 'VIDEO_INFO' }>,
  sender: chrome.runtime.MessageSender,
): Promise<CommandResult> {
  const tabId = sender.tab?.id ?? -1;
  // 子框架的地址不是用户正在看的页面。换页时要按标签页地址清掉旧记录，所以页面身份用顶层地址。
  const pageUrl = sender.frameId ? sender.tab?.url || message.pageUrl : message.pageUrl;
  const pageTitle = sender.frameId ? sender.tab?.title || message.pageTitle : message.pageTitle;
  const eme = message.videos.some((video) => video.eme);
  const matched = message.videos.find((video) => kindFromUrl(video.currentSrc));
  const largest = [...message.videos].sort(
    (a, b) => b.videoWidth * b.videoHeight - a.videoWidth * a.videoHeight,
  )[0];
  await applyPageObservation({
    tabId,
    pageUrl,
    pageTitle,
    eme,
    video: matched ?? largest,
    matchedUrl: matched?.currentSrc,
  });

  // performance 里的地址可能早于内容脚本。没有请求头也先占位，webRequest 随后会把头补上。
  for (const url of message.resourceUrls) {
    const kind = kindFromUrl(url);
    if (kind === 'hls' || kind === 'dash') {
      await upsertStream({
        id: stableId(url),
        kind,
        url,
        pageUrl,
        pageTitle,
        tabId,
        headers: emptyHeaders(),
        headersIncomplete: true,
        emeDetected: eme,
        capturedAt: Date.now(),
      });
      continue;
    }
    const hit = classifySiteRequest(url);
    if (!hit) continue;
    await upsertSiteStream({
      id: siteStreamId(hit.site, tabId, url),
      kind: 'direct',
      site: hit.site,
      label: hit.label,
      url: hit.tracks[0]?.url ?? url,
      pageUrl,
      pageTitle,
      tabId,
      headers: emptyHeaders(),
      headersIncomplete: true,
      emeDetected: eme,
      tracks: hit.tracks,
      trackSource: 'network',
      blockedReason: hit.blockedReason,
      capturedAt: Date.now(),
    });
  }
  return { ok: true };
}

async function rememberSiteMedia(
  message: Extract<RuntimeMessage, { type: 'SITE_MEDIA' }>,
  sender: chrome.runtime.MessageSender,
): Promise<CommandResult> {
  const tabId = sender.tab?.id ?? -1;
  if (message.tracks.length === 0) return { ok: true };
  await upsertSiteStream({
    id: siteStreamId(message.site, tabId, message.tracks[0].url),
    kind: 'direct',
    site: message.site,
    label: message.label,
    url: message.tracks[0].url,
    pageUrl: message.pageUrl || sender.tab?.url || '',
    pageTitle: message.pageTitle || sender.tab?.title || message.label,
    tabId,
    headers: emptyHeaders(),
    headersIncomplete: true,
    emeDetected: message.emeDetected,
    tracks: message.tracks,
    trackSource: 'page',
    capturedAt: Date.now(),
  });
  return { ok: true };
}

async function startMux(streamId: string): Promise<CommandResult> {
  const stream = (await getStreams()).find((item) => item.id === streamId);
  if (!stream) return { ok: false, error: '这条记录已经不在列表里' };
  const current = await getJob();
  if (isActivePhase(current.phase)) return { ok: false, error: '已有任务在进行，请先取消或等待结束' };

  if (stream.emeDetected || stream.blockedReason) {
    const message = stream.blockedReason || EME_TIP;
    console.info(`[stream-sniffer] ${message}`);
    await setJob(errorJob(newJobId(), stream.id, message));
    return { ok: false, error: message };
  }
  if (stream.kind === 'dash') {
    console.info(`[stream-sniffer] ${DASH_TIP}`, stream.url);
    await setJob(errorJob(newJobId(), stream.id, DASH_TIP));
    return { ok: false, error: DASH_TIP };
  }

  const jobId = newJobId();
  const titled = await withDocumentTitle(stream);
  await setJob({
    id: jobId,
    streamId: stream.id,
    phase: 'fetching-playlist',
    message: '正在准备合成…',
    warnings: stream.headersIncomplete ? ['这条地址没有捕获到原始请求头，下载时可能返回 403。'] : [],
    updatedAt: Date.now(),
  });
  try {
    await ensureOffscreen();
    const ack = (await chrome.runtime.sendMessage({
      type: 'OFFSCREEN_PARSE_AND_MUX',
      jobId,
      stream: titled,
    })) as CommandResult | undefined;
    if (ack && ack.ok === false) throw new Error(ack.error || '合成任务没有启动');
    return { ok: true };
  } catch (error) {
    const message = toUserMessage(error);
    await setJob(errorJob(jobId, stream.id, message));
    return { ok: false, error: message };
  }
}

async function startRecord(captureStreamId: string, pageTitle: string): Promise<CommandResult> {
  const current = await getJob();
  if (isActivePhase(current.phase)) return { ok: false, error: '已有任务在进行，请先取消或等待结束' };
  const jobId = newJobId();
  await setJob({
    id: jobId,
    phase: 'recording',
    message: '正在录制当前标签页。这一路直接用 MediaRecorder，不解析分片。',
    warnings: [],
    updatedAt: Date.now(),
  });
  try {
    await ensureOffscreen();
    const ack = (await chrome.runtime.sendMessage({
      type: 'OFFSCREEN_START_RECORD',
      jobId,
      captureStreamId,
      pageTitle,
    })) as CommandResult | undefined;
    if (!ack?.ok) throw new Error(ack?.error || '录制没有启动');
    return { ok: true };
  } catch (error) {
    const message = toUserMessage(error);
    await setJob(errorJob(jobId, undefined, message));
    return { ok: false, error: message };
  }
}

async function stopRecord(): Promise<CommandResult> {
  try {
    await ensureOffscreen();
    const ack = (await chrome.runtime.sendMessage({ type: 'OFFSCREEN_STOP_RECORD' })) as CommandResult | undefined;
    if (ack && ack.ok === false) return ack;
    return { ok: true };
  } catch (error) {
    return { ok: false, error: toUserMessage(error) };
  }
}

/**
 * 换一个新的 job id 再标记取消。offscreen 随后发出的旧进度会被 acceptJob 丢掉。
 */
async function cancelJob(): Promise<CommandResult> {
  const current = await getJob();
  if (!isActivePhase(current.phase)) return { ok: true };
  await chrome.runtime.sendMessage({ type: 'OFFSCREEN_CANCEL' }).catch(() => undefined);
  await clearDownloadRule();
  await setJob({
    id: newJobId(),
    streamId: current.streamId,
    phase: 'error',
    message: '已取消',
    error: '已取消当前任务',
    warnings: current.warnings,
    updatedAt: Date.now(),
  });
  return { ok: true };
}

async function acceptJob(job: JobState): Promise<void> {
  const current = await getJob();
  if (job.id !== current.id) return;
  // 失败之后迟到的下载进度不能把错误盖掉。
  if (current.phase === 'error' && job.phase !== 'error' && job.phase !== 'done') return;
  await setJob(job);
}

/**
 * offscreen 用来跑 ffmpeg.wasm 和 MediaRecorder。service worker 里没有 DOM，也没有跨域隔离的 wasm 线程。
 * 这里用单线程 core，不依赖 SharedArrayBuffer。
 */
async function ensureOffscreen(): Promise<void> {
  if (!chrome.offscreen?.createDocument || !chrome.runtime.getContexts) {
    throw new Error('当前浏览器没有 offscreen API，请更新 Edge');
  }
  if (await hasOffscreen()) return;
  if (!openingOffscreen) {
    openingOffscreen = openOffscreen().finally(() => {
      openingOffscreen = null;
    });
  }
  await openingOffscreen;
}

async function openOffscreen(): Promise<void> {
  const ready = waitForOffscreenReady();
  try {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: [
        chrome.offscreen.Reason.WORKERS,
        chrome.offscreen.Reason.USER_MEDIA,
        chrome.offscreen.Reason.BLOBS,
        chrome.offscreen.Reason.AUDIO_PLAYBACK,
      ],
      justification: '在独立文档中运行 ffmpeg.wasm 合成 HLS，并用 MediaRecorder 录制标签页',
    });
  } catch (error) {
    if (await hasOffscreen()) {
      ready.cancel();
      return;
    }
    ready.cancel();
    throw error;
  }
  await ready.promise;
}

function waitForOffscreenReady(): { promise: Promise<void>; cancel: () => void } {
  let cancel = () => undefined;
  const promise = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('offscreen 文档没有在 10 秒内就绪'));
    }, 10_000);
    const onReady = (message: unknown) => {
      if (!isRuntimeMessage(message) || message.type !== 'OFFSCREEN_READY') return;
      cleanup();
      resolve();
    };
    const cleanup = () => {
      clearTimeout(timer);
      chrome.runtime.onMessage.removeListener(onReady);
    };
    cancel = () => {
      cleanup();
      resolve();
    };
    chrome.runtime.onMessage.addListener(onReady);
  });
  return { promise, cancel };
}

async function hasOffscreen(): Promise<boolean> {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
  });
  return contexts.length > 0;
}

/** 保存时用标签页当前的 document.title，而不是捕获地址那一刻可能还没更新的标题。 */
async function withDocumentTitle(stream: CapturedStream): Promise<CapturedStream> {
  if (stream.tabId < 0) return stream;
  try {
    const tab = await chrome.tabs.get(stream.tabId);
    const title = tab.title?.trim();
    if (!title) return stream;
    return { ...stream, pageTitle: title };
  } catch {
    return stream;
  }
}

function errorJob(id: string, streamId: string | undefined, message: string): JobState {
  return {
    id,
    streamId,
    phase: 'error',
    message,
    error: message,
    warnings: [],
    updatedAt: Date.now(),
  };
}

function newJobId(): string {
  return `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function isRuntimeMessage(value: unknown): value is RuntimeMessage {
  return typeof value === 'object' && value !== null && 'type' in value && typeof value.type === 'string';
}
