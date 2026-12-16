import { isActivePhase } from '../lib/model';
import type { CapturedStream, JobPhase, JobState } from '../lib/model';
import { emptyJob } from '../lib/model';
import { toUserMessage } from '../lib/errors';
import { cleanTitle } from '../lib/urls';
import type { CommandResult, ExtensionState } from '../shared/protocol';

const list = document.querySelector<HTMLUListElement>('#list');
const status = document.querySelector<HTMLElement>('#status');
const recordButton = document.querySelector<HTMLButtonElement>('#record');
const cancelButton = document.querySelector<HTMLButtonElement>('#cancel');
const clearButton = document.querySelector<HTMLButtonElement>('#clear');

let streams: CapturedStream[] = [];
let job: JobState = emptyJob();
let localError = '';
let activeTabId = -1;
let renderedList = '';

const PHASE_LABEL: Record<JobPhase, string> = {
  idle: '空闲',
  'fetching-playlist': '获取播放列表',
  parsing: '解析',
  downloading: '下载分片',
  muxing: 'ffmpeg 封装',
  recording: '录制中',
  saving: '保存',
  done: '完成',
  error: '失败',
};

recordButton?.addEventListener('click', () => {
  void onRecordClick();
});
cancelButton?.addEventListener('click', () => {
  void send({ type: 'CANCEL_JOB' });
});
clearButton?.addEventListener('click', () => {
  void send({ type: 'CLEAR_STREAMS' });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.capturedStreams) streams = (changes.capturedStreams.newValue as CapturedStream[] | undefined) ?? [];
  if (changes.currentJob) job = (changes.currentJob.newValue as JobState | undefined) ?? emptyJob();
  localError = '';
  render();
});

void loadState();

async function loadState(): Promise<void> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTabId = tab?.id ?? -1;
  const result = await send({ type: 'GET_STATE' });
  if (result?.state) applyState(result.state);
  render();
}

async function onRecordClick(): Promise<void> {
  if (job.phase === 'recording') {
    await send({ type: 'STOP_RECORD' });
    return;
  }
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !tab.url) {
    localError = '找不到当前标签页';
    render();
    return;
  }
  if (/^(chrome|edge|about|devtools|chrome-extension):/i.test(tab.url)) {
    localError = '浏览器内部页面不能录制，请切换到正在播放的网页';
    render();
    return;
  }
  let captureStreamId = '';
  try {
    // stream id 必须在这次点击里申请。手势过了 sendMessage 之后就没了，后台再申请会失败。
    captureStreamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
  } catch (error) {
    localError = toUserMessage(error);
    render();
    return;
  }
  await send({ type: 'START_RECORD', captureStreamId, tabId: tab.id, pageTitle: tab.title ?? '' });
}

async function send(message: { type: string; [key: string]: unknown }): Promise<CommandResult | undefined> {
  try {
    const result = (await chrome.runtime.sendMessage(message)) as CommandResult | undefined;
    if (result && result.ok === false && result.error) localError = result.error;
    else localError = '';
    if (result?.state) applyState(result.state);
    render();
    return result;
  } catch (error) {
    localError = toUserMessage(error);
    render();
    return undefined;
  }
}

function applyState(state: ExtensionState): void {
  streams = state.streams;
  job = state.job;
}

function render(): void {
  renderStatus();
  renderList();
  const busy = isActivePhase(job.phase);
  if (recordButton) {
    recordButton.textContent = job.phase === 'recording' ? '停止录制' : 'MediaRecorder 录制';
    recordButton.disabled = busy && job.phase !== 'recording';
  }
  if (cancelButton) cancelButton.hidden = !busy || job.phase === 'recording';
  if (clearButton) clearButton.disabled = busy;
}

function renderStatus(): void {
  if (!status) return;
  const failed = job.phase === 'error' || Boolean(localError);
  status.classList.toggle('error', failed);
  const text = localError || job.error || job.message || PHASE_LABEL[job.phase];

  let summary = status.querySelector<HTMLParagraphElement>(':scope > p');
  if (!summary) {
    summary = document.createElement('p');
    status.prepend(summary);
  }
  summary.textContent = text.includes('\n') ? text.slice(0, text.indexOf('\n')) : text;

  let detail = status.querySelector<HTMLPreElement>(':scope > pre');
  if (text.includes('\n')) {
    if (!detail) {
      detail = document.createElement('pre');
      summary.after(detail);
    }
    detail.textContent = text;
  } else {
    detail?.remove();
  }

  paintProgress(failed);
  paintWarnings();
}

/** 进度条节点保持不动，只改宽度。每次拆掉重建时，过渡会失效，看起来像在跳。 */
function paintProgress(failed: boolean): void {
  if (!status) return;
  const show = !failed && isActivePhase(job.phase);
  let progress = status.querySelector<HTMLDivElement>(':scope > .progress');
  if (!show) {
    progress?.remove();
    return;
  }
  if (!progress) {
    progress = document.createElement('div');
    progress.className = 'progress';
    const meta = document.createElement('div');
    meta.className = 'progress-meta';
    const label = document.createElement('span');
    label.className = 'progress-label';
    const value = document.createElement('span');
    value.className = 'progress-value';
    meta.append(label, value);
    const bar = document.createElement('div');
    bar.className = 'bar';
    bar.append(document.createElement('span'));
    progress.append(meta, bar);
    status.append(progress);
  }
  const label = progress.querySelector('.progress-label');
  const value = progress.querySelector('.progress-value');
  const bar = progress.querySelector('.bar');
  const fill = progress.querySelector<HTMLElement>('.bar span');
  if (label) label.textContent = PHASE_LABEL[job.phase];
  const ratio = progressRatio();
  if (ratio === undefined) {
    bar?.classList.add('indeterminate');
    if (fill) fill.style.width = '';
    if (value) value.textContent = '';
    return;
  }
  bar?.classList.remove('indeterminate');
  const percent = Math.round(ratio * 100);
  if (fill) fill.style.width = `${percent}%`;
  if (value) value.textContent = `${percent}%`;
}

