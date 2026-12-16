# 流媒体学习助手

本工具仅用于流媒体技术学习，版权内容禁止下载分发。

Edge / Chromium Manifest V3 扩展。它只观察页面发出的 HLS（m3u8）和 DASH（mpd）请求，把地址和请求头记在本机。HLS 分片下载后交给 ffmpeg.wasm 以 `-c copy` 重封装，不在扩展里把分片字节直接拼成文件。DASH 第一版只识别并提示。AES-128 只警告并停止，EME/DRM 直接终止，两种都不实现解密或绕过。

## 目录

```text
manifest.json                 扩展清单，构建时复制到 dist
tsconfig.json                 扩展 TypeScript（浏览器、chrome API）
tsconfig.cli.json             CLI TypeScript（Node，不包含扩展页面）
scripts/build.mjs             esbuild 打包扩展，并复制本地 ffmpeg.wasm
src/background                service worker：webRequest 观察、存储、任务调度
src/content                   读取页面 video/audio，回报地址和 EME 状态
src/popup                     列表、解析并合成、MediaRecorder
src/offscreen                 ffmpeg.wasm 封装、分片下载、标签页录制
src/lib                       纯函数：m3u8 解析、请求头挑选。扩展和 CLI 共用
src/shared                    扩展内部消息
cli/parse-m3u8.ts             Node 脚本，只调试播放列表解析
cli/fixtures                  给 CLI 自检用的本地播放列表
dist                          npm run build 的产物，加载这个目录
```

## 构建并加载

```bash
npm install
npm run build
npm run typecheck
npm run check:parse
```

Edge：打开 `edge://extensions`，打开开发人员模式，选择“加载解压缩的扩展”，目录选 `dist`。

播放页面里的视频后打开扩展弹窗。HLS 用「解析并合成」。DASH 会提示第一版不下载。弹窗里的「MediaRecorder 录制」直接录当前标签页，不走分片解析。

## CLI

```bash
npm run cli -- cli/fixtures/master.m3u8
npm run cli -- https://example.com/index.m3u8 --header "Referer: https://example.com/"
npm run cli -- cli/fixtures/media-aes128.m3u8 --json
npm run check:parse
```

CLI 不下载分片，也不调用 ffmpeg。

## 第一版不做的事

- 不解密 AES-128，不请求密钥
- 不处理 Widevine、PlayReady、FairPlay 或其他 EME/DRM
- 不解析、不下载 DASH MPD 的分片
- `webRequest` 只观察，不拦截、不修改页面请求
- 下载时如果要补 Referer / Origin，只用一条会话级规则，作用在扩展自己的非标签页请求上；Cookie 仍由浏览器按域名附带

`@ffmpeg/core` 是 GPL-2.0-or-later。构建时把它和 `@ffmpeg/ffmpeg` 复制进 `dist/vendor`，扩展不从网络加载 wasm。
