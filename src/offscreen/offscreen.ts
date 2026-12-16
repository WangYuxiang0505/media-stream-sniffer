import { mediaFilename } from '../lib/urls';
import { MediaError, toUserMessage } from '../lib/errors';
import type { JobState } from '../lib/model';
import type { CommandResult, RuntimeMessage } from '../shared/protocol';
import { resetFfmpeg } from './ffmpeg-session';
import { runDirectMux } from './direct-mux';
import { runMux } from './pipeline';
import type { MuxReport } from './pipeline';
import { saveBlob } from './save-file';

let muxAbort: AbortController | null = null;
let recorder: MediaRecorder | null = null;
let recordStream: MediaStream | null = null;
let recordChunks: Blob[] = [];
let recordJobId = '';
let recordTitle = '';
let lastPublishAt = 0;
let lastPhase = '';

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!isMessage(message)) return;
  const pending = handle(message);
  if (!pending) return;
  void pending.then(sendResponse, (error: unknown) => {
    sendResponse({ ok: false, error: toUserMessage(error) });
  });
  return true;
});

void chrome.runtime.sendMessage({ type: 'OFFSCREEN_READY' }).catch(() => undefined);

function handle(message: RuntimeMessage): Promise<CommandResult> | undefined {
  switch (message.type) {
    case 'OFFSCREEN_PARSE_AND_MUX':
      return startMux(message.jobId, message.stream);
    case 'OFFSCREEN_CANCEL':
      cancelWork();
      return Promise.resolve({ ok: true });
    case 'OFFSCREEN_START_RECORD':
      return startRecording(message.jobId, message.captureStreamId, message.pageTitle);
    case 'OFFSCREEN_STOP_RECORD':
      return finishRecording();
    default:
      return undefined;
  }
}

async function startMux(
  jobId: string,
  stream: Extract<RuntimeMessage, { type: 'OFFSCREEN_PARSE_AND_MUX' }>['stream'],
): Promise<CommandResult> {
  muxAbort?.abort();
  const controller = new AbortController();
  muxAbort = controller;
  const run = stream.tracks && stream.tracks.length > 0 ? runDirectMux : runMux;
  void run(stream, controller.signal, (update) => publish(jobId, stream.id, update))
    .catch((error: unknown) => {
      if (controller.signal.aborted) return;
      const message = toUserMessage(error);
      publish(jobId, stream.id, { phase: 'error', message, error: message, warnings: [] }, true);
    })
    .finally(() => {
      if (muxAbort === controller) muxAbort = null;
    });
  return { ok: true };
}

function cancelWork(): void {
  muxAbort?.abort();
  // wasm 里的 ffmpeg 不会跟着 AbortSignal 停，要拆掉 worker。
  resetFfmpeg();
  if (recorder) {
    const jobId = recordJobId;
    void discardRecording().then(() => {
      publish(jobId, undefined, { phase: 'error', message: '已取消', error: '已取消当前任务', warnings: [] }, true);
    });
  }
}

async function startRecording(jobId: string, captureStreamId: string, pageTitle: string): Promise<CommandResult> {
  await discardRecording();
  recordTitle = pageTitle;
  let media: MediaStream;
  try {
    media = await captureTab(captureStreamId);
  } catch (error) {
    const message = humanizeCaptureError(toUserMessage(error));
    publish(jobId, undefined, { phase: 'error', message, error: message, warnings: [] }, true);
    return { ok: false, error: message };
  }

  const monitor = document.querySelector<HTMLVideoElement>('#monitor');
  try {
    if (monitor) {
      monitor.srcObject = media;
      // tabCapture 会把原标签页静音。在这个隐藏文档里播放，用户才听得到原来的声音。
      await monitor.play().catch(() => undefined);
    }

    const mimeType = MediaRecorder.isTypeSupported('video/webm;codecs=vp8,opus')
      ? 'video/webm;codecs=vp8,opus'
      : 'video/webm';
    const next = new MediaRecorder(media, { mimeType });
    recordChunks = [];
    next.ondataavailable = (event) => {
      if (event.data.size > 0) recordChunks.push(event.data);
    };
    next.onerror = () => {
      publish(jobId, undefined, {
        phase: 'error',
        message: 'MediaRecorder 出错',
        error: 'MediaRecorder 出错，录制已中断。',
        warnings: [],
      }, true);
    };
    next.start(1000);
    recorder = next;
    recordStream = media;
    recordJobId = jobId;
    publish(jobId, undefined, {
      phase: 'recording',
      message: '正在录制当前标签页。这一路直接用 MediaRecorder，不解析分片。',
      warnings: [],
    }, true);
    return { ok: true };
  } catch (error) {
    media.getTracks().forEach((track) => track.stop());
    if (monitor) monitor.srcObject = null;
    const message = toUserMessage(error);
    publish(jobId, undefined, { phase: 'error', message, error: message, warnings: [] }, true);
    return { ok: false, error: message };
  }
}

