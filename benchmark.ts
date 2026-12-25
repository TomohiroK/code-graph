import { isDeepStrictEqual } from "node:util";
import { z } from "zod/v4";
import type { BenchmarkSpec } from "./config.ts";
import type { CheckResult } from "./graph.ts";
import { ConstraintError } from "./records.ts";

const Sample = z.strictObject({
  durationMs: z.number().positive(),
  result: z.json().refine(value => value !== null && value !== undefined)
});

export function measure(spec: BenchmarkSpec, execute: () => string) {
  const samples: number[] = [];
  let reference: z.infer<typeof Sample>["result"] | undefined;
  for (let n = -spec.warmup; n < spec.samples; n++) {
    let sample;
    try { sample = Sample.parse(JSON.parse(execute())); }
    catch (cause) { throw new ConstraintError("計測コマンドの実行または出力形式を確認してください", {cause}); }
    if (reference !== undefined && !isDeepStrictEqual(reference, sample.result))
      throw new ConstraintError("同一条件で計測結果の内容が安定しません");
    reference = sample.result;
    if (n >= 0) samples.push(sample.durationMs);
  }
  const ordered = [...samples].sort((a,b) => a-b);
  const mid = Math.floor(samples.length / 2);
  const median = samples.length % 2 ? ordered[mid] : (ordered[mid-1] + ordered[mid]) / 2;
  return {median, samples, reference};
}

type Measurement = ReturnType<typeof measure>;
export function compare(spec: BenchmarkSpec, before: Measurement, after: Measurement): CheckResult {
  if (!isDeepStrictEqual(before.reference, after.reference))
    return {ok:false, report:spec.repo + " 新旧の処理結果が一致しません"};
  const pct = (before.median - after.median) / before.median * 100;
  const limit = spec.minImprovementPercent;
  const ok = limit === undefined || pct >= limit;
  const report = [
    spec.repo, "新旧結果一致", "各" + spec.samples + "回の中央値",
    before.median.toFixed(3) + " ms → " + after.median.toFixed(3) + " ms",
    "短縮率 " + pct.toFixed(2) + "%",
    limit === undefined ? "参考値" : "下限 " + limit + "% " + (ok ? "合格" : "未達")
  ].join(" ");
  return {ok, report};
}
