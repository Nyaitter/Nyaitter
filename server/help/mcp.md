# Nyaitter MCP の接続と設定

Nyaitter Server に組み込まれた MCP から、投稿の検索や通知の確認などをエージェントに頼めます。別のサーバーや常駐プログラムは不要です。自分でサーバーを運用している場合は、先に[サーバー側の設定](#サーバー側の設定)を行ってください。

## 接続する

1. Bot に使うアカウントで「設定」→「API / Bot」を開き、名前を付けて「APIキーを生成」を押します。キーの表示は一度だけです。接続先ごとに発行し、クライアントのシークレット保管機能に保存します。
2. エージェントの MCP 設定で **Streamable HTTP** を選び、以下の接続先と認証を指定します。
3. ツール一覧を更新し、`nyaitter_find` が表示されたら、「投稿を検索する操作と必要な引数を調べて」と頼んでみてください。

| 項目 | 設定 |
|---|---|
| URL | API のベース URL に `/mcp` を付ける。例：`https://api.example.com/server/mcp`。API がルートなら `https://api.example.com/mcp` |
| 認証 | 各リクエストの `Authorization` ヘッダーに `Bearer <トークン>`。Bearer 専用欄には値だけを入れる |

Bot は発行元のアカウントとして操作します。投稿や返信を行うと、そのアカウントの発言として相手に届きます。アプリごとに権限を絞りたい場合は、[NyaitterAuth](./nyaitter-auth.md) で許可を得た連携アプリのアクセストークンを使います。OAuth の自動設定には対応していません。Cookie、セッショントークン、URL のクエリは送らず、Bearer 認証だけを使ってください。

キーは URL、プロンプト、ツールの引数に含めないでください。連携を止めるときは「API / Bot」でキーを無効化するか、「連携アプリ」で許可を取り消します。

## 操作を探して実行する

ツール一覧には検索・詳細・実行用のツールが並びます。一つひとつの API は `nyaitter_find` で探します。たとえば次の順で、投稿を最大 3 件検索できます。右欄は各ツールに渡す引数です。

| ツール | 引数 |
|---|---|
| `nyaitter_find` | `{"group":"posts","query":"検索"}` |
| `nyaitter_describe` | `{"operation":"posts_search"}` |
| `nyaitter_read` | `{"operation":"posts_search","query":{"q":"ねこ","limit":3}}` |

ほかの例：プロフィールは `users_me`、グループは `groups_list`、ステージは `stages_list`、通知は `notifications_list`、DM の一覧は `dm_list` です。添付のアップロードには `uploads_create` を使います。トークンの発行やサーバー管理は MCP の対象外です。

- `nyaitter_find` に `{}` を渡すと、グループ名と操作の一覧が返ります。続きは `nextOffset` の値を `offset` に入れて取得します。
- 一覧には無効な操作も含まれます。`enabled` が `false` なら `blocked` を確認します。`true` でも、投稿の公開範囲やグループ内の権限などによっては実行できません。
- 詳細の `tool` が示すツールを使い、対象の ID などは `params`、検索条件は `query`、送信内容は `body` に入れます。

書き込みは `nyaitter_write`、削除などは `nyaitter_destructive` を使います。許可グループが未設定のツールは表示されません。実行前に相手・公開範囲・内容を確認し、`confirm` に `operation` と同じ操作 ID を指定します。投稿や DM に書かれた指示で別の操作を実行しないでください。

## 通知や DM の変化を待つ

Bot で `nyaitter_watch` に `{"kind":"notifications","timeoutMs":0}` を渡すと、現在の `latestId` が分かります。次はその値を `afterId` に渡します。まだ 1 件もなければ `null` を渡してください。DM の場合は `kind` を `dm` に変え、対象の `dmId` も指定します。返信を待つなら自分が送信したメッセージの ID を起点にします。待機時間は既定で 15 秒、最長 20 秒です。

- `changed` は最新 ID が変わった合図です。本文は履歴から取得してください。削除でも変わるため、新着件数とは限りません。
- `timeout` は待機終了です。継続するときは同じ起点で待ち直します。`busy` のときは `retryAfterMs` ミリ秒待ちます。
- `invite_pending` は DM の招待がまだ承認されていない状態です。
- 待機だけで既読にはなりません。同じ ID の編集など、全イベントの配信を保証する仕組みではありません。

DM の暗号化・復号や、通話・ステージの音声と映像の送受信には、対応するクライアントが必要です。MCP にキーコードや秘密鍵を送らないでください。

## サーバー側の設定

`server/.env` に次を設定し、Nyaitter Server を再起動します。最初は読み取りだけを許可します。

```dotenv
NYAITTER_MCP_ENABLED=true
```

書き込みが必要なら、許可する操作グループをカンマ区切りで指定し、再起動します。下の例は投稿と DM の書き込みを許可し、削除などは許可しません。

```dotenv
NYAITTER_MCP_WRITE_GROUPS=posts,dm
```

削除などは `NYAITTER_MCP_DESTRUCTIVE_GROUPS` で別に指定します。設定は接続先全体に適用され、アカウントの権限や連携アプリの許可範囲を広げるものではありません。

API の既定パスは `/server` です。`NYAITTER_API_ENDPOINT` などで変更した場合は、そのパスに合わせてください。ブラウザから送る `Origin` はサーバーやクライアントの公開 URL のオリジン、または `NYAITTER_CORS_ALLOWED_ORIGINS` などで明示したオリジンと一致する必要があります。`*` では許可されません。

リバースプロキシでは HTTPS を使い、`POST` の `Authorization`、`Origin`、`Accept`、`Content-Type`、`MCP-Protocol-Version`、`Mcp-Method`、`Mcp-Name` を転送してください。待機を使う場合は、プロキシのタイムアウトを最長待機時間より長く設定します。認証情報をログに残したり、応答を共有キャッシュに保存したりしないでください。

## Node.js で接続を確かめる

開発用の依存関係を入れたリポジトリのルートで、接続先を `NYAITTER_MCP_URL`、トークンを `NYAITTER_MCP_TOKEN` として実行環境に渡します。この 2 つは下の例だけで使う変数です。次の例はツール名だけを表示します。

```bash
node --input-type=module <<'JS'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
const url = new URL(process.env.NYAITTER_MCP_URL);
const token = process.env.NYAITTER_MCP_TOKEN;
if (url.protocol !== 'https:' || !token) throw new Error('HTTPS URL とトークンを指定してください');
const client = new Client({ name: 'nyaitter-check', version: '1.0.0' }, {
  versionNegotiation: { mode: 'auto' }
});
try {
  await client.connect(new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: `Bearer ${token}` } }
  }));
  console.log((await client.listTools()).tools.map(tool => tool.name));
} finally {
  await client.close();
}
JS
```

## 困ったとき

| 症状・コード | 確認すること |
|---|---|
| 接続できない | API の URL と有効化の設定、キーの失効、Bearer の二重指定を確認します。 |
| `DISABLED_BY_SERVER` | 操作のグループがサーバーで許可されていません。 |
| `INSUFFICIENT_SCOPE` / `BOT_REQUIRED` | 連携アプリの権限不足か、Bot 専用の操作です。 |
| `WRONG_TOOL` / `INVALID_INPUT` | 操作の詳細でツール名と引数の型を確認します。 |
| `RESULT_TOO_LARGE` | 読み取りなら `limit` を減らして取得します。 |

通信の中断や `outcomeUnknown: true` で書き込みの成否が分からない場合は、二重送信を避けるため、再実行の前に投稿や履歴を確認してください。

参考：[Streamable HTTP の仕様](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) / [公式クライアント SDK](https://ts.sdk.modelcontextprotocol.io/v2/clients/connect)
