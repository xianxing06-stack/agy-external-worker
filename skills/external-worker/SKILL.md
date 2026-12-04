---
name: external-worker
description: >-
  【フォールバック専用・DSH 優先】ローカルの外部 Worker MCP（第1優先: DeepSeek Harness / DSH `dsh_dispatch`・`dsh_rework`・`dsh_read_log`、第2優先: OpenCode CLI `opencode_dispatch`・`opencode_rework`・`opencode_read_log`）を呼び出し、コード編集・リファクタリングを委譲するスキル。
  純正 Executor（Claude / GPT）が利用可能な通常時は使用しない。純正 Executor への委譲がクォータ上限・レート制限・利用不可で失敗した場合、またはユーザーが「DSH を使って」「OpenCode Worker を使って」「外部 Worker を使って」「Claude/GPT 枠が切れた」等と明示した場合のみ使用する。
---

# External Worker フォールバック運用（DSH 優先 → OpenCode 予備）

Antigravity = Orchestrator（設計・指示・`git diff` 検収・テスト実行）、外部 CLI（DSH / OpenCode）= Worker（コード編集の実作業）。

## 発動条件と優先順位（最重要）

通常時、および純正 Executor（Claude / GPT モデル）が利用可能な状態では、**このスキルおよび外部 Worker（DSH / OpenCode）を一切使用せず、必ず純正 Executor に委譲すること。**

以下のいずれかに該当する場合**のみ**、外部 Worker を起動する:

1. Orchestrator として動作中、純正 Executor への委譲がクォータ上限・レート制限・利用不可エラーで失敗した場合（発生後は**同一セッション内の後続タスクも**外部 Worker を使用する）。
2. ユーザーから「DSH を使って」「OpenCode Worker を使って」「外部 Worker を使って」「Claude/GPT 枠が切れた」等の明示的な指示があった場合。

### 外部 Worker の選択優先順位

| 優先順位 | バックエンド | 使用条件 | MCP ツール |
| :--- | :--- | :--- | :--- |
| **第 1 優先** | **DSH（DeepSeek Harness）** | フォールバック発動時のデフォルト、またはユーザーが DSH を指定した場合 | `dsh_dispatch`, `dsh_rework`, `dsh_read_log` |
| **第 2 優先（予備）** | **OpenCode CLI** | DSH がエラー・クォータ上限・タイムアウト・未導入で失敗した場合、またはユーザーが OpenCode を明示指定した場合 | `opencode_dispatch`, `opencode_rework`, `opencode_read_log` |

- DSH が失敗（`status: "error"` / `"timeout"` や未導入）した場合は、同一タスクを `opencode_dispatch` へ自動的に切り替えて継続する。

## 実行プロトコル

1. **PLAN**: Antigravity 自身はソースコードを直接編集しない（1〜2 行の軽微な修正を除く）。変更対象・仕様・制約・完了基準を整理し、まず `dsh_dispatch`（DSH 不可時は `opencode_dispatch`）を呼ぶ。
2. **REVIEW**: Worker の完了報告を鵜呑みにしない。Antigravity 側で必ず `git diff` を確認し、ローカルのビルド・テストを実行する。
3. **REWORK**: テスト失敗や仕様漏れがあれば、実行した側と同一バックエンドの `dsh_rework` / `opencode_rework` で差し戻す（**最大 2 回**。解決しなければユーザーへ報告）。詳細エラーが必要な場合のみ `dsh_read_log` / `opencode_read_log` を呼ぶ。

## ツール一覧

### DSH Worker（第 1 優先）

| ツール | 引数 | 用途 |
| :-- | :-- | :-- |
| `dsh_dispatch` | `workdir`*, `instructions`*, `model`, `timeout_sec`(300) | 新規タスク委譲（`model` 指定時は `--patch` で動的上書き） |
| `dsh_rework` | `workdir`*, `feedback`*, `session_id`, `model`, `timeout_sec`(300) | 差し戻し（`session_id` 省略時は直前セッション自動解決） |
| `dsh_read_log` | `workdir`*, `tail_lines`(100) | `.dsh-worker.log` 末尾取得 |

### OpenCode Worker（第 2 優先・予備）

| ツール | 引数 | 用途 |
| :-- | :-- | :-- |
| `opencode_dispatch` | `workdir`*, `instructions`*, `model`, `timeout_sec`(300) | 新規タスク委譲 |
| `opencode_rework` | `workdir`*, `feedback`*, `session_id`, `timeout_sec`(300) | 差し戻し（`session_id` 省略時は直前セッション継続） |
| `opencode_read_log` | `workdir`*, `tail_lines`(100) | `.opencode-worker.log` 末尾取得 |

共通戻り値: `status`(`success`/`error`/`timeout`), `exit_code`, `session_id`, `changed_files`, `summary`(末尾 1,500 字), `log_path`。`session_id` は対応する `*_rework` に引き継ぐ。

## 注意

- `.dsh-task.md` / `.dsh-model-patch.yml` / `.opencode-task.md`（実行後自動削除）と `.dsh-worker.log` / `.opencode-worker.log` はコミットしない。
- `instructions` には対象ファイル・制約・完了基準・検証コマンドを具体的に書く。
- 並行して同一 `workdir` に複数 dispatch しない。
