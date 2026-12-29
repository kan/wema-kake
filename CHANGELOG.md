# 変更履歴

このファイルには、利用側に届く変更を版ごとに書く。

書き方は [Keep a Changelog](https://keepachangelog.com/ja/1.1.0/) に、版の付け方は
[Semantic Versioning](https://semver.org/lang/ja/) に従う（0.x の間の付け方は AGENTS.md の「PR 運用」）。

## [Unreleased]

## [0.3.2] - 2026-12-29

### 変更

- `hono` を 5.0.5 に、`@modelcontextprotocol/server` を 2.6.0 に上げた。`hono` は、依存の範囲の下限も `^5.0.5` に上げた。5.0.5 で直った脆弱性のうち、GET のルートがストリームを返すときに HEAD の要求で本体が取り消されない問題（[GHSA-mw99-gmf7-9h45](https://github.com/honojs/hono/security/advisories/GHSA-mw99-gmf7-9h45)）は、画像を返す `/img/<key>` に当たる。このパスは Access の認証の後ろにあるので、認証を通っていない要求は届かない。5.0.3 と 5.0.5 で直ったほかの脆弱性の対象の機能は、wema-kake では使っていない。利用側のコードと設定の変更は要らない

### 修正

- 雛形の `vite.config.ts` から `server.fs.deny` を外した。`@cloudflare/vite-plugin` が `.dev.vars` などを自分で除外しているので、この指定は要らず、Vite の既定の一覧を古い写しで置き換えていた。0.3.0 と 0.3.1 の雛形から作ったリポジトリも、同じ `server` の指定を消してよい（[#159](https://github.com/kan/wema-kake/issues/159)）

## [0.3.1] - 2026-12-16

### 修正

- 雛形の `.dev.vars.example` を `.dev.vars.sample` に改名した。Deploy to Cloudflare のボタンは `.dev.vars.example` を読み、セットアップの画面に `DEV_USER_EMAIL` の欄を出して（値は見本の `dev@example.com` が入っていて、見えない）、デプロイした Worker に secret として載せていた。この値はローカルのホスト名への要求でしか使われないので、デプロイした Worker の動きは変わらない。ボタンで入れた人は（前の wrangler の雛形でも同じ）、ダッシュボードの Worker の「Settings」→「Variables and Secrets」で `DEV_USER_EMAIL` を消すとよい。リポジトリの `.dev.vars.example` も `.dev.vars.sample` に改名し、`.gitignore` の `!.dev.vars.example` の行を `!.dev.vars.sample` にする（[#148](https://github.com/kan/wema-kake/issues/148)）

## [0.3.0] - 2026-12-16

### 変更

- 雛形（`npx @kanf/wema-kake init` と Deploy to Cloudflare のボタン）を、wrangler（`wrangler.jsonc`）から Vite と [cf](https://developers.cloudflare.com/cf/)（`cloudflare.config.ts` と `vite.config.ts`）の構成へ切り替えた。開発サーバは `npm run dev`（vite、`http://localhost:5173`）、デプロイは `npm run deploy`（`cf deploy`）。D1 のマイグレーションは Worker が当てるので、`deploy:first` と `db:migrate` は無くなった。Access の値とサイトのオリジンは、`cloudflare.config.ts` の定数に書く。D1 と R2 は名前を書かず、最初のデプロイで `<Worker の名前>-db` と `<Worker の名前>-images` が作られる（同じアカウントにボタンで 2 つ目を作っても、別のものになる）。前の雛形から作ったリポジトリは、そのまま更新できる。移すときの手順は [docs/package.md](https://github.com/kan/wema-kake/blob/main/docs/package.md) の「wrangler の構成から移す」（[#148](https://github.com/kan/wema-kake/issues/148)）

## [0.2.1] - 2026-12-16

### 変更

- Durable Object の `PAGE` の binding を、書かなくてもよいようにした。無ければ、同じ Worker の `PageDO` を `ctx.exports` から使う（互換日付が 2025-11-17 以降のとき）。今の `wrangler.jsonc` の `PAGE` は、そのまま使える。雛形を Vite と cf の構成へ切り替えるための準備で、cf の設定では DO の binding に Worker の名前を書く必要があり、Deploy to Cloudflare のボタンで別の名前を付けると、その binding が別の Worker を指してしまうため（[#148](https://github.com/kan/wema-kake/issues/148)）

## [0.2.0] - 2026-12-15

### 追加

- 設定に `admins`（管理者の email の一覧）を足した。設定すると、MCP（`/mcp`）を使えるのは、管理者が認可したコネクタだけになり、ほかは 403 を返す。省くと、これまでどおり全員を管理者として扱う。雛形の README の「管理者を決める」（[#106](https://github.com/kan/wema-kake/issues/106)）
- AI（MCP）の操作と付箋に、そのコネクタを認可した人（委任者）を記録するようにした。付箋の作成者は「claude.ai（a さんの代理）」のように出る。`revert_operation` が「自分の操作」として取り消せるのは、同じクライアントで委任者も同じ操作だけになった。この版より前の AI の操作は委任者なしとして扱うので、`revert_operation` では取り消せない（画面の「操作の履歴」からは取り消せる）（[#106](https://github.com/kan/wema-kake/issues/106)）
- 管理者が、ページをロック（編集の禁止）できるようにした。ページの画面のメニューの「ページをロックする」から行う（管理者にだけ出る）。ロック中は、管理者も含めて誰も編集できず、画面は参照モードに固定される。表示名・色・期限の変更、削除、取り消し、付箋の移動、ゴミ箱からの復元も断る（HTTP の API は 423）。期限による付箋の自動削除も止まり、外した時刻から数え直す。MCP では読めるが、書き込みのツールは理由を返して断る。AI にはロックの設定と解除をさせない（[#107](https://github.com/kan/wema-kake/issues/107)）
- 付箋に「いいね」を付けられるようにした。付箋の下のボタンを押すと付き、もう一度押すと外れる。数と、付けた人（ボタンの説明）が分かる。付けても、付箋の書き込み者と更新日時は変わらず、操作の履歴にも残らない。MCP に `add_reaction` / `remove_reaction` を足し、`read_board` の付箋に数（`reactions`）を載せた（[#105](https://github.com/kan/wema-kake/issues/105)）
- 設定に `approval` を足した。`true` にすると、初めて来た人は承認待ちになり、管理者が承認するまで、ページと画像を読めない。管理者は、ヘッダーの利用者のアイコン（承認待ちの人数が付く）から利用者の画面を開き、承認と拒否をする。`admins` が要る。省くと、これまでどおり。D1 に `users` の表を足したので、`npm run deploy`（マイグレーションを当ててからデプロイ）で更新する。雛形の README の「利用者を承認制にする」（[#120](https://github.com/kan/wema-kake/issues/120)）
- 利用者ごとに、表示名とアイコンを設定できるようにした。ヘッダーの自分のアイコンから開く画面で設定する。付箋の作成者、いいねを付けた人、操作の履歴、AI の委任者（「claude.ai（a さんの代理）」）に表示名が出る。設定していなければ、これまでどおり email の `@` より前を出し、アイコンは名前の頭文字を色の付いた円で出す。email は名前の説明（ツールチップ）に残る。表示名は 32 文字まで、アイコンの画像はブラウザで 128px の正方形の WebP（書き出せないブラウザでは JPEG）に縮めてから上げる（64KB まで）。MCP の `read_board` の付箋に、作成者の表示名（`created_by_name`）を載せた。D1 に `profiles` の表を足したので、`npm run deploy` で更新する（[#121](https://github.com/kan/wema-kake/issues/121)）
- 付箋の下の作成者の表示に、その人のアイコンを出すようにした。AI の付箋は、委任者のアイコンを出す。いいねのボタンには、付けた人のアイコンを 3 個まで重ねて並べ、残りは「+n」で出す（[#122](https://github.com/kan/wema-kake/issues/122)）
- 付箋をドラッグしている途中や、大きさを変えている途中の動きを、同じページを開いているほかの人の画面でも出すようにした。これまでは、離した時点で一度に移っていた。途中の動きは保存せず、操作の履歴にも残らない（[#123](https://github.com/kan/wema-kake/issues/123)）
- 同じページを開いているほかの人のアイコンを、ヘッダーへ出すようにした。その人が選んでいる付箋を、その人の色の枠で囲み、本文を編集していれば「a が編集中」と出す。同じ付箋を同時に書き換えて、片方の変更が断られることを減らすため（[#124](https://github.com/kan/wema-kake/issues/124)）
- Cloudflare Email Service が使えるときは、メールで知らせるようにした。新しい人が承認待ちになったら管理者へ、承認したら本人へ、自分が作ったページにほかの人が付箋を足したら作った人へ送る。新しい付箋のメールは、プロフィールの画面で受け取ると決めた人にだけ、10 分ほどの間の付箋を 1 通にまとめて送る。メールは受け取る人の言語で書き（分からなければ `defaultLang`）、件名と差出人の名前にサイトの名前（`siteName`）を入れる。文面のリンクのために、vars の `SITE_ORIGIN` を設定する。`wrangler.jsonc` に `send_email` のバインディング（`EMAIL`）と vars の `EMAIL_FROM` を足したときだけ送り、無ければこれまでどおり。D1 の `profiles` に列を足したので、`npm run deploy` で更新する。雛形の README の「メールで知らせる」（[#131](https://github.com/kan/wema-kake/issues/131)）
- 雛形の README の「Access の設定」に、Muse のコールバック URL（`https://agent.meta.ai/api/hatch/oauth/callback`）を足した。Allowed redirect URIs に入れないと、Muse でコネクタを登録する途中で Access が `redirect_uri is not allowed by the account configuration` を返して断る。「MCP で書き込めるクライアントを限る」で並べる名前は `agent.meta.ai`

### 変更

- 付箋の書き込み者（付箋の下に出る名前と AI のアイコン）を、移動以外の変更をした人にした。本文、色、手で変えた大きさなどを変えると、変えた人が書き込み者になる。位置だけの変更と、内容に合わせて決まる大きさ（autoSize の幅と高さ、foldable の高さ）の変更では変わらない。他のページへの移動では、これまでどおり引き継ぐ。既存の付箋は、最初に作った人のまま（[#108](https://github.com/kan/wema-kake/issues/108)）
- `hono` を 5.0.1 に上げ、依存の範囲を `^5.0.1` にした。`jose` を 6.3.1 に、`@modelcontextprotocol/server` を 2.5.0 に上げた。利用側のコードと設定の変更は要らない
- ページを削除できるのを、そのページを作った人と管理者だけにした（ほかの人は 403。削除のボタンも出ない）。ゴミ箱を空にするのは管理者だけ。作った人は、ページができたときに記録する（AI が作ったページは委任者）。この版より前のページは、操作の履歴の最初の操作をした人を作った人とみなし、最初の操作が残っていないページと最初のページは、管理者だけが消せる。D1 の `pages` に列を足したので、`npm run deploy` で更新する（[#130](https://github.com/kan/wema-kake/issues/130)）
- D1 のマイグレーションを、Worker も自分で当てるようにした。更新した後の最初の要求で、まだ当たっていない分を当てる。記録は wrangler と同じ表（`d1_migrations`）に残すので、`npm run deploy` で当てた分は当て直さない。今の雛形の手順（`npm run deploy`）は、そのまま使える。雛形を Vite と cf の構成へ切り替えるための準備（[#148](https://github.com/kan/wema-kake/issues/148)）

## [0.1.11] - 2026-11-17

### セキュリティ

- `hono` を 4.13.18 に上げ、依存の範囲を `^4.13.18` にした。画像のアップロードの大きさの上限に使っている `bodyLimit()` で、小さく分けて送られた本文が上限の内側でもメモリを使い切ることがあった問題（[GHSA-39q9-qp46-w8xg](https://github.com/advisories/GHSA-39q9-qp46-w8xg)）の修正を含む

## [0.1.10] - 2026-11-14

### 変更

- 依存から `agents` を外した。MCP のハンドラを `@modelcontextprotocol/server` の `createMcpHandler` で作るようにした。`/mcp` の振る舞い（受ける MCP の版、`Origin` の検査、ツール）は変わらない（[#87](https://github.com/kan/wema-kake/issues/87)）

### 修正

- MCP の 2026-07-28 版のクライアントが `subscriptions/listen` を開くと、通知が来ないまま接続が開き続けていたのを直した。ツールの一覧の変更を通知しないと宣言し（`tools.listChanged: false`）、listen はすぐ閉じるようにした（[#89](https://github.com/kan/wema-kake/issues/89)）

## [0.1.9] - 2026-11-13

### 変更

- `jose` を 6.2.17 に、`hono` を 4.13.17 に上げた

## [0.1.8] - 2026-11-12

### 追加

- MCP の `auto_layout` に `order` を足した。付箋を並べる順を、付箋の id の列で指定できる。日付の子ページを日付順に並べる、のように付箋の内容で並べたいときに使う。`order` に無い付箋は、その後ろに今の位置の順で並ぶ

### 修正

- 自動整列（画面のボタンと MCP の `auto_layout`）で、同じ親の子が、今の位置の順ではなく接続線を引いた順に並ぶことがあったのを直した（`@kanf/wema` を 0.18.0 に上げた）

## [0.1.7] - 2026-11-10

### 変更

- `agents` を 0.33.0 に、`jose` を 6.2.15 に、`hono` を 4.13.16 に上げた

## [0.1.6] - 2026-11-05

### 変更

- `agents` を 0.32.0 に、`@modelcontextprotocol/server` を 2.4.0 に、`jose` を 6.2.14 に上げた

### セキュリティ

- MCP のクライアントの主体の名前（`agent:<名前>`）を redirect URI のホスト名から作る処理で、`-` が長く続くホスト名を与えると、照合の時間が長さの 2 乗で増えていた（CodeQL の `js/polynomial-redos`）。正規表現をやめ、長さに比例する時間で終わるようにした

### 内部

- リリースの準備を [tagpr](https://github.com/Songmu/tagpr) で行うようにした。リリース PR が版の更新とこのファイルの節を持ち、マージするとタグが打たれて npm へ publish される。GitHub Release の本文は、commit の一覧ではなく、このファイルのその版の節になる

## [0.1.5] - 2026-10-29

### 追加

- 付箋を消すと、すぐには消さずにゴミ箱のページ（スラッグは `trash`）へ移し、30 日後に消す。画面からの削除も、MCP の `delete_notes` も同じ。ゴミ箱からは、付箋を元のページの元の位置へ戻せる（#27）
- ページごとに、古い付箋を薄く表示して自動で消す設定を足した（しない / 7 日 / 30 日 / 90 日）。最後に更新した時刻から数え、期限を過ぎた付箋はゴミ箱へ移る（#27）
- 設定の `mcp` で、書き込めるクライアントを限れるようにした。`{ write: false }` でどのクライアントも読み取りだけ、`{ write: ['<名前>'] }` で並べたクライアントだけが書き込める（#30）

### 変更

- MCP のツールに、`readOnlyHint` に加えて `destructiveHint` / `idempotentHint` / `openWorldHint` の注釈を付けた（#31）
- MCP の `disconnect_notes` が、重複した id を断るようにした
- `@kanf/wema` を 0.17.0 に上げた

### セキュリティ

- `/mcp` でも Origin を検査し、自分のオリジンと一致しない要求を認証より前で 403 にする（MCP の仕様の DNS リバインディング対策）。CORS のヘッダーも付けない（#28）

### ドキュメント

- 雛形の README に、MCP の接続を切る手順と、止まるまでの時間を書いた（#29）

## [0.1.4] - 2026-10-27

### 変更

- `@kanf/wema` を 0.16.1 に、`agents` を 0.30.0 に上げた

### セキュリティ

- 雛形のロックの依存を更新し、body-parser / fast-uri / undici の脆弱性を解消した

## [0.1.3] - 2026-10-21

### 追加

- MCP に、付箋を他のページへ移す `move_notes` を足した

### 修正

- 画面で付箋を他のページへ移すと、作成者が移した人に変わっていた。サーバーが元のページから中身と作成者を読んで移すようにし、作成者を引き継ぐ。移している間に元のページで変わった付箋は、消さずに残して 409 で知らせる

## [0.1.2] - 2026-10-21

### 追加

- MCP に、ページを作る `create_page` と、ページを子ページとして移す `move_page` を足した。`create_page` は `parent` を指定すると、親のページに子ページの付箋も置く

### 修正

- publish のときに、`bin` のパスについて npm が警告を出さないようにした（#26）

## [0.1.1] - 2026-10-17

### 内部

- 雛形に `package-lock.json` を足した（Deploy to Cloudflare のボタンが `npm ci` で使う）。パッケージの中身は 0.1.0 と変わらない

## [0.1.0] - 2026-10-17

最初の公開版。利用側が雛形（`npx @kanf/wema-kake init`）から自分の Worker を作り、npm のこのパッケージを使ってデプロイする。

[0.3.2]: https://github.com/kan/wema-kake/releases/tag/v0.3.2
[0.3.1]: https://github.com/kan/wema-kake/releases/tag/v0.3.1
[0.3.0]: https://github.com/kan/wema-kake/releases/tag/v0.3.0
[0.2.1]: https://github.com/kan/wema-kake/releases/tag/v0.2.1
[0.2.0]: https://github.com/kan/wema-kake/releases/tag/v0.2.0
[0.1.11]: https://github.com/kan/wema-kake/releases/tag/v0.1.11
[0.1.10]: https://github.com/kan/wema-kake/releases/tag/v0.1.10
[0.1.9]: https://github.com/kan/wema-kake/releases/tag/v0.1.9
[0.1.8]: https://github.com/kan/wema-kake/releases/tag/v0.1.8
[0.1.7]: https://github.com/kan/wema-kake/releases/tag/v0.1.7
[0.1.6]: https://github.com/kan/wema-kake/releases/tag/v0.1.6
[0.1.5]: https://github.com/kan/wema-kake/releases/tag/v0.1.5
[0.1.4]: https://github.com/kan/wema-kake/releases/tag/v0.1.4
[0.1.3]: https://github.com/kan/wema-kake/releases/tag/v0.1.3
[0.1.2]: https://github.com/kan/wema-kake/releases/tag/v0.1.2
[0.1.1]: https://github.com/kan/wema-kake/releases/tag/v0.1.1
[0.1.0]: https://github.com/kan/wema-kake/releases/tag/v0.1.0
