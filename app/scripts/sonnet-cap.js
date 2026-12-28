// An explicit researcher amendment for a frozen Sonnet run. Keep the exact previous
// directory and switch to a verified continuation in one filesystem operation.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PrivateJournal } from "../src/private-journal.js";
import { ModelRuntime } from "../src/model-runtime.js";
import { runtimeSourceDigest } from "../src/source-digest.js";
import { SONNET } from "../src/openrouter.js";
import { analysis } from "./sonnet-series.js";

const root = fileURLToPath(new URL("../../private/sonnet-50/", import.meta.url));
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const json = async file => JSON.parse(await readFile(file, "utf8"));
const save = (file, value) => writeFile(file, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
const single = (prior, event) => { assert.equal(prior, null); return event; };

async function eventsAt(dir) {
  const events = [];
  await PrivateJournal.inspect(dir, (_, event) => { events.push(event); return null; });
  return events;
}

async function replaceStagedJournal(dir, events) {
  const next = await mkdtemp(path.join(dir, ".replay-"));
  const out = await PrivateJournal.open(next, () => null);
  try { for (const event of events) await out.commit(event); }
  finally { await out.close(); }
  await rename(path.join(next, "events.jsonl"), path.join(dir, "events.jsonl"));
  await rm(next, { recursive: true });
}

// Both directories, their leases and all materialized summaries change together.
function exchangeDirectories(active, staged) {
  const program = `import ctypes, os, sys
lib = ctypes.CDLL(None, use_errno=True)
a, b = map(os.fsencode, sys.argv[1:])
if sys.platform == "darwin":
    rc = lib.renamex_np(a, b, 2)
elif sys.platform.startswith("linux"):
    rc = lib.renameat2(-100, a, -100, b, 2)
else:
    raise RuntimeError("atomic directory exchange is unavailable")
if rc != 0:
    err = ctypes.get_errno()
    raise OSError(err, os.strerror(err))
`;
  execFileSync("python3", ["-c", program, active, staged], { stdio: ["ignore", "ignore", "pipe"] });
}

async function prepare(active, archive, source, binding, report, limit) {
  const requestFile = path.join("gameplay-job", "request.json");
  const request = await json(path.join(active, requestFile));
  assert.equal(request.limitMicros, binding.limitMicros);
  assert.equal(request.commitment, binding.commitment);
  assert.equal(request.model, SONNET);
  assert.equal(report.commitment, binding.commitment);
  assert.equal(report.stage, "live");
  assert.equal(report.model, SONNET);
  assert.equal(report.capMicros, binding.limitMicros);
  assert.equal(report.records.at(-1)?.reason, "budget_exhausted", "amend only a confirmed budget pause");
  const boards = (await readdir(active)).filter(s => /^game-\d+$/.test(s)).sort();
  assert.equal(boards.length, report.records.length);
  await cp(active, archive, { recursive: true, mode: constants.COPYFILE_FICLONE });
  // Never alter a historical file. Edits below are confined to the staged copy.
  await replaceStagedJournal(path.join(archive, "controller"), [{ ...binding, limitMicros: limit }]);
  const games = [];
  let spent = 0;
  for (const [i, name] of boards.entries()) {
    assert.equal(name, "game-" + String(i + 1).padStart(2, "0"));
    const old = path.join(active, name), next = path.join(archive, name);
    const before = await ModelRuntime.inspect(old, source);
    const row = report.records[i], last = i === boards.length - 1;
    assert.equal(before.config.runId, binding.commitment + "/" + i);
    assert.equal(before.config.limitMicros, binding.limitMicros - spent);
    assert.equal(before.budget.limitMicros, before.config.limitMicros);
    assert.equal(before.budget.spentUpperMicros, row.spentUpperMicros);
    assert.equal(before.budget.breached, false);
    assert.deepEqual(before.budget.reservations, {});
    assert.equal(before.pending, null);
    assert.equal(row.heldMicros, 0);
    assert.equal(before.status, row.status);
    assert.equal(before.status, last ? "paused" : "finished");
    const events = await eventsAt(old);
    assert.equal(events[0].type, "init");
    const gameLimit = limit - spent;
    events[0].config.limitMicros = gameLimit;
    if (last) {
      assert.equal(before.error, "budget_exhausted");
      assert.deepEqual(events.pop(), { type: "pause", reason: "budget_exhausted" });
    }
    await replaceStagedJournal(next, events);
    const after = await ModelRuntime.inspect(next, source);
    const expected = { ...before, config: { ...before.config, limitMicros: gameLimit },
      budget: { ...before.budget, limitMicros: gameLimit } };
    if (last) Object.assign(expected, { status: before.game.result ? "reflecting" : "playing", error: null });
    assert.deepEqual(after, expected, "continuation changed game, player context, decisions, or accrued spend");
    games.push({ name, turn: after.game.turn, actions: after.trace.length, responses: after.costs.length,
      spentUpperMicros: after.budget.spentUpperMicros, originalJournalSHA256: digest(await readFile(path.join(old, "events.jsonl"))),
      continuationPrefixSHA256: digest(await readFile(path.join(next, "events.jsonl"))) });
    spent += row.spentUpperMicros;
  }
  assert.equal(spent, report.spentUpperMicros);
  const records = report.records.slice(0, -1);
  const amendment = { timestamp: new Date().toISOString(), commitment: binding.commitment,
    fromMicros: binding.limitMicros, totalCapMicros: limit, carriedSpendUpperMicros: spent,
    archivedDirectory: path.relative(path.dirname(active), archive), games };
  await save(path.join(archive, requestFile), { ...request, limitMicros: limit });
  await save(path.join(archive, "results.json"), { ...report, capMicros: limit, records, analysis: analysis(records), resuming: boards.at(-1) });
  await save(path.join(archive, "cap-amendment.json"), amendment);
  await save(path.join(archive, "gameplay-job/status.json"), { state: "queued", updated: amendment.timestamp, detail: "Budget amendment verified. Resuming " + boards.at(-1) + "." });
  await writeFile(path.join(archive, "REPORT.md"), "# Dominion memory transfer pilot\n\n" + boards.at(-1) +
    " is queued to resume at turn " + games.at(-1).turn + " under a $" + limit / 1e6 + " total gameplay cap. Recorded upper cost carried forward is $" +
    (spent / 1e6).toFixed(4) + ". The prior report and original journals are saved under " + amendment.archivedDirectory + ".\n", { mode: 0o600 });
  return amendment;
}

export async function raiseCap(studyRoot, limit) {
  assert.ok(Number.isSafeInteger(limit) && limit > 0, "invalid total gameplay allowance");
  const active = path.join(studyRoot, "live"), controller = path.join(active, "controller");
  const prior = await PrivateJournal.inspect(controller, single);
  if (prior.limitMicros === limit) return { totalCapMicros: limit, alreadyApplied: true };
  assert.ok(limit > prior.limitMicros, "total cap must increase");
  const supervisorDir = path.join("gameplay-job", "supervisor-lock");
  const supervisor = await PrivateJournal.open(path.join(active, supervisorDir), () => null, { recoverDeadLock: true });
  try {
    const control = await PrivateJournal.open(controller, single, { recoverDeadLock: true });
    try {
      const binding = control.data;
      assert.deepEqual(binding, prior, "controller changed during amendment");
      assert.equal(binding.stage, "live");
      const design = await PrivateJournal.inspect(path.join(studyRoot, "live-schedule"), single);
      const source = await runtimeSourceDigest();
      assert.equal(digest(JSON.stringify(design)), binding.commitment);
      assert.equal(design.source, source);
      assert.equal(design.runner, digest(JSON.stringify(await readFile(new URL("./sonnet-series.js", import.meta.url), "utf8"))));
      const history = path.join(studyRoot, "budget-history");
      await mkdir(history, { recursive: true, mode: 0o700 });
      const archive = await mkdtemp(path.join(history, "before-" + limit + "-"));
      let amendment;
      try { amendment = await prepare(active, archive, source, binding, await json(path.join(active, "results.json")), limit); }
      catch (error) { await rm(archive, { recursive: true, force: true }); throw error; }
      exchangeDirectories(active, archive);
      // The new active tree has copies of our locks. close() releases these below.
      for (const dir of [supervisorDir, "controller"]) await unlink(path.join(archive, dir, "writer.lock"));
      return amendment;
    } finally { await control.close(); }
  } finally { await supervisor.close(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [amount, ...extra] = process.argv.slice(2);
  if (!/^[1-9]\d*(?:\.\d{1,2})?$/.test(amount) || extra.length) throw Error("Pass the new total gameplay cap in USD");
  console.log(JSON.stringify(await raiseCap(root, Math.round(Number(amount) * 1e6)), null, 2));
}
