# sigw 設計書

sigw は、Org のメンバー3人で LLM のクレジットを分け合うためのゲートウェイです。誰か1人がプロバイダ(OpenAI、Anthropic、xAI、OpenRouter、TypeSafe)でクレジットを買い、そのキーを sigw に登録します。ほかのメンバーは sigw を通してそのキーで LLM を呼び出します。sigw は呼び出しごとに「誰が、何の目的で、誰のキーを使ったか」を記録し、毎月1日に、使った分を [Daichoo](https://github.com/4rtofl/Daichoo) の台帳に書き込みます。支払いの一覧は Daichoo がいつもどおり Discord に送ります。

## 1. 前提と方針

| 項目       | 決めたこと                                                                                          |
| ---------- | --------------------------------------------------------------------------------------------------- |
| メンバー   | 3人で固定。Discord のユーザー ID で識別し、Daichoo の台帳と同じ ID を使う                           |
| 動かす場所 | Cloudflare Workers(Paid プラン)。言語は TypeScript。DB は D1                                        |
| 最優先     | ストリーミングの速さ。応答の最初のバイトが届くまでの経路に、余計な待ちを入れない                    |
| API の形   | 各プロバイダの API をそのまま中継する。クライアントは base URL とキーを変えるだけ                   |
| 料金       | 応答に実費があれば使う(OpenRouter など)。なければ、トークン数 × 単価表                              |
| 精算       | 毎月1日 0:05(日本時間)に、前月分を「利用者 → キーの所有者」ごとに1行で Daichoo の台帳にコミットする |
| 為替       | 精算のときに USD/JPY を取得する。使ったレートは台帳の memo に残す                                   |
| 管理       | Web UI(Discord でログイン)と CLI。使用量は3人全員が全員分を見られる                                 |

## 2. 全体の構成

```
クライアント(SDK、Claude Code など)           Bobert(Discord の bot の Worker)
   │  Authorization: Bearer sgk_….sgu_…          │  Service Binding(entrypoint: BobertGateway)
   │  GitHub Actions は sgk_….sgg_…(4.6)         │
   ▼                                              ▼  x-api-key: sgk_…、x-sigw-user: Discord ID
Cloudflare Worker「sigw」(Web UI・API は portal.sigw.4rtofl.org、中継は si.sigw.4rtofl.org、
                         CLI のインストールスクリプトは cli.sigw.4rtofl.org)
   ├─ /openai/*  /anthropic/*  /xai/*  /openrouter/*  /typesafe/*   … 中継(src/proxy/)
   ├─ /sigw/github/token                                            … GitHub Actions の OIDC トークンの取り替え(src/proxy/github.ts)
   ├─ /api/*                                                        … Web UI と CLI が使う JSON API(src/api/)
   ├─ /auth/*                                                       … Discord OAuth(src/web/auth.ts)
   ├─ それ以外                                                      … Web UI(ui/ をビルドしたもの。Static Assets が返す)
   ├─ D1「sigw」                                                    … キー、使用量、価格表、精算の記録
   ├─ Cron(毎日)                                                   … 価格表の同期、毎月1日の精算
   └─ Cron(5分ごと)                                                … Managed Agents のセッションの使用量を読む
          │
          ├─ Anthropic の GET /v1/sessions/{id}
          ├─ LiteLLM の価格表(GitHub の raw)
          ├─ 為替 API(Frankfurter、予備に open.er-api.com)
          └─ GitHub App として 4rtofl/Daichoo の ledger/YYYY-MM.tsv にコミット
```

## 3. キーの種類

sigw には5種類のキーと資格情報があります。

| 名前              | 形              | 何に使うか                                       | 誰が持つか                                           |
| ----------------- | --------------- | ------------------------------------------------ | ---------------------------------------------------- |
| プロバイダキー    | `sk-…` など     | プロバイダの本物のキー。sigw の中だけで使う      | 購入者が sigw キーに登録する。登録後は誰にも見えない |
| sigw キー         | `sgk_` + 32文字 | 「どのプロバイダキーを、何の目的で使うか」を表す | 利用者が自分で発行する。3人全員が使える              |
| 個人トークン      | `sgu_` + 32文字 | 「誰が使ったか」を表す                           | 1人がいくつでも、名前を付けて発行できる(3.4)         |
| CLI トークン      | `sgc_` + 32文字 | CLI から管理 API を使う                          | 1人がいくつでも発行できる                            |
| GitHub のトークン | `sgg_` + 32文字 | GitHub Actions で「誰が使ったか」を表す(4.6)     | ワークフローが OIDC トークンと取り替える。6時間まで  |

Web UI と CLI では、プロバイダキーを「API キー」と呼びます。API キーは sigw キーごとに登録し、ほかの sigw キーとは共有しません(3.2)。

### 3.1 呼び出しのときの認証

クライアントは、sigw キーと個人トークンを `.` でつないだ文字列を API キーとして使います。

```
sgk_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx.sgu_yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy
└──────── 目的(sigw キー) ────────┘ └──────── 誰か(個人トークン) ────────┘
```

- `Authorization: Bearer …` と `x-api-key: …` のどちらでも受け付ける。Anthropic の SDK は `x-api-key` を、OpenAI の SDK は `Authorization` を使うため
- sigw キーだけ、または個人トークンだけでは呼び出せない。必ず利用者が決まる
- 認証には、どちらもハッシュ(SHA-256)を使う。個人トークンは、DB にハッシュだけを保存し、発行したときに一度だけ画面に出す
- sigw キーは、ハッシュのほかに、暗号化したトークンも保存する。発行したあとでも、Web UI で表示できる(3.2)
- Bobert からの代理の呼び出しは、個人トークンを使わない(4.5)
- GitHub Actions からは、個人トークンの代わりに GitHub のトークン(`sgg_…`)を `.` でつなぐ(4.6)

### 3.2 sigw キーの設定

| 設定                     | 中身                                                                                        |
| ------------------------ | ------------------------------------------------------------------------------------------- |
| API キー                 | 中継に使うプロバイダキー。同じプロバイダに何本でも登録できる。発行後も変えられる            |
| 目的                     | 自由な名前(例「記事要約バッチ」)                                                            |
| 使えるモデル             | 空なら制限なし。`*` を使ったパターンを並べられる(例 `claude-sonnet-*`)                      |
| 月の上限額(USD)          | 3人と、全プロバイダの合計。日本時間の月ごとに数える。空なら上限なし                         |
| 有効期限                 | この時刻を過ぎると使えない。空なら期限なし                                                  |
| Org ユーザーを識別する   | 入れると、個人トークンでは呼べず、Bobert(4.5)と GitHub Actions(4.6)からだけ呼べる。外せない |
| Daichoo の精算に含めない | 入れると、この sigw キーの使用量を、精算に入れず、Daichoo の台帳にも書かない(6)。外せる     |

- 使えるモデルの制限と有効期限は、sigw キーごとに1つ。どのプロバイダの呼び出しにも同じ設定が効く
- 発行は誰でもできる。Web UI では、発行するときに API キーを1つ以上入れる。API(と CLI の `sigw keys create`)は API キーなしでも発行でき、あとから登録する
- API キーは、登録した sigw キーだけのもの。API キーを貼り付けるたびに `provider_keys` に新しい行を作り、その sigw キーにだけ結び付ける(`sigw_key_providers`)。名前(`label`)には sigw キーの目的を入れる。画面には出さない
- API キーを登録した人が、そのキーの所有者になる。精算では、所有者がおごった人になる(6)
- API キーは、同じプロバイダのものでも、1つの sigw キーに何本でも登録できる。中継では、呼び出しごとに選ぶ(4.7)
- 「Org ユーザーを識別する」(`sigw_keys.delegated_only`。API では `delegatedOnly`)は、sigw キーの設定。発行のときにも、あとからの変更でも入れられるが、外せない(4.5)。0011 より前は API キーごとの「代理専用」だった
- 「Daichoo の精算に含めない」(`sigw_keys.settlement_excluded`。API では `settlementExcluded`)も、sigw キーの設定。発行のときにも、あとからの変更でも、入れたり外したりできる。使用量の記録と、月の上限額の判定は変わらない。中継では見ないので、変えた結果は精算のときに効く(6)
- できる人は、することごとに違う
  - 設定の変更、無効化、削除、トークンの表示は、sigw キーを発行した人だけ(`canEditSigwKey`。API の応答の `editable`)
  - API キーを足すのは、メンバーなら誰でも。ほかの人が発行した sigw キーにも、自分のキーを足せる
  - API キーを差し替え・外すのは、そのキーを登録した人と、sigw キーを発行した人(`canEditProviderKey`。API の応答の `providerKeys[].editable`)。足しただけで、sigw キーやほかの人のキーまで変えられないようにするため
  - 無効にした sigw キーの API キーは、誰も変えられない
- 差し替えると、新しいキーを結び付け、前のキーは外して削除する(3.3)。外したキーも削除する。最後の1つも外せる。外すと、状態は「API キーが未登録」になる
- 同じプロバイダに2本以上あるときは、1本ずつ選んで差し替えたり外したりする。差し替えても、登録した順は変わらない
- 登録・差し替え・外した結果が中継に届くまで、最大30秒かかる(4.3)
- 0009 より前に無効にしたプロバイダキーは、そのまま残る。そのプロバイダだけを呼べない。新しく無効にする操作はない

API は次のとおりです。キーそのものは返さず、末尾4文字(`keyLast4`)だけを返します。

| API                                                      | 中身                                                                                                                                                                                                     |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/sigw-keys`                                    | 発行。`apiKeys: [{ provider, apiKey }]` で API キーも登録する。`delegatedOnly` で Org ユーザーを識別する。`settlementExcluded` で Daichoo の精算に含めない。前の CLI の形(`providerKeyIds`)は 400 で断る |
| `PATCH /api/sigw-keys/:id`                               | 設定の変更。`delegatedOnly` を送らなければ変えない。`true` にしたキーに `false` を送ると 400。`settlementExcluded` も、送らなければ変えない                                                              |
| `POST /api/sigw-keys/:id/providers/:provider`            | API キーを足す(本文は `apiKey`)。登録済みでも、もう1本足す                                                                                                                                               |
| `PUT /api/sigw-keys/:id/providers/:provider`             | そのプロバイダの API キーを登録する(本文は `apiKey`)。登録済みなら差し替える。2本以上あれば 400                                                                                                          |
| `DELETE /api/sigw-keys/:id/providers/:provider`          | そのプロバイダの API キーを外して削除する。登録していなければ何もしない。2本以上あれば 400                                                                                                               |
| `PUT /api/sigw-keys/:id/provider-keys/:providerKeyId`    | API キーを1本選んで差し替える(本文は `apiKey`)                                                                                                                                                           |
| `DELETE /api/sigw-keys/:id/provider-keys/:providerKeyId` | API キーを1本選んで外し、削除する                                                                                                                                                                        |
| `POST /api/sigw-keys/:id/token`                          | sigw キーのトークンを返す(`{"token": "sgk_…"}`)。下の「トークンの表示」                                                                                                                                  |

API キーごとの `delegatedOnly: true`(0011 より前の CLI の `--delegated-only`)は、400 で断ります。黙って無視すると、Bobert の Vault のあるワークスペースのキーを、個人トークンで使えるキーとして登録してしまうためです。

Web UI では、API キーの入力欄の名前(「Anthropic の API キー」など)を、そのプロバイダの API キーを発行する画面へのリンクにしています(`ProviderSpec.keysUrl`。`GET /api/me` の `providers[].keysUrl`)。

#### トークンの表示

sigw キーのトークンは、発行したあとでも、Web UI のキーの詳細の「表示」で見られます。トークンを控え忘れたときに、sigw キーを発行し直して API キーを登録し直さなくて済むようにするためです。

- 発行のときに、トークンを `KEY_ENCRYPTION_SECRET` で暗号化して `sigw_keys.encrypted_token` に保存する(プロバイダキーと同じ AES-GCM)。中継の認証には、今までどおりハッシュ(`token_hash`)だけを使う
- 見られるのは、sigw キーを変えられる人(`editable`)だけ。ほかの人には 403 を返す
- 一覧と詳細の応答には、トークンを入れない。表示できるかどうか(`tokenRevealable`)だけを返し、トークンは「表示」を押したときに `POST /api/sigw-keys/:id/token` で受け取る。GET にしないのは、Cookie のセッションでは、同じサイトからの要求だけを通すため(7)
- 無効にした sigw キーでも見られる。削除した sigw キーは、暗号化したトークンも消すので見られない(3.3)
- 0012 より前に発行した sigw キーは、ハッシュしか残っていないので表示できない(`tokenRevealable` が `false`。API は 400)。トークンが分からなくなったときは、新しい sigw キーを発行する
- CLI には、トークンを表示するコマンドはない

前のプロバイダキーの API(`/api/provider-keys*`)と、プロバイダキーを足し外しする API(`POST /api/sigw-keys/:id/provider-keys` など)は、0009 でなくしました。前の CLI からは使えないので、`sigw update` で最新の版にします。

### 3.3 キーの削除

sigw キーは、Web UI・API・CLI で削除できます。API キーは、sigw キーから外したとき、差し替えたとき、sigw キーを削除したときに削除します。削除は元に戻せません。

削除しても、行は消しません。過去の使用量に名前を出すためです。消すのは秘密の値だけで、行には削除した時刻(`deleted_at`)を入れます。

| キー                     | 消すもの                                                                                                                        | 残すもの             | ほかに変わること                                                              |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------- | -------------------- | ----------------------------------------------------------------------------- |
| API キー(プロバイダキー) | 暗号化したキー(`encrypted_key` を空の文字列にする)                                                                              | 名前、末尾4文字      | 無効にし、sigw キーから外す                                                   |
| sigw キー                | トークンのハッシュ(`token_hash` を `deleted:` と ID をつないだ値にする)と、暗号化したトークン(`encrypted_token` を NULL にする) | 目的、トークンの末尾 | 無効にし、登録した API キーを外して削除する。無効にした sigw キーも削除できる |

- sigw キーを削除できる人は、無効化と同じ(3.2)
- 削除したキーは、キーの一覧(Web UI と CLI)に出さない。sigw キーの詳細を引くと 404 になり、設定の変更もできない
- 中継と `GET /sigw/key` では、削除した sigw キーを無効なキーとして扱う。削除した API キーは、登録していないプロバイダと同じになる(`deleted_at` で除くので、暗号化したキーが残っていても使わない)。手元のキャッシュがあるので、中継に届くまで最大30秒かかる(4.3)
- Managed Agents のセッションが動いている(5.3 で読むのをやめていない)API キーを削除するときも、断らない。外して `deleted_at` を入れ、一覧と中継からはすぐ消す。ただし、暗号化したキーはセッションが終わるまで残す。Cron がこのキーで、セッションの使用量を読むためである。5分ごとの Cron が、セッションを読んだあとで、動いているセッションがなくなった削除済みのキーから暗号化したキーを消す(`purgeDeletedProviderKeys`)。前は 409 で削除を断っていたが、その応答はなくした
- 0009 より前に、2つ以上の sigw キーに結び付いたプロバイダキーは、そのまま使える。どれか1つの sigw キーで差し替えたり外したりしても、ほかの(削除していない)sigw キーに結び付いているあいだは削除しない
- 使用量の画面と `sigw usage --by key` では、削除した sigw キーを「目的(削除済み)」と書く。名前は `GET /api/sigw-keys?includeDeleted=1` で受け取る。このときだけ、削除したキーも `deletedAt` を付けて返す
- 精算は `usage_events` の `owner_id` で数えるので、削除しても変わらない

API は、sigw キーの削除が `POST /api/sigw-keys/:id/delete` です。`DELETE /api/sigw-keys/:id` は、前の CLI(`sigw keys revoke`)が呼ぶので、今までどおり無効にするだけです。

### 3.4 個人トークン

個人トークンは、1人がいくつでも発行できます。使う場所(ノート PC の Claude Code、サーバーのバッチなど)ごとに分けておけば、1つが漏れても、そのトークンだけを発行し直すか削除すれば済みます。どのトークンで呼んでも、利用者は同じ人になります。

- 発行するときに名前を付ける。名前は空にできない(60文字まで)。あとから変えられる
- トークンは発行したときに一度だけ返す。一覧では、見分け用の短い文字列(`sgu_AbC…xYz`)だけを出す
- 「発行し直す」と、名前はそのままで新しいトークンになり、古いトークンは使えなくなる
- 削除すると、そのトークンは使えなくなる。使用量は利用者で記録しているので、削除しても変わらない
- 自分のトークンしか見えず、変えられない
- 発行し直したり削除したりしても、手元のキャッシュがあるので、中継に届くまで最大30秒かかる(4.3)
- Web UI では「設定」の一覧から発行し、各行の「編集」で開くシートで、名前の変更・発行し直す・削除をする
- 0010 より前の個人トークン(1人1つ)は、「個人トークン」という名前で `personal_tokens` に移した。そのまま使える

| API                                    | 中身                                                                                 |
| -------------------------------------- | ------------------------------------------------------------------------------------ |
| `GET /api/personal-tokens`             | 自分の個人トークンの一覧                                                             |
| `POST /api/personal-tokens`            | 発行。本文は `name`。`id` と `token` を返す                                          |
| `PATCH /api/personal-tokens/:id`       | 名前を変える。本文は `name`                                                          |
| `POST /api/personal-tokens/:id/rotate` | 発行し直す。新しい `token` を返す                                                    |
| `DELETE /api/personal-tokens/:id`      | 削除する                                                                             |
| `POST /api/me/personal-token`          | 前の CLI(`sigw personal-token`)が呼ぶ。どれを発行し直すか決められないので 400 で断る |

## 4. 中継(ストリーミングを速くするために)

### 4.1 経路

| パス            | 転送先                        | プロバイダキーの渡し方  |
| --------------- | ----------------------------- | ----------------------- |
| `/openai/*`     | `https://api.openai.com/*`    | `Authorization: Bearer` |
| `/anthropic/*`  | `https://api.anthropic.com/*` | `x-api-key`             |
| `/xai/*`        | `https://api.x.ai/*`          | `Authorization: Bearer` |
| `/openrouter/*` | `https://openrouter.ai/*`     | `Authorization: Bearer` |
| `/typesafe/*`   | `https://api.typesafe.ai/*`   | `Authorization: Bearer` |

例: OpenAI の SDK は `base_url = https://si.sigw.4rtofl.org/openai/v1`、Claude Code は `ANTHROPIC_BASE_URL=https://si.sigw.4rtofl.org/anthropic`。

中継のパスは、どのドメインでも受け付けます。`si.sigw.4rtofl.org`(`PROXY_HOST`)では中継だけを受け付け、画面・API・ログインのパスは 404 にします。このため、Static Assets よりも先に、すべてのリクエストを Worker が受けます(`assets.run_worker_first: true`)。

### 4.2 1回の呼び出しの流れ

1. ヘッダーから sigw キーと個人トークン(か GitHub のトークン)を取り出し、それぞれのハッシュを計算する
2. sigw キーの設定、結び付いたプロバイダキー(復号済み)、個人トークンの持ち主、今月の使用額を、**isolate のメモリのキャッシュ**から引く。なければ D1 から読む(読み取りはレプリカで足りるので、D1 の Sessions API で最寄りから読む)
3. sigw キーが「Org ユーザーを識別する」で、個人トークンで呼ばれたなら 403 で断る。パスのプロバイダ(`/anthropic` など)に結び付いたプロバイダキーを選ぶ。結び付いていなければ 400 で断り、この sigw キーで呼べるプロバイダを伝える。そのプロバイダキーが無効なら 401 で断る。ほかのプロバイダのプロバイダキーの状態は見ない
4. 有効期限、上限額、モデルの制限を確かめる。だめならプロバイダと同じ形のエラーを返す(OpenAI・xAI・OpenRouter は `{"error": {"message", "type", "code"}}`、Anthropic は `{"type": "error", "error": {"type", "message"}}`、TypeSafe は `{"detail": "…"}`)
5. リクエストを転送する。本文に手を入れるのは次の場合だけ
   - OpenAI・xAI の `/chat/completions` で `stream: true` のとき、`stream_options.include_usage = true` を足す(最後のチャンクで使用量を受け取るため)
   - OpenRouter では `usage.include = true` を足す(使用量と実費を受け取るため)
6. 応答の本文を `tee()` で2つに分け、片方を**そのまま**クライアントに返す。もう片方は `ctx.waitUntil` の中で読み、使用量を取り出して D1 に書く

応答を返すまでに待つのは、キャッシュがないときの D1 の読み取り1回(並列)と、プロバイダの応答だけです。使用量の解析と書き込みは、クライアントへの転送と並んで進み、転送を遅らせません。

### 4.3 キャッシュと、その影響

| キャッシュ                 | 有効な時間 | 影響                                                                                                              |
| -------------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------- |
| sigw キーと API キーの設定 | 30秒       | 無効化や削除、設定の変更、API キーの登録・差し替え・外すが、ほかの isolate に届くまで最大30秒かかる               |
| 個人トークン               | 30秒       | 発行し直した古いトークンや、削除したトークンが、最大30秒使える                                                    |
| GitHub のトークン          | 30秒       | 期限が切れたトークンが、最大30秒使える                                                                            |
| 今月の使用額               | 30秒       | 同じ isolate の中では、呼び出しのたびに使用額を足していく。上限額は、最大でおよそ30秒分の使用だけ超えることがある |

30秒を過ぎた値は、手元の値で応答しながら裏で D1 から読み直します(stale-while-revalidate)。10分を過ぎた値は使わず、読み直すのを待ちます。見つからなかった結果は5秒だけ覚えておくので、発行したばかりのキーはすぐに使えます。

上限額をきっちり守るより、応答を待たせないことを優先しています。

### 4.4 応答の扱い

- `Content-Encoding` と `Content-Length` は外して返す(fetch が展開した本文を返すため)
- クライアントが途中で切断しても、`tee()` のもう片方は読み続けるので、多くの場合は最後の使用量まで受け取れる。受け取れなかったときは、届いた分だけを記録し、`incomplete` の印を付ける
- バッチ API(`/v1/batches`、`/v1/messages/batches`)は、使用量を呼び出しのときに受け取れないので、403 で断る

### 4.5 Bobert からの代理の呼び出し

[Bobert](https://github.com/4rtofl/Bobert)(同じ Cloudflare アカウントの Discord の bot)は、利用者のプロバイダキーを持たず、LLM の呼び出しをすべて sigw に通します。Bobert は3人の代わりに呼び出すので、「誰が使ったか」は個人トークンではなく、Bobert から受け取ります。

入口は、名前付きのエントリポイント `BobertGateway`(`WorkerEntrypoint`、`src/index.ts`)です。名前付きのエントリポイントは公開のドメインからは届かないので、Service Binding でしか呼べません。Bobert の `wrangler.jsonc` には、次の設定を入れます。

```jsonc
"services": [{ "binding": "SIGW", "service": "sigw", "entrypoint": "BobertGateway" }]
```

Bobert は `env.SIGW.fetch(url, init)` で呼びます。パスは公開の入口と同じです(例 `https://sigw/anthropic/v1/messages`)。ホストは見ません。

| ヘッダー                               | 中身                                           |
| -------------------------------------- | ---------------------------------------------- |
| `x-api-key` か `Authorization: Bearer` | sigw キー(`sgk_…`)だけ。個人トークンは付けない |
| `x-sigw-user`                          | 呼び出しを頼んだ利用者の Discord ID            |

- 名乗れるのは `users` にいる人だけ。いなければ、プロバイダと同じ形の 401 を返す
- `x-sigw-user` はプロバイダに転送しない。公開の入口では、このヘッダーを無視する(利用者は個人トークンで決める)
- それ以外の確かめ方(プロバイダキーの選び方、有効期限、上限額、モデルの制限)と記録は、公開の入口と同じ。`usage_events.via` に `bobert` を入れ、Web UI と CLI の呼び出しの一覧で「Bobert」の印を出す

#### sigw キーの問い合わせ(`GET /sigw/key`)

Bobert は、登録する sigw キーを確かめ、モデルのメニューを決めるために、`BobertGateway` の `GET /sigw/key` を呼びます。ホストは見ません。

| ヘッダー                               | 中身                                                                              |
| -------------------------------------- | --------------------------------------------------------------------------------- |
| `x-api-key` か `Authorization: Bearer` | sigw キー(`sgk_…`)                                                                |
| `x-sigw-user`                          | 付けなくてよい。付けたときは、`users` にいる人の Discord ID でなければ 401 にする |

成功すると、200 で次の JSON を返します。

```json
{ "last4": "abcd", "providers": ["anthropic", "openrouter", "typesafe"] }
```

- `last4` は sigw キーの末尾4文字
- `providers` は、結び付いたプロバイダキーのうち、無効になっていないもののプロバイダ。並びは openai、anthropic、xai、openrouter、typesafe の順。「Org ユーザーを識別する」の sigw キーでも同じ(`BobertGateway` からは使えるため)
- プロバイダキーそのものと、その末尾4文字は返さない
- sigw キーがない、無効にした、削除した、有効期限が切れたときは、401 で `{"error": {"type": "authentication_error", "message": "[sigw] …"}}` を返す。メンバーでない `x-sigw-user` も同じ形の 401 にする
- キャッシュを使わず、D1 から読む。そのため、中継(最大30秒のキャッシュ)より先に、変更が見える
- 公開の入口では、どのドメインでも 404 にする

#### Org ユーザーを識別する sigw キー(代理専用)

sigw キーは「Org ユーザーを識別する」にできます(`sigw_keys.delegated_only`)。この sigw キーは、個人トークン(`sgk_….sgu_…`)では 403 で断り、利用者を呼び出し元が伝える `BobertGateway`(4.5)と GitHub Actions(4.6)からだけ使えます。どのプロバイダの呼び出しでも同じです。発行のときにも、あとからでも入れられますが、外せません。Bobert は、この設定がない sigw キーも今までどおり使えます。

この設定がある理由は、Bobert の Managed Agents が、利用者ごとの Vault(GitHub のトークン)をそのワークスペースに置くためです。同じワークスペースのキーを個人トークンで使えると、メンバーがほかの人の Vault を付けたセッションを作れてしまいます。そのため、Anthropic では、キーの持ち主が Bobert 専用のワークスペースを作り、そこで発行したキーをこの sigw キーに登録します。

GitHub Actions のワークフローは、リポジトリに書き込める人なら誰でも中身を書けます。そのため、Vault のあるワークスペースのキーを登録した sigw キーを GitHub Actions で使うと、ワークフローの中でほかの人の Vault を付けたセッションを作れます。Bobert 用のキーと GitHub Actions 用のキーは、分けておくことを勧めます。

0011 より前は、API キー(プロバイダキー)ごとの「代理専用」(`provider_keys.delegated_only`)でした。0011 で、代理専用の API キーを1つでも登録していた sigw キーを、sigw キーごと「Org ユーザーを識別する」にしました。そうした sigw キーでは、代理専用でなかったほかのプロバイダも、個人トークンでは呼べなくなります。`provider_keys.delegated_only` は、0011 からは使いません。

### 4.6 GitHub Actions からの呼び出し

Org のリポジトリの GitHub Actions(Claude Code の Action など)から、「Org ユーザーを識別する」の sigw キーで呼ぶと、ワークフローを動かしたメンバーを利用者として記録します。メンバーは個人トークンを secrets に置かなくて済み、誰が使ったかも分かります。

1. ワークフローが、GitHub の OIDC トークン(audience は `sigw`)を取る。ジョブに `permissions: id-token: write` が要る
2. `POST /sigw/github/token` に、sigw キー(`Authorization: Bearer sgk_…` か `x-api-key`)と、本文 `{"idToken": "…"}` を送る。公開の入口の、どのドメインでも受け付ける
3. sigw は次を確かめ、GitHub のトークン(`sgg_…`)を発行する。ハッシュだけを `github_tokens` に保存する
   - sigw キーが有効で、「Org ユーザーを識別する」になっている。なっていなければ 403
   - OIDC トークンの署名が GitHub の鍵(`https://token.actions.githubusercontent.com/.well-known/jwks`)で正しく、`iss` が `https://token.actions.githubusercontent.com`、`aud` が `sigw`、期限内(`exp`、`nbf`。ずれは60秒まで見逃す)。だめなら 401
   - `repository_owner_id` が vars の `GITHUB_OIDC_OWNER_ID`(4rtofl の ID)。違えば 403
   - `actor_id`(ワークフローを動かした人)が vars の `GITHUB_MEMBERS` にあり、その Discord ID が `users` にいる。いなければ 403
4. 200 で `{"token": "sgg_…", "expiresAt": …, "userId": "…", "userName": "…"}` を返す。期限は6時間(GitHub のホストのランナーでジョブが動ける最長の時間)で、sigw キーの有効期限より後にはしない
5. ワークフローは、API キーに `sgk_….sgg_…` を入れて、公開の入口から呼ぶ。`usage_events.via` に `github` を入れ、Web UI と CLI の呼び出しの一覧で「GitHub」の印を出す

- GitHub のトークンは、取り替えたときの sigw キーとでだけ使える。期限が切れたら 401 で断る
- OIDC トークンは数分で切れるので、そのまま API キーには使わない。長いジョブでも切れないよう、取り替える
- GitHub の鍵は1時間覚えておく。知らない `kid` が来たら、1分に1回まで読み直す
- 取り替えたトークンの行には、GitHub のユーザー名と ID、リポジトリ、`run_id`、`workflow_ref` も残す。期限が切れてから30日たった行は、毎日の Cron で消す
- `GITHUB_MEMBERS` は「GitHub のユーザー ID=Discord の ID」をカンマで区切って並べる。GitHub のユーザー ID は `gh api users/<ユーザー名> --jq .id` で分かる。ユーザー名ではなく ID で結び付けるのは、名前を変えても結び付きが切れないようにするため
- Org の誰が `actor` になるかは GitHub が決める(Pull Request を開いた人、コメントした人、ワークフローを手で動かした人など)。Dependabot などの bot は `GITHUB_MEMBERS` にいないので、呼べない

取り替えは、このリポジトリの `github-action/`(`uses: 4rtofl/si-gateway/github-action@main`)がする。出力の `api-key` を、クライアントの API キーに渡す。

### 4.7 API キーの選び方

1つの sigw キーに、同じプロバイダの API キーが2本以上あるときは、呼び出しごとに1本を選びます(`src/proxy/pick-key.ts`)。無効なキーは選びません。使用量は、選んだキーと、その持ち主で記録します。精算の相手も、呼び出しごとに変わります。上から順に、当てはまるものを使います。

| 呼び出し                                                                     | 使うキー                         |
| ---------------------------------------------------------------------------- | -------------------------------- |
| 前の応答の続き(OpenAI と xAI の Responses API、OpenRouter の生成の照会)      | その応答を作ったキー             |
| ほかの呼び出しとつながりのない推論(Chat Completions、Messages、埋め込みなど) | 無作為に選ぶ                     |
| そのほか(ファイル、コンテナー、Managed Agents、モデルの一覧など)             | 先頭のキー(いちばん先に登録した) |

- 無作為に選ぶパスは `INFERENCE_PATHS` に並べる。ここにないパスは、先頭のキーを使う
- 推論のパスでも、アカウントにあるものを使うか作るリクエストは、先頭のキーを使う。ファイルやベクトルストアの ID、`container`、`conversation`、保存したプロンプト、微調整したモデル(`ft:`)、コードの実行のツール、Anthropic の `20260209` 以降の Web 検索・取得、Chat Completions の `store`・`deferred`・音声の応答が当てはまる
- 先頭のキーに決めておくのは、こうしたものが、作ったキーのアカウント(ワークスペース)にしかなく、別のキーでは見つからないため。先頭のキーを外すと、次に古いキーが先頭になり、前のアカウントのものは使えなくなる
- 選んだキーがエラー(429 や残高切れ)を返しても、別のキーでは送り直さない。応答はそのままクライアントに返す
- プロンプトキャッシュはアカウント(ワークスペース)ごとなので、別のアカウントのキーを混ぜると、キャッシュに当たりにくくなる

#### 前の応答の続き

OpenAI と xAI の Responses API では、`previous_response_id` の応答も、送り返す推論(`encrypted_content`)も、作ったキーのアカウントでしか使えません。そこで、同じプロバイダのキーが2本以上あるときは、応答の ID、出力の項目の ID、暗号化した中身のハッシュを `provider_key_refs` に記録し、続きの呼び出しと `/v1/responses/{id}` を同じキーに送ります。会話の始まりは無作為に選ばれ、そのあとは同じキーのままです。

- 記録は、応答を返し終えてから行う。次の呼び出しが先に届くことがあるので、見つからなければ 0.3 秒待って1回だけ探し直す。それでもなければ、先頭のキーを使う
- 続きと、先頭のキーのもの(ファイルなど)の両方を使うリクエストは、続きを優先する。会話の途中からファイルの ID を使うと、見つからないことがある
- 記録は30日で消す(毎日0時台の Cron)

## 5. 使用量と料金

### 5.1 使用量の取り出し

使用量は、次の形にそろえて記録します。

| 項目                                           | 中身                                                    |
| ---------------------------------------------- | ------------------------------------------------------- |
| `input_tokens`                                 | キャッシュを使わなかった入力                            |
| `cache_read_tokens`                            | キャッシュから読んだ入力                                |
| `cache_write_tokens` / `cache_write_1h_tokens` | キャッシュに書いた入力(Anthropic の5分と1時間)          |
| `output_tokens`                                | 出力(推論のトークンを含む)                              |
| `web_search_requests`                          | サーバー側の Web 検索の回数(Anthropic)                  |
| `cost_nano_usd`                                | 料金(10⁻⁹ USD 単位の整数)                               |
| `cost_source`                                  | `provider`(応答の実費)、`pricing`(単価表)、`null`(不明) |

| プロバイダ                                | 取り出し方                                                                                                                              |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| OpenAI(Chat Completions、Embeddings など) | `usage.prompt_tokens` から `prompt_tokens_details.cached_tokens` を引いたものを入力にする。ストリーミングは最後のチャンクの `usage`     |
| OpenAI(Responses)                         | `response.completed` などのイベントの `response.usage`                                                                                  |
| Anthropic                                 | `message_start` の `usage` と、`message_delta` の `usage`(累計)を合わせる。Web 検索の回数は `usage.server_tool_use.web_search_requests` |
| xAI                                       | OpenAI と同じ。`total_tokens` が入力と出力の和より大きければ、差を出力に足す(推論のトークン)                                            |
| OpenRouter                                | OpenAI と同じ形。`usage.cost`(USD)を実費として使う                                                                                      |
| TypeSafe                                  | 応答の JSON の `usage.input_tokens` と `usage.output_tokens`(Bobert が使う `POST /v1/systemone` は、ストリーミングしない)               |

### 5.2 単価表

- 毎日 0:05(日本時間)に、[LiteLLM の価格表](https://github.com/BerriAI/litellm/blob/main/model_prices_and_context_window.json)から4つのプロバイダ(OpenAI、Anthropic、xAI、OpenRouter)の分を D1 の `model_prices` に取り込む
- TypeSafe は LiteLLM の価格表にないので、取り込まない。単価は手で決める。マイグレーション `0005` で、Jev(`jev`)の単価を手で決めた単価として入れてある(2026-11-04 時点で、入力は100万トークンあたり $0.042、出力は無料)
- Web UI と CLI で、モデルごとの単価を手で決められる。手で決めた単価は、同期で上書きしない
- モデル名は「完全一致 → 日付を外した名前 → 版の番号や `-latest` を外した名前」の順で探す(例: `jev-1.14.0` と `jev-latest` は `jev` で引く)
- 入力が20万トークンを超えたときの単価、1時間キャッシュの単価、OpenAI の `service_tier`(flex・priority)の単価が表にあれば使う
- Anthropic の Web 検索は、回数に1回あたりの単価を掛けて、トークンの料金に足す(`cost_source` は `pricing` のまま)。単価は LiteLLM の `search_context_cost_per_query` を使い、なければ1回 $0.01(1,000回あたり $10)にする
- 単価が見つからない呼び出しは、料金を空のまま記録する。Web 検索の料金も入れない。回数は記録するので、単価を足したあと、毎日の Cron(と精算の直前)で、検索の料金も含めて計算し直す

### 5.3 Managed Agents のセッション

Anthropic の Managed Agents(`/v1/agents`、`/v1/sessions` など)も、ほかの API と同じように中継します。ただし料金はセッションの中で発生し、中継した応答(セッションの作成やイベントの送信)には出てきません。そこで sigw は、セッションの usage(累計)をあとから読み、前回読んだ累計から増えた分を `usage_events` に書きます。

1. `POST /v1/sessions` の中継が成功したら、応答のセッション ID を `agent_sessions` に記録する。利用者、sigw キー、プロバイダキー、所有者、モデル(`agent.model.id`)、クライアントが送った `anthropic-beta`、入口(`via`)も一緒に残し、累計は0から始める。Bobert からの代理の呼び出し(4.5)で作ったセッションも、同じように記録する
2. 5分ごとの Cron で、読む必要のあるセッションを `GET /v1/sessions/{id}` で読む。プロバイダキーはセッションを作ったときのもので、無効にしたキーも使う。セッションが動いているあいだに削除したキーも、暗号化したキーが残っているので使う(3.3)
3. 累計から前回との差を出し、`usage_events` に2行まで足す。利用者と所有者、入口(`via`)は、セッションを作ったときの値にする
   - トークンの行: `input_tokens`、`cache_read_input_tokens`、`cache_creation`(5分と1時間)、`output_tokens` の差を、セッションのモデルの単価で計算する。単価がなければ、ほかの呼び出しと同じく料金を空にして、あとで計算し直す。セッションの usage には Web 検索の回数がないので、`web_search_requests` は0にする
   - 実行時間の行: `usage.active_seconds` の差 × 1時間あたり $0.08。model は `managed-agents-runtime` にする
4. `DELETE /v1/sessions/{id}` を中継する前に、最後の分を読んで記録する(method は `DELETE` で残す)。削除を遅らせないよう、待つのは3秒までにする。3秒を過ぎたら削除を中継し、読み終わるのを裏で待つ。sigw キーの API キーを差し替えたあとなら、最後の分はセッションを作ったときのキーで読む。削除の中継が差し替えたあとのキーで 404 になったときは、別のワークスペースのキーで呼んだだけかもしれないので、読むのをやめない(セッションがなくなっていれば、Cron が作ったときのキーで読んで 404 になり、そこでやめる)

Cron で読むのは、次のどれかに当たるセッションです。1回に100件まで、前回読んだのが古い順に読みます。

- まだ一度も読んでいない、または状態が `idle` 以外(`running`、`rescheduling`)
- そのセッションへのリクエスト(イベントの送信など)を、最後に中継してから15分以内
- 前回読んでから6時間たった(sigw を通さずに動かされたときのため)

次のときは、読むのをやめます。

- 状態が `terminated` になった(最後の分を記録してからやめる)
- `GET` が 404 を返した
- `DELETE` の中継が成功した(か、404 だった)

Cron と `DELETE` の中継が同時に同じセッションを読んでも、二重には記録しません。`agent_sessions` の `revision` を、累計を書き換えるたびに新しい乱数にします。`usage_events` の行は「読んだときの `revision` を書き換えられたとき」だけ、同じトランザクションで足します。

`anthropic-beta` は、クライアントが送らなかったときは `managed-agents-2026-04-01`(`@anthropic-ai/sdk` 1.1.0 が付ける値)を送ります。

## 6. 精算

1. 毎月1日 0:05(日本時間)の Cron で、前月分の精算を始める。0:05 に失敗しても、3:05 と 6:05 にやり直す。Daichoo の精算は 9:17
2. 前月の使用量を「利用者 × プロバイダキーの所有者」ごとに合計する。利用者と所有者が同じ行(自分のキーを自分で使った分)は除く。「Daichoo の精算に含めない」の sigw キー(3.2)の使用量は、合計に入れない
3. 為替 API から USD/JPY を取得する。Web UI で、その月のレートを手で決めておくこともできる
4. 合計(USD)× レートを、偶数丸めで円の整数にする。0円になった組は書かない
5. GitHub App として、Daichoo の `ledger/YYYY-MM.tsv`(精算する月のファイル)に1行ずつ足す。同じ ID の行がすでにあれば足さない
6. 精算した結果を D1 の `settlements` に保存する

台帳に書く行の例です。

| 列                          | 値                                       |
| --------------------------- | ---------------------------------------- |
| `id`                        | `sigw-2026-11-<所有者のID>-<利用者のID>` |
| `recorded_at`               | 書き込んだ時刻(日本時間)                 |
| `payer_id` / `payer_name`   | プロバイダキーの所有者                   |
| `debtor_id` / `debtor_name` | 使った人                                 |
| `amount`                    | 円                                       |
| `split`                     | 1(列があるときだけ書く)                  |
| `memo`                      | `LLM 2026-11 $12.345678 @154.32 (sigw)`  |

- 「Daichoo の精算に含めない」は、精算するときの sigw キーの設定で決める。呼び出しごとには持たないので、月の途中で入れたり外したりすると、その月の分がまとめて変わる。精算したあとで変えても、台帳に書いた行は変わらない。削除した sigw キーも行は残るので、設定はそのまま効く
- 含めなかった分のうち、ほかの人のキーを使った分の合計は、精算の結果に `excludedNano` として残し、Web UI の「精算」に出す。自分のキーを自分で使った分は、含めないキーでも `selfUseNano` に数える。含めないキーの、料金が不明な呼び出しは、`unpriced` に数えない
- 台帳に書いたあとで内訳を確かめたいときは、Web UI の「精算」で、その月の内訳(sigw キー、モデルごと)を見られる
- Web UI と CLI から、精算のプレビューと、手での実行ができる

## 7. Web UI

`ui/` にある React の SPA です。部品は [easyui](https://easyui.site)(MIT)を shadcn CLI で `ui/src/components/ui/` に取り込んで使います。easyui の Form は暗い配色で作られているので、画面はダークテーマだけにしています。ビルドしたもの(`ui/dist`)は、Worker が `env.ASSETS` を通して返します。

Discord の OAuth2(scope は `identify`)でログインします。`ALLOWED_DISCORD_IDS` にある3人だけが入れます。

| ページ              | 中身                                                                                                                                                                                       |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| ダッシュボード `/`  | 今月の使用額(利用者 × 所有者)、sigw キーごとの使用額と上限、最近の呼び出し                                                                                                                 |
| キー `/keys`        | sigw キーの発行(API キーも入れる)・変更・無効化・削除、トークンの表示、API キーの登録・差し替え・外す(キーの詳細の画面)。一覧の「編集」でも、設定の変更と API キーの登録・差し替えができる |
| 使用量 `/usage`     | 月を選んで、利用者・所有者・sigw キー・モデルごとの内訳と、呼び出しの一覧                                                                                                                  |
| 精算 `/settlements` | 月ごとの精算のプレビュー、為替レートの指定、実行、過去の結果                                                                                                                               |
| 価格 `/prices`      | 単価表の検索、手での単価の指定、同期の実行                                                                                                                                                 |
| 設定 `/settings`    | 個人トークン(発行、一覧の「編集」で名前の変更・発行し直す・削除)と CLI トークン、クライアントの設定例                                                                                      |

- 画面は `/api/*` を Cookie のセッションで呼ぶ。GET 以外は、`Origin` が同じサイトのときだけ受け付ける(CSRF 対策)
- セッションの Cookie は `HttpOnly; Secure; SameSite=Lax`(手元の http://localhost では Secure を付けない)
- easyui から取り込んだ部品は、画面の文言を日本語にしたことと、StatCard で比べる前の値が0のときに増減を出さないようにしたこと以外は、そのまま使う
- セッションの有効期限は30日

## 8. CLI

`cli/sigw.ts` を、Bun(`bun build --compile`)で OS ごとのネイティブのバイナリにして配ります。開発中は Node.js 24 で直接動かせます(`pnpm cli`)。CLI トークンで `/api/*` を呼びます。

### 配り方

- `cli-v0.1.0` の形のタグを push すると、`.github/workflows/release-cli.yml` が7種類のバイナリ(Linux の x64・arm64 と、それぞれの musl 版、macOS の x64・arm64、Windows の x64)と `SHA256SUMS` を GitHub Releases に置く。macOS 用は、アドホック署名を付けるため macOS で作る
- cli.sigw.4rtofl.org(vars の `CLI_HOST`)は、`/install.sh`、`/install.ps1`、`/latest`(最新の版)だけを返す(`src/web/cli-dist.ts`)。最新の版は、GitHub の API の回数制限を避けるため `/releases/latest` のリダイレクト先から読み、5分キャッシュする
- インストールスクリプトは OS と CPU を見てバイナリを選び、`SHA256SUMS` と照らしてから `~/.local/bin/sigw`(Windows は `%LOCALAPPDATA%\sigw\bin\sigw.exe`)に置く
- `sigw update` も同じ手順で自分を置き換える

```sh
curl -fsSL https://cli.sigw.4rtofl.org/install.sh | sh
sigw auth login
```

### ブラウザでのログイン(`sigw auth login`)

OAuth 2.0 のデバイス認可(RFC 8628)と同じ流れです。手元のポートで待ち受けないので、SSH の先でも使えます。

1. CLI が `POST /api/cli-login/start`(ログイン不要)を呼び、device code(CLI だけが持つ)と確認用のコード(`ABCD-EFGH`)を受け取る
2. CLI がブラウザで `/cli/login?code=ABCD-EFGH` を開く。Web UI にログインしていなければ Discord でログインし、この画面に戻る
3. 本人が、ターミナルと同じコードかを確かめて「許可」を押す(`POST /api/cli-login/:code/approve`)
4. CLI は2秒ごとに `POST /api/cli-login/poll`(ログイン不要)で問い合わせ、許可されていれば CLI トークンを受け取る。トークンは1回しか渡さない

- 期限は10分。期限内の手続きが20件を超えたら、新しく始めさせない(誰でも呼べる API なので)
- 許可・拒否は Cookie のセッションでだけ受け付け、ほかの書き込みと同じく別のサイトからは受け付けない
- ブラウザがない環境では、Web UI の「設定」で発行した CLI トークンを `sigw auth login --with-token` で入れられる
- `sigw auth logout` は、手元の設定と一緒に、サーバーの CLI トークンも消す

```sh
sigw keys
sigw keys create --purpose "記事要約" --limit 20 --models "gpt-5*"
sigw keys add-provider <sigw キーの id> anthropic   # API キーを足す。同じプロバイダに何本でも登録できる
sigw keys set-provider <sigw キーの id> anthropic   # API キーは標準入力から読む。登録済みなら差し替える
sigw keys remove-provider <sigw キーの id> anthropic   # 外して削除する。--yes なら聞かない。2本以上あれば --api-key <末尾4文字> で選ぶ(set-provider も同じ)
sigw keys delete <sigw キーの id>        # 確かめてから削除する。--yes なら聞かない
sigw personal-tokens create --name "ノート PC"   # 個人トークンを発行する
sigw personal-tokens rotate <個人トークンの id>  # 発行し直す。--yes なら聞かない
sigw usage --month 2026-11 --by model
sigw settle preview 2026-11
```

## 9. データベース(D1)

| テーブル             | 中身                                                                                                                                                                                                                     |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `users`              | Discord の ID、表示名。`personal_token_hash` と `personal_token_hint` は 0010 から使わない(空にしてある)                                                                                                                 |
| `personal_tokens`    | 個人トークン。持ち主、名前、トークンのハッシュ、見分け用の短い文字列                                                                                                                                                     |
| `sessions`           | Web UI のセッションと CLI トークン(どちらもハッシュ)                                                                                                                                                                     |
| `cli_logins`         | CLI のブラウザでのログインの途中の状態(device code のハッシュ、確認用のコード)                                                                                                                                           |
| `github_tokens`      | GitHub Actions の OIDC トークンと取り替えたトークン(4.6)。ハッシュ、sigw キー、利用者、GitHub のユーザー、リポジトリ、期限                                                                                               |
| `provider_keys`      | プロバイダ、所有者、暗号化したキー(AES-GCM)、末尾4文字、削除した時刻。`delegated_only` は 0011 から使わない                                                                                                              |
| `sigw_keys`          | 目的、トークンのハッシュ、暗号化したトークン(`encrypted_token`。0012 から)、制限、Org ユーザーを識別するか(`delegated_only`)、Daichoo の精算に含めないか(`settlement_excluded`。0013 から)、無効化した時刻、削除した時刻 |
| `sigw_key_providers` | sigw キーとプロバイダキーの結び付き。主キーは sigw キーとプロバイダキーの組。同じプロバイダに何本でもよい。0009 からは、プロバイダキー1つを1つの sigw キーにだけ結び付ける                                               |
| `provider_key_refs`  | 応答の続きの手がかり(応答の ID、出力の項目の ID、暗号化した推論のハッシュ)と、応答を作ったプロバイダキー(4.7)。同じプロバイダのキーが2本以上あるときだけ記録し、30日で消す                                               |
| `usage_events`       | 呼び出し1回が1行。利用者、sigw キー、使ったプロバイダキーと所有者、モデル、トークン数、料金、状態、所要時間、入口(`via`)                                                                                                 |
| `agent_sessions`     | Managed Agents のセッション。作った利用者と sigw キー、入口(`via`)、前回読んだ usage の累計、読むのをやめた時刻                                                                                                          |
| `model_prices`       | プロバイダとモデルごとの単価。出所(`litellm` か `manual`)                                                                                                                                                                |
| `settlements`        | 精算した月、レート、台帳に書いた行                                                                                                                                                                                       |
| `fx_overrides`       | 月ごとに手で決めた為替レート                                                                                                                                                                                             |

スキーマは `migrations/` にあります。

`0007` で、`sigw_keys.provider_key_id` を `sigw_key_providers` に移しました。今までの sigw キー1つにつき1行を作り、列は `sigw_keys` を作り直して消しています。`usage_events` と `agent_sessions` は、呼び出しごとに使ったプロバイダキーと所有者を持っているので、手を入れていません。

`0008` で、`provider_keys` と `sigw_keys` に `deleted_at` を足しました(3.3)。列を足すだけで、表は作り直していません。`encrypted_key` と `token_hash` は NOT NULL のままなので、削除するときは空の文字列や `deleted:…` の値を入れます。

`0011` で、「代理専用」を API キーごとから sigw キーごと(「Org ユーザーを識別する」)に移し、`github_tokens` を足しました(4.5、4.6)。

`0012` で、`sigw_keys` に `encrypted_token` を足しました(3.2「トークンの表示」)。列を足すだけで、表は作り直していません。0012 より前に発行した sigw キーは NULL のままです。

`0013` で、`sigw_keys` に `settlement_excluded` を足しました(3.2、6)。列を足すだけで、表は作り直していません。今までの sigw キーは 0(精算に含める)のままです。`settlements.lines` の JSON には、0013 から `excludedNano` が入ります。0013 より前に精算した月は、0 として読みます。

`0009` で、API キーを sigw キーごとに登録する形にしました(3.2)。表は変えていません。削除した sigw キーの結び付きを消し、どの sigw キーにも結び付いていないプロバイダキーを、3.3 と同じ形で削除しています。動いている Managed Agents のセッションのキーは、暗号化したキーを残し、セッションが終わってから Cron が消します。2つ以上の sigw キーに結び付いたプロバイダキーは、そのまま残しています。

`0014` で、同じプロバイダの API キーを何本でも登録できるように、`sigw_key_providers` の主キーを変え、`provider_key_refs` を足しました(3.2、4.7)。表は作り直しましたが、今までの結び付きはそのまま移しています。

## 10. 安全のための決めごと

- プロバイダキーは、Worker のシークレット `KEY_ENCRYPTION_SECRET` で AES-GCM で暗号化して保存する。API と Web UI は、末尾4文字しか返さない
- トークンの認証には、ハッシュだけを使う。いずれも 190 ビット程度の乱数なので、ソルトなしの SHA-256 で足りる。個人トークン、セッション、CLI トークン、GitHub のトークンは、ハッシュだけを保存する
- sigw キーのトークンは、ハッシュのほかに、`KEY_ENCRYPTION_SECRET` で暗号化したものも保存する(3.2「トークンの表示」)。sigw キーだけでは、公開の入口からは呼び出せない(個人トークンか GitHub のトークンが要る)。表示できるのは sigw キーを変えられる人だけで、API と Web UI は、表示を求められたとき以外は末尾しか返さない
- 中継の転送先は、手元での確認のときだけ `UPSTREAM_OVERRIDE`(JSON)で差し替えられる。本番では設定しない
- 中継するとき、クライアントの `Authorization`、`x-api-key`、`x-sigw-user`、`Cookie`、Cloudflare が足したヘッダーは転送しない
- Bobert が利用者を名乗れるのは、Service Binding の `BobertGateway` だけ。「Org ユーザーを識別する」の sigw キーは、個人トークンでは使えない(4.5)
- GitHub Actions の利用者は、GitHub が署名した OIDC トークンの `actor_id` だけで決める。Org のリポジトリ(`repository_owner_id`)のものしか受け付けない(4.6)
- `GET /sigw/key` は、呼べるプロバイダの一覧と sigw キーの末尾4文字だけを返す。プロバイダキーの中身は返さない(4.5)

## 11. 割り切っていること

- 上限額は最大30秒分ほど超えることがある(4.3)
- 料金は単価表をもとにした見積もりで、プロバイダの請求と1円単位では一致しない。ツールの料金で数えるのは Anthropic の Web 検索だけ。ほかのツール(OpenAI の Web 検索、コードの実行など)の料金は数えない。画像や音声の秒単位の料金も、単価表にない限り数えない
- Realtime API(WebSocket)とバッチ API は中継しない
- Managed Agents のセッションの料金は、最大5分ほど遅れて記録される。その間は上限額の判定にも入らない。トークンの料金は、セッションの `agent.model` の単価だけで計算する。サブエージェントや advisor が別のモデルを使っても、その単価では数えない。累計の差は多くの呼び出しの合計なので、20万トークンを超えたときの単価は使わない
