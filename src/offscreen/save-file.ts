import { MediaError, toUserMessage } from '../lib/errors';

/**
 * 把内存里的成片交给 chrome.downloads。
 * 优先弹出保存框；offscreen 没有用户手势时保存框可能失败，这时改存到默认下载目录。
 */
export async function saveBlob(blob: Blob, filename: string): Promise<void> {
  const url = URL.createObjectURL(blob);
  try {
    try {
      await startDownload(url, filename, true);
    } catch (error) {
      const message = toUserMessage(error);
      if (/cancel/i.test(message)) throw new MediaError('CANCELLED', '已取消保存');
      try {
        await startDownload(url, filename, false);
      } catch (second) {
        // 后台下载接口读不到这块 blob 时，改由当前文档触发保存。
        if (!clickDownload(url, filename)) throw second;
      }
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
