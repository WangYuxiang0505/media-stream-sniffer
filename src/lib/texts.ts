/** 页面上看到 DASH 时打印，并在点击合成时原样展示。第一版不下载 MPD。 */
export const DASH_TIP =
  '识别到 DASH（MPD）。第一版只记录地址并提示，不解析 MPD，也不下载音视频分片。可以改用 MediaRecorder 录制当前标签页。';

/** 内容脚本发现 mediaKeys 或 encrypted 事件。这是终止条件，不是解密入口。 */
export const EME_TIP =
  '页面视频触发了 EME（encrypted 事件或 mediaKeys）。不解密、不绕过，合成已终止。';

export const NETFLIX_BLOCK =
  '识别到 Netflix。成片走 EME/DRM，不解密、不绕过，合成已终止。可以改用 MediaRecorder 录制当前画面。';

export const YOUTUBE_SABR_BLOCK =
  '识别到 YouTube 的 SABR/UMP 私有传输。这不是可单独下载的媒体文件，不解析该协议。请改用 MediaRecorder，或等播放器发出普通 videoplayback 地址。';

export const IQIYI_API_BLOCK =
  '只看到爱奇艺的播放接口，没有可直接合成的媒体文件。私有加密参数不会解析；页面若启用 EME，也不会解密。';

export const TENCENT_API_BLOCK =
  '只看到腾讯视频的播放接口，没有可直接合成的媒体文件。私有加密参数不会解析；页面若启用 EME，也不会解密。';
