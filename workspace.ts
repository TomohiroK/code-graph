import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { git, githubName, origin } from "./github.ts";
import { ConstraintError } from "./records.ts";

const TEST_TIMEOUT = 120_000;
const MAX_LOG_CHARS = 4000;

export function identify(source: string) {
  const repo = realpathSync(source);
  if (realpathSync(git(repo, "rev-parse", "--show-toplevel").trim()) !== repo)
    throw Error("対象の Git ルートを指定してください");
  const github = githubName(origin(repo));
  const controller = realpathSync(import.meta.dirname);
  if (repo === controller || (github && github === githubName(origin(controller))))
    throw Error("Code Graph 自体は対象にできません。別のリポジトリを指定してください");
  return {repo, github};
}

export function checkout(repo: string) {
  if (git(repo, "status", "--porcelain").trim()) throw new ConstraintError("未コミットの変更があります");
  const base = git(repo, "rev-parse", "HEAD").trim();
  const dir = mkdtempSync(join(homedir(), "codex-run-"));
  const cwd = join(dir, "work");
  console.log("作業場所", cwd, "基準", base);
  git(dir, "clone", "--no-local", "--depth=1", "--", repo, cwd);
  git(cwd, "remote", "remove", "origin");

  function guard() {
    if (git(cwd, "rev-parse", "HEAD").trim() !== base) throw new ConstraintError("作業コピーの HEAD が変わりました");
    if (git(cwd, "ls-files", "--others", "-z")) throw new ConstraintError("新規・未追跡ファイルあり");
    const files = git(cwd, "diff", "--name-only", "-z", base).split("\0").filter(Boolean);
    if (files.some(f => !/^src\/.+\.[cm]?[jt]sx?$/.test(f) || /(^|[/.])(test|tests|spec|__tests__)([/.]|$)/i.test(f))
      || git(cwd, "diff", "--summary", base)) throw new ConstraintError("許可範囲外の変更。編集可能な既存ファイルの範囲を再確認してください");
    return git(cwd, "diff", "--binary", base);
  }
  if (guard()) throw new ConstraintError("作業コピーに差分があります");
  return {base, dir, cwd, guard};
}

export function container(image: string, mounts: string[], args: string[], timeout: number, input = "", build = false) {
  const name = "graph-" + randomUUID();
  const result = spawnSync("docker", ["run", "--rm", "-i", "--pull=never", "--name", name,
    "--network=none", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges",
    "--user=65534:65534", "--memory=" + (build ? "6g" : "1g"), "--cpus=2", "--pids-limit=128",
    "--tmpfs", build ? "/tmp:rw,exec,size=4g" : "/tmp:rw,size=128m",
    ...mounts, "--entrypoint", args[0], image, ...args.slice(1)],
    {input, encoding: "utf8", timeout, maxBuffer: 1024 * 1024});
  if (result.error || result.status === null) {
    spawnSync("docker", ["rm", "-f", name], {timeout: 10000});
    throw result.error ?? Error("Docker interrupted");
  }
  return result;
}

export function check(cwd: string, testCode?: string) {
  const label = testCode ? "追加テスト" : "既存テスト";
  const args = testCode ? ["--input-type=module", "-"] : ["--test", "test/acceptance.test.mjs"];
  const r = container("node:24-alpine", ["--mount", "type=bind,source=" + cwd + ",target=/app,readonly", "-w", "/app"],
    ["node", "--test-reporter=tap", ...args], TEST_TIMEOUT, testCode);
  const log = (r.stdout + r.stderr).slice(-MAX_LOG_CHARS);
  if (r.status === 1) return {ok: false, report: label + "失敗\n" + log};
  const count = /^# pass ([1-9]\d*)$/m.exec(r.stdout)?.[1];
  if (r.status !== 0 || !count || !/^# fail 0$/m.test(r.stdout) ||
      (testCode && /^# (skipped|todo|cancelled) [1-9]/m.test(r.stdout)))
    throw new ConstraintError(label + "の環境または件数を確認してください", {cause: Error(log)});
  return {ok: true, report: label + " " + count + "件合格"};
}