function progressRatio(): number | undefined {
  if (!job.progress || job.progress.total <= 0) return undefined;
  const ratio = typeof job.progress.ratio === 'number' ? job.progress.ratio : job.progress.done / job.progress.total;
  if (!Number.isFinite(ratio)) return undefined;
  return Math.max(0, Math.min(1, ratio));
}

function paintWarnings(): void {
  if (!status) return;
  let warnings = status.querySelector<HTMLUListElement>(':scope > .warnings');
  if (job.warnings.length === 0) {
    warnings?.remove();
    return;
  }
  const text = job.warnings.join('\n');
  if (!warnings) {
    warnings = document.createElement('ul');
    warnings.className = 'warnings';
    status.append(warnings);
  }
  if (warnings.dataset.text === text) return;
  warnings.dataset.text = text;
  warnings.replaceChildren();
  for (const warning of job.warnings) {
    const item = document.createElement('li');
    item.textContent = warning;
    warnings.append(item);
  }
}

function renderList(): void {
  if (!list) return;
  const visible = streams.filter((stream) => activeTabId < 0 || stream.tabId === activeTabId);
  const key = [
    activeTabId,
    job.streamId ?? '',
    isActivePhase(job.phase) ? 'busy' : 'idle',
    job.phase === 'recording' ? 'rec' : '',
    visible.map((stream) => [stream.id, stream.label, stream.pageTitle, stream.blockedReason, stream.emeDetected].join(':')).join(','),
  ].join('|');
  if (key === renderedList) return;
  renderedList = key;
  list.replaceChildren();
  const empty = document.querySelector('.empty');
  empty?.remove();
  if (visible.length === 0) {
    const note = document.createElement('p');
    note.className = 'empty';
    note.textContent = '当前页面还没有捕获到媒体。播放后看工具栏数字。';
    list.after(note);
    return;
  }
  for (const stream of visible) {
    list.append(renderCard(stream));
  }
}

function renderCard(stream: CapturedStream): HTMLLIElement {
  const card = document.createElement('li');
  card.className = stream.id === job.streamId ? 'card active' : 'card';

  const meta = document.createElement('div');
  meta.className = 'meta';
  const badge = document.createElement('span');
  badge.className = `badge ${stream.kind === 'hls' ? 'hls' : stream.kind === 'dash' ? 'dash' : 'direct'}`;
  badge.textContent = badgeLabel(stream);
  const title = document.createElement('span');
  title.className = 'title';
  title.textContent = cleanTitle(stream.pageTitle) || stream.label || hostOf(stream.pageUrl) || '未命名页面';
  meta.append(badge, title);

  const sub = document.createElement('p');
  sub.className = 'sub';
  sub.textContent = streamSummary(stream);

  const actions = document.createElement('div');
  actions.className = 'actions';
  const mux = document.createElement('button');
  mux.type = 'button';
  mux.className = 'primary';
  mux.textContent = stream.blockedReason || stream.emeDetected ? '查看说明' : '解析并合成';
  mux.disabled = isActivePhase(job.phase);
  mux.addEventListener('click', () => {
    void send({ type: 'START_MUX', streamId: stream.id });
  });
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.textContent = '移除';
  remove.disabled = isActivePhase(job.phase);
  remove.addEventListener('click', () => {
    void send({ type: 'REMOVE_STREAM', streamId: stream.id });
  });
  actions.append(mux, remove);
  card.append(meta, sub, actions);
  return card;
}

function badgeLabel(stream: CapturedStream): string {
  if (stream.site === 'bilibili') return 'B站';
  if (stream.site === 'youtube') return 'YouTube';
  if (stream.site === 'iqiyi') return '爱奇艺';
  if (stream.site === 'tencent') return '腾讯';
  if (stream.site === 'netflix') return 'Netflix';
  if (stream.kind === 'hls') return 'HLS';
  if (stream.kind === 'direct') return '文件';
  return 'DASH';
}

function streamSummary(stream: CapturedStream): string {
  if (stream.blockedReason && !(stream.tracks && stream.tracks.length > 0)) return stream.blockedReason;
  const quality = qualityText(stream.label);
  const size = stream.videoInfo && stream.videoInfo.videoWidth > 0
    ? `${stream.videoInfo.videoWidth}×${stream.videoInfo.videoHeight}`
    : '';
  const roles = roleText(stream);
  const parts = [quality, size, roles].filter(Boolean);
  if (stream.emeDetected) parts.push('页面有 EME');
  if (parts.length > 0) return parts.join(' · ');
  if (stream.kind === 'hls') return '播放列表';
  if (stream.kind === 'dash') return '清单';
  return '媒体文件';
}

function qualityText(label: string | undefined): string {
  if (!label) return '';
  const parts = label.split('·').map((part) => part.trim()).filter(Boolean);
  if (parts.length >= 2) return parts.slice(1).join(' · ');
  return '';
}

function roleText(stream: CapturedStream): string {
  const tracks = stream.tracks ?? [];
  if (tracks.length === 0) return '';
  const names: string[] = [];
  if (tracks.some((track) => track.role === 'muxed')) names.push('整段');
  if (tracks.some((track) => track.role === 'video')) names.push('视频');
  if (tracks.some((track) => track.role === 'audio')) names.push('音频');
  if (names.length === 0) names.push('媒体');
  return names.join(' + ');
}

function hostOf(pageUrl: string): string {
  try {
    return new URL(pageUrl).hostname;
  } catch {
    return '';
  }
}