async function finishRecording(): Promise<CommandResult> {
  const jobId = recordJobId;
  try {
    const blob = await stopRecorder(true);
    if (!blob) return { ok: false, error: '当前没有录制' };
    if (blob.size === 0) throw new MediaError('UNSUPPORTED', '没有录到音视频数据');
    publish(jobId, undefined, { phase: 'saving', message: '正在保存录制…', warnings: [] }, true);
    const filename = mediaFilename(recordTitle || '录制', '.webm');
    await saveBlob(blob, filename);
    publish(jobId, undefined, { phase: 'done', message: `录制已开始下载 ${filename}`, warnings: [] }, true);
    return { ok: true };
  } catch (error) {
    const message = toUserMessage(error);
    publish(jobId, undefined, { phase: 'error', message, error: message, warnings: [] }, true);
    return { ok: false, error: message };
  }
}

async function discardRecording(): Promise<void> {
  await stopRecorder(false);
}

async function stopRecorder(keepChunks: boolean): Promise<Blob | null> {
  const current = recorder;
  const media = recordStream;
  const chunks = recordChunks;
  recorder = null;
  recordStream = null;
  recordChunks = [];
  if (current && current.state !== 'inactive') {
    await new Promise<void>((resolve) => {
      current.addEventListener('stop', () => resolve(), { once: true });
      current.stop();
    });
  }
  media?.getTracks().forEach((track) => track.stop());
  const monitor = document.querySelector<HTMLVideoElement>('#monitor');
  if (monitor) monitor.srcObject = null;
  if (!current || !keepChunks) return null;
  return new Blob(chunks, { type: current.mimeType || 'video/webm' });
}

function captureTab(captureStreamId: string): Promise<MediaStream> {
  const track = (): MediaTrackConstraints =>
    ({
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: captureStreamId,
      },
    }) as MediaTrackConstraints;
  return navigator.mediaDevices.getUserMedia({ audio: track(), video: track() });
}

function publish(jobId: string, streamId: string | undefined, update: MuxReport, force = false): void {
  const now = Date.now();
  const partial = update.progress && update.progress.done !== update.progress.total;
  if (!force && partial && update.phase === lastPhase && now - lastPublishAt < 250) return;
  lastPublishAt = now;
  lastPhase = update.phase;
  const job: JobState = {
    id: jobId,
    streamId,
    phase: update.phase,
    message: update.message,
    error: update.error,
    progress: update.progress,
    warnings: update.warnings,
    updatedAt: now,
  };
  void chrome.runtime.sendMessage({ type: 'JOB_EVENT', job }).catch(() => undefined);
}

function humanizeCaptureError(message: string): string {
  if (/invoked|activeTab|gesture/i.test(message)) {
    return `没有拿到标签页捕获权限。请在要录制的页面上点击扩展图标后再试。${message}`;
  }
  if (/chrome:|edge:|restricted|cannot be captured/i.test(message)) {
    return `这个标签页不能录制。请换到正在播放的普通网页。${message}`;
  }
  return message;
}

function isMessage(value: unknown): value is RuntimeMessage {
  return typeof value === 'object' && value !== null && 'type' in value && typeof (value as { type: unknown }).type === 'string';
}
