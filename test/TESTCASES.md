# Test Cases

## 実行手順

テスト用の追加パッケージは不要です（既存の `@types/node` と `typescript` で動作します）。

1. ユニットテストを実行する
   ```bash
   npm test
   ```
2. 本番ビルドも問題ないことを確認する
   ```bash
   npm run compile
   ```

---

## 収録テストスイート（全6スイート・26ケース）

テストには VS Code の `TextEditorEdit` と同じ文字オフセット計算・範囲重複チェックを行うシミュレータ（`applyLineEditsToText`）を入れており、出力文字列だけでなく**範囲重複がないこと・未変更行の改行コードが維持されること**まで検証します。

1. **`stripOuterCodeFence & parseLlmDiff`（5ケース）**
   * 外側の ```` ```diff ```` のみ剥がして内部の Markdown コードブロックを維持
   * 行番号なし `@@`・`...` 分割・空行スペース欠落・`\ No newline at end of file`
   * ハンク内の `--- ` / `+++ ` / `index `（SQL コメント・CLI フラグ・Markdown リスト・連続 `---`/`+++`）が消えないこと
2. **`selectHunksForDocument (multi-file diff guard)`（4ケース）**
   * 複数ファイル `diff --git` からのアクティブファイル抽出（階層付き末尾一致）
   * Windows パス（`\`・大文字小文字無視）の判定
   * 一致ファイルなし／無題ファイル時のエラーガード（単一ファイル diff は通過）
3. **`ambiguity detection in exact, whitespace, and similarity searches`（5ケース）**
   * 完全一致・空白正規化・類似度検索それぞれの曖昧スキップ（`ambiguous match` / `ambiguous similarity match`）
   * 空白正規化で曖昧になった時点で類似度フォールバックへ進まないこと
   * 先行ハンクによるカーソル前進で後続ハンクが一意に当たるケース
4. **`indentation adjustment on fallback matches`（5ケース）**
   * Python ブロックの浅いインデントへの一律加算補正
   * 深いインデントからの共通プレフィックス除去補正
   * 2スペース ↔ 4スペースのスケーリング補正（YAML）
   * スペース → タブ変換補正（Go 風コード）
   * 不整合なインデント差のときに無理に書き換えず `unadjusted` を返すこと
5. **`minimal line-range edits & document boundary cases`（4ケース）**
   * CRLF / LF 混在ファイルで未変更行の改行コードがそのまま残ること
   * コンテキスト行が重なる近接2ハンクの非重複適用
   * ファイル先頭挿入・最終行削除・最終行後ろへの追記
   * 末尾純粋削除／末尾純粋挿入＋直前編集が `normalizeEditsForLines` で安全に統合されること
6. **`prose, Japanese text, and large files`（3ケース）**
   * パブリックドメインの *Alice's Adventures in Wonderland* 第1章冒頭（Project Gutenberg 表記なし）での類似度マッチと原本コンテキスト保持
   * 日本語ドキュメントでのバイグラム類似度フォールバックマッチ（元コンテキスト保持）
   * 3,000行の動的生成ファイルに対し、3件の最小 `LineEdit` で正確にパッチできること
