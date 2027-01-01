import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig, loadEnv} from 'vite';
import {isIOSMode, transformIOSHtml, validateIOSBuildEnv} from './scripts/ios/native-build-policy.mjs';

export default defineConfig(({mode}) => {
  const nativeIOS = isIOSMode(mode);
  if (nativeIOS) validateIOSBuildEnv(mode, {...loadEnv(mode, process.cwd(), 'VITE_'), ...process.env});
  // Short commit stamp carried by error monitoring events; "dev" outside CI.
  const release = (process.env.GITHUB_SHA ?? '').slice(0, 7) || 'dev';
  return {
    plugins: [
      react(),
      tailwindcss(),
      ...(nativeIOS ? [{
        name: 'pf-ios-local-shell',
        transformIndexHtml: (html: string) => transformIOSHtml(html, mode),
      }] : []),
    ],
    define: {
      __PF_BUILD__: JSON.stringify(release)
    },
    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname, '.'),
      },
    },
    server: {
      host: '0.0.0.0',
      port: 3000,
      allowedHosts: true as const,
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
