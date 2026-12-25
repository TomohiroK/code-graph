import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build, MAX_ATTEMPTS, type Actions } from "./graph.ts";
import { git, githubName, origin, prepareTarget } from "./github.ts";
import { identify } from "./workspace.ts";
import { projectRecord } from "./records.ts";

const requirements = {decision: "proceed", summary: "目的", criteria: ["受入条件"]};
const design = {decision: "proceed", summary: "設計", commitTitle: "Trim names", testCode: "test()"};
const verdict = {decision: "pass", reason: "確認済み", lesson: ""};
function invoke(overrides: Partial<Actions>) {
  const actions: Actions = {
    async analyze() { return requirements; },
    async design() { return design; },
    async edit() {},
    check() { return {ok: true, report: "合格"}; },
    async review() { return verdict; },
    ...overrides
  };
  return build(actions).invoke({task: "開発方針"});
}

for (const [scenario, expected] of Object.entries({
  pass: "ready1", fix: "ready2", human: "blocked1", fail: "blocked3", repeat: "blocked3", mixed: "ready3"
})) test(scenario, async () => {
  const steps: string[] = [];
  let count = 0;
  let feedback = "";
  const out = await invoke({
    async analyze(s) {
      steps.push("要件整理");
      assert.equal(s.task, "開発方針");
      return requirements;
    },
    async design(s) {
      steps.push("設計");
      assert.deepEqual(s.requirements, requirements);
      return design;
    },
    async edit(s) {
      steps.push("実装");
      assert.deepEqual(s.requirements, requirements);
      assert.deepEqual(s.design, design);
      assert.equal(s.feedback, feedback);
      count++;
    },
    check(s) {
      steps.push("テスト");
      assert.equal(s.attempts, count);
      const failed = scenario === "fail" || scenario === "mixed" && count === 1;
      feedback = failed ? "テスト失敗" : "";
      return {ok: !failed, report: feedback || "合格"};
    },
    async review(s) {
      steps.push("レビュー");
      assert.equal(s.testReport, "合格");
      assert.equal(s.feedback, "");
      assert.deepEqual(s.design, design);
      const fix = scenario === "repeat" || scenario === "fix" && count === 1 || scenario === "mixed" && count === 2;
      feedback = fix ? "修正指摘" : "確認済み";
      return {...verdict, decision: scenario === "human" ? "human" : fix ? "fix" : "pass", reason: feedback};
    }
  });
  assert.equal(out.status + count, expected);
  assert.equal(out.feedback, feedback);
  assert.deepEqual(steps.slice(0, 2), ["要件整理", "設計"]);
  assert.equal(steps.filter(s => s === "設計" || s === "要件整理").length, 2);
  assert.equal(steps.filter(s => s === "テスト").length, count);
  if (scenario === "fail") assert.ok(!steps.includes("レビュー"));
  if (scenario === "repeat") assert.equal(count, MAX_ATTEMPTS);
  if (scenario === "mixed") assert.deepEqual(steps.slice(2),
    ["実装", "テスト", "実装", "テスト", "レビュー", "実装", "テスト", "レビュー"]);
});

for (const step of ["analyze", "design"] as const) test(step + " human", async () => {
  const out = await invoke({
    async analyze() { return {...requirements, decision: step === "analyze" ? "human" : "proceed"}; },
    async design() {
      assert.equal(step, "design");
      return {...design, decision: "human", testCode: "", commitTitle: ""};
    },
    async edit() { assert.fail("判断待ちで実装に進んだ"); }
  });
  assert.equal(out.status, "blocked");
  assert.equal(out.attempts, 0);
  assert.equal(out.feedback, step === "analyze" ? requirements.summary : design.summary);
});

test("invalid outputs and infrastructure errors stop the graph", async () => {
  await assert.rejects(invoke({async analyze() { return {...requirements, criteria: []}; }}), /受入条件/);
  await assert.rejects(invoke({async design() { return {...design, testCode: ""}; }}), /受入テスト/);
  await assert.rejects(invoke({async review() { return {}; }}), /decision/);
  await assert.rejects(invoke({check() { throw Error("timeout"); }}), /timeout/);
  await assert.rejects(invoke({check() { return {ok: true, report: ""}; }}), /テスト結果/);
});

test("controller cannot be a target", () => {
  assert.throws(() => identify(import.meta.dirname), /Code Graph/);
});

test("reject missing, mismatched and controller remotes before contacting GitHub", t => {
  const repo = mkdtempDisposableSync(join(tmpdir(), "graph-target-"));
  t.after(() => repo.remove());
  git(repo.path, "init", "-q");
  assert.throws(() => prepareTarget(repo.path, "base"), /origin/);
  git(repo.path, "remote", "add", "origin", "https://github.com/example/source.git");
  git(repo.path, "remote", "set-url", "--push", "origin", "git@github.com:example/another.git");
  assert.throws(() => prepareTarget(repo.path, "base"), /取得・送信先/);
  const controller = githubName(origin(import.meta.dirname));
  if (controller) {
    git(repo.path, "remote", "set-url", "origin", "git@github.com:" + controller + ".git");
    assert.throws(() => identify(repo.path), /Code Graph/);
  }
});

test("GitHub identity and project records stay separate", () => {
  for (const url of ["https://github.com/Org/Repo.git", "git@github.com:Org/Repo", "ssh://git@github.com/Org/Repo.git"])
    assert.equal(githubName(url), "org/repo");
  for (const url of ["https://other.example/org/repo", "https://user@github.com/org/repo", "git@github.com:org/repo\nother"])
    assert.equal(githubName(url), undefined);
  const file = projectRecord("/a", "org/repo").file;
  assert.equal(file, projectRecord("/b", "org/repo").file);
  assert.notEqual(file, projectRecord("/a", "other/repo").file);
  assert.notEqual(projectRecord("/a", undefined).file, projectRecord("/b", undefined).file);
});
