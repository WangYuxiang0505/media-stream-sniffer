import { MediaError, toUserMessage } from '../lib/errors';

/**
 * 把成片保存到默认下载目录。文件名由调用方从页面标题提取，不弹出要手填名字的另存为框。
 * 框里经常只看到 blob 地址；合成结束时也已经没有用户手势，对话框会直接失败。
 */
export async function saveBlob(blob: Blob, filename: string): Promise<void> {
  const url = URL.createObjectURL(blob);
  const name = filename.split('/').pop() || filename;
  try {
    try {
      await startDownload(url, name, false);
    } catch (error) {
      const message = toUserMessage(error);
      if (/cancel/i.test(message)) throw new MediaError('CANCELLED', '已取消保存');
      if (!clickDownload(url, name)) throw error;
    }
  } finally {
    // 下载开始后浏览器还要读这块 blob，不能马上释放。
    setTimeout(() => URL.revokeObjectURL(url), 120_000);
  }
}

async function startDownload(url: string, filename: string, saveAs: boolean): Promise<void> {
  const result = (await chrome.runtime.sendMessage({
    type: 'SAVE_FILE',
    url,
    filename,
    saveAs,
  })) as { ok?: boolean; error?: string } | undefined;
  if (!result?.ok) throw new Error(result?.error || '浏览器没有开始下载');
}

function clickDownload(url: string, filename: string): boolean {
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename.split('/').pop() || 'stream.mp4';
  anchor.rel = 'noopener';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  return true;
}
