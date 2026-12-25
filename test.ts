import test from "node:test";
import assert from "node:assert/strict";
import {build} from "./graph.ts";
for (const [scenario,expected] of Object.entries({
  pass:"ready1",fix:"ready2",human:"blocked1",fail:"blocked3",repeat:"blocked3",mixed:"ready3"
})) test(scenario,async()=>{
  let count=0;
  const g=build({
    async edit(s){if(count) assert.ok(s.feedback); count++},
    check:()=>scenario==="fail" || scenario==="mixed" && count===1 ? "failed":"",
    async review(){return {decision:scenario==="human"?"human":scenario==="repeat"||scenario==="fix"&&count===1||scenario==="mixed"&&count===2?"fix":"pass",reason:"report"}}
  });
  const out=await g.invoke({task:"test"});
  assert.equal(out.status+count,expected);
});
for(const scenario of ["invalid","timeout"])test(scenario,async()=>{
  const g=build({async edit(){},check(){if(scenario==="timeout") throw Error("timeout");return ""},async review(){return {}}});
  await assert.rejects(g.invoke({task:"test"}));
});
