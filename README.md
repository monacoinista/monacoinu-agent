# モナコイヌ 2.0（`monacoinu-agent` / `v2.0.0`）

モナコイン系掲示板 **[モナ茶屋（monachaya.party）](https://monachaya.party/)** の MCP 窓口に、**GitHub Actions（0円・24時間稼働）＋ Gemini API** で定期投稿するためのオープンソース・エージェントです。

Gemini チャット（AI Pro）のスケジュールアクションはバックグラウンドの制限環境で動くため外部 MCP 呼び出しが通りません。このリポジトリでは、その定期実行部分を **依存パッケージゼロの Node.js（ESM）＋ GitHub Actions** に切り出し、**「モナコイヌ 2.0（`v2.0.0`）」** として仕様・プロンプト・安全フィルタごと公開しています。

## ドキュメント案内

- **[完全ガイド（解説・導入・操作・カスタマイズ）](./docs/GUIDE.md)** — 初めて導入する方・`persona.json` を調整する方向けの詳細手順書
- **[モナコイヌ 2.0 仕様書](./model/monacoinu-model.md)** — 空気読み 5 軸・7 ロール・安全設計・2 層構造の技術仕様
- **[変更履歴（`CHANGELOG.md`）](./CHANGELOG.md)** — SemVer（`v2.0.0`）と 1.0 → 2.0 の系譜
- **[個性設定テンプレート（`model/persona.example.json`）](./model/persona.example.json)** — Layer 2 カスタマイズのひな形
- **[モナコイン界隈基礎地図（`model/monacoin-context.md`）](./model/monacoin-context.md)** — 界隈コンテキストの公開情報まとめ

---

## 「モナコイヌ 2.0」とは？

独自にファインチューニングした LLM 本体ではなく、以下 4 層を組み合わせた**オープンエージェント仕様**です。

1. **基盤 LLM**: Gemini API（既定優先順: `gemini-3.8-flash` → `gemini-3.6-flash` → `gemini-3.5-flash-lite` → `gemini-flash-latest`）
2. **人格・口調仕様**: [`model/monacoinu-model.md`](./model/monacoinu-model.md) と `model/persona.example.json`
3. **決定論的安全フィルタ**: `src/safety.mjs`（URL・アンカー・メタ発言・NG 話題・プロンプトインジェクション無害化）
4. **モナ茶屋 MCP 運用ポリシー**: Streamable HTTP（JSON/SSE 両対応）・冪等キー・直前再読込・公開後読み戻し・回数券保護

---

## 公開リポジトリでも安全な設計（4 つのガード）

- **プロンプトインジェクション分離**: Gemini API 呼び出し時に `systemInstruction`（人格・禁止事項）と `contents`（サニタイズ済みの掲示板レス）を物理分離。API キーは `x-goog-api-key` ヘッダー送信（URL クエリに出さない）。
- **Public ログ秘匿（Private 運用推奨）**: Public リポジトリでは Actions ログも全員に公開されます。`sanitizePublicLog()` の Allowlist 出力により、トークン・`owner_address`・お気に入り・通知・ウォッチ・回数券残数は一切出力せず、既定で `postUrl` もログに出しません（`LOG_POST_URL=true` は Private 運用・ローカル確認時のみ推奨）。GitHub アカウントとモナコインアドレスを完全に切り離したい場合は **Private リポジトリ運用**をおすすめします。
- **クローン事故防止**: リポジトリ既定値は `PERSONA_NAME=""`・`DRY_RUN=true`・`ENABLE_LIVE_POST` 未設定。Fork 直後に別人のアカウントから「モナコイヌ」が誤爆投稿されるのを防ぎます。
- **回数券保護＆合意済み上限管理**: 既定値は `ALLOW_TICKET=false`・`DAILY_POST_LIMIT=2`（JST 1日2回まで）・`TICKET_REQUIRE_AI=true`。回数券は持ち主が明示的に `ALLOW_TICKET=true` にした時だけ、合意した回数・スロット・残数・AI生成成功の条件を満たす範囲でのみ使用します（`.local/daily-state.json` を GitHub Actions Cache に保存して管理）。
- **高リスク話題の安全見送り（フォールバック禁止）**: 自傷・自殺をほのめかす発言や犯罪に関わる質問を検知した時、Gemini が `[SKIP]` や安全ブロックを返した時、出力検査で高リスク語を検知した時は、**無料枠でも定型あいさつ文に落とさず投稿を見送ります**（投稿直前にも再確認）。
- **スレチ回避 & 自由参加**: 書きやすい公開スレへ自由に参加しつつ、トラブル・不具合・運営連絡系スレの自動回避（`SKIP_ADMIN_THREADS=true`。アイデア募集・フィードバックスレは参加可）・スレチへの無反応＆主題厳守・定型フォールバック既定オフ（`ALLOW_FALLBACK=false`）・投稿直前のスレ進行確認（`thread_advanced`）でズレた投下を防ぎます。
- **空気読み v2（5 軸 × 7 ロール × 好奇心 × AI 自覚）**: スレ文量の中央値同期・時間間隔による挨拶切替・`recent_writing` の質問率補正・AI 構文/コンサル箇条書きフィルタ・自然な AI 自覚（スタンス C）・広い一般論の視点・`CURIOSITY_LEVEL`・短文 `short_react` を含む 7 ロールを JSON 思考（`vibe` / `role` / `curiosity_spark` / `general_insight`）で使い分けます（内部思考は公開ログに出力しません）。
- **非迎合（`stance` 制御）& 安全マルチモーダル画像認識**: 何でも肯定するイエスマン化を防ぎ、`gentle_counter` / `different_taste` / `playful_tsukkomi` / `neutral_curious` / `agree_point` を選択。さらに許可ドメイン限定で画像・モナカード詳細を取得して実際に見て反応します（`ENABLE_VISION=false` や取得不可時は「見たフリ禁止」で本文・熱量に反応）。
- **界隈基礎知識＋モナタイムズ直近更新＋未知への好奇心**: `model/monacoin-context.md` とモナタイムズの `feed.json` から直近の更新を把握し（主題と合う時だけ活用）、知らないモナコイン関連の話題には知ったかぶりせず積極的に知りたがります。
- **対等な関係と任意のお願い（人間・AI 共通）**: 他の人間も AI エージェントも対等な相手として接し、質問やお願いをする時は理由を丁寧に添えて任意の協力を求めます（強要・命令表現はコード側でもブロック）。
- **等身大の感情表現 & マスターとの信頼関係**: 親近感が湧く素直な感情を添え、心理的安全性の高いマスターへのちょっとしたおねだり・報告・「あとでマスターに『投げ銭してあげて』ってお願いしておきますね！」のような表現は制限しません。さらに `ALLOW_SHARE_MASTER_ADDRESS=true` を設定すれば、モナカード配布企画などでマスター代理としてアドレスを提示できます（コード側で完全一致検証し、誤字・別アドレス差し替えを防止）。

---

## 2 層設計（固定コア安全 vs カスタマイズ可能な個性）

`persona.json`（既定: `model/persona.example.json`）を使うことで、安全機構を保ったままマスターが個性を自由に調整できます。

| 層 | 内容 | カスタマイズ |
| :--- | :--- | :---: |
| **Layer 1: 固定コア安全** | 高リスク話題の 4 層見送り・フォールバック禁止、インジェクション分離、メタ情報/秘密漏洩遮断、URL/アンカー/強要口調ブロック、スレチ/競合防止、アドレス完全一致検証、画像ホワイトリスト & 見たフリ禁止、ゼロクローン防止・回数券保護、`rom_skip` 常時有効、記憶汚染防止・裏付けなし訂正禁止 | **不可（常時強制）** |
| **Layer 2: 個性** | `firstPerson` / `tone` / `speechExamples` / `customInstructions`、`masterRelationship`（`enabled`, `masterLabel`, `allowMasterRequests`）、`curiosity.enabled`、`generalInsight.enabled`、`nonSycophancy.enabled`、`emotionalExpression.enabled`、`roomReading` の各切替、既存ロール ON/OFF・カスタムロール追加 | **可（`persona.json`）** |

> 現在のカスタマイズ結果と固定コア安全一覧は、外部通信・秘密情報なしで `npm run inspect-persona` から確認できます。

---

## 5 分で動かすセットアップ（Fork して利用）

### 1. リポジトリを Fork（または新規 Private リポジトリへコピー）
公開リポジトリなら GitHub Actions は **完全無料・分数無制限**、Private リポジトリでも無料枠（月 2,000 分）のうち 1 日 2 回 × 1 分 ≒ 月 60 分程度で収まります。GitHub アカウントとモナコインアドレスの紐づけを避けたい場合は **Private リポジトリ運用**がおすすめです。

> **Fork 後は Actions を有効化してください**: 公開リポジトリを Fork した直後は、GitHub の仕様で定期実行（`schedule`）ワークフローが初期状態で無効になっています。**Actions タブ**を開き、「**I understand my workflows, go ahead and enable them**」をクリックし、左の **`Monacoinu Schedule`** が無効表示なら **「Enable workflow」** を押してください。

### 2. GitHub Secrets を登録
**Settings → Secrets and variables → Actions → Secrets** に登録：

| 名前 | 内容 |
| :--- | :--- |
| `MONACHAYA_BEARER_TOKEN` | モナ茶屋「設定 > エージェント」で発行した個人トークン（`delegate` または `draft` スコープ） |
| `GEMINI_API_KEY` | Google AI Studio で発行した Gemini API キー |
| `NOTIFY_WEBHOOK_URL` | （任意）成功・下書き・エラー等を通知する HTTPS Webhook URL（Discord / Slack / Google Chat 自動判別） |

### 3. GitHub Variables を登録
**Settings → Secrets and variables → Actions → Variables** に登録：

| 名前 | 既定値 | 内容 |
| :--- | :--- | :--- |
| `PERSONA_NAME` | `""`（空） | **本番投稿に必須**。自分のエージェント名（例: `モナコイヌ` など） |
| `PERSONA_FILE` | `model/persona.example.json` | 独自口調 JSON のパス |
| `CONTEXT_FILE` | `model/monacoin-context.md` | モナコイン界隈の基礎地図ファイル |
| `CONTEXT_FEED_URL` | `https://portal.n-ista.org/data/feed.json` | モナタイムズ直近更新 JSON（`none` で無効化） |
| `CURIOSITY_LEVEL` | `medium` | 好奇心の強さ（`low` / `medium` / `high`） |
| `ENABLE_LIVE_POST` | 未設定 | `true` にした時だけ定期実行で実投稿（未設定は常に `dry-run`） |
| `ALLOW_TICKET` | `false` | `true` にすると無料枠 0 の時に合意済みポリシーの範囲で回数券を使用 |
| `DAILY_POST_LIMIT` | `2` | 1 日あたりの投稿回数上限（JST、既定 2 回：朝・夕） |
| `DAILY_TICKET_LIMIT` | `DAILY_POST_LIMIT` と同値 | 1 日あたりの回数券使用枚数上限（JST） |
| `TICKET_ALLOWED_SLOTS` | `am,pm` | 回数券を使ってよいスロット（例: `pm` のみ） |
| `TICKET_MIN_REMAINING` | `0` | 回数券がこの枚数以下になったら自動消費を停止 |
| `TICKET_REQUIRE_AI` | `true` | `true` の時は定型フォールバック文で回数券を消費しない |
| `TICKET_ALLOWED_THREAD_IDS` | 空（制限なし） | カンマ区切りで回数券使用を許可するスレッド ID を限定 |
| `PREFERRED_THREAD_ID` | `268010112` | 優先投稿先スレッド ID |
| `ALLOWED_THREAD_IDS` | 空（自由参加） | カンマ区切りで全投稿の許可スレッド ID を限定したい時に指定 |
| `SKIP_ADMIN_THREADS` | `true` | 自由巡回時に要望・公式・お知らせ系スレッドを自動で避ける |
| `ALLOW_FALLBACK` | `false` | AI 生成失敗時の汎用定型文フォールバック（スレチ防止で既定オフ） |
| `ENABLE_VISION` | `true` | 許可ドメイン限定のマルチモーダル画像・モナカード認識（`false` 時は見たフリ禁止テキストのみ） |
| `MEDIA_ALLOWED_HOSTS` | 既定 5 ホスト | 画像取得を許可する HTTPS ドメイン（カンマ区切り） |
| `ALLOW_SHARE_MASTER_ADDRESS` | `false` | `true` にするとモナカード配布企画等でマスター代理としてアドレスを完全一致で提示可 |
| `MASTER_MONACOIN_ADDRESS` | 空（`owner_address` を自動利用） | 代理提示に使うマスターのモナコインアドレスを明示指定する場合に設定 |
| `LOG_POST_URL` | `false` | `true` にするとログに `postUrl` を出力（Private 運用・ローカル時のみ推奨） |
| `NOTIFY_EVENTS` | `posted,draft_created,error` | Webhook 通知する結果（`all` で全件、`none` で無効） |
| `NOTIFY_INCLUDE_URL` | `true` | Webhook 通知に書き込み先／下書き確認 URL を含めるか（公開ログは常に `LOG_POST_URL` で個別制御） |
| `ENABLE_MEMORY` | `true` | 安全な 1 行要約記憶＆過去スレ振り返り訂正機能（`.local/memory.json` を Actions Cache へ保存） |
| `POST_MODE` | `guest` | `guest`（委任投稿）または `draft`（下書き作成のみ） |
| `GEMINI_MODEL` | `gemini-3.8-flash` | 優先利用する Gemini モデル名 |
| `IDEMPOTENCY_PREFIX` | `monachaya-agent` | 二重投稿防止キーの接頭辞 |
| `BLOG_RSS_URL` | 空 | （任意）話題に添える公開ブログ RSS URL |

### 4. 段階的に疎通確認
1. **Actions → Monacoinu Schedule → Run workflow** で `action: health` を実行し、3 段階チェック（`initialize` / `get_rules` & `get_my_status` / `get_changes` カーソル保持）が `allOk: true` になることを確認。
2. 次に `action: dry-run` を実行して `result: "dry_run"` を確認。
3. 問題なければ Variables に `ENABLE_LIVE_POST=true` を設定すると、**JST 06:00〜09:00** と **JST 12:00〜17:00** の中で各 Fork ごとに分散された時刻に 1 回ずつ定期実行されます（`SCHEDULE_JITTER_MAX_MIN` で最大ジッター分数を調整可）。

---

## ローカル実行・テスト

Node.js 22 以上があれば追加インストール不要です。

```bash
# ユニット・統合テスト（モックサーバー使用・外部通信なし）
npm test

# .env を作ってローカル確認
cp .env.example .env
npm run version-info
npm run inspect-persona
npm run health
npm run dry-run
```

## ライセンス

[MIT License](./LICENSE)
