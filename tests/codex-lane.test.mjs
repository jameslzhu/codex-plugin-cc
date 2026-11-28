import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { makeTempDir } from "./helpers.mjs";

const plugin = fileURLToPath(new URL("../plugins/codex/", import.meta.url));
const wrapper = path.join(plugin, "bin", "codex-lane");
const rawOutput = "Task finished.\nSecond line.";
const capture = { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] };

function git(cwd, ...args) {
  const result = spawnSync("git", ["-C", cwd, ...args], capture);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
}

function setup(t) {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cwd = path.join(tmp, "main checkout");
  const prompt = path.join(tmp, "prompt file.txt");
  const companion = path.join(tmp, "stub companion.mjs");
  const argvFile = path.join(tmp, "argv.json");
  const state = path.join(tmp, "lane state");

  fs.mkdirSync(cwd);
  git(cwd, "init", "-b", "main");
  fs.writeFileSync(path.join(cwd, "tracked.txt"), "before\n");
  git(cwd, "add", "tracked.txt");
  git(cwd, "-c", "user.name=Codex Plugin Tests", "-c", "user.email=tests@example.com",
    "-c", "commit.gpgsign=false", "commit", "-m", "initial fixture");
  fs.writeFileSync(prompt, "Do the task.\n");
  fs.writeFileSync(companion, `
    import fs from "node:fs";
    const argv = process.argv.slice(2);
    fs.writeFileSync(process.env.STUB_ARGV_FILE, JSON.stringify(argv));
    if (process.env.STUB_MODE === "failure") {
      fs.writeSync(2, "stub failed\\n");
      process.exit(3);
    }
    if (process.env.STUB_MODE === "invalid") {
      console.log("oops");
    } else {
      const status = process.env.STUB_MODE === "failed-status" ? 4 : 0;
      const review = {
        verdict: "needs-attention", summary: "Check input validation.", next_steps: [],
        findings: [{ severity: "high", title: "Missing validation", body: "Validate the input.",
          file: "tracked.txt", line_start: 1, line_end: 1 }]
      };
      const payload = argv[0] === "task"
        ? { status, threadId: "thread-123", rawOutput: ${JSON.stringify(rawOutput)} }
        : { codex: { status }, threadId: "thread-123", review: "Adversarial Review",
            target: { label: "working tree diff" }, result: review, rawOutput: JSON.stringify(review) };
      console.log(JSON.stringify(payload));
    }
  `);

  function run(args, mode = "success") {
    const result = spawnSync(wrapper, args, {
      ...capture,
      env: {
        ...process.env,
        CODEX_LANE_COMPANION: companion,
        CODEX_LANE_STATE: state,
        STUB_ARGV_FILE: argvFile,
        STUB_MODE: mode
      }
    });
    assert.ifError(result.error);
    return result;
  }

  return {
    tmp, cwd, prompt, argvFile, state, run,
    task: ["task", "--cwd", cwd, "--prompt-file", prompt],
    readArgv: () => JSON.parse(fs.readFileSync(argvFile, "utf8"))
  };
}

function savedOutput(result, state) {
  const resultPath = result.stdout.match(/^result: (.+)$/m)?.[1];
  assert.ok(resultPath, result.stdout);
  assert.equal(path.dirname(resultPath), state);
  return fs.readFileSync(resultPath, "utf8");
}

test("task passes defaults", (t) => {
  const { cwd, prompt, run, task, readArgv } = setup(t);
  const result = run(task);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readArgv(), [
    "task", "--json", "--model", "gpt-6.2-sol", "--effort", "medium",
    "--cwd", cwd, "--prompt-file", prompt
  ]);
});

