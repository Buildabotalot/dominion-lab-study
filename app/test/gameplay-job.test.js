import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, cp, writeFile, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { checkAccess, classifyExit, verdict } from "../scripts/gameplay-job.js";
import { PrivateJournal } from "../src/private-journal.js";
import { SONNET } from "../src/openrouter.js";

const exec = promisify(execFile);
const request = { stage: "live", model: SONNET, commitment: "a".repeat(64), limitMicros: 5000000, training: 50, transfer: 30 };
const report = records => ({ ...request, capMicros: request.limitMicros, records });
const finished = phase => ({ phase, status: "finished" });

test("a pre-game access outage is retriable without dispatching a paid request", async () => {
  const send = async (url, options) => {
    assert.equal(url, "https://openrouter.ai/api/v1/key");
    assert.equal(options.method ?? "GET", "GET");
    assert.equal(options.redirect, "error");
    return new Response(null, { status: 429 });
  };
  assert.equal((await checkAccess(null, () => assert.fail("missing key must skip the network"))).state, "waiting");
  assert.equal((await checkAccess("test", send)).state, "waiting");
  assert.equal((await checkAccess("test", async () => { throw Error("offline"); })).state, "waiting");
  assert.equal((await checkAccess("test", async () => new Response(null, { status: 401 }))).state, "stopped");
  assert.equal(await checkAccess("test", async () => new Response(null)), null);
});

test("paid uncertainty and budget stops take precedence over process retries", () => {
  for (const reason of ["uncertain_provider_charge", "budget_exhausted"]) {
    const attempt = report([{ phase: "training", status: "paused", reason }]);
    const result = classifyExit({ signal: "SIGTERM" }, attempt, request);
    assert.equal(result.state, "stopped");
    assert.ok(result.detail.includes(reason));
  }
  for (const outcome of [{ signal: "SIGTERM" }, { lastLine: "journal_locked" }, { lastLine: "OpenRouter key or pinned Sonnet route unavailable" }]) {
    assert.equal(classifyExit(outcome, report([finished("training")]), request).state, "waiting");
  }
  assert.equal(classifyExit({ code: 1, lastLine: "journal_corrupt" }, null, request).state, "stopped");
});

test("completion requires the full game schedule and the matching private controller", () => {
  const rows = [...Array(50)].map(() => finished("training")).concat([...Array(30)].map(() => finished("probe")));
  assert.equal(verdict(report(rows), request).state, "complete");
  assert.equal(verdict(report(rows.slice(0, 79)), request), null);
  assert.throws(() => verdict(report(rows.map(() => finished("training"))), request), /phase/);
  assert.throws(() => verdict({ ...report(rows), commitment: "different" }, request), /match/);
  assert.throws(() => verdict({ ...report(rows), capMicros: 1 }, request), /match/);
});

test("independent worker shares one durable queue and leaves reasoning and stopped paid games untouched", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "gameplay-job-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const here = new URL("../../", import.meta.url);
  for (const file of ["package.json", "app/scripts/gameplay-job.js", "app/scripts/live-mode.js", "app/src"]) {
    const dest = path.join(dir, file);
    await mkdir(path.dirname(dest), { recursive: true });
    await cp(new URL(file, here), dest, { recursive: true });
  }
  const study = path.join(dir, "private/sonnet-50");
  const live = path.join(study, "live");
  const reasoning = path.join(study, "live-reasoning");
  await mkdir(reasoning, { recursive: true });
  await writeFile(path.join(reasoning, "events.jsonl"), "unavailable reasoning journal\n");
  const journal = await PrivateJournal.open(path.join(live, "controller"), (_, event) => event);
  await journal.commit({ stage: "live", commitment: request.commitment, limitMicros: request.limitMicros });
  await journal.close();
  const call = mode => exec(process.execPath, ["app/scripts/gameplay-job.js", mode, "live", ...(mode === "--run" ? ["--live"] : [])], { cwd: dir, env: { ...process.env, OPENROUTER_API_KEY: "" } });
  await Promise.all([call("--queue"), call("--queue")]);
  const saved = await readFile(path.join(live, "gameplay-job/request.json"), "utf8");
  assert.deepEqual(JSON.parse(saved), request);
  const result = report([{ phase: "training", status: "paused", reason: "uncertain_provider_charge", heldMicros: 3900000 }]);
  await writeFile(path.join(live, "results.json"), JSON.stringify(result));
  // If either paid play or the puzzle runner is dispatched, its missing entry point will fail.
  await writeFile(path.join(dir, "app/scripts/sonnet-report.js"), 'import {writeFile} from "node:fs/promises"; await writeFile("private/sonnet-50/live/REPORT.md","generated");');
  await call("--run");
  await call("--run");
  const status = JSON.parse((await call("--status")).stdout);
  assert.equal(status.lastSupervisorState, "stopped");
  assert.match(status.detail, /uncertain_provider_charge/);
  assert.equal(status.latestJournal, null);
  assert.equal(await readFile(path.join(reasoning, "events.jsonl"), "utf8"), "unavailable reasoning journal\n");
  assert.deepEqual((await readdir(live)).sort(), ["REPORT.md", "controller", "gameplay-job", "results.json"]);
  assert.deepEqual(JSON.parse(await readFile(path.join(live, "results.json"))), result);
});
