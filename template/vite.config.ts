// Worker を Vite で組み、開発サーバでも動かす（@cloudflare/vite-plugin）。
// Worker の設定は cloudflare.config.ts。ビルドの出力は .cloudflare/output（cf deploy がそのまま上げる）
import { cloudflare } from '@cloudflare/vite-plugin';
import { defineConfig } from 'vite';

export default defineConfig({
  // 画面は @kanf/wema-kake に入っているビルド済みのもの。ビルドで出力へ写され、Static Assets として上がる
  publicDir: 'node_modules/@kanf/wema-kake/dist/web',
  // .dev.vars は、プラグインが server.fs.deny に足すので、開発サーバは配らない（.env 系、証明書、
  // .git、.cloudflare なども同じ）。ここで deny を書くと Vite の既定の一覧を置き換えるので、書かない
  plugins: [cloudflare()],
});
