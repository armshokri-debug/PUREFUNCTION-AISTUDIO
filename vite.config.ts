import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig, loadEnv} from 'vite';
import { loadBrandPreview, renderPreviewHtml } from './scripts/tenants/brand-preview.mjs';

export default defineConfig(({ mode }) => {
  const preview = loadBrandPreview(process.env.PF_BRAND_PREVIEW_CONFIG, {
    ...loadEnv(mode, process.cwd(), 'VITE_'), ...process.env
  });
  return {
    define: { __PF_PREVIEW_BRAND__: JSON.stringify(preview?.brandName ?? '') },
    plugins: [
      react(), tailwindcss(),
      ...(preview ? [{
        name: 'isolated-brand-preview',
        transformIndexHtml: (html: string) => renderPreviewHtml(html, preview.brandName)
      }] : [])
    ],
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
