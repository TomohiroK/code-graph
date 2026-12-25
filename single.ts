import { Codex } from "@openai/codex-sdk";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { z } from "zod/v4";
import { build, Design, Requirements, Verdict } from "./graph.ts";
import { prepareTarget, publish } from "./github.ts";
import { ConstraintError, projectRecord } from "./records.ts";
import { check, checkout, identify } from "./workspace.ts";

const READ_TIMEOUT = 300_000;
const EDIT_TIMEOUT = 600_000;
const [source, task, mode, ...extra] = process.argv.slice(2);
if (!source || !task?.trim() || extra.length || (mode !== undefined && mode !== "--run" && mode !== "--pr"))
  throw Error('node agent.ts /path/to/repo "開発方針" [--run | --pr]');

const {repo, github} = identify(source);
const record = mode ? projectRecord(repo, github) : undefined;
const notes = new Set<string>();
let stage = "対象確認";
let attempts = 0;
let outcome = "";
function enter(name: string) {
  stage = name;
  console.log(name);
}

async function run() {
  const {base, cwd, dir, guard} = checkout(repo);
  const target = mode === "--pr" ? prepareTarget(repo, base) : undefined;
  if (target) console.log("対象", target.name, "基準ブランチ", target.branch);
  enter("変更前テスト");
  const before = check(cwd);
  if (!before.ok) throw new ConstraintError("変更前から既存テストが失敗しています", {cause: Error(before.report)});
  console.log("Baseline OK", before.report);
  if (!record) return;

  const policy = readFileSync(new URL("./AGENTS.md", import.meta.url), "utf8");
  const lessons = readFileSync(new URL("./LESSONS.md", import.meta.url), "utf8");
  const context = [
    "以下は制御側の運用方針。現在の作業ディレクトリは開発対象の作業コピー。過去の記録は制御側が提供する。",
    policy, "今回の開発方針", task,
    "作業範囲は既存の src 内の JS/TS 実装ファイルのみ。テスト・設定の編集、追加・削除、依存追加、Git の書き込みは禁止。",
    "以下の過去の記録は参考情報。現状を調べ、今回にも該当する点だけを使う。",
    JSON.stringify({common: lessons, previous: record.previous})
  ].join("\n");
  const sdk = new Codex({env: {HOME: homedir(), PATH: process.env.PATH!}});
  const options = {workingDirectory: cwd, approvalPolicy: "never", networkAccessEnabled: false, webSearchMode: "disabled"} as const;
  async function readOnly<T extends z.ZodType>(schema: T, instructions: string, data?: unknown) {
    const thread = sdk.startThread({...options, sandboxMode: "read-only"});
    const response = await thread.run([context, instructions, JSON.stringify(data)].join("\n"),
      {outputSchema: z.toJSONSchema(schema), signal: AbortSignal.timeout(READ_TIMEOUT)});
    return schema.parse(JSON.parse(response.finalResponse));
  }
  const dev = sdk.startThread({...options, sandboxMode: "workspace-write"});
  const save = (name: string, content: string) =>
    writeFileSync(join(dir, name), content, {flag: "wx", mode: 0o600});
  let tested = "";
  const graph = build({
    async analyze() {
      enter("要件整理");
      return readOnly(Requirements, [
        "要件整理のみ。対象の規約と実装を読み、目的・影響範囲・前提を summary、検証可能な受入条件を criteria にまとめる。",
        "通常は proceed。重大な未決事項や範囲外の変更が必要なら human とし、理由を summary に書く。"
      ].join("\n"));
    },
    async design(s) {
      enter("設計");
      const design = await readOnly(Design, [
        "設計のみ。要件と利用先を照合し、変更方法と回帰リスクを summary に、英語の命令形50文字以内の件名を commitTitle に書く。",
        "testCode は受入条件を検証する完全な JavaScript。コードフェンス不要。node:test と node:assert/strict を使う。",
        "Node.js 24 でリポジトリ直下から ESM の標準入力として実行する。./src/ から対象を import し、通常と境界の挙動を確認する。",
        "入出力や外部コマンド、ネットワーク、テストのスキップは禁止。実現可能なら proceed、判断不能なら human とし理由を summary に書く。"
      ].join("\n"), s.requirements);
      if (guard()) throw new ConstraintError("実装前に差分が発生しました");
      if (design.decision === "proceed") save("acceptance.test.mjs", design.testCode + "\n");
      return design;
    },
    async edit(s) {
      attempts = s.attempts + 1;
      enter("実装 " + attempts);
      await dev.run([context, "実装のみ。要件と設計に沿って修正する。指摘は原因を調べて修正する。テスト実行は制御側が行う。",
        JSON.stringify({requirements: s.requirements, design: s.design?.summary, feedback: s.feedback})].join("\n"),
        {signal: AbortSignal.timeout(EDIT_TIMEOUT)});
    },
    check(s) {
      enter("変更後テスト");
      tested = guard();
      if (!tested.trim()) throw new ConstraintError("変更がありません。手動確認してください");
      if (!s.design || !("testCode" in s.design) || !s.design.testCode) throw new ConstraintError("追加テストがありません");
      const existing = check(cwd);
      if (!existing.ok) {
        notes.add("既存テスト失敗。次回は既存の呼び出し側と互換性を設計時に確認する。");
        return existing;
      }
      const added = check(cwd, s.design.testCode);
      if (!added.ok) notes.add("追加テスト失敗。次回は実装前に受入条件と境界値を照合する。");
      return {ok: added.ok, report: existing.report + "、" + added.report};
    },
    async review(s) {
      enter("レビュー");
      const verdict = await readOnly(Verdict, [
        "レビューのみ。git diff HEAD、依頼、受入条件、追加テストとその結果を照合する。設計やテスト自体の妥当性も調べる。",
        "実装修正で解決できる問題は fix、判断不能やテスト自体の不備は human、問題なしは pass。",
        "reason に根拠・不足テスト・人の確認点を書く。lesson は他の作業でも再確認すべき改善点を一文で、なければ空文字。",
        "reason と lesson に秘密情報、ログや依頼の原文を含めない。lesson には固有名やコードも含めない。"
      ].join("\n"), {requirements: s.requirements, design: s.design, tests: s.testReport});
      if (guard() !== tested) throw new ConstraintError("テスト後に差分が変わりました");
      if (verdict.decision === "fix") notes.add("レビュー指摘により再実装が必要になった。");
      if (verdict.lesson) notes.add("次回の確認候補　" + verdict.lesson);
      return verdict;
    }
  });

  const result = await graph.invoke({task});
  const report = [
    "## 要件", result.requirements?.summary,
    ...(result.requirements?.criteria.map(c => "- " + c) ?? []),
    "## 設計", result.design?.summary ?? "未実施",
    "## 検証", "変更前　" + before.report, "実装回数　" + result.attempts,
    result.testReport || "変更後テスト未実施",
    "## " + (result.status === "ready" ? "レビューと最終確認点" : "停止理由"), result.feedback
  ].join("\n\n");
  save("report.md", report);
  console.log(result.status, result.feedback, join(dir, "report.md"));
  if (result.status !== "ready") {
    outcome = stage + "で停止";
    notes.add("次回は ~/" + basename(dir) + "/report.md で停止理由を確認し、判断事項や未解決の指摘を解消する。");
    process.exitCode = 2;
    return;
  }
  enter("最終差分確認");
  if (!result.design || !("commitTitle" in result.design) || !tested || guard() !== tested) throw new ConstraintError("検証済みの差分を確認できません");
  notes.add("再検証結果　" + result.testReport + "、レビュー合格");
  save("review.patch", tested);
  console.log("確認用パッチ", join(dir, "review.patch"));
  if (target) {
    enter("PR 作成");
    const url = publish(target, repo, dir, tested, result.design.commitTitle, report);
    outcome = "PR 作成済み " + url;
    console.log("最終確認待ち", url);
  } else outcome = "ローカル確認待ち";
}

try {
  await run();
} catch (error) {
  if (error instanceof ConstraintError) notes.add("制約　" + error.message);
  else notes.add("次回は停止した工程の実行環境と出力形式を確認する。");
  throw error;
} finally {
  if (record) {
    record.save(outcome || stage + "で異常終了", attempts, notes);
    console.log("振り返り", record.file);
  }
}
