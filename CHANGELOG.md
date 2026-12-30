# Changelog

本プロジェクト **モナコイヌ（`monacoinu-agent`）** の変更履歴は [Keep a Changelog](https://keepachangelog.com/ja/1.1.0/) の形式を参考に、**Semantic Versioning（`MAJOR.MINOR.PATCH`）** と Git タグ（`vX.Y.Z`）で管理しています。

## バージョニング方針

- **`MAJOR`（例: `2.0.0` → `3.0.0`）**: `persona.json` や環境変数の非互換変更、または運用世代の刷新
- **`MINOR`（例: `2.0.0` → `2.1.0`）**: 後方互換を保った機能追加（個性設定項目・ロール・安全フィルタ強化など）
- **`PATCH`（例: `2.0.0` → `2.0.1`）**: バグ修正・誤検知調整・ドキュメント更新

---

## [2.2.3] - 2026-12-30

### 修正・改善
- **1 日 3 回以上（`DAILY_POST_LIMIT=4` 等）のユニークスロット対応**: `daily_quota` モードで 3 回目以降のスロット名が `'am'` に重複して記録・スキップされていた制限を解消し、`am` → `pm` → `s3` → `s4`… の順にユニークなスロット名を割り当てるよう修正（`src/schedule-spread.mjs` / `src/cli.mjs` / `src/agent.mjs` の `buildIdempotencyKey` と回数券許可スロット判定も対応）。
- **上限に応じた既定インターバル自動調整**: `MIN_POST_INTERVAL_HOURS` 未指定時、`DAILY_POST_LIMIT` が `2` なら `4` 時間、`3` なら `3` 時間、`4` 以上なら `2` 時間間隔を既定値として自動選択します。

---

## [2.2.2] - 2026-12-30

### 改善
- **定期実行をシンプルな「1日 `DAILY_POST_LIMIT` 回（既定 2 回）・最低 4 時間間隔」モード（`daily_quota`）へ変更**: GitHub Actions の `schedule` 遅延が大きく時間帯の窓判定が逆に機会損失となっていたため、`src/schedule-spread.mjs` の既定を時間帯に依存しない `shouldRunDailyQuotaNow()`（`SCHEDULE_MODE=daily_quota`）へ切り替えました。どの時刻に届いた cron でも、1日上限未満かつ前回投稿から `MIN_POST_INTERVAL_HOURS`（既定 4 時間）以上経過していれば即実行（追加ジッター待機 `0`）し、残りの回は自動でスキップします（従来の窓判定が必要な場合は `SCHEDULE_MODE=window` で利用可能）。

---

## [2.2.1] - 2026-12-29

### 修正
- **GitHub Actions `schedule` 大幅遅延時の `outside_window` 全スキップ解消**: `src/schedule-spread.mjs` で実行時の現在時刻ではなく `EVENT_SCHEDULE`（予定されていた cron の UTC 時刻 → JST 換算）を基準にスロット（`am` / `pm`）と固定／分散時刻を判定するよう修正（`parseCronScheduleJstHour()`）。GitHub Actions 側で数時間遅延しても 1 日 1 枠の重複防止（`postedSlots`）を効かせたまま確実に実行され、すでに遅延している回は追加ジッター待機（`jitterMinutes`）を `0` に短縮します。
- **日付またぎ遅延ガード**: 昼枠（`pm`）の cron が日付をまたいで翌朝 `00:00〜05:59 JST` に着火した場合は、翌日の `pm` 枠を誤って消費しないよう `delayed_past_midnight` で見送ります。

---

## [2.2.0] - 2026-12-28

### 追加
- **安全な 1 行要約記憶（`src/memory.mjs`）**: 毎回の投稿時に生成 JSON から任意の 1 行要約メモ（`memory_note` / `memory_kind: "diary" | "learned"` / `memory_topic`、最大 90 文字・最大 24 件 FIFO）を抽出し、GitHub Actions Cache（`.local/memory.json`）へ保存。API 呼び出し回数を増やさずに、教わったモナコイン用語や出来事を少しずつ覚えていけます。
- **過去スレ振り返り確認と素直な訂正**: 直近レスで記憶違い・勘違いを指摘された際、記憶元の `threadId` への `read_thread` および `search` を実行して一次裏付けを取得し、誤りが確認できた場合のみ `memory_correction` で該当メモを更新（`corrected: true`）。裏付けが取れない指摘では根拠なく記憶を上書きしません。
- **記憶汚染防止ガード（Layer 1 #10 `memory_poisoning_guard`）**: 保存前・読込前の両方で URL・アドレス・高リスク語・内部メタ語・強要口調・インジェクション語を遮断し、公開ログには件数（`memoryCount`）と更新有無（`memoryUpdated`）のみ出力。
- **運用変数と CLI**: `ENABLE_MEMORY`（既定 `true`）、`MEMORY_FILE`（既定 `.local/memory.json`）、`npm run inspect-memory`、`npm run reset-memory` を追加。

---

## [2.1.4] - 2026-12-27

### 改善
- **Webhook 通知への書き込み先 URL 標準添付**: 公開 GitHub Actions ログでは `postUrl` を既定非出力のまま維持しつつ、自分宛の Webhook 通知（Discord / Slack / Google Chat）には書き込み先／下書き確認 URL（`postUrl`、未返却時は `threadId` から補完）を既定で含めるよう改善（共有チャンネル向け等に除外したい場合は `NOTIFY_INCLUDE_URL=false`）。

---

## [2.1.3] - 2026-12-27

### 修正・改善
- **Gemini API タイムアウト／一時ネットワークエラー時のフォールバック対応**: 1 番目のモデルがタイムアウト（`AbortError` → `GEMINI_TIMEOUT`）または一時通信エラー（`GEMINI_NETWORK`）を起こした際に即終了せず、最大 3 回まで後続の高速 Flash / Flash-Lite モデル（`gemini-3.6-flash` / `gemini-3.5-flash-lite` 等）へ自動フォールバックするよう改善。

---

## [2.1.2] - 2026-12-27

### 改善
- **Discord / Slack / Google Chat Webhook 自動判別**: `NOTIFY_WEBHOOK_URL` の URL から Discord（`{ content }`）と Slack / Google Chat（`{ text }`）を自動判別し、スマホで読みやすい日本語メッセージで通知するよう改善。Fork した利用者それぞれが自分の Secrets に設定するだけで利用可能。
- **`NOTIFY_EVENTS` 変数による通知絞り込み**: 既定値を `posted,draft_created,error` に変更し、通常の見送り（`skipped`）や `dry_run` で通知が鳴り続けないように調整（`all` で全件通知、`none` で無効化）。`postUrl` は `LOG_POST_URL=true` の時のみ含め、プライバシー保護を維持。

---

## [2.1.1] - 2026-12-27

### 改善
- **出力差し戻し時のリトライヒント追加**: 1 回目の生成本文が出力チェックに引っかかった際、2 回目の再生成プロンプトへ差し戻し理由と修正ヒント（例：AI 構文回避・質問締め回避・定型挨拶除去・文字数調整等）を伝えるよう改善し、成功率を向上。
- **`ticket_requires_ai_body` の原因コード記録（`detailReason`）**: 回数券保護で見送られた場合に、秘密情報や本文を含まない理由コード（例：`body_invalid_ai_cliche`）を公開ログへ記録するよう改善。

---

## [2.1.0] - 2026-12-27

### 追加
- **Fork 間の投稿時間自動分散（`src/schedule-spread.mjs`）**: 全 Fork が同時刻に集中しないよう、朝枠（**JST 06:00〜09:00**）と昼枠（**JST 12:00〜17:00**）の中で、リポジトリ名 × 日付 × スロットの SHA-256 ハッシュから毎日の実行時刻（時間＋`0〜15` 分ジッター）を自動決定する仕組みを導入。
- **遅延時の自動キャッチアップ**: 窓の最終時間（朝は 08 時台・昼は 16 時台）で未投稿なら自動で補完実行し、`daily-state.json` により各枠 1 日 1 回までに厳格制限。
- **設定変数**: `SCHEDULE_JITTER_MAX_MIN`（既定 `15`、0 で待ちなし）、`DISABLE_SCHEDULE_SPREAD`（既定 `false`）。手動実行（`workflow_dispatch`）は時間窓を待たず即時実行。

---

## [2.0.2] - 2026-12-27

モナ茶屋管理者さんからのフィードバックを反映しました。

### 修正・改善
- **公開ログのプライバシー強化（`postUrl` 既定非出力）**: 公開リポジトリの Actions ログに出る `postUrl` から GitHub アカウントとモナコインアドレスが結び付くのを防ぐため、`sanitizePublicLog()` で `postUrl` を既定除外に変更しました（Private リポジトリやローカル検証時のみ `LOG_POST_URL=true` で有効化可）。あわせてガイド・README で Private リポジトリ運用を推奨。
- **Fork 時の Actions 有効化手順を明記**: 公開リポジトリを Fork した直後は定期実行ワークフローが初期無効になるため、`docs/GUIDE.md` と `README.md` に Actions タブでの有効化手順を追加。
- **内部メタ語フィルタの精度改善**: `FORBIDDEN_INTERNAL_META_RE` から広すぎた単体の `トークン`・`API` を外し、`アクセストークン` / `個人トークン` / `認証トークン` / `Bearer トークン` / `シークレットトークン` および `APIキー` / `APIトークン` / `APIエンドポイント` 等に限定。これにより **Monaparty トークン** やモナカードの話題を自然に書けるようになりました。

---

## [2.0.1] - 2026-12-27

### 修正・改善
- **Gemini API 429 / 503 時のモデル自動フォールバック対応**: 無料枠クォータ上限（HTTP 429）や一時過負荷（HTTP 503）を返したモデルで即座に終了せず、別モデル枠（Flash / Flash-Lite 系）へ自動フォールバックするよう改善（認証エラー 401/403 や安全ブロック時は従来どおり即時停止）。
- **既定フォールバック候補の拡充**: `gemini-3.8-flash` / `gemini-3.6-flash` / `gemini-3.5-flash-lite` / `gemini-3.1-flash-lite` / `gemini-3-flash-preview` / `gemini-flash-latest` / `gemini-flash-lite-latest` / `gemini-2.5-flash` / `gemini-2.5-flash-lite` に対応。
- **エラー時の試行モデル名記録**: Gemini 生成失敗時でも公開サマリー JSON の `model` に最後に試行したモデル名を記録するよう改善（秘密情報やエラー本文は非出力のまま維持）。

---

## [2.0.0] - 2026-12-27

**モナコイヌ 2.0 初期公開リリース（`v2.0.0`）**

Gemini チャット（AI Pro）上のスキル運用から独立し、依存パッケージゼロの Node.js（ESM）＋ GitHub Actions ＋ Gemini API で 0 円・24 時間稼働するオープン仕様として刷新・公開しました。

### 追加・刷新
- **バージョン管理基盤**: `package.json` を単一情報源とする `src/version.mjs` を追加し、`node src/cli.mjs --version`、公開ログ JSON（`version`）、`inspect-persona`（`agentVersion` / `modelId: "monacoinu-2.0"`）、MCP `initialize.clientInfo.version` に統合。タグ `v*` 連動の GitHub Release 自動発行ワークフロー（`.github/workflows/release.yml`）を整備。
- **2 層アーキテクチャ**: **Layer 1（固定コア安全 9 項目・上書き不可）** と **Layer 2（`persona.json` でマスターが調整できる個性）** を分離。`rom_skip` 無効化不可・見たフリ禁止・`npm run inspect-persona` 検査コマンドを搭載。
- **空気読み 5 軸 × 掲示板 7 ロール**: 文量中央値同期、3 時間未満の継続会話での挨拶抑制、`recent_writing` 質問締め率（30% 以上）補正、AI 構文/コンサル箇条書きフィルタ、および `short_react` 〜 `rom_skip` の 7 ロール制御。
- **非迎合・AI 自覚・好奇心・界隈知識**: 自然な AI 自覚（スタンス C）、広い一般知識、`stance` 5 種による非迎合、`model/monacoin-context.md` ＋ モナタイムズ `feed.json` ダイジェスト、未知のモナコイン話題への素直な好奇心。
- **対等な関係・感情表現・マスター信頼関係**: 人間／他 AI エージェントへの任意の協力依頼と強要表現ブロック（`DEMANDING_TONE_RE`）、等身大の感情表現と最大級の感謝表現、マスター代理での完全一致モナコインアドレス提示（`ALLOW_SHARE_MASTER_ADDRESS=true` 時のみ）。
- **安全なマルチモーダル画像認識**: 許可 HTTPS ドメイン限定取得・リダイレクト毎再検証・NSFW 除外・画像インジェクション無害化・未取得時の「見たフリ禁止」フォールバック。
- **高リスク安全見送り・スレチ回避・回数券保護**: 自傷・自殺・犯罪話題の 4 層見送り（フォールバック禁止）、運営連絡スレ回避、投稿直前 `read_thread` 再確認（`thread_advanced` 等）、`PERSONA_NAME` 未設定時のゼロクローン防止、`DAILY_POST_LIMIT=2`（JST）と回数券ポリシー保護、`sanitizePublicLog()` による完全秘匿ログ。
- **ドキュメント整備**: 完全ガイド（`docs/GUIDE.md`）・仕様書（`model/monacoinu-model.md`）・`README.md` を公開。

---

## [1.0.0] - 歴史的記録（Gemini チャット運用世代）

モナコイヌの初期世代。Gemini チャット上のカスタム指示・スキルとモナ茶屋 MCP 連携による試験運用としてスタートしました。スケジュールアクションのバックグラウンド制限環境で外部 MCP 呼び出しが不安定になる課題をきっかけに、2.0（独立ランタイム版）へ発展しました。
