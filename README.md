# agy-external-worker

**Antigravity 向け「DSH 優先 → OpenCode 予備」外部 Worker フォールバック・プラグイン**

Antigravity を Orchestrator（設計・指示・`git diff` 検収・テスト実行）とし、通常時は純正 Executor（Claude / GPT）をそのまま使いつつ、クォータ上限・レート制限・明示指示のとき**だけ**ローカルの外部 CLI に実作業を委譲します。

- **第 1 優先:** [DeepSeek Harness (`@deepseek-ai/dsh`)](https://www.npmjs.com/package/@deepseek-ai/dsh)（`--profile headless`）
- **第 2 優先（予備）:** [OpenCode CLI](https://opencode.ai)（`run --agent build`）
- **ゼロ依存実行:** `dist/dsh-worker.mjs` と `dist/opencode-worker.mjs` にバンドル済みのため、利用者はプラグイン導入後に `npm install` 不要で即起動できます（Windows / macOS / Linux 対応）。
- **堅牢な運用機能（v1.1.0）:** 構造化エラー分類（`rate_limit` / `quota` / `auth` / `region` / `busy` 等）、読み取り専用調査モード対応、非 Windows のプロセスグループ終了、同一 `workdir` 排他ロック＋タスク ID 付き一時ファイル、ログ自動ローテーション、`git diff --stat`、MCP progress notification 対応。

---

## 動作要件

- **プラグイン本体 & OpenCode Worker:** Node.js **>= 20.0.0**
- **DSH CLI（`@deepseek-ai/dsh`）を使う場合:** Node.js **>= 24.9.0**（DSH 側のエンジン要件）

---

## クイックスタート（3 ステップ）

### 1. プラグインをインストール

**方法 A: Antigravity CLI から直接インストール**
```bash
agy plugin install https://github.com/xianxing06-stack/agy-external-worker
```

**方法 B: クローンして 1 コマンド導入（アップグレード時も旧ファイルをクリーン置換）**
```bash
git clone https://github.com/xianxing06-stack/agy-external-worker.git
cd agy-external-worker
node scripts/setup.mjs --install-plugin
```

### 2. 外部 Worker CLI を準備（DSH / OpenCode のどちらか、または両方）

```bash
# 第 1 優先: DeepSeek Harness CLI（Node >= 24.9）
npm install -g @deepseek-ai/dsh

# 第 2 優先: OpenCode CLI（任意・予備）
# https://opencode.ai の手順で導入
```

### 3. 環境診断と初期設定

```bash
# 環境のヘルスチェック（読み取り専用）
node scripts/setup.mjs --doctor

# DSH の headless プロファイルで認証情報 (~/.dsh/.credentials.yaml) を有効化
node scripts/setup.mjs --fix-dsh-profile

# 作業用一時ファイル・ログパターンをグローバル .gitignore に追加（任意）
node scripts/setup.mjs --fix-gitignore
```

最後に **Antigravity を再起動**（または `Additional Options (...) > MCP Servers` から再読み込み）すれば完了です。

---

## 提供される MCP ツール

| バックエンド | ツール | 主な引数 |
| :--- | :--- | :--- |
| **DSH（第 1 優先）** | `dsh_dispatch` / `dsh_rework` / `dsh_read_log` | `workdir`, `instructions`/`feedback`, `session_id`, `model`, `permission_mode`(`read-only` / `workspace-write` / `danger-full-access`), `approval_policy`(`never` / `ask`), `timeout_sec` |
| **OpenCode（第 2 優先）** | `opencode_dispatch` / `opencode_rework` / `opencode_read_log` | `workdir`, `instructions`/`feedback`, `session_id`, `model`, `agent`(`build` / `plan` 等), `auto_approve`, `timeout_sec` |

共通戻り値: `status`, `error_type`, `exit_code`, `session_id`, `changed_files`, `diff_stat`, `summary`（末尾 1,500 字）, `log_path`。

---

## 環境変数（任意オーバーライド）

| 変数 | 説明 | 既定値 |
| :--- | :--- | :--- |
| `DSH_BIN` | `dsh` バイナリまたは `@deepseek-ai/dsh/lib/bin.js` の明示パス | 自動検出 |
| `DSH_PROFILE` | DSH 実行プロファイル名 | `headless` |
| `DSH_MODEL` | DSH のデフォルトモデル上書き（`provider/model` または `model`） | プロファイル既定 |
| `OPENCODE_BIN` | `opencode` 実行ファイルの明示パス | 自動検出 |
| `OPENCODE_AGENT` | `opencode run --agent` に渡す既定エージェント名 | `build` |
| `OPENCODE_MODEL` | OpenCode のデフォルトモデル上書き（`provider/model`） | CLI 既定 |
| `WORKER_LOG_MAX_BYTES` | ログファイルのローテーション・1 実行あたりの上限バイト数（最小 1024） | `5242880`（5MB） |

---

## トラブルシューティング

- **`MISSING_CREDENTIAL` が出る（DSH）:** `dsh-headless` は既定で `@deepseek-ai/dsh-credentials-local` が無効です。`node scripts/setup.mjs --fix-dsh-profile` を実行してください（既存の `disabled: true` も重複させず置換します）。
- **OpenCode Go でリージョンエラー（`error_type: "region"`）が出る:** OpenCode Console の Privacy / Regions 設定で `Global` を選択するか、`model` 引数または `DSH_MODEL` に US ホスト対応モデル（例: `opencode-go/gpt-5.6-luna`）を指定してください。
- **手動 `mcp_config.json` から移行する場合:** `~/.gemini/config/mcp_config.json` に既存の `dsh-worker` / `opencode-worker` 定義がある場合は重複を避けるため削除してください。

---

## 開発・ビルド・テスト

```bash
npm install
npm run build       # src/*.js -> dist/*.mjs を単一バンドル
npm test            # pretest で自動ビルド後、全ユニット・統合テストを実行（環境非依存）
npm run check:dist  # dist/ が最新ビルドと一致しているか検証
npm run doctor      # 環境診断
```
