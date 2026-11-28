import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { after } from "node:test";

import { sendBrokerShutdown, teardownBrokerSession } from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";
import { resolveStateDir } from "../plugins/codex/scripts/lib/state.mjs";

const tempDirs = [];

export function makeTempDir(prefix = "codex-plugin-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// The runtime starts one detached broker (and its app-server child) per
// workspace and nothing else stops it, so shut each one down before the
// directories go away. Brokers started by the tests are recorded in
// `<state dir>/broker.json`: under the ambient CLAUDE_PLUGIN_DATA when one is
// set, else the fallback state root, or under `<temp dir>/state` when a test
// set CLAUDE_PLUGIN_DATA to one of its temp dirs.
function findBrokerSessionFiles(dirs) {
  const stateDirs = new Set();
  const savedPluginData = process.env.CLAUDE_PLUGIN_DATA;
  for (const dir of dirs) {
    // The state dir under an ambient CLAUDE_PLUGIN_DATA (if any), then the fallback one.
    stateDirs.add(resolveStateDir(dir));
    delete process.env.CLAUDE_PLUGIN_DATA;
    try {
      stateDirs.add(resolveStateDir(dir));
    } finally {
      if (savedPluginData !== undefined) {
        process.env.CLAUDE_PLUGIN_DATA = savedPluginData;
      }
    }
    const pluginDataState = path.join(dir, "state");
    if (fs.existsSync(pluginDataState)) {
      for (const entry of fs.readdirSync(pluginDataState)) {
        stateDirs.add(path.join(pluginDataState, entry));
      }
    }
  }
  return { stateDirs, files: [...stateDirs].map((dir) => path.join(dir, "broker.json")).filter((file) => fs.existsSync(file)) };
}

async function stopBrokers(dirs) {
  const { stateDirs, files } = findBrokerSessionFiles(dirs);
  for (const file of files) {
    let session;
    try {
      session = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    if (session.endpoint) {
      await sendBrokerShutdown(session.endpoint);
    }
    for (let i = 0; i < 40 && Number.isFinite(session.pid) && isAlive(session.pid); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const stuck = Number.isFinite(session.pid) && isAlive(session.pid);
    teardownBrokerSession({
      endpoint: session.endpoint ?? null,
      pidFile: session.pidFile ?? null,
      logFile: session.logFile ?? null,
      sessionDir: session.sessionDir ?? null,
      pid: session.pid ?? null,
      killProcess: stuck ? (pid) => process.kill(pid, "SIGTERM") : null
    });
  }
  for (const dir of stateDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

after(async () => {
  const dirs = tempDirs.splice(0);
  await stopBrokers(dirs);
  for (const dir of dirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

export function writeExecutable(filePath, source) {
  fs.writeFileSync(filePath, source, { encoding: "utf8", mode: 0o755 });
}

export function run(command, args, options = {}) {
  return spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    input: options.input,
    shell: options.shell ?? (process.platform === "win32" && !path.isAbsolute(command)),
    windowsHide: true
  });
}

export function initGitRepo(cwd) {
  run("git", ["init", "-b", "main"], { cwd });
  run("git", ["config", "user.name", "Codex Plugin Tests"], { cwd });
  run("git", ["config", "user.email", "tests@example.com"], { cwd });
  run("git", ["config", "commit.gpgsign", "false"], { cwd });
  run("git", ["config", "tag.gpgsign", "false"], { cwd });
}
