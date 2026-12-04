# agy-external-worker

**Antigravity 向け「DSH 優先 → OpenCode 予備」外部 Worker フォールバック・プラグイン**

Antigravity を Orchestrator（設計・指示・`git diff` 検収・テスト実行）とし、通常時は純正 Executor（Claude / GPT）をそのまま使いつつ、クォータ上限・レート制限・明示指示のとき**だけ**ローカルの外部 CLI に実作業を委譲します。

- **第 1 優先:** [DeepSeek Harness (`@deepseek-ai/dsh`)](https://www.npmjs.com/package/@deepseek-ai/dsh)（`--profile headless`）
- **第 2 優先（予備）:** [OpenCode CLI](https://opencode.ai)（`run --auto --agent build`）
- **ゼロ依存実行:** `dist/dsh-worker.mjs` と `dist/opencode-worker.mjs` にバンドル済みのため、利用者はプラグイン導入後に `npm install` 不要で即起動できます（Windows / macOS / Linux 対応）。

---

## クイックスタート（3 ステップ）

### 1. プラグインをインストール

**方法 A: Antigravity CLI から直接インストール（GitHub 公開後）**
```bash
agy plugin install https://github.com/xianxing06-stack/agy-external-worker
```

**方法 B: クローンして 1 コマンド導入**
```bash
git clone https://github.com/xianxing06-stack/agy-external-worker.git
cd agy-external-worker
node scripts/setup.mjs --install-plugin
```

### 2. 外部 Worker CLI を準備（DSH / OpenCode のどちらか、または両方）

```bash
# 第 1 優先: DeepSeek Harness CLI（Node >= 24.9 推奨）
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

# 作業用一時ファイル・ログをグローバル .gitignore に追加（任意）
node scripts/setup.mjs --fix-gitignore
```

最後に **Antigravity を再起動**（または `Additional Options (...) > MCP Servers` から再読み込み）すれば完了です。

---

## 使い方

通常どおり Antigravity を使ってください。純正 Executor が利用可能な間はこのプラグインは発動しません。

以下のケースで自動的に（または明示指示で）外部 Worker が使われます：
- 純正 Executor のクォータ上限・レート制限・利用不可エラーが発生したとき
- ユーザーから「**DSH を使って実装して**」「**Claude/GPT 枠が切れたので外部 Worker に任せて**」「**OpenCode を使ってテストを書いて**」と指示したとき

### 提供される MCP ツール

| バックエンド | ツール | 役割 |
| :--- | :--- | :--- |
| **DSH（第 1 優先）** | `dsh_dispatch` / `dsh_rework` / `dsh_read_log` | `.dsh-task.md` 経由で非対話実行・セッション自動継続・ログ取得 |
| **OpenCode（第 2 優先）** | `opencode_dispatch` / `opencode_rework` / `opencode_read_log` | `.opencode-task.md` 経由で非対話実行・セッション継続・ログ取得 |

---

## 環境変数（任意オーバーライド）

| 変数 | 説明 | 既定値 |
| :--- | :--- | :--- |
| `DSH_BIN` | `dsh` バイナリまたは `@deepseek-ai/dsh/lib/bin.js` の明示パス | 自動検出 |
| `DSH_PROFILE` | DSH 実行プロファイル名 | `headless` |
| `OPENCODE_BIN` | `opencode` 実行ファイルの明示パス | 自動検出 |
| `OPENCODE_AGENT` | `opencode run --agent` に渡すエージェント名 | `build` |

---

## トラブルシューティング

- **`MISSING_CREDENTIAL` が出る（DSH）:** `dsh-headless` は既定で `@deepseek-ai/dsh-credentials-local` が無効です。`node scripts/setup.mjs --fix-dsh-profile` を実行してください。
- **OpenCode Go でリージョンエラー（HTTP 400）が出る:** OpenCode Console の Privacy / Regions 設定で `Global` を選択するか、`dsh_dispatch` の `model` 引数に US ホスト対応モデル（例: `opencode-go/gpt-5.6-luna`）を指定してください。
- **手動 `mcp_config.json` から移行する場合:** `~/.gemini/config/mcp_config.json` に既存の `dsh-worker` / `opencode-worker` 定義がある場合は重複を避けるため削除してください。

---

## 開発・ビルド・テスト

```bash
npm install
npm run build   # src/*.js -> dist/*.mjs を単一バンドル
npm test        # ユニット + バンドル済み MCP プロトコルテスト
npm run doctor  # 環境診断
```
