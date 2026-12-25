import { execFileSync, spawnSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Project } from "./config.ts";
import { git, githubName, origin } from "./github.ts";
import { ConstraintError } from "./records.ts";

const GIT_MS = 120_000;
const head = (branch: string) => "refs/heads/" + branch;
const error = (p: Project, message: string) => new ConstraintError(p.id + " " + message);

function remote(p: Project) {
  const url = origin(p.repo);
  if (!p.github || githubName(url) !== p.github ||
      githubName(git(p.repo, "remote", "get-url", "--push", "--all", "origin").trim()) !== p.github)
    throw error(p, "取得・送信先が同じ GitHub origin が必要です");
  return url;
}

function ref(p: Project, branch: string, online: boolean) {
  if (!online) {
    const tracking = "refs/remotes/origin/" + branch;
    const refs = git(p.repo, "for-each-ref", "--format=%(refname)", tracking, head(branch)).split("\n");
    if (refs.includes(tracking)) return tracking;
    if (!refs.includes(head(branch))) throw error(p, "ローカルにブランチが見つかりません " + branch);
  }
  return head(branch);
}

export function validateLocal(p: Project) {
  const start = ref(p,p.start,false);
  const dest = ref(p,p.prBase,false);
  git(p.repo,"merge-base",start,dest);
  console.log(p.id,"参照確認",start,"→",dest);
}

function copy(source: string, cwd: string, sha: string) {
  git(source, "clone", "-q", "--shared", "--no-checkout", "--", source, cwd);
  git(cwd, "checkout", "-q", "--detach", sha);
  git(cwd, "remote", "remove", "origin");
}

export function prepare(project: Project, root: string, branch: string, online: boolean) {
  const p = project;
  const seed = join(root, "sources", p.id);
  const cwd = join(root, "work", p.id);
  const url = online ? remote(p) : p.repo;
  git(root, "init", "-q", "-b", "initial", seed);
  // Reuse available history without changing refs or FETCH_HEAD in the user's checkout.
  if (online) git(seed, "fetch", "-q", "--no-tags", "--", p.repo, "HEAD:refs/heads/cached");
  const startRef = ref(p, p.start, online);
  const destRef = ref(p, p.prBase, online);
  // Fetch into a private repository. Never switch or update the user's checkout.
  execFileSync("git", ["fetch", "-q", "--no-tags", "--", url,
    startRef + ":refs/heads/source", destRef + ":refs/heads/destination"],
    {cwd:seed, timeout:GIT_MS});
  const start = git(seed, "rev-parse", "refs/heads/source").trim();
  const dest = git(seed, "rev-parse", "refs/heads/destination").trim();
  git(seed, "merge-base", start, dest);
  copy(seed, cwd, start);
  return {project, branch, seed, cwd, start, dest};
}
export type Source = ReturnType<typeof prepare>;

function allowed(p: Project, path: string) {
  if (/(^|[/.])(tests?|spec|__tests__)([/.]|$)/i.test(path) || !/^[\w/-][\w./-]*$/.test(path) ||
      path.includes("/.") || /(^|\/)(credentials|secrets?)[.]/i.test(path)) return false;
  if (p.profile === "php") return /^(app|routes)\/.+\.php$|^resources\/js\/.+\.[cm]?[jt]sx?$/.test(path);
  if (p.profile === "rust") return /^src\/.+\.rs$/.test(path);
  return /^src\/.+\.[cm]?[jt]sx?$/.test(path);
}

export function snapshot(source: Pick<Source, "project" | "cwd" | "start">, conflicts?: string[]) {
  const {project:p, cwd, start} = source;
  if (git(cwd, "rev-parse", "HEAD").trim() !== start) throw error(p, "作業コピーの HEAD が変わりました");
  const validate = (path: string) => {
    if (!allowed(p, path) || (conflicts && !conflicts.includes(path)) || !lstatSync(join(cwd, path)).isFile())
      throw error(p, "許可範囲外の変更です");
  };
  const newFiles = git(cwd, "ls-files", "--others", "-z").split("\0").filter(Boolean);
  if (newFiles.length) {
    newFiles.forEach(validate);
    git(cwd, "add", "--intent-to-add", "--", ...newFiles);
  }
  const changes = git(cwd, "diff", "--raw", "--no-renames", "-z", start).split("\0");
  for (let i = 0; i < changes.length - 1; i += 2) {
    if (!/^:(?:100644 100644|100755 100755|000000 100644) [0-9a-f]+ [0-9a-f]+ [AM]$/.test(changes[i]))
      throw error(p, "削除・モード変更・特殊ファイルは禁止です");
    validate(changes[i+1]);
  }
  return git(cwd, "diff", "--binary", "--no-renames", start);
}

function apply(cwd: string, patch: string, indexOnly = false) {
  execFileSync("git", ["apply", indexOnly ? "--cached" : "--index", "-"], {cwd, input: patch, timeout: GIT_MS});
  return git(cwd, "write-tree").trim();
}

