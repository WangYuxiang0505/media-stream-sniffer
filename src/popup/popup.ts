import { isActivePhase } from '../lib/model';
import type { CapturedStream, JobPhase, JobState } from '../lib/model';
import { emptyJob } from '../lib/model';
import { headerLabels } from '../lib/headers';
import { toUserMessage } from '../lib/errors';
import type { CommandResult, ExtensionState } from '../shared/protocol';

const list = document.querySelector<HTMLUListElement>('#list');
const status = document.querySelector<HTMLElement>('#status');
const recordButton = document.querySelector<HTMLButtonElement>('#record');
const cancelButton = document.querySelector<HTMLButtonElement>('#cancel');
const clearButton = document.querySelector<HTMLButtonElement>('#clear');

let streams: CapturedStream[] = [];
let job: JobState = emptyJob();
let localError = '';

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
  await send({ type: 'START_RECORD', captureStreamId, tabId: tab.id });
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
  status.replaceChildren();
  const headline = localError || job.error || job.message || '还没有任务';
  status.classList.toggle('error', job.phase === 'error' || Boolean(localError));

  const summary = document.createElement('p');
  summary.textContent = headline.includes('\n') ? PHASE_LABEL[job.phase] : `${PHASE_LABEL[job.phase]}：${headline}`;
  status.append(summary);

  if (headline.includes('\n')) {
    const detail = document.createElement('pre');
    detail.textContent = headline;
    status.append(detail);
  }

  if (job.progress && job.progress.total > 0 && job.phase !== 'error') {
    const bar = document.createElement('div');
    bar.className = 'bar';
    const fill = document.createElement('span');
    const ratio = Math.max(0, Math.min(1, job.progress.done / job.progress.total));
    fill.style.width = `${Math.round(ratio * 100)}%`;
    bar.append(fill);
    status.append(bar);
  }

  if (job.warnings.length > 0) {
    const warnings = document.createElement('ul');
    warnings.className = 'warnings';
    for (const warning of job.warnings) {
      const item = document.createElement('li');
      item.textContent = warning;
      warnings.append(item);
    }
    status.append(warnings);
  }
}

function renderList(): void {
  if (!list) return;
  list.replaceChildren();
  const empty = document.querySelector('.empty');
  empty?.remove();
  if (streams.length === 0) {
    const note = document.createElement('p');
    note.className = 'empty';
    note.textContent = '还没有捕获到媒体。播放后看工具栏数字。支持 m3u8/mpd，以及 B站、YouTube、爱奇艺、腾讯视频、Netflix。';
    list.after(note);
    return;
  }
  for (const stream of streams) {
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
  title.textContent = stream.pageTitle || stream.label || hostOf(stream.pageUrl) || '未命名页面';
  meta.append(badge, title);

  const url = document.createElement('p');
  url.className = 'url';
  url.textContent = describeStream(stream);

  const sub = document.createElement('p');
  sub.className = 'sub';
  const labels = headerLabels(stream.headers);
  const headerText = stream.headersIncomplete ? '未捕获请求头' : labels.length > 0 ? labels.join(' / ') : '无额外请求头';
  const size = stream.videoInfo && stream.videoInfo.videoWidth > 0
    ? `${stream.videoInfo.videoWidth}×${stream.videoInfo.videoHeight}`
    : '';
  sub.textContent = [stream.label, new Date(stream.capturedAt).toLocaleString('zh-CN', { hour12: false }), size, headerText]
    .filter(Boolean)
    .join(' · ');
  if (stream.emeDetected) sub.textContent += ' · 页面有 EME';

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
  card.append(meta, url, sub, actions);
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

function describeStream(stream: CapturedStream): string {
  if (stream.blockedReason && !(stream.tracks && stream.tracks.length > 0)) return stream.blockedReason;
  if (stream.tracks && stream.tracks.length > 0) {
    return stream.tracks
      .map((track) => {
        const role = track.role === 'audio' ? '音频' : track.role === 'video' ? '视频' : track.role === 'muxed' ? '整段' : '媒体';
        return `${role} ${track.url}`;
      })
      .join('\n');
  }
  return stream.url;
}

function hostOf(pageUrl: string): string {
  try {
    return new URL(pageUrl).hostname;
  } catch {
    return '';
  }
}
