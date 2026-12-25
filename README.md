# Codex 開発グラフ
Node.js 24.12 以降の24系、Git、Docker Desktop、ログイン済みのCodexを想定。実行は信頼できる小規模なGitプロジェクトに限定してください。展開したフォルダで実行します。

## 1. 分岐だけ試す（Codex・Docker不要）
```sh
npm ci
npm test
npx tsc
```
graph.ts が制御、agent.ts が外部サービスとの接続、test.ts が8ケースの分岐試験です。

## 2. デモ（初回のみGitを初期化）
```sh
docker pull node:24-alpine
git -C demo init
git -C demo add src test
git -C demo -c user.name=Demo -c user.email=demo@example.org commit -m baseline
node agent.ts ./demo "labelで名前の前後の空白を取り除く"
```
ここまでは変更前のテストのみ。Baseline OK を確認後、次でCodexを呼びます。利用枠を消費します。
```sh
node agent.ts ./demo "labelで名前の前後の空白を取り除く" --run
```
毎回 ~/codex-run-XXXXXX/work に浅い複製を残します。ready なら隣の review.patch を読んでください。元のツリーに自動適用しません。次は表示されたパスに置換します。
```sh
git -C demo apply --check ~/codex-run-XXXXXX/review.patch
```
これは適用可否の確認のみ。実際の適用は内容確認後に --check を外します。デモのテストは既存の挨拶だけを確認します。新しい空白除去の要件は手動でも確認してください。作業コピーは確認後に個別に削除してください。

## 3. 実際のプロジェクトへの移植
- 変更前テスト成功が前提です。既に落ちているテストの修復には未対応。テスト失敗やレビューのfixは同じ開発スレッドに戻ります。レビューは毎回新規。humanや3回目の失敗は終了コード2、例外は異常終了です。判定が通っても人の確認が必要です。
- guard() は既存の src 以下の JS/TS 系ファイルの編集だけを許可します。新規ファイル、削除、モード変更等は停止します。パス規則は事後チェックです。作業中の変更を防ぐ境界ではありません。
- check() は依存追加不要の test/acceptance.test.mjs を固定実行します。Dockerに渡すのは複製の読み取り専用マウントです。PHPなら依存を組み込んだテスト用イメージ、PHPUnitのコマンド、成功判定、許可拡張子を一緒に変更してください。実データは使わず、受入試験を別途管理してください。
- 1回の上限は実装10分、テスト2分、レビュー5分。テスト終了コード1には設定エラーも含まれ得ます。例外時は自動復旧しません。
- ローカル実行でもモデルにはコードやテストログが送られ得ます。秘密情報を含まない専用環境を使い、既存のCodex設定・MCP・フックも確認してください。Docker隔離はテストのみ。実装用Codexからの読み取り全体を制限する仕組みではありません。
