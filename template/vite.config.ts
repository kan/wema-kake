// Worker を Vite で組み、開発サーバでも動かす（@cloudflare/vite-plugin）。
// Worker の設定は cloudflare.config.ts。ビルドの出力は .cloudflare/output（cf deploy がそのまま上げる）
import { cloudflare } from '@cloudflare/vite-plugin';
import { defineConfig } from 'vite';

export default defineConfig({
  // 画面は @kanf/wema-kake に入っているビルド済みのもの。ビルドで出力へ写され、Static Assets として上がる
  publicDir: 'node_modules/@kanf/wema-kake/dist/web',
  plugins: [cloudflare()],
  server: {
    fs: {
      // **.dev.vars を配らない。** Vite の root がこのディレクトリなので、塞がないと `GET /.dev.vars` に
      // 中身を返す。指定すると既定（.env 系、証明書、.git）を置き換えるので、それも並べる
      deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '.dev.vars', '.dev.vars.*'],
    },
  },
});
