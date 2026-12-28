import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Optional module override lets a proposed fix be tested without changing a
// running experiment's source. The default exercises the actual repository.
const moduleURL = process.env.DOMINION_AUDIT_JOURNAL
  ? pathToFileURL(path.resolve(process.env.DOMINION_AUDIT_JOURNAL)).href
  : new URL("../src/private-journal.js", import.meta.url).href;
const { PrivateJournal } = await import(moduleURL);

const childCode = `
import { existsSync } from "node:fs";
import path from "node:path";
import { PrivateJournal } from ${JSON.stringify(moduleURL)};
const directory = process.argv[1];
const kill = process.kill;
process.kill = (pid, signal) => {
  try { return kill(pid, signal); }
  catch (error) {
    if (signal === 0 && error.code === "ESRCH") {
      process.send({ type: "checked-dead" });
      const deadline = Date.now() + 5000;
      while (!existsSync(path.join(directory, "continue"))) {
        if (Date.now() > deadline) throw new Error("Test barrier timed out");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    throw error;
  }
};
let journal;
process.on("message", async () => {
  try { await journal?.close(); } catch {}
  process.disconnect();
});
try {
  journal = await PrivateJournal.open(directory, (data) => data, { recoverDeadLock: true });
  process.send({ type: "opened" });
} catch (error) {
  process.send({ type: "rejected", reason: error.message });
}
`;

test("Concurrent stale-lock recovery cannot replace another live writer's lock", { timeout: 10000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "dominion-recovery-race-"));
  const exited = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  assert.equal(exited.status, 0);
  assert.throws(() => process.kill(exited.pid, 0), { code: "ESRCH" });
  await writeFile(path.join(directory, "writer.lock"), JSON.stringify({ pid: exited.pid, token: "stale-test-lock" }), { mode: 0o600 });
  const child = spawn(process.execPath, ["--input-type=module", "-e", childCode, directory], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
  let stderr = "", parent, childOutcome;
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const messages = [];
  const waiters = [];
  child.on("message", (message) => {
    if (waiters.length) waiters.shift()(message);
    else messages.push(message);
  });
  const next = () => messages.length ? Promise.resolve(messages.shift()) : new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Child did not reach barrier: ${stderr}`)), 6000);
    waiters.push((message) => { clearTimeout(timeout); resolve(message); });
  });
  t.after(async () => {
    try { await parent?.close(); } catch {}
    if (child.connected) child.send({ type: "close" });
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await new Promise((resolve) => child.once("close", resolve));
    }
    await rm(directory, { recursive: true, force: true });
  });
  assert.equal((await next()).type, "checked-dead");
  try {
    parent = await PrivateJournal.open(directory, (data) => data, { recoverDeadLock: true });
  } catch (error) {
    assert.match(error.message, /^journal_(recovery_)?locked$/);
  }
  await writeFile(path.join(directory, "continue"), "go");
  childOutcome = await next();
  assert.ok(["opened", "rejected"].includes(childOutcome.type), JSON.stringify(childOutcome));
  assert.ok(Number(Boolean(parent)) + Number(childOutcome.type === "opened") <= 1,
    "Both processes acquired write handles: the delayed recovery removed the new live writer's lock");
});

test("An abandoned recovery guard fails closed without deleting either lock", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "dominion-recovery-guard-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const exited = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  assert.equal(exited.status, 0);
  const writer = JSON.stringify({ pid: exited.pid, token: "original-writer" });
  const guard = JSON.stringify({ pid: exited.pid, token: "abandoned-recovery" });
  await writeFile(path.join(directory, "writer.lock"), writer, { mode: 0o600 });
  await writeFile(path.join(directory, "recovery.lock"), guard, { mode: 0o600 });
  await assert.rejects(PrivateJournal.open(directory, (data) => data, { recoverDeadLock: true }), /journal_recovery_locked/);
  assert.equal(await readFile(path.join(directory, "writer.lock"), "utf8"), writer);
  assert.equal(await readFile(path.join(directory, "recovery.lock"), "utf8"), guard);
});
