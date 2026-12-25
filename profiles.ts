import type { Project } from "./config.ts";
import type { CheckResult } from "./graph.ts";
import { ConstraintError } from "./records.ts";
import { container } from "./workspace.ts";

export type Copy = {project: Project; cwd: string};

const tests = {
  php: {file: "CodeGraphAcceptanceTest.php", command: ["php", "vendor/bin/phpunit", "--colors=never", "--do-not-cache-result"]},
  rust: {file: "tests/code_graph_acceptance.rs", command: ["cargo", "test", "--locked", "--offline"]},
  node: {file: "code-graph.test.mjs", command: ["node", "--test", "--test-reporter=tap"]}
} as const;

export function testFile(p: Project) { return tests[p.profile].file; }

// The controller supplies argv. Model output is only a test file inside the container.
const setup = `
set -eu
export HOME=/tmp
mkdir /tmp/work
cp -R ./. /tmp/work/
cd /tmp/work
if [ "$1" = php ] && [ ! -e vendor ] && [ -d /opt/vendor ]; then cp -R /opt/vendor ./vendor; fi
if [ -n "$2" ]; then
  mkdir -p "$(dirname "$2")"
  test ! -e "$2"
  cat > "$2"
fi
shift 2
exec "$@"
`;

export function execute(copies: Copy[], p: Project, argv: string[], code?: string) {
  const mounts = copies.flatMap(c => ["--mount", "type=bind,source=" + c.cwd + ",target=/repos/" + c.project.id + ",readonly"]);
  mounts.push("-w", "/repos/" + p.id);
  const r = container(p.image, mounts, ["/bin/sh", "-ec", setup, "test", p.profile, code ? testFile(p) : "", ...argv],
    p.timeoutSeconds * 1000, code, true);
  if (r.status !== 0 && r.status !== 1 && !(p.profile === "rust" && r.status === 101) &&
      !(p.profile === "php" && r.status === 2))
    throw new ConstraintError(p.id + " テスト環境異常", {cause: Error(r.stderr.slice(-4000))});
  return r;
}

export function countPassed(profile: Project["profile"], output: string, added: boolean) {
  switch (profile) {
    case "php": {
      const total = Number(/^(?:OK \(|Tests: )([1-9]\d*)(?: tests?[,)]|,)/m.exec(output)?.[1] ?? 0);
      const skipped = Array.from(output.matchAll(/(?:Skipped|Incomplete|Risky): (\d+)/gi))
        .reduce((sum,m) => sum + Number(m[1]), 0);
      if ((added && skipped) || /(?:Errors|Failures): [1-9]/i.test(output)) return 0;
      return Math.max(0,total-skipped);
    }
    case "rust":
      if (added && /; [1-9]\d* ignored/.test(output)) return 0;
      return Array.from(output.matchAll(/^test result: ok\. (\d+) passed; 0 failed;/gm))
        .reduce((sum, match) => sum + Number(match[1]), 0);
    case "node":
      if (added && /^# (skipped|todo|cancelled) [1-9]/m.test(output)) return 0;
      return /^# fail 0$/m.test(output) ? Number(/^# pass (\d+)$/m.exec(output)?.[1] ?? 0) : 0;
  }
}

export function testProject(copies: Copy[], p: Project, code?: string): CheckResult {
  const profile = tests[p.profile];
  const extra = p.profile === "rust" ? ["--test", "code_graph_acceptance"] : [profile.file];
  const args = code ? extra : p.testArgs;
  const result = execute(copies, p, [...profile.command, ...args], code);
  const label = p.id + (code ? " 追加テスト" : " 既存テスト");
  const log = (result.stdout + result.stderr).slice(-4000);
  if (result.status !== 0) return {ok:false, report:label + "失敗\n" + log};
  const count = countPassed(p.profile, result.stdout, !!code);
  if (!count) throw new ConstraintError(label + "の合格件数を確認できません", {cause:Error(log)});
  return {ok:true, report:label + " " + count + "件合格"};
}
