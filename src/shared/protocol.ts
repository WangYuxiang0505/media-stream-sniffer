import type { CapturedHeaders, CapturedStream, DirectTrack, JobState, SiteId, StreamKind, VideoSnapshot } from '../lib/model';

export interface CommandResult {
  ok: boolean;
  error?: string;
  warning?: string;
  state?: ExtensionState;
}

export type RuntimeMessage =
  | {
      type: 'VIDEO_INFO';
      pageUrl: string;
      pageTitle: string;
      videos: VideoSnapshot[];
      resourceUrls: string[];
    }
  | {
      type: 'SITE_MEDIA';
      site: SiteId;
      label: string;
      tracks: DirectTrack[];
      emeDetected: boolean;
      pageUrl: string;
      pageTitle: string;
    }
  | { type: 'GET_STATE' }
  | { type: 'CLEAR_STREAMS' }
  | { type: 'REMOVE_STREAM'; streamId: string }
  | { type: 'START_MUX'; streamId: string }
  | { type: 'CANCEL_JOB' }
  | { type: 'START_RECORD'; captureStreamId: string; tabId: number; pageTitle: string }
  | { type: 'STOP_RECORD' }
  | { type: 'OFFSCREEN_READY' }
  | { type: 'OFFSCREEN_PARSE_AND_MUX'; jobId: string; stream: CapturedStream }
  | { type: 'OFFSCREEN_CANCEL' }
  | { type: 'OFFSCREEN_START_RECORD'; jobId: string; captureStreamId: string; pageTitle: string }
  | { type: 'OFFSCREEN_STOP_RECORD' }
  | { type: 'SAVE_FILE'; url: string; filename: string; saveAs: boolean }
  | { type: 'SET_DOWNLOAD_RULE'; domains: string[]; headers: CapturedHeaders }
  | { type: 'CLEAR_DOWNLOAD_RULE' }
  | { type: 'JOB_EVENT'; job: JobState };

export interface ExtensionState {
  streams: CapturedStream[];
  job: JobState;
}

export interface UrlHint {
  url: string;
  kind: StreamKind;
  pageUrl: string;
  pageTitle: string;
  tabId: number;
}
