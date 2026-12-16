import { cp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');

/**
 * 扩展脚本和 ffmpeg 运行时分开处理。
 * @ffmpeg/ffmpeg 的 worker 用 import.meta.url 找同目录文件，打进业务包会把这个相对路径改坏。
 * 单线程 core 不依赖 SharedArrayBuffer，offscreen 文档没有跨域隔离也能加载。
 */
async function main() {
  await rm(dist, { recursive: true, force: true });
  await mkdir(dist, { recursive: true });

  const common = {
    bundle: true,
    platform: 'browser',
    target: 'chrome120',
    sourcemap: true,
    legalComments: 'none',
  };

  await esbuild.build({
    ...common,
    entryPoints: {
      background: path.join(root, 'src/background/background.ts'),
      popup: path.join(root, 'src/popup/popup.ts'),
      offscreen: path.join(root, 'src/offscreen/offscreen.ts'),
    },
    outdir: dist,
    format: 'esm',
  });

  await esbuild.build({
    ...common,
    entryPoints: {
      content: path.join(root, 'src/content/content.ts'),
      'page-bridge': path.join(root, 'src/content/page-bridge.ts'),
    },
    outdir: dist,
    format: 'iife',
  });

  await cp(path.join(root, 'manifest.json'), path.join(dist, 'manifest.json'));
  await cp(path.join(root, 'src/popup/popup.html'), path.join(dist, 'popup.html'));
  await cp(path.join(root, 'src/popup/popup.css'), path.join(dist, 'popup.css'));
  await cp(path.join(root, 'src/offscreen/offscreen.html'), path.join(dist, 'offscreen.html'));

  const ffmpegApi = path.join(dist, 'vendor/ffmpeg');
  const ffmpegCore = path.join(dist, 'vendor/ffmpeg-core');
  await mkdir(ffmpegApi, { recursive: true });
  await mkdir(ffmpegCore, { recursive: true });
  await cp(path.join(root, 'node_modules/@ffmpeg/ffmpeg/dist/esm'), ffmpegApi, { recursive: true });
  await cp(path.join(root, 'node_modules/@ffmpeg/core/dist/esm/ffmpeg-core.js'), path.join(ffmpegCore, 'ffmpeg-core.js'));
  await cp(path.join(root, 'node_modules/@ffmpeg/core/dist/esm/ffmpeg-core.wasm'), path.join(ffmpegCore, 'ffmpeg-core.wasm'));
}

await main();
