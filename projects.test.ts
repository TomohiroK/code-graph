import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config, type Project } from "./config.ts";
import { git } from "./github.ts";
import { finalize, integrate, prepare, resolution, snapshot } from "./branches.ts";
import { measure, compare } from "./benchmark.ts";
import { countPassed } from "./profiles.ts";
import { build } from "./graph.ts";

const repo = {id:"web",path:"web",start:"release/web",prBase:"staging",profile:"php",image:"test:php"};
const spec = {repo:"web",command:["bench"],samples:4,warmup:1,minImprovementPercent:25};

test("strict config validates branches, IDs and benchmark target", () => {
  assert.equal(Config.parse({repositories:[repo]}).repositories[0].start,"release/web");
  for (const branch of ["--all","HEAD","bad..name","release/web","staging"]) {
    assert.throws(() => Config.parse({repositories:[{...repo,branch}]}));
  }
  assert.throws(() => Config.parse({repositories:[repo,repo]}));
  assert.throws(() => Config.parse({repositories:[repo],benchmark:{...spec,repo:"api"}}));
  assert.throws(() => Config.parse({repositories:[repo],benchmark:{...spec,samples:1}}));
});

test("mixed plan and async tests retry before review", async () => {
  let attempts = 0;
  const changes = ["web","api"].map(id => ({id,commitTitle:"Implement feature",testCode:"fixture"}));
  const graph = build({
    async analyze() {return {decision:"proceed",summary:"test",criteria:["consistent"]};},
    async design() {return {decision:"proceed",summary:"plan",changes};},
    async edit(s) {
      if (attempts) assert.equal(s.feedback,"API regression");
      attempts++;
    },
    async check() {return attempts === 1 ? {ok:false,report:"API regression"} : {ok:true,report:"both passed"};},
    async review(s) {
      assert.equal(s.testReport,"both passed");
      return {decision:"pass",reason:"verified",lesson:""};
    }
  });
  assert.equal((await graph.invoke({task:"test"})).status,"ready");
  assert.equal(attempts,2);
});

test("benchmark compares results, excludes warmup and handles even and odd sample counts", () => {
  function run(values: number[], result = {items:[1,2]}) {
    return measure({...spec,samples:values.length-1}, () => JSON.stringify({durationMs:values.shift(),result}));
  }
  const before = run([500,30,8,9,11]);
  assert.equal(before.median,10);
  assert.equal(compare(spec,before,run([1,6,7.5,30])).ok,true);
  assert.equal(compare(spec,before,run([1,8,8,8])).ok,false);
  assert.equal(compare(spec,before,run([1,2,2,2],{items:[2,1]})).ok,false);
  assert.throws(() => measure(spec,()=>'{"durationMs":0,"result":true}'));
  assert.throws(() => measure(spec,()=>'{"durationMs":2}'));
  let i = 0;
  assert.throws(() => measure(spec,()=>JSON.stringify({durationMs:2,result:i++})),/安定/);
});

test("reject empty suites and skipped acceptance tests", () => {
  assert.equal(countPassed("php","OK (1 test, 2 assertions)",false),1);
  assert.equal(countPassed("php","Tests: 2, Assertions: 1, Skipped: 1.",true),0);
  assert.equal(countPassed("rust","test result: ok. 0 passed; 0 failed;",false),0);
  assert.equal(countPassed("rust","test result: ok. 1 passed; 0 failed; 1 ignored;",true),0);
  assert.equal(countPassed("rust","test result: ok. 2 passed; 0 failed;\ntest result: ok. 3 passed; 0 failed;",false),5);
  assert.equal(countPassed("node","# pass 1\n# fail 0\n# skipped 1",true),0);
});

function fixture(root:string, conflict:boolean) {
  const path = join(root,"original");
  git(root,"init","-q","-b",repo.start,path);
  git(path,"config","user.email","test@example.org");
  git(path,"config","user.name","Test");
  mkdirSync(join(path,"app"));
  writeFileSync(join(path,"app/Name.php"),"base\n");
  git(path,"add","app");
  git(path,"commit","-qm","Start");
  git(path,"switch","-qc",repo.prBase);
  writeFileSync(join(path,conflict?"app/Name.php":"app/OnlyStaging.php"),"staging\n");
  git(path,"add","app");
  git(path,"commit","-qm","Stage");
  const project:Project = {...Config.parse({repositories:[repo]}).repositories[0],repo:path,github:undefined};
  return prepare(project,root,"feature/work",false);
}

for (const conflict of [false,true]) test("isolated publication, conflict=" + conflict, t => {
  const dir = mkdtempDisposableSync(join(tmpdir(),"graph-git-"));
  t.after(()=>dir.remove());
  // Temporary clones must never rely on a developer's global identity.
  const previous = {...process.env};
  t.after(()=>{process.env=previous;});
  process.env.GIT_AUTHOR_NAME=process.env.GIT_COMMITTER_NAME="Test";
  process.env.GIT_AUTHOR_EMAIL=process.env.GIT_COMMITTER_EMAIL="test@example.org";
  const source = fixture(dir.path,conflict);
  assert.equal(readFileSync(join(source.cwd,"app/Name.php"),"utf8"),"base\n");
  writeFileSync(join(source.cwd,"app/Name.php"),"changed\n");
  writeFileSync(join(source.cwd,"app/New.php"),"new\n");
  const patch = snapshot(source);
  assert.match(patch,/New.php/);
  const c = integrate(source,dir.path,patch,"Change names");
  assert.equal(c.prHead,conflict?"feature/work-dev":"feature/work");
  if (conflict) {
    assert.throws(()=>resolution(c),/競合マーカー/);
    writeFileSync(join(c.cwd,"app/Name.php"),"resolved\n");
  } else {
    assert.equal(readFileSync(join(c.cwd,"app/OnlyStaging.php"),"utf8"),"staging\n");
  }
  const tested = resolution(c);
  const ready = finalize(c,tested);
  const committed = (ref:string) => git(c.clean,"show",ref+":app/Name.php");
  assert.equal(committed(source.branch),"changed\n");
  assert.equal(committed(ready.sha),conflict?"resolved\n":"changed\n");
  if (conflict) assert.equal(git(c.clean,"rev-parse",ready.sha+"^2").trim(),source.dest);
  assert.equal(git(c.clean,"status","--porcelain"),"");
  assert.equal(git(source.project.repo,"branch","--show-current").trim(),repo.prBase);
  assert.equal(git(source.project.repo,"status","--porcelain"),"");
  writeFileSync(join(c.cwd,"app/New.php"),"tampered\n");
  assert.throws(()=>resolution(c),/許可範囲外/);
  writeFileSync(join(source.cwd,".env"),"no");
  assert.throws(()=>snapshot(source),/許可範囲外/);
});
