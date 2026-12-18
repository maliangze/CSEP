import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'path';
import { readBundledRelease } from './scripts/bundled-release';

const candidatePins = process.env.SEP_NATIVE_CHAT_CANDIDATE_PINS;
const scheduledSmoke = process.env.SEP_NATIVE_CHAT_CANDIDATE_SCHEDULED_SMOKE === '1';
const standardStage = process.env.SEP_STANDARD_SCRIPT_STAGE;
if (standardStage !== undefined && (!isAbsolute(standardStage) || process.env.SEP_INTERNAL_NATIVE_CHAT_BUILD === '1' || candidatePins !== undefined || scheduledSmoke)) {
  throw new Error('Standard script resources require an absolute staging path and cannot be mixed with a candidate build.');
}
if (candidatePins !== undefined && (process.env.SEP_INTERNAL_NATIVE_CHAT_BUILD !== '1' || !isAbsolute(candidatePins))) {
  throw new Error('Native chat candidate pins require an absolute path and an internal build.');
}
if (scheduledSmoke && candidatePins === undefined) throw new Error('Scheduled smoke requires an internal candidate build.');
const internalScriptImages: unknown = process.env.SEP_INTERNAL_NATIVE_CHAT_BUILD === '1'
  ? JSON.parse(readFileSync(candidatePins ?? resolve(__dirname, '.release/native-chat-sandbox.images.json'), 'utf8'))
  : null;
const standardScriptImages: unknown = standardStage === undefined ? null
  : JSON.parse(readFileSync(resolve(standardStage, 'native-chat-sandbox.images.json'), 'utf8'));
const connectorPrimitives = [
  '/electron/data/write-chain.ts',
  '/electron/domain/connectors.ts',
  '/electron/errors/connector-storage-error.ts',
  '/src/shared/connectors.ts',
];

export default defineConfig({
  main: {
    define: {
      __SEP_NATIVE_CHAT_SCRIPT_IMAGES__: JSON.stringify(internalScriptImages),
      __SEP_STANDARD_SCRIPT_IMAGES__: JSON.stringify(standardScriptImages),
      __SEP_ISOLATED_NATIVE_CANDIDATE__: JSON.stringify(candidatePins !== undefined),
    },
    // Bundle the Markdown dependency graph: electron-builder can otherwise place
    // shared transitive packages (e.g. vfile-message) under an inaccessible sibling.
    plugins: [externalizeDepsPlugin({ exclude: ['react-markdown', 'remark-gfm', 'remark-parse', 'unified'] })],
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'electron/main.ts'),
          ...(scheduledSmoke ? { 'native-scheduled-smoke': resolve(__dirname, 'electron/bootstrap/native-scheduled-smoke.ts') } : {}),
          'speech-worker': resolve(__dirname, 'electron/runtime/speech-worker.ts'),
          'document-preview-worker': resolve(__dirname, 'electron/runtime/document-preview-worker.ts'),
        },
        output: {
          // Keep the lazy connector and its ASAR probe from importing the application entry for these pure modules.
          manualChunks: id => connectorPrimitives.some(path => id.replaceAll('\\', '/').endsWith(path))
            ? 'connector-primitives' : undefined,
          // The ASAR probe needs a stable worker path even when Rollup shares the chunk with other modules.
          chunkFileNames: chunk => chunk.moduleIds.some(id => id.replaceAll('\\', '/').endsWith('/electron/pi/sdk/pi-task-worker.ts'))
            ? 'chunks/pi-task-worker-[hash].js'
            : 'chunks/[name]-[hash].js',
        },
        // ws 的 bufferutil/utf-8-validate 是可选 peer 依赖，交给 Node 运行时加载，
        // 避免 Vite 将 ws 内部的可选 require 转成启动即抛错的 bundle。
        external: ['ws'],
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'electron/preload.ts'),
        },
      },
    },
  },
  renderer: {
    define: { __SEP_CURRENT_RELEASE__: JSON.stringify(readBundledRelease(__dirname)) },
    plugins: [react(), tailwindcss()],
    root: resolve(__dirname, 'src'),
    resolve: {
      alias: {
        '@': resolve(__dirname, 'src'),
        '@shared': resolve(__dirname, 'src/shared'),
      },
    },
    build: {
      rollupOptions: {
        input: resolve(__dirname, 'src/index.html'),
      },
    },
  },
});
