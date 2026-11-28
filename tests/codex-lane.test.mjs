import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import { makeTempDir } from "./helpers.mjs";

const plugin = fileURLToPath(new URL("../plugins/codex/", import.meta.url));
const wrapper = path.join(plugin, "bin", "codex-lane");
const stateModule = pathToFileURL(path.join(plugin, "scripts", "lib", "state.mjs")).href;
const brokerModule = pathToFileURL(path.join(plugin, "scripts", "lib", "broker-lifecycle.mjs")).href;
const rawOutput = "Task finished.\nSecond line.";
const capture = { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] };

function git(cwd, ...args) {
  const result = spawnSync("git", ["-C", cwd, ...args], capture);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    if (process.platform !== "linux") return true;
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
  } catch (error) {
    if (["ESRCH", "ENOENT"].includes(error.code)) return false;
    throw error;
  }
}

async function waitFor(condition) {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, "timed out waiting for the broker fixture");
    await setTimeout(20);
  }
}

function setup(t) {
  const tmp = makeTempDir();
  const fixturePath = path.join(tmp, "broker fixture.json");
  const readFixture = () => JSON.parse(fs.readFileSync(fixturePath, "utf8"));
  t.after(() => {
    if (fs.existsSync(fixturePath)) {
      const { pid, companionPid } = readFixture();
      for (const child of [pid, companionPid]) {
        if (isRunning(child)) {
          try {
            process.kill(child, "SIGKILL");
          } catch (error) {
            if (error.code !== "ESRCH") throw error;
          }
        }
      }
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });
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
    import { spawn } from "node:child_process";
    import fs from "node:fs";
    import path from "node:path";
    import { resolveJobFile, resolveJobsDir, resolveStateFile, saveState, writeJobFile } from ${JSON.stringify(stateModule)};
    import { loadBrokerSession, saveBrokerSession } from ${JSON.stringify(brokerModule)};
    const argv = process.argv.slice(2);
    if (argv[0] === "inspect-broker") {
      fs.writeSync(1, JSON.stringify(loadBrokerSession(argv[1])));
      process.exit(0);
    }
    fs.writeFileSync(process.env.STUB_ARGV_FILE, JSON.stringify(argv));
    if (process.env.STUB_MODE.startsWith("broker-")) {
      const cwd = argv[argv.indexOf("--cwd") + 1];
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
      child.unref();
      const sessionDir = fs.mkdtempSync(path.join(process.env.TMPDIR, "broker-"));
      const pidFile = path.join(sessionDir, "broker.pid");
      const logFile = path.join(sessionDir, "broker.log");
      const endpoint = "unix:" + path.join(sessionDir, "broker.sock");
      fs.writeFileSync(pidFile, String(child.pid));
      fs.writeFileSync(logFile, "broker started\\n");
      saveBrokerSession(cwd, { endpoint, pidFile, logFile, sessionDir, pid: child.pid });
      const job = { id: "task-previous", status: "completed", threadId: "thread-resume", sessionId: "fixture-session" };
      saveState(cwd, { jobs: [job] });
      writeJobFile(cwd, job.id, job);
      const snapshots = [resolveStateFile(cwd), resolveJobFile(cwd, job.id)]
        .map((file) => [file, fs.readFileSync(file, "utf8")]);
      const fixture = process.env.STUB_BROKER_FIXTURE;
      fs.writeFileSync(fixture + ".tmp", JSON.stringify({
        pid: child.pid, companionPid: process.pid, sessionDir, snapshots
      }));
      fs.renameSync(fixture + ".tmp", fixture);
      if (process.env.STUB_MODE === "broker-failure") process.exit(3);
      if (process.env.STUB_MODE === "broker-wait") await new Promise(() => setInterval(() => {}, 1000));
    }
    if (process.env.STUB_MODE === "failure") {
      fs.writeSync(2, "stub failed\\n");
      process.exit(3);
    }
    if (["turn-failed", "invalid", "failed-status"].includes(process.env.STUB_MODE)) {
      const jobs = resolveJobsDir(argv[argv.indexOf("--cwd") + 1]);
      fs.mkdirSync(jobs, { recursive: true });
      const earlier = path.join(jobs, "earlier.log");
      fs.writeFileSync(earlier, "Earlier job log\\n");
      fs.utimesSync(earlier, new Date(0), new Date(0));
      const lines = Array.from({ length: 21 }, (_, index) => "progress " + (index + 1));
      fs.writeFileSync(path.join(jobs, "failed turn.log"), [...lines, "Codex turn failed: missing login", ""].join("\\n"));
      if (process.env.STUB_MODE === "turn-failed") process.exit(1);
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

  function runOptions(mode) {
    // Only the broker modes set CLAUDE_PLUGIN_DATA; others must not inherit it.
    const { CLAUDE_PLUGIN_DATA: _inherited, ...baseEnv } = process.env;
    return {
      ...capture,
      cwd: tmp,
      env: {
        ...baseEnv,
        TMPDIR: tmp,
        ...(mode.startsWith("broker-") ? { CLAUDE_PLUGIN_DATA: path.join(tmp, "plugin data") } : {}),
        CODEX_LANE_COMPANION: companion,
        CODEX_LANE_STATE: state,
        STUB_ARGV_FILE: argvFile,
        STUB_BROKER_FIXTURE: fixturePath,
        STUB_MODE: mode
      }
    };
  }

  function run(args, mode = "success") {
    const result = spawnSync(wrapper, args, runOptions(mode));
    assert.ifError(result.error);
    return result;
  }

  async function assertBrokerCleaned() {
    const { pid, sessionDir, snapshots } = readFixture();
    const result = spawnSync(process.execPath, [companion, "inspect-broker", cwd], runOptions("broker-inspect"));
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout), null);
    assert.ok(!fs.existsSync(sessionDir), sessionDir);
    await waitFor(() => !isRunning(pid));
    for (const [file, before] of snapshots) assert.equal(fs.readFileSync(file, "utf8"), before);
  }

  return {
    tmp, cwd, prompt, argvFile, state, run, runOptions, fixturePath, assertBrokerCleaned,
    task: ["task", "--cwd", cwd, "--prompt-file", prompt],
    readArgv: () => JSON.parse(fs.readFileSync(argvFile, "utf8"))
  };
}

