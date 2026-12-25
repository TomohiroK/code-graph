import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const HISTORY_CHARS = 4000;

// Only retain known constraints. Tool errors can contain paths, source or credentials.
export class ConstraintError extends Error {}

export function projectRecord(repo: string, github: string | undefined) {
  const key = github?.replace("/", ".") ?? "local-" + createHash("sha256").update(repo).digest("hex").slice(0, 16);
  const file = join(import.meta.dirname, "records", key + ".md");
  const previous = existsSync(file) ? readFileSync(file, "utf8").slice(-HISTORY_CHARS) : "";
  return {
    file,
    previous,
    save(outcome: string, attempts: number, notes: Set<string>) {
      const lines = ["", "## " + new Date().toISOString() + "　" + outcome,
        "", "- 実装回数　" + attempts, ...Array.from(notes, note => "- " + note.replace(/\s+/g, " ").trim())];
      appendFileSync(file, lines.join("\n") + "\n", {mode: 0o600});
    }
  };
}
