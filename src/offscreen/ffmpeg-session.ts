import type { FFmpeg } from '@ffmpeg/ffmpeg';
import { MediaError, toUserMessage } from '../lib/errors';

interface FfmpegModule {
  FFmpeg: new () => FFmpeg;
}

let current: FFmpeg | null = null;
let loading: Promise<FFmpeg> | null = null;

/**
 * 加载扩展包内的 ffmpeg.wasm。
 * core 和 worker 都用 chrome-extension 地址，避免去 unpkg 拉远程代码（MV3 也不允许）。
 * 用单线程 core：offscreen 文档没有跨域隔离，多线程版需要的 SharedArrayBuffer 起不来。
 */
export function getFfmpeg(): Promise<FFmpeg> {
  if (current?.loaded) return Promise.resolve(current);
  if (!loading) {
    loading = load().catch((error: unknown) => {
      loading = null;
      current = null;
      throw new MediaError('FFMPEG', `ffmpeg.wasm 加载失败：${toUserMessage(error)}`);
    });
  }
  return loading;
}

/**
 * 取消进行中的封装时调用。只 abort fetch 停不掉已经进 wasm 的命令，所以直接拆掉 worker。
 * 下次合成会重新 load。
 */
export function resetFfmpeg(): void {
  try {
    current?.terminate();
  } catch {
    // worker 可能已经停了
  }
  current = null;
  loading = null;
}

async function load(): Promise<FFmpeg> {
  // 运行时地址，打包器不能静态分析，从而不会把 worker 的相对路径改掉。
  const href = chrome.runtime.getURL('vendor/ffmpeg/index.js');
  const mod = (await import(href)) as FfmpegModule;
  const ffmpeg = new mod.FFmpeg();
  await ffmpeg.load({
    coreURL: chrome.runtime.getURL('vendor/ffmpeg-core/ffmpeg-core.js'),
    wasmURL: chrome.runtime.getURL('vendor/ffmpeg-core/ffmpeg-core.wasm'),
  });
  current = ffmpeg;
  return ffmpeg;
}