export function integrate(source: Source, dir: string, patch: string, title: string) {
  const {project:p, seed, start, dest, branch} = source;
  const clean = join(dir, "publish", p.id);
  const cwd = join(dir, "merged", p.id);
  copy(seed, clean, start);
  git(clean, "switch", "-q", "-c", branch);
  const tree = apply(clean, patch);
  const commit = git(clean, "commit-tree", tree, "-p", start, "-m", title).trim();
  git(clean, "update-ref", head(branch), commit, start);
  if (git(clean, "diff", "--binary", "--no-renames", start, commit) !== patch)
    throw error(p, "実装とコミットの差分が一致しません");

  const merge = spawnSync("git", ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", commit, dest],
    {cwd:clean, encoding:"utf8", timeout:GIT_MS});
  if (merge.error || (merge.status !== 0 && merge.status !== 1))
    throw error(p, "PR 先との統合判定ができません");
  const [mergedTree, ...conflicts] = merge.stdout.split("\0").filter(Boolean);
  if ((merge.status === 1) !== (conflicts.length > 0) || conflicts.some(path => !allowed(p,path)))
    throw error(p, "手動での競合解消が必要です");
  // The preview is disposable and never pushed. Only text conflicts can be delegated.
  const preview = git(clean, "commit-tree", mergedTree, "-p", dest, "-m", "Preview integration").trim();
  copy(clean, cwd, preview);
  for (const path of conflicts) {
    const file = join(cwd,path);
    if (!lstatSync(file).isFile() || !/^<<<<<<< /m.test(readFileSync(file,"utf8")))
      throw error(p, "変更と削除の競合など、手動での判断が必要です");
  }
  const prHead = conflicts.length ? branch + "-dev" : branch;
  return {source, project:p, clean, commit, cwd, start:preview, conflicts, prHead, patch, title};
}
export type Candidate = ReturnType<typeof integrate>;

export function resolution(c: Candidate) {
  const patch = snapshot(c, c.conflicts);
  for (const path of c.conflicts) {
    if (/^(?:<{7}|={7}|>{7}|\|{7})(?: |$)/m.test(readFileSync(join(c.cwd,path),"utf8")))
      throw error(c.project, "競合マーカーが残っています");
  }
  return patch;
}

export function finalize(c: Candidate, tested: string) {
  const {source, project:p, clean, commit, start, prHead, conflicts} = c;
  if (resolution(c) !== tested || snapshot(source) !== c.patch)
    throw error(p, "検証後に差分が変わりました");
  let sha = commit;
  if (conflicts.length) {
    git(clean, "read-tree", start);
    const tree = apply(clean, tested, true);
    git(clean, "read-tree", commit);
    sha = git(clean, "commit-tree", tree, "-p", commit, "-p", source.dest, "-m", "Resolve conflicts with PR base").trim();
    git(clean, "update-ref", head(prHead), sha, "");
    if (git(clean, "diff", "--binary", "--no-renames", start, sha) !== tested)
      throw error(p, "競合解消とコミットの差分が一致しません");
  }
  const files = (from: string, to: string) =>
    git(clean,"diff","--name-only","--no-renames","-z",from,to).split("\0").filter(Boolean);
  const implemented = new Set(files(source.start,commit));
  const proposed = files(source.dest,conflicts.length ? sha : start);
  if (!proposed.length) throw error(p, "PR 先に対する変更がありません");
  if (proposed.some(path => !implemented.has(path)))
    throw error(p, "開発起点に由来する対象外ファイルが PR に混入します。基準を確認してください");
  return {...c, sha};
}

export function preflight(source: Source, pushed?: ReturnType<typeof finalize>) {
  const {project:p, branch, start, dest} = source;
  const refs = git(p.repo, "ls-remote", "--heads", remote(p), head(p.start), head(p.prBase), head(branch), head(branch+"-dev"));
  const names = new Map(refs.trim().split("\n").map(line => {
    const [sha, name] = line.split("\t");
    return [name, sha];
  }));
  if (names.get(head(p.start)) !== start || names.get(head(p.prBase)) !== dest)
    throw error(p, "開発起点または PR 先が変わりました");
  if (pushed) {
    if (names.get(head(branch)) !== pushed.commit || names.get(head(pushed.prHead)) !== pushed.sha)
      throw error(p, "送信したブランチの先端が確認できません");
  } else if (names.has(head(branch)) || names.has(head(branch+"-dev")))
    throw error(p, "同名の開発ブランチが既に存在します");
}

export function pushCandidate(c: ReturnType<typeof finalize>) {
  preflight(c.source);
  const p = c.project;
  const url = git(p.repo, "remote", "get-url", "--push", "origin").trim();
  const refs = [c.commit + ":" + head(c.source.branch)];
  if (c.conflicts.length) refs.push(c.sha + ":" + head(c.prHead));
  git(c.clean, "push", "--atomic", "--no-follow-tags", url, ...refs);
}
