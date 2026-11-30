import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

const base = process.env.VITE_BASE_PATH ?? '/';

export default defineConfig({
  base,
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['icon.svg'],
      manifest: {
        name: 'govpdf-form — 行政PDF 入力フォーム自動生成',
        short_name: 'govpdf-form',
        description:
          '日本の行政申請書PDFから入力フォーム（AcroForm）を完全ローカルで自動検出・微調整して出力します。',
        theme_color: '#1a66db',
        background_color: '#f4f6f9',
        display: 'standalone',
        lang: 'ja',
        start_url: base,
        scope: base,
        icons: [
          {
            src: 'icon.svg',
            sizes: 'any',
            type: 'image/svg+xml',
            purpose: 'any maskable',
          },
        ],
      },
      workbox: {
        // Cache pdf.worker.min.mjs (~1.3MB) and app bundle (~1.2MB) for full offline usage
        maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
        globPatterns: ['**/*.{js,css,html,svg,mjs,ico,png}'],
      },
    }),
  ],
  optimizeDeps: {
    exclude: ['pdfjs-dist'],
  },
  build: {
    target: 'es2022',
  },
});
