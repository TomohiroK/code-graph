import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { ConstraintError } from "./records.ts";

const GIT_TIMEOUT = 60_000;
export function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {cwd, encoding: "utf8", timeout: GIT_TIMEOUT});
}

export function githubName(url: string) {
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w-]+\/[\w.-]+)$/i.exec(url);
  return match?.[1].replace(/\.git$/i, "").toLowerCase();
}

export function origin(repo: string) {
  return git(repo, "remote").split("\n").includes("origin")
    ? git(repo, "remote", "get-url", "origin").trim() : "";
}

type Target = { name: string; url: string; branch: string; base: string };

function verifyBase(target: Target) {
  const endpoint = "repos/" + target.name + "/branches/" + encodeURIComponent(target.branch);
  const sha = execFileSync("gh", ["api", "--hostname", "github.com", endpoint, "--jq", ".commit.sha"],
    {encoding: "utf8", timeout: GIT_TIMEOUT}).trim();
  if (sha !== target.base) throw new ConstraintError("GitHub の基準ブランチと開始時の HEAD が一致しません");
}

export function prepareTarget(repo: string, base: string): Target {
  const name = githubName(origin(repo));
  if (!name) throw new ConstraintError("PR 作成には GitHub の origin が必要です");
  const url = git(repo, "remote", "get-url", "--push", "--all", "origin").trim();
  if (githubName(url) !== name) throw new ConstraintError("取得・送信先が同一の GitHub origin が必要です");
  const branch = git(repo, "symbolic-ref", "--short", "HEAD").trim();
  const target = {name, url, branch, base};
  verifyBase(target);
  return target;
}

export function publish(target: Target, repo: string, dir: string, patch: string, title: string, body: string) {
  // Keep model-writable Git configuration and index out of the publishing process.
  const clean = join(dir, "publish");
  git(dir, "clone", "--no-local", "--depth=1", "--", repo, clean);
  if (git(clean, "rev-parse", "HEAD").trim() !== target.base) throw new ConstraintError("対象の HEAD が変わりました");
  const head = "codex/" + randomUUID();
  git(clean, "switch", "-c", head);
  execFileSync("git", ["apply", "--index", "-"], {cwd: clean, input: patch, timeout: GIT_TIMEOUT});
  git(clean, "commit", "-m", title);
  if (git(clean, "rev-parse", "HEAD^").trim() !== target.base ||
      git(clean, "diff", "--binary", target.base, "HEAD") !== patch)
    throw new ConstraintError("コミットと検証済みの差分が一致しません");

  if (githubName(origin(repo)) !== target.name ||
      git(repo, "remote", "get-url", "--push", "--all", "origin").trim() !== target.url ||
      git(repo, "symbolic-ref", "--short", "HEAD").trim() !== target.branch)
    throw new ConstraintError("対象のリモートまたは基準ブランチが変わりました");
  verifyBase(target);
  console.log("PR 作成先", target.name, target.branch, "←", head);
  git(clean, "push", "--no-follow-tags", target.url, "HEAD:refs/heads/" + head);
  return openPullRequest(target.name, target.branch, head, title, body);
}

export function openPullRequest(name: string, base: string, head: string, title: string, body: string) {
  try {
    const url = execFileSync("gh", ["api", "--hostname", "github.com", "repos/" + name + "/pulls",
      "--method", "POST", "--input", "-", "--jq", ".html_url"], {
        input: JSON.stringify({base, head, title, body}),
        encoding: "utf8", timeout: GIT_TIMEOUT
      }).trim();
    const prefix = "https://github.com/" + name + "/pull/";
    if (!url.toLowerCase().startsWith(prefix) || !/^\d+$/.test(url.slice(prefix.length)))
      throw Error("PR の URL を確認できません");
    return url;
  } catch (cause) {
    throw new ConstraintError("プッシュ済み。再実行前に " + head + " の PR の有無を確認してください", {cause});
  }
}
