import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { z } from "zod/v4";
import { identify } from "./workspace.ts";

const id = z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/);
const arg = z.string().min(1).refine(v => !v.includes("\0"));
const branch = arg.refine(value => {
  if (value.startsWith("-") || value === "HEAD" || value.includes("@{")) return false;
  return spawnSync("git", ["check-ref-format","--branch",value], {stdio:"ignore"}).status === 0;
}, "不正なブランチ名です");

const Repository = z.strictObject({
  id, path: arg, start: branch, prBase: branch, branch: branch.optional(),
  profile: z.enum(["node", "php", "rust"]),
  image: z.string().regex(/^[a-zA-Z0-9][\w./:@-]*$/),
  testArgs: z.array(arg).default([]),
  timeoutSeconds: z.int().min(1).max(3600).default(600)
});
const Benchmark = z.strictObject({
  repo: id,
  command: z.array(arg).min(1),
  warmup: z.int().min(0).max(10).default(1),
  samples: z.int().min(3).max(50).default(5),
  minImprovementPercent: z.number().min(0).lt(100).optional()
});
export const Config = z.strictObject({
  repositories: z.array(Repository).min(1),
  benchmark: Benchmark.optional()
}).superRefine((config, ctx) => {
  const names = new Set<string>();
  for (const r of config.repositories) {
    if (names.has(r.id)) ctx.addIssue({code:"custom", message:"対象 ID が重複しています"});
    names.add(r.id);
    if (r.branch && [r.start, r.prBase].some(b => b === r.branch || b === r.branch + "-dev"))
      ctx.addIssue({code:"custom", message:"開発ブランチと起点・宛先は分けてください"});
  }
  if (config.benchmark && !names.has(config.benchmark.repo))
    ctx.addIssue({code:"custom", message:"計測対象がありません"});
});

export type BenchmarkSpec = z.infer<typeof Benchmark>;
export type Project = z.infer<typeof Repository> & ReturnType<typeof identify>;

export function readConfig(file: string) {
  const config = Config.parse(JSON.parse(readFileSync(file, "utf8")));
  const seen = new Set<string>();
  const projects = config.repositories.map(r => {
    const target = identify(resolve(dirname(file), r.path));
    const key = target.github ?? target.repo;
    if (seen.has(key)) throw Error("同じリポジトリが重複しています");
    seen.add(key);
    return {...r, ...target};
  });
  return {projects, benchmark: config.benchmark};
}