test("explicit model and effort win and resume is forwarded", (t) => {
  const { cwd, prompt, run, task, readArgv } = setup(t);
  const result = run([...task, "--model", "X", "--effort", "high", "--resume-last"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readArgv(), [
    "task", "--json", "--model", "X", "--effort", "high",
    "--cwd", cwd, "--prompt-file", prompt, "--resume-last"
  ]);
});

test("review never gets effort and projects rendered findings", (t) => {
  const { cwd, run, readArgv } = setup(t);
  const result = run(["adversarial-review", "--cwd", cwd, "focus", "text"]);
  assert.equal(result.status, 0, result.stderr);
  const argv = readArgv();
  assert.deepEqual(argv.slice(0, 6), [
    "adversarial-review", "--json", "--model", "gpt-6.2-astra", "--cwd", cwd
  ]);
  assert.deepEqual(argv.slice(-2), ["focus", "text"]);
  assert.ok(!argv.includes("--effort"));
  assert.match(result.stdout, /^status: 0\nthread: thread-123\nresult: .+\n--- final message ---\n/);
  assert.match(result.stdout, /- \[high\] Missing validation \(tracked\.txt:1\)/);
  assert.doesNotMatch(result.stdout, /--- changes ---/);
});

test("review forwards explicit model and base", (t) => {
  const { cwd, run, readArgv } = setup(t);
  const result = run(["adversarial-review", "--cwd", cwd, "--base", "main", "--model", "X", "focus text"]);
  assert.equal(result.status, 0, result.stderr);
  const argv = readArgv();
  assert.deepEqual(argv.slice(0, 8), [
    "adversarial-review", "--json", "--model", "X", "--cwd", cwd, "--base", "main"
  ]);
  assert.equal(argv.at(-1), "focus text");
});

test("refuses write in a main checkout and its subdirectory", (t) => {
  const { cwd, prompt, run, argvFile } = setup(t);
  const subdir = path.join(cwd, "sub");
  fs.mkdirSync(subdir);
  for (const dir of [cwd, subdir]) {
    const result = run(["task", "--write", "--cwd", dir, "--prompt-file", prompt]);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /worktree/i);
    assert.ok(!fs.existsSync(argvFile));
  }
});

test("allows write in a linked worktree", (t) => {
  const { cwd, tmp, prompt, run, readArgv } = setup(t);
  const linked = path.join(tmp, "linked checkout");
  git(cwd, "worktree", "add", "--detach", linked);
  const result = run(["task", "--write", "--cwd", linked, "--prompt-file", prompt]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(readArgv().includes("--write"));
});

test("projects task output and changes while saving the complete JSON", (t) => {
  const { cwd, run, task, state } = setup(t);
  fs.writeFileSync(path.join(cwd, "new.txt"), "new\n");
  fs.appendFileSync(path.join(cwd, "tracked.txt"), "after\n");
  const result = run(task);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^status: 0\nthread: thread-123\nresult: .+\n--- final message ---\n/);
  assert.ok(result.stdout.includes(`${rawOutput}\n--- changes ---\n`));
  assert.match(result.stdout, /^\?\? new\.txt$/m);
  assert.match(result.stdout, /tracked\.txt\s+\|\s+1 \+/);
  assert.equal(savedOutput(result, state), `${JSON.stringify({ status: 0, threadId: "thread-123", rawOutput })}\n`);
});

test("reports a companion failure without projecting success", (t) => {
  const { run, task, state } = setup(t);
  const result = run(task, "failure");
  assert.equal(result.status, 3);
  assert.match(result.stderr, /stub failed/);
  assert.doesNotMatch(result.stdout, /--- final message ---/);
  assert.equal(savedOutput(result, state), "");
});

test("reports non-JSON output and preserves it", (t) => {
  const { run, task, state } = setup(t);
  const result = run(task, "invalid");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /JSON/);
  assert.doesNotMatch(result.stdout, /--- final message ---/);
  assert.equal(savedOutput(result, state), "oops\n");
});

test("reports a failed payload even if the companion exits zero", (t) => {
  const { run, task, state } = setup(t);
  const result = run(task, "failed-status");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /status 4/);
  assert.doesNotMatch(result.stdout, /--- final message ---/);
  assert.equal(JSON.parse(savedOutput(result, state)).status, 4);
});

test("rejects unsupported commands and options", (t) => {
  const { cwd, run, argvFile } = setup(t);
  for (const args of [["review"], ["adversarial-review", "--cwd", cwd, "--effort", "high", "focus"]]) {
    const result = run(args);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /usage/i);
    assert.ok(!fs.existsSync(argvFile));
  }
});

test("finds the companion via a symlink with spaces", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const parent = path.join(tmp, "a b");
  fs.mkdirSync(parent);
  fs.symlinkSync(plugin, path.join(parent, "codex"), "dir");
  const env = { ...process.env };
  delete env.CODEX_LANE_COMPANION;
  const result = spawnSync(path.join(parent, "codex", "bin", "codex-lane"), ["--which"], {
    ...capture, env
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `${fs.realpathSync(path.join(plugin, "scripts", "codex-companion.mjs"))}\n`);
});
