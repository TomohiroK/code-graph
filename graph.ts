import { StateGraph, StateSchema, START, END } from "@langchain/langgraph";
import { z } from "zod/v4";

export const MAX_ATTEMPTS = 3;
const text = z.string().trim().min(1);
const planning = { decision: z.enum(["proceed", "human"]), summary: text };

export const Requirements = z.strictObject({
  ...planning,
  criteria: z.array(text)
}).refine(r => r.decision === "human" || r.criteria.length > 0, "受入条件がありません");

export const Design = z.strictObject({
  ...planning,
  commitTitle: z.string().trim(),
  testCode: z.string().trim()
}).refine(d => d.decision === "human" ||
  (d.testCode.length > 0 && /^[A-Z][ -~]{0,49}$/.test(d.commitTitle)),
  "受入テストまたはコミット件名が不正です");

export const ProjectDesign = z.strictObject({
  ...planning,
  changes: z.array(z.strictObject({
    id: text, commitTitle: text.regex(/^[A-Z][ -~]{0,49}$/), testCode: text
  }))
}).refine(d => d.decision === "human" || d.changes.length > 0, "対象ごとの設計が必要です");

export const Verdict = z.strictObject({
  decision: z.enum(["pass", "fix", "human"]),
  reason: text,
  lesson: z.string().trim()
});
const Plan = z.union([Design, ProjectDesign]);
const State = new StateSchema({
  task: text,
  requirements: Requirements.optional(),
  design: Plan.optional(),
  attempts: z.number().default(0),
  feedback: z.string().default(""),
  testReport: z.string().default(""),
  status: z.enum(["planning", "testing", "retry", "review", "blocked", "ready"]).default("planning")
});
type S = typeof State.State;
export interface Actions {
  analyze: (state: S) => Promise<unknown>;
  design: (state: S) => Promise<unknown>;
  edit: (state: S) => Promise<void>;
  check: (state: S) => CheckResult | Promise<CheckResult>;
  review: (state: S) => Promise<unknown>;
}
export type CheckResult = {ok: boolean; report: string};

export function build(actions: Actions) {
  function retry(s: S, feedback: string) {
    return {status: s.attempts < MAX_ATTEMPTS ? "retry" as const : "blocked" as const, feedback};
  }
  return new StateGraph(State)
    .addNode("analyze", async s => {
      const requirements = Requirements.parse(await actions.analyze(s));
      return requirements.decision === "human"
        ? {requirements, status: "blocked" as const, feedback: requirements.summary}
        : {requirements};
    })
    .addNode("plan", async s => {
      const design = Plan.parse(await actions.design(s));
      return design.decision === "human"
        ? {design, status: "blocked" as const, feedback: design.summary}
        : {design};
    })
    .addNode("edit", async s => {
      await actions.edit(s);
      return {attempts: s.attempts + 1, status: "testing" as const};
    })
    .addNode("verify", async s => {
      const {ok, report} = await actions.check(s);
      if (!report.trim()) throw Error("テスト結果がありません");
      return ok
        ? {status: "review" as const, feedback: "", testReport: report}
        : {...retry(s, report), testReport: report};
    })
    .addNode("inspect", async s => {
      const v = Verdict.parse(await actions.review(s));
      if (v.decision === "fix") return retry(s, v.reason);
      return {status: v.decision === "pass" ? "ready" as const : "blocked" as const, feedback: v.reason};
    })
    .addEdge(START, "analyze")
    .addConditionalEdges("analyze", s => s.status === "blocked" ? END : "plan", ["plan", END])
    .addConditionalEdges("plan", s => s.status === "blocked" ? END : "edit", ["edit", END])
    .addEdge("edit", "verify")
    .addConditionalEdges("verify", s => s.status === "review" ? "inspect" : s.status === "retry" ? "edit" : END, ["inspect", "edit", END])
    .addConditionalEdges("inspect", s => s.status === "retry" ? "edit" : END, ["edit", END])
    .compile();
}
