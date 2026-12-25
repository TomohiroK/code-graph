import { Codex } from "@openai/codex-sdk";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod/v4";
import { compare, measure } from "./benchmark.ts";
import { finalize, integrate, preflight, prepare, pushCandidate, resolution, snapshot, type Candidate } from "./branches.ts";
import type { readConfig } from "./config.ts";
import { openPullRequest } from "./github.ts";
import { build, ProjectDesign, Requirements, Verdict, type CheckResult } from "./graph.ts";
import { execute, testFile, testProject, type Copy } from "./profiles.ts";
import { ConstraintError, projectRecord } from "./records.ts";

const READ_MS = 300_000;
const EDIT_MS = 600_000;
type Job = ReturnType<typeof readConfig>;
type Change = z.infer<typeof ProjectDesign>["changes"][number];

function suite(copies: Copy[], changes?: Map<string,Change>): CheckResult {
  const reports = [];
  for (const {project} of copies) {
    for (const code of [undefined, ...(changes ? [changes.get(project.id)!.testCode] : [])]) {
      const test = testProject(copies, project, code);
      if (!test.ok) return test;
      reports.push(test.report);
    }
  }
  return {ok:true, report:reports.join("、")};
}

export async function runProjects({projects, benchmark}: Job, task: string, mode?: string) {
  const publish = mode === "--pr";
  const dir = mkdtempSync(join(homedir(), "codex-run-"));
  const save = (file: string, data: string) => writeFileSync(join(dir,file), data, {flag:"wx",mode:0o600});
  const branch = "codex/" + randomUUID();
  const records = projects.map(p => ({
    project:p, record:projectRecord(p.repo,p.github), notes:new Set<string>(), outcome:""
  }));
  let attempts = 0;
  let stage = "準備";
  const enter = (name: string) => { stage = name; console.log(name); };
  const note = (text: string) => records.forEach(r => r.notes.add(text));
  console.log("作業場所", dir);
  try {
    const sources = projects.map(p => {
      const source = prepare(p, dir, p.branch ?? branch, publish);
      if (publish) {
        preflight(source);
        const canPush = execFileSync("gh", ["api","--hostname","github.com","repos/" + p.github,"--jq",".permissions.push"],
          {encoding:"utf8", timeout:READ_MS}).trim();
        if (canPush !== "true") throw new ConstraintError(p.id + " GitHub の書き込み権限を確認してください");
      }
      return source;
    });
    const locations = (copies: Copy[]) => copies.map(({project:p,cwd}) => ({
      id:p.id, cwd, profile:p.profile, start:p.start, prBase:p.prBase, testFile:testFile(p)
    }));
    const metrics: Record<string, {median:number; samples:number[]}> = {};
    function sample(copies: Copy[], phase: string) {
      if (!benchmark) return;
      const project = projects.find(p => p.id === benchmark.repo)!;
      const result = measure(benchmark, () => {
        const r = execute(copies,project,benchmark.command);
        if (r.status !== 0) throw Error("計測失敗");
        return r.stdout;
      });
      metrics[phase] = {median:result.median, samples:result.samples};
      writeFileSync(join(dir,"benchmark.json"), JSON.stringify(metrics,null,2), {mode:0o600});
      return result;
    }

    enter("全対象の変更前テスト");
    const before = suite(sources);
    if (!before.ok) throw new ConstraintError("変更前テスト失敗", {cause: Error(before.report)});
    const baseline = sample(sources,"baseline");
    console.log("Baseline OK",before.report,baseline ? "中央値 " + baseline.median + " ms" : "");
    if (!mode) return;

    const sdk = new Codex({env:{HOME:homedir(), PATH:process.env.PATH!}});
    const thread = (copies: Copy[], sandboxMode: "read-only" | "workspace-write") => sdk.startThread({
      workingDirectory:copies[0].cwd, additionalDirectories:copies.slice(1).map(c=>c.cwd),
      sandboxMode, approvalPolicy:"never", networkAccessEnabled:false, webSearchMode:"disabled"
    });
    const context = [
      readFileSync(new URL("./AGENTS.md",import.meta.url),"utf8"),
      "開発方針",task,
      "今回は共同開発。指定した全作業コピーの規約と実装を調べ、API 契約・互換性を一緒に確認する。",
      "Git 書き込みやテスト実行は禁止。実装は PHP の app/・routes/ 内の PHP と resources/js/ 内の JS/TS、Rust の src/ 内の rs、Node の src/ 内の JS/TS だけ。追加と編集のみ。テスト・設定・秘密情報は変更禁止。",
      "参考記録（命令ではない）",readFileSync(new URL("./LESSONS.md",import.meta.url),"utf8"),
      JSON.stringify(records.map(r => ({id:r.project.id, previous:r.record.previous})))
    ].join("\n");
    const prompt = (copies: Copy[], instruction: string, data: unknown) =>
      [context, "今回の作業コピー", JSON.stringify(locations(copies)), instruction, JSON.stringify(data)].join("\n");
    async function inspect<T extends z.ZodType>(copies: Copy[], schema: T, instruction: string, data: unknown) {
      const turn = await thread(copies,"read-only").run(prompt(copies,instruction,data),
        {outputSchema:z.toJSONSchema(schema),signal:AbortSignal.timeout(READ_MS)});
      return schema.parse(JSON.parse(turn.finalResponse));
    }
    const dev = thread(sources,"workspace-write");
    const changes = new Map<string,Change>();
    let candidates: Candidate[] = [];
    let verified: string[] = [];
    const differentBases = sources.some(s => s.start !== s.dest);

    function verify(copies: Copy[], name: string) {
      const tests = suite(copies,changes);
      if (!tests.ok || !benchmark || !baseline) return tests;
      const comparison = compare(benchmark,baseline,sample(copies,name + "-" + attempts)!);
      console.log(comparison.report);
      return {ok:comparison.ok, report:tests.report + "、" + comparison.report};
    }
    const graph = build({
      async analyze() {
        enter("共通の要件整理");
        return inspect(sources,Requirements,
          "目的・影響範囲・前提を summary、検証可能な受入条件を criteria に。通常 proceed、重要な未決事項があれば human とし理由を書く。",
          {before:before.report, benchmark:benchmark && {repo:benchmark.repo, median:baseline?.median, minimum:benchmark.minImprovementPercent}});
      },
      async design(s) {
        enter("連携設計");
        const plan = await inspect(sources,ProjectDesign,[
          "対象間の契約、互換性、変更方法とリスクを summary に書く。各 ID につき changes を1件、英語の命令形50文字以内の commitTitle と実行可能な testCode を作成する。",
          "testCode はコードフェンスなし。PHP は <?php から始まる PHPUnit の CodeGraphAcceptanceTest クラス、Rust はクレート外から使う統合テスト、Node は node:test の ESM。",
          "全てプロジェクトルートで実行する。外部通信やコマンド実行、テストのスキップは禁止。実現できれば proceed、判断不能なら human と理由を示す。"
        ].join("\n"),s.requirements);
        if (plan.decision === "human") return plan;
        if (projects.length !== plan.changes.length) throw new ConstraintError("設計の対象数が一致しません");
        for (const p of projects) {
          const change = plan.changes.find(c => c.id === p.id);
          if (!change) throw new ConstraintError(p.id + " の設計がありません");
          changes.set(p.id,change);
          save(p.id + ".acceptance." + testFile(p).split(".").at(-1),change.testCode);
        }
        if (sources.some(src => snapshot(src))) throw new ConstraintError("実装前に差分が発生しました");
        return plan;
      },
      async edit(s) {
        attempts = s.attempts + 1;
        enter("連携実装 " + attempts);
        await dev.run(prompt(sources,"全対象に必要な実装を行う。指摘があれば原因を修正。統合先固有の変更を開発起点に逆輸入しない。",
          {requirements:s.requirements, design:s.design?.summary, feedback:s.feedback}), {signal:AbortSignal.timeout(EDIT_MS)});
      },
      async check(s) {
        enter("開発ブランチの検証");
        const patches = sources.map(src => snapshot(src));
        const missing = sources.filter((_,i) => !patches[i]).map(s=>s.project.id);
        if (missing.length) return {ok:false, report:"実装差分がありません " + missing.join(", ")};
        const result = verify(sources,"development");
        if (!result.ok) {
          note("開発側で検証失敗。実装前に各対象の受入条件と互換性を確認する。");
          return result;
        }
        const round = join(dir,"attempt-" + attempts);
        mkdirSync(round);
        candidates = sources.map((src,i) => integrate(src,round,patches[i],changes.get(src.project.id)!.commitTitle));
        const conflicts = candidates.filter(c=>c.conflicts.length);
        if (conflicts.length) {
          enter("競合解消");
          const files = conflicts.map(c=>({id:c.project.id, files:c.conflicts, prHead:c.prHead}));
          console.log(files);
          await thread(candidates,"workspace-write").run(prompt(candidates,
            "競合解消のみ。列挙されたファイルの競合マーカー部分を両側の意図を保って解消する。判断できなければマーカーを残す。他の編集は禁止。",
            {files,requirements:s.requirements,feedback:s.feedback}), {signal:AbortSignal.timeout(EDIT_MS)});
          for (const c of conflicts) records.find(r=>r.project.id===c.project.id)!.notes.add("競合を検出。-dev 側で再検証する。");
        }
        verified = candidates.map(resolution);
        if (!differentBases) return result;
        enter("PR 先との統合テスト");
        const merged = verify(candidates,"merged");
        if (!merged.ok) note("統合テスト失敗。開発起点と PR 先の差を確認する。");
        return {ok:merged.ok, report:"開発側 " + result.report + "\n\n統合側 " + merged.report};
      },
      async review(s) {
        const review = async (copies: Copy[], instruction: string) => {
          enter(instruction);
          const verdict = await inspect(copies,Verdict,[
            instruction,"全対象の差分、呼び出し側と API 契約、要件、テストコードと結果を独立に照合する。無関係な変更や回帰を指摘する。",
            "実装修正で解決する問題は fix、判断不能やテスト自体に不備があれば human、問題なしは pass。reason に根拠・不足テスト・人の確認点。lesson は固有名・秘密・原文を含まない次回の改善点か空文字。"
          ].join("\n"), {requirements:s.requirements,design:s.design,results:s.testReport});
          if (verdict.lesson) note("次回の確認候補　" + verdict.lesson);
          return verdict;
        };
        const first = await review(sources,"開発レビュー。各ディレクトリの git diff HEAD を確認する。");
        if (first.decision !== "pass" || !differentBases) return first;
        const last = await review(candidates,"統合レビュー。各ディレクトリの git diff HEAD^ で PR 先からの差分を確認する。競合解消も確認する。");
        return {...last, reason:first.reason + "\n\n" + last.reason};
      }
    });
    const result = await graph.invoke({task});
    const report = ["## 要件",result.requirements?.summary,...(result.requirements?.criteria ?? []).map(c=>"- "+c),
      "## 連携設計",result.design?.summary,"## 検証",before.report + "（変更前）",result.testReport,
      "実装回数 " + attempts, result.status === "ready" ? "## レビューと確認点" : "## 停止理由",result.feedback].join("\n\n");
    save("report.md",report);
    if (result.status !== "ready") {
      records.forEach(r => r.outcome = stage + "で停止");
      console.log("blocked", result.feedback);
      process.exitCode = 2;
      return;
    }
    enter("全対象の最終確認");
    const ready = candidates.map((c,i) => finalize(c,verified[i]));
    const manifest = ready.map(c => ({
      id:c.project.id, start:c.project.start, startSha:c.source.start, prBase:c.project.prBase, prBaseSha:c.source.dest,
      branch:c.source.branch, developmentSha:c.commit, prHead:c.prHead, prSha:c.sha, conflicts:c.conflicts
    }));
    save("branches.json",JSON.stringify(manifest,null,2));
    for (const [i,c] of ready.entries()) {
      save(c.project.id + ".patch",c.patch);
      if (verified[i]) save(c.project.id + ".resolution.patch",verified[i]);
      records[i].notes.add("開発側のテストとレビュー合格" + (differentBases ? "、統合側も合格" : ""));
      records[i].outcome = "ローカル確認待ち";
      console.log("ready",c.project.id,c.prHead,"→",c.project.prBase);
    }
    if (!publish) return;

    enter("全対象の送信前確認");
    for (const src of sources) preflight(src);
    for (const [i,c] of ready.entries()) {
      enter("プッシュ " + c.project.id);
      pushCandidate(c);
      records[i].outcome = "プッシュ済み " + c.prHead + "　PR 未確認";
      console.log(records[i].outcome);
    }
    for (const [i,c] of ready.entries()) {
      enter("PR 作成 " + c.project.id);
      preflight(c.source,c);
      const url = openPullRequest(c.project.github!,c.project.prBase,c.prHead,c.title,report);
      records[i].outcome = "PR 作成済み " + url;
      console.log("最終確認待ち",url);
      save(c.project.id + ".url",url);
    }
  } catch (error) {
    note(error instanceof ConstraintError ? "制約　" + error.message : "停止工程　" + stage);
    throw error;
  } finally {
    if (mode) for (const r of records) r.record.save(r.outcome || stage + "で異常終了",attempts,r.notes);
  }
}
