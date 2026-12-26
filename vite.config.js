/// <reference types="vitest/config" />
import process from 'node:process';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { prdSaveImagePlugin } from './vite-plugin-prd-save-image.js';

/** npm run dev:debug 用的模式：React 开发版 + 改代码热更新 */
const DEBUG_MODE = 'debug';

export default defineConfig(({ command, mode }) => {
  Object.assign(process.env, loadEnv(mode, process.cwd(), ''));

  // 平时写文档用 React 正式版：开发版每画一个元素都做调试记录，长文档打开和点进编辑会明显变慢。
  // 改编辑器代码时照样能用，页面会整页刷新。
  const useReactRelease = command === 'serve' && mode !== DEBUG_MODE;
  if (useReactRelease) process.env.NODE_ENV = 'production';

  // Vitest 僅跑純 JS 單元測試時不需 React / 自訂外掛；略過可避免程序結束時外掛佔用導致超時提示。
  const isVitest = Boolean(process.env.VITEST);

  return {
    plugins: isVitest ? [] : [useReactRelease ? null : react(), prdSaveImagePlugin()],
    ...(useReactRelease ? { oxc: { jsx: { runtime: 'automatic', development: false, refresh: false } } } : {}),
    root: '.',
    publicDir: 'public',
    assetsInclude: ['**/*.md'],
    server: {
      host: '127.0.0.1',
      port: 6001,
      // 埠被佔用時直接失敗，不自動改用 6002/6003，避免與約定埠不一致
      strictPort: true,
    },
    preview: {
      host: '127.0.0.1',
      port: 6001,
      strictPort: true,
    },
    test: {
      environment: 'node',
      include: ['src/**/*.test.js'],
    },
  };
});
