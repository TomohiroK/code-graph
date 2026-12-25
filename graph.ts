import { StateGraph, StateSchema, START, END } from "@langchain/langgraph";
import { z } from "zod/v4";

export const Verdict = z.strictObject({
  decision: z.enum(["pass", "fix", "human"]),
  reason: z.string().min(1)
});
const State = new StateSchema({
  task: z.string().trim().min(1),
  attempts: z.number().default(0),
  feedback: z.string().default(""),
  status: z.enum(["testing","retry","review","blocked","ready"]).default("testing")
});
type S = typeof State.State;
export interface Actions {
  edit: (state:S) => Promise<void>;
  check: () => string; // empty on success, throws on infrastructure errors
  review: (state:S) => Promise<unknown>;
}
export function build(actions:Actions) {
  function retry(s:S, feedback:string) {
    return {status:s.attempts < 3 ? "retry" as const : "blocked" as const, feedback};
  }
  return new StateGraph(State)
    .addNode("edit", async s => {
      await actions.edit(s);
      return {attempts:s.attempts+1, status:"testing" as const};
    })
    .addNode("verify", s => {
      const error = actions.check();
      return error ? retry(s,error) : {status:"review" as const, feedback:""};
    })
    .addNode("inspect", async s => {
      const v = Verdict.parse(await actions.review(s));
      if (v.decision === "fix") return retry(s,v.reason);
      return {status:v.decision === "pass" ? "ready" as const : "blocked" as const, feedback:v.reason};
    })
    .addEdge(START,"edit").addEdge("edit","verify")
    .addConditionalEdges("verify",s=>s.status==="review"?"inspect":s.status==="retry"?"edit":END,["inspect","edit",END])
    .addConditionalEdges("inspect",s=>s.status==="retry"?"edit":END,["edit",END])
    .compile();
}
