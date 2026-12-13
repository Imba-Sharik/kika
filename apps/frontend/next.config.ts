import type { NextConfig } from "next";
import createNextIntlPlugin from 'next-intl/plugin';

const withNextIntl = createNextIntlPlugin('./src/i18n/request.ts');

const nextConfig: NextConfig = {
  // Скрыть N-индикатор в углу (мешает в Electron-оверлее)
  devIndicators: false,
  // Имя меняется при замене файла. Старые иллюстрации без хеша не кэшируем навсегда.
  async headers() {
    return [{
      source: '/english/:word/:stage(context|direct)-:hash([a-f0-9]{16}).webp',
      headers: [{ key: 'Cache-Control', value: 'public, max-age=31536000, immutable' }],
    }]
  },
};

export default withNextIntl(nextConfig);
