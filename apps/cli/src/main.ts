import { execFile } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { promisify, stripVTControlCharacters } from "node:util";
import { AntigravityDriver, ClaudeDriver, CodexDriver, DeepSeekDriver, PiDriver, type HarnessSession } from "@baton/harness";
import { runHandoff } from "./handoff.ts";

const exec = promisify(execFile);
const drivers = { antigravity: new AntigravityDriver(), codex: new CodexDriver(), claude: new ClaudeDriver(), deepseek: new DeepSeekDriver(), pi: new PiDriver() };
const file = "baton-poc.txt";
const lines = ["producer=antigravity", "reviewer=codex", "finisher=antigravity"];

function printable(value: string): string {
  return stripVTControlCharacters(value).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}

async function ask(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) return "";
  const input = createInterface({ input: process.stdin, output: process.stdout });
  const abort = new AbortController();
  input.once("SIGINT", () => {
    abort.abort();
    process.emit("SIGINT");
  });
  try {
    return (await input.question(printable(prompt), { signal: abort.signal })).trim();
  } finally {
    input.close();
  }
}

async function main() {
  if (process.argv[2] === "probe") {
    const entries = await Promise.allSettled(Object.entries(drivers).map(async ([name, driver]) =>
      [name, await driver.probe(process.cwd())] as const));
    const names = Object.keys(drivers);
    for (const [index, entry] of entries.entries()) {
      if (entry.status === "fulfilled") console.log(JSON.stringify(Object.fromEntries([entry.value]), null, 2));
      else {
        console.error(printable(`${names[index]}: ${String(entry.reason)}`));
        process.exitCode = 1;
      }
    }
    return;
  }
  if (process.argv.length > 2) throw new Error("Usage: npm run poc or npm run probe");

  const cwd = await mkdtemp(join(tmpdir(), "baton-poc-"));
  const git = async (...args: string[]) => (await exec("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd })).stdout;
  await git("init", "--quiet", "--template=");
  const commit = (message: string, ...flags: string[]) => git(
    "-c", "user.name=Baton", "-c", "user.email=baton@example.invalid",
    "commit", "--quiet", "--no-gpg-sign", ...flags, "-m", message,
  );
  await commit("Start Baton protocol proof", "--allow-empty");
  console.log(`Baton proof repository: ${cwd}`);

  let current: HarnessSession | undefined;
  const abort = new AbortController();
  const interrupt = () => abort.abort(new Error("Interrupted"));
  process.on("SIGINT", interrupt);
  try {
    await runHandoff({
      cwd,
      drivers,
      signal: abort.signal,
      models: { antigravity: process.env.BATON_AGY_MODEL, codex: process.env.BATON_CODEX_MODEL },
      async onEvent(event, session, step) {
        abort.signal.throwIfAborted();
        if (current !== session) {
          current = session;
          process.stdout.write(`\n[${step.kind}] `);
        }
        if (event.kind === "assistant_text") process.stdout.write(printable(event.text));
        if (event.kind === "approval") {
          const answer = await ask(`\n${event.title}\n${event.detail || ""}\n${event.canAllow ? "Allow once? [y/N] " : "Allow once is unavailable. Press Enter to deny. "}`);
          session.respondApproval(event.requestId, event.canAllow && /^y(es)?$/i.test(answer) ? "allow" : "deny");
        }
        if (event.kind === "question") {
          const answers: [string, string[]][] = [];
          for (const question of event.questions) {
            if (question.secret) continue;
            const options = question.options?.map((option, index) => `  ${index + 1}. ${option.label}`).join("\n");
            const answer = await ask(`\n${question.text}\n${options ? options + "\n" : ""}> `);
            const picked = question.options?.[Number(answer) - 1]?.id;
            if (picked) answers.push([question.id, [picked]]);
            else if (answer && question.allowText) answers.push([question.id, [answer]]);
          }
          session.respondUserInput(event.requestId, Object.fromEntries(answers));
        }
      },
      async checkpoint(index) {
        const contents = await readFile(join(cwd, file), "utf8");
        const expected = lines.slice(0, index + 1).join("\n") + "\n";
        if (contents !== expected) throw new Error(`Unexpected contents of ${file} after turn ${index + 1}`);
        await git("add", "--", file);
        const numstat = await git("diff", "--cached", "--numstat", "--", file);
        if (!numstat) throw new Error(`Turn ${index + 1} produced no Git changes`);
        const baseCheckpoint = (await git("rev-parse", "HEAD")).trim();
        await commit(`Baton turn ${index + 1}`);
        const afterCheckpoint = (await git("rev-parse", "HEAD")).trim();
        console.log(`\nGit + / - / file: ${numstat.trim()}`);
        const [added, removed] = numstat.trim().split("\t");
        return { baseCheckpoint, afterCheckpoint, changes: [
          { path: file, additions: Number(added), deletions: Number(removed), binary: false, patch: "" },
        ] };
      },
    });
    console.log("\nVerified Antigravity → Codex → Antigravity handoff and all three Git changes.");
  } finally {
    process.off("SIGINT", interrupt);
  }
}

main().catch((error: unknown) => {
  console.error(printable(error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
