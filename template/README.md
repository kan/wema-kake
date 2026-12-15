# my-wiki

[wema-kake](https://github.com/kan/wema-kake)（`@kanf/wema-kake`）で動く、付箋の Wiki です。Wiki の処理と画面はすべて `@kanf/wema-kake` にあり、このリポジトリが持つのは設定だけです。

| ファイル | 中身 |
| --- | --- |
| `src/config.ts` | サイトの名前、既定の言語、MCP を有効にするか、最初のページを作るか |
| `cloudflare.config.ts` | Worker の名前、バインディング、デプロイ先ごとの値（Access の設定、サイトのオリジン）。cf と Vite が読む |
| `vite.config.ts` | 開発サーバとビルドの設定。画面は `@kanf/wema-kake` のビルド済みのものを写す |
| `src/index.ts` | Worker の入口。設定を `@kanf/wema-kake` に渡すだけ |

D1 のマイグレーションは、更新の後の最初の要求のときに Worker が自分で当てます（記録は D1 の `d1_migrations`）。手で当てる手順はありません。

## ローカルでの開発

```sh
npm install
cp .dev.vars.example .dev.vars
npm run dev
```

`http://localhost:5173/` で開けます。ローカルでは Access を通らず、`.dev.vars` の `DEV_USER_EMAIL` が利用者になります（`cloudflare.config.ts` は、開発サーバのときだけ Access の値を空にし、`DEV_USER_EMAIL` を宣言します）。D1、R2、Durable Object のローカルのデータは `.cloudflare/state` に置かれます。

## 最初のデプロイ

Cloudflare のアカウントがあれば、ほかに要るものはありません。D1 と R2 は、`cf deploy` が最初のデプロイで作ります。名前は `<Worker の名前>-db` と `<Worker の名前>-images` です。アカウントに D1 か R2 がすでにあると、手元の `cf deploy` は、既存のものにつなぐか新しく作るかを聞きます。新しく作るほう（既定）を選んでください。

```sh
npx cf auth login
npm run deploy
```

Deploy to Cloudflare のボタンで入れたときは、ボタンがここまでを済ませています。

**デプロイしただけでは、まだ使えません。** Access を設定するまで、画面と API は 500 を返します（保護のない状態で公開しないためです）。続けて、下の「Access の設定」を行います。

## Access の設定

1. Cloudflare Zero Trust で、Access アプリケーション（Self-hosted）を 1 つ作る。宛先は Worker のホスト名だけ（パスは空）、ポリシーは Allow
2. チームドメイン（`https://<team>.cloudflareaccess.com`。末尾の `/` は付けない）と AUD タグを、`cloudflare.config.ts` の定数 `ACCESS_TEAM_DOMAIN` と `ACCESS_AUD` に書く。`npm run deploy` でデプロイし直す（ボタンで入れたときは、作られたリポジトリへ push すると Workers Builds がデプロイし直す）
3. MCP を使うなら、そのアプリケーションの Additional settings の「OAuth」で **Managed OAuth** を有効にし、Allowed redirect URIs に、つなぐクライアントのコールバックを入れる
   - claude.ai: `https://claude.ai/api/mcp/auth_callback`
   - ChatGPT: `https://chatgpt.com/connector_platform_oauth_redirect`
   - Muse: `https://agent.meta.ai/api/hatch/oauth/callback`
   - 手元のクライアント（Claude Code など）: Allow localhost clients と Allow loopback clients を有効にする
   - 定期タスクから使うなら、Grant session duration を 1 か月（上限）にする。既定のままだと、アプリケーションのセッションの長さで切れて、そのたびにコネクタの再認可が要る
4. 未ログインの `curl` で確かめる。Managed OAuth を有効にしていれば、`/api/session` と `POST /mcp` は 401 を返し、`WWW-Authenticate` に `resource_metadata` が入る

- **Worker 単位の保護（Worker の「Access」タブの「Protect this Worker behind Access」）は使わない。** WebSocket に対応していない
- **`/mcp` を Bypass にするアプリケーションを作らない。** Access を通らないリクエストには JWT が付かないので、Worker が 401 を返す

MCP のサーバーの URL は `https://<ホスト名>/mcp` です。

## MCP で書き込めるクライアントを限る

既定では、つないだクライアントは、付箋を書き換えるツールも含めて、すべてのツールを使えます。調べ物にだけ使うクライアントに書き込みを許したくないときは、`src/config.ts` の `mcp` を次のように書き、`npm run deploy` でデプロイし直します。

| 書き方 | 書き込みのツールを使えるクライアント |
| --- | --- |
| `mcp: true`（省いたときも同じ） | すべて |
| `mcp: { write: false }` | なし。どのクライアントも読み取りのツール（`list_pages`、`search_pages`、`read_board`）だけを使える |
| `mcp: { write: ['localhost'] }` | 並べたものだけ。ほかのクライアントは読み取りだけ |

- 並べる名前は、認可のリダイレクト先のホスト名です。claude.ai は `claude.ai`、ChatGPT は `chatgpt.com`、Muse は `agent.meta.ai`、手元のクライアント（Claude Code など）は `localhost`、ローカルでの開発（Access なし）は `local`。付箋の作成者や操作の履歴に出る `agent:<名前>` の部分と同じです
- `agent:claude.ai` や `https://claude.ai` のように、名前でない書き方は、Worker の起動の時点でエラーにします（黙って読み取りだけにはしません）
- 読み取りだけのクライアントには、書き込みのツールが一覧に出ません。名前を指定して呼ばれても断ります
- 区別できるのはクライアントの種類までです。同じ claude.ai の、別の接続（別のコネクタ）を分けることはできません。手元のクライアントも、すべて `localhost` になります

## 管理者を決める

`src/config.ts` の `admins` に email を並べると、その人たちが管理者になります。

```ts
admins: ['you@example.com'],
```

- MCP のコネクタを使えるのは、管理者が認可したものだけになります。管理者でない人が認可したクライアントは、`/mcp` で 403（`only administrators can use MCP`）になります。クライアントの登録と認可の画面は Access が受けるので止められませんが、ツールは使えません
- 省くと、Access を通ったすべての人を管理者として扱います（これまでと同じ動き）。`admins: []` なら、管理者はいません（MCP は誰も使えません）
- email の大文字と小文字は区別しません。`user:you@example.com` のような書き方は、Worker の起動の時点でエラーにします
- ローカルでの開発（Access なし）では、`.dev.vars` の `DEV_USER_EMAIL` で判定します
- 管理者は、ページの画面のメニューの「ページをロックする」で、ページの編集を禁止できます。ロック中は、管理者も含めて誰も編集できません（読むことはできます）。編集するには、ロックを外します。AI からは、ロックの設定も解除もできません
- AI の操作には、そのクライアントを認可した人（委任者）を記録します。付箋の作成者は「claude.ai（you さんの代理）」のように出ます。MCP の `revert_operation` が取り消せるのは、同じクライアントで、委任者も同じ操作だけです。管理者から外した人の AI の操作は、画面の「操作の履歴」から取り消せます

## 利用者を承認制にする

Access のポリシーをドメイン単位（`@example.com` など）で書くと、そのドメインの人は誰でも、管理者が知らないうちに使い始められます。`src/config.ts` で `approval: true` にすると、初めて来た人は承認待ちになり、管理者が承認するまで使えません。

```ts
admins: ['you@example.com'],
approval: true,
```

- `admins` に 1 人以上が要ります。省くか空にすると、Worker の起動の時点でエラーにします（承認できる人がいないため）
- 承認待ちの人には「承認を待っています」の画面だけが出ます。ページと画像は読めません
- 管理者のヘッダーには利用者のアイコンが出て、承認待ちの人がいれば人数が付きます。押すと利用者の画面が開き、承認と拒否ができます
- 承認済みの人を拒否すると、開いている画面も 30 秒ほどで使えなくなります。拒否した人は、もう一度承認を求められません（管理者が利用者の画面で承認に戻せます）
- **有効にすると、それまで使っていた人も承認待ちになります。** 有効にした後で、利用者の画面から承認してください。管理者は、いつも使えます
- 来る前の人を、先に承認できません。来る人を前もって絞るなら、Access のポリシーで絞ります

## メールで知らせる

Cloudflare Email Service（Workers Paid プランが要ります）でメールを送れるようにすると、次のときに知らせます。

- 新しい人が承認待ちになった（「利用者を承認制にする」を使っているとき）→ 管理者の全員へ
- 管理者が承認した → 本人へ
- 自分が作ったページに、ほかの人が付箋を足した → 作った人へ。プロフィールの画面（ヘッダーの自分のアイコン）で受け取ると決めた人だけ。10 分ほどの間の付箋を 1 通にまとめます

Cloudflare のダッシュボードの Email Service で、送信元にするドメインを登録してから、`cloudflare.config.ts` の `env` に次を足します。

```ts
EMAIL: bindings.sendEmail(),
EMAIL_FROM: bindings.text('notice@example.com'),
```

- `EMAIL_FROM` は、登録したドメインのアドレスにします
- バインディングと `EMAIL_FROM` の両方が無ければ、メールは送りません（プロフィールの画面にも設定が出ません）
- **`cloudflare.config.ts` の定数 `SITE_ORIGIN` に、サイトのオリジン（`https://wiki.example.com` の形）を入れてください。** 文面のリンクはここから作ります。空のときは、承認の 2 つはリクエストのオリジンで、新しい付箋のメールはそのページを開いているブラウザの接続のオリジンで補います。誰も開いていないページ（AI だけが書いたページなど）では、リンクがパスだけになり、押せません
- メールは、受け取る人の言語で書きます。新しい付箋のメールを受け取るかをプロフィールの画面で変えた人は、そのときの画面の言語です。承認待ちになった人には、初めて来たときの画面の言語で承認のメールを送ります。どちらも分からない人（プロフィールの画面を使ったことのない管理者など）には、設定の `defaultLang` の言語で書きます
- 送れなくても（送信の上限を超えたときなど）、承認や書き込みは失敗しません。送れなかったメールは送り直しません
- 開発サーバ（`npm run dev`）では、送らずにログへ出します

## MCP の接続を切る

MCP のクライアントは、Access が発行したアクセストークンで `/mcp` を呼びます。アクセストークンが切れると、リフレッシュトークンで新しいものを受け取ります。Worker は要求のたびに Access の JWT を確かめ、接続の状態を持たないので、Access がトークンを受け付けなくなった時点で止まります。

止まることが分かっている切り方は次の 2 つです。

| 切り方 | 止まる範囲 | 止まるまで |
| --- | --- | --- |
| Access のポリシーから利用者を外す | その利用者が認可した、すべてのクライアント | 発行済みのアクセストークンが切れるまで（Managed OAuth の設定の Access token lifetime。既定で 15 分）。発行済みのアクセストークンは期限まで使える。Access は、トークンを更新するたびにポリシーを評価し直す（Cloudflare の文書による。実際に外して確かめてはいない） |
| `src/config.ts` を `mcp: false` にして、`npm run deploy` でデプロイし直す | すべての利用者の、すべてのクライアント | デプロイが済んだ時点。`/mcp` は 404 を返す。MCP のクライアントのトークンでは、画面と API にも入れない |

- 止まるまでの時間を短くしたいなら、Access token lifetime を短くする（Cloudflare の文書の推奨は 5〜15 分）
- 利用者を外すときは、画面も止める。ポリシーから外したうえで、Zero Trust の Team & Resources > Users でその利用者を選び、Action > Revoke を選ぶ。ブラウザのセッションが取り消される。ポリシーから外さないと、また新しいセッションを作れる
- **どちらの切り方でも、発行済みのリフレッシュトークンが消えるとは限らない**（消えるかは確かめていない）。ポリシーに戻したり `mcp: true` に戻したりすると、リフレッシュトークンが切れるまで（Grant session duration）は、同じクライアントからまた使えるおそれがある。端末をなくしたときに、この 2 つで一時的に止めてから元に戻すと、なくした端末からも使えるようになるかもしれない

確かめていないことは次のとおりです。Cloudflare の文書にも書いていません。

- 特定のクライアント（claude.ai だけ、なくした端末だけ、など）の接続だけを切る方法
- Users の Revoke と、アプリケーションの「Revoke existing tokens」で、MCP のトークン（アクセストークンとリフレッシュトークン）も取り消されるか。文書は、ブラウザのセッションについてだけ書いている
- Allowed redirect URIs からクライアントのコールバックを外したとき、発行済みのトークンが使えなくなるか。外したクライアントの新しい登録は通らない
- Managed OAuth を無効にしたとき、発行済みのトークンがどうなるか
- claude.ai や ChatGPT でコネクタを消したとき、Access のトークンが取り消されるか。そのクライアントからの呼び出しは止まるが、トークンを取り消す要求をクライアントが送るかは分からない

## 更新

```sh
npm update @kanf/wema-kake
npm run deploy
```

`npm run deploy`（`cf deploy`）は、Vite でビルドしてから Worker をデプロイします。新しい版の D1 のマイグレーションは、デプロイの後の最初の要求で Worker が当てます。版ごとの変更と、利用側で要る作業は、wema-kake のリリースノートに書かれます。
