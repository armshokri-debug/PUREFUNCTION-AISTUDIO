import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig, loadEnv} from 'vite';
import { loadBrandPreview, renderPreviewHtml } from './scripts/tenants/brand-preview.mjs';
import { loadStagingBuild } from './scripts/tenants/staging-build.mjs';

export default defineConfig(({ mode }) => {
  const env = {...loadEnv(mode, process.cwd(), 'VITE_'), ...process.env};
  const staging = loadStagingBuild(env);
  const preview = loadBrandPreview(process.env.PF_BRAND_PREVIEW_CONFIG, env);
  const brand = staging ?? preview;
  return {
    define: {
      __PF_PREVIEW_BRAND__: JSON.stringify(brand?.brandName ?? ''),
      __PF_STAGING_ORIGIN__: JSON.stringify(staging?.appOrigin ?? ''),
      ...(staging ? {
        'import.meta.env.VITE_SUPABASE_URL': JSON.stringify(staging.backendOrigin),
        'import.meta.env.VITE_SUPABASE_ANON_KEY': JSON.stringify(staging.publicKey),
        'import.meta.env.VITE_ENABLE_SAFE_CLIENT_DELETE': JSON.stringify('false'),
        'import.meta.env.VITE_ENABLE_TEST_CLIENT': JSON.stringify('false')
      } : {})
    },
    plugins: [
      react(), tailwindcss(),
      ...(brand ? [{
        name: 'isolated-brand-preview',
        transformIndexHtml: (html: string) => renderPreviewHtml(html, brand.brandName, Boolean(staging))
      }] : []),
      ...(staging ? [{
        name: 'independent-staging-build',
        configResolved(config: {base: string; command: string}) {
          if (config.base !== '/' || config.command !== 'build') throw new Error('Staging candidate requires a root-hosted static build');
        }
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
