// Worker の設定（cf と Vite の @cloudflare/vite-plugin が読む）。
//
// mode で分ける。`npm run dev`（vite）は development、`npm run build` と `npm run deploy`（cf deploy）は
// production（Deploy to Cloudflare のボタンも production）。
// - development: Access の値を空にし、.dev.vars の DEV_USER_EMAIL を利用者にする。D1、R2、Durable Object は
//   ローカル（.cloudflare/state）を使う
// - production: 下の定数の値を使う。DEV_USER_EMAIL は宣言しない（デプロイした Worker に載せない）
//
// D1 のマイグレーションは、@kanf/wema-kake の Worker が更新の後の最初の要求で自分で当てる。手で当てる手順は無い
import { bindings, defineConfig, exports } from 'cf/config';

// Cloudflare Access の設定（README の「Access の設定」）。**両方が空の間、画面と API は 500 を返す**
// （保護のない状態では開かない）
// 例: 'https://<team>.cloudflareaccess.com'（末尾の / は付けない）
const ACCESS_TEAM_DOMAIN = '';
// Access アプリケーションの AUD タグ
const ACCESS_AUD = '';
// このサイトのオリジン（例: 'https://wiki.example.com'）。付箋の中の絶対 URL のリンクを、ページ間の
// リンクとして拾うのに使う。空なら相対 URL（/p/<slug>）だけを拾う。メールで知らせる（README）なら、
// 文面のリンクにも使うので設定する
const SITE_ORIGIN = '';

export default defineConfig(({ mode }) => {
  const dev = mode === 'development';
  return {
    worker: {
      // この Worker の名前。workers.dev のホスト名にもなる（https://my-wiki.<account>.workers.dev）。
      // Deploy to Cloudflare のボタンで入れたときは、セットアップの画面で付けた名前が使われる
      name: 'my-wiki',
      compatibilityDate: '2026-10-01',
      entrypoint: './src/index.ts',
      // プレビュー用の URL（<version>-<name>.….workers.dev）は出さない。Access のアプリケーションは
      // 本番のホスト名にしか掛けないので、保護の外に同じ Worker の入口を作らない
      previewUrls: false,
      // 画面は @kanf/wema-kake のビルド済みのもの（vite.config.ts の publicDir）。
      // **runWorkerFirst は true のままにすること。** API に当たらないリクエストも Worker が受け、
      // 認証を通してから画面を返す。パスの一覧は @kanf/wema-kake が持つ
      assets: {
        notFoundHandling: 'single-page-application',
        runWorkerFirst: true,
      },
      // **バインディングの名前（DB / IMAGES / ASSETS）は変えないこと。** @kanf/wema-kake がこの名前で読む。
      // D1 と R2 は、名前も ID も書かない。最初のデプロイで、cf deploy（と Deploy to Cloudflare のボタン）が
      // 「<Worker の名前>-db」と「<Worker の名前>-images」を作り、次からはこの Worker に結び付いたものを使う。
      // **名前を書かないこと。** 同じ名前のものがアカウントにあると、cf はそれに結び付けるので、
      // 同じアカウントに作った別の Wiki と、データと画像を共有してしまう
      env: {
        ACCESS_TEAM_DOMAIN: bindings.text(dev ? '' : ACCESS_TEAM_DOMAIN),
        ACCESS_AUD: bindings.text(dev ? '' : ACCESS_AUD),
        SITE_ORIGIN: bindings.text(dev ? '' : SITE_ORIGIN),
        // ローカル開発の利用者（.dev.vars から読む）。Access の値が空で、ローカルのホスト名へのリクエストで
        // だけ使われる
        ...(dev ? { DEV_USER_EMAIL: bindings.secret() } : {}),
        // ページの一覧と全文検索の索引。スキーマは @kanf/wema-kake が持ち、Worker が自分で当てる
        DB: bindings.d1(),
        // 付箋に貼った画像
        IMAGES: bindings.r2(),
        ASSETS: bindings.assets(),
      },
      // ページごとの Durable Object。クラスは src/index.ts が再 export する PageDO。
      // binding は書かない（@kanf/wema-kake が ctx.exports.PageDO を使う）。
      // **クラス名と storage は変えないこと**（変えると、保存してあるページに届かなくなる）
      exports: {
        PageDO: exports.durableObject({ storage: 'sqlite' }),
      },
    },
  };
});