for (const [mode, code] of [["broker-success", 0], ["broker-failure", 3]]) {
  test(`tears down the workspace broker after companion exit ${code} and preserves jobs`, async (t) => {
    const { run, task, assertBrokerCleaned } = setup(t);
    const result = run(task, mode);
    assert.equal(result.status, code, result.stderr);
    await assertBrokerCleaned();
  });
}

test("tears down the broker when SIGTERM interrupts the companion", async (t) => {
  const { task, runOptions, fixturePath, assertBrokerCleaned } = setup(t);
  const child = spawn(wrapper, task, { ...runOptions("broker-wait"), stdio: "ignore" });
  const exited = once(child, "exit", { signal: AbortSignal.timeout(5000) });
  await waitFor(() => fs.existsSync(fixturePath));
  child.kill("SIGTERM");
  assert.deepEqual(await exited, [143, null]);
  await assertBrokerCleaned();
});

function savedOutput(result, state) {
  const resultPath = result.stdout.match(/^result: (.+)$/m)?.[1];
  assert.ok(resultPath, result.stdout);
  assert.equal(path.dirname(resultPath), state);
  return fs.readFileSync(resultPath, "utf8");
}

function assertFailureLog(result, tmp) {
  const diagnostic = result.stdout + result.stderr;
  const logPath = diagnostic.match(/^.*? (\/.*\/failed turn\.log)$/m)?.[1];
  assert.ok(logPath?.startsWith(path.join(tmp, "codex-companion") + path.sep), diagnostic);
  assert.ok(fs.existsSync(logPath), logPath);
  assert.match(diagnostic, /^progress 3$/m);
  assert.match(diagnostic, /^Codex turn failed: missing login$/m);
  assert.doesNotMatch(diagnostic, /^(progress [12]|Earlier job log)$/m);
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

test("resolves a relative prompt against the caller rather than the task cwd", (t) => {
  const { cwd, prompt, run, readArgv } = setup(t);
  const relativePrompt = path.basename(prompt);
  fs.writeFileSync(path.join(cwd, relativePrompt), "Stale worktree copy.\n");
  const result = run(["task", "--cwd", cwd, "--prompt-file", relativePrompt]);
  assert.equal(result.status, 0, result.stderr);
  const argv = readArgv();
  assert.equal(argv[argv.indexOf("--prompt-file") + 1], prompt);
});

test("rejects a prompt missing from the caller before invoking the companion", (t) => {
  const { cwd, run, argvFile } = setup(t);
  fs.writeFileSync(path.join(cwd, "missing.txt"), "Worktree copy.\n");
  const result = run(["task", "--cwd", cwd, "--prompt-file", "missing.txt"]);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /missing\.txt/);
  assert.ok(!fs.existsSync(argvFile));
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
  const previous = run(task, "turn-failed");
  assert.equal(previous.status, 1, previous.stderr);
  const result = run(task, "failure");
  assert.equal(result.status, 3);
  assert.match(result.stderr, /stub failed/);
  assert.doesNotMatch(result.stdout, /--- final message ---/);
  assert.doesNotMatch(result.stdout + result.stderr, /failed turn\.log|missing login/);
  assert.equal(savedOutput(result, state), "");
});

test("reports the newest job log and its last 20 lines when the companion exits 1", (t) => {
  const { run, task, tmp, state } = setup(t);
  const result = run(task, "turn-failed");
  assert.equal(result.status, 1);
  assertFailureLog(result, tmp);
  assert.doesNotMatch(result.stdout, /--- final message ---/);
  assert.equal(savedOutput(result, state), "");
});

test("reports non-JSON output and preserves it", (t) => {
  const { run, task, state, tmp } = setup(t);
  const result = run(task, "invalid");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /JSON/);
  assertFailureLog(result, tmp);
  assert.doesNotMatch(result.stdout, /--- final message ---/);
  assert.equal(savedOutput(result, state), "oops\n");
});

test("reports a failed payload even if the companion exits zero", (t) => {
  const { run, task, state, tmp } = setup(t);
  const result = run(task, "failed-status");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /status 4/);
  assertFailureLog(result, tmp);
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
