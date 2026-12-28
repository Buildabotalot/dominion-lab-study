// Free acceptance rehearsal, not a performance experiment. Private journals are
// read only by this researcher script; no archive is supplied to a player.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { StudyRunner } from "../src/study-runner.js";
import { ModelRuntime } from "../src/model-runtime.js";
import { MockTransport } from "../src/mock-provider.js";

if (process.argv.length !== 2) throw new Error("This acceptance script takes no arguments and always uses free mocks.");
const specification = JSON.parse(await readFile(new URL("../../experiments/memory-lifecycle.example.json", import.meta.url), "utf8"));
const directory = path.resolve(`private/studies/${randomUUID()}`);
let study = await StudyRunner.open(directory, specification);
let interruptedGame, prefix, schedule, provenance;
try {
  schedule = study.snapshot().manifest.schedule;
  provenance = study.report().provenance;
  assert.equal(schedule.length, 10);
  assert.equal((await study.step({ maxSteps: 12 })).status, "running");
  assert.equal(study.report().attempts.length, 0);
  interruptedGame = path.join(directory, "games", schedule[0].id);
  prefix = await readFile(path.join(interruptedGame, "events.jsonl"), "utf8");
} finally { await study.close(); }
// Reopen the saved game independently: identity, chance and sessions are taken
// from its journal, even though no new initial-state arguments are provided.
const transports = row => [0, 1].map(seat => seat === row.learnerSeat
  ? new MockTransport("engine") : new MockTransport("money", undefined, row.opponent));
let runtime = await ModelRuntime.open(interruptedGame, { transports: transports(schedule[0]) });
let saved;
try { saved = runtime.snapshot(); assert.ok(saved.game.ledger.length > 0); }
finally { await runtime.close(); }
runtime = await ModelRuntime.open(interruptedGame, { transports: transports(schedule[0]) });
try { assert.deepEqual(runtime.snapshot(), saved); }
finally { await runtime.close(); }

study = await StudyRunner.open(directory, { resumeOnly: true });
let report;
try {
  assert.deepEqual(study.report().provenance, provenance);
  while (study.report().status !== "finished") {
    await study.step();
    report = study.report();
    console.log(`${report.attempts.length}/10 recorded; $0 API spend`);
    await writeFile(path.join(directory, "report.json"), JSON.stringify(report, null, 2), { mode: 0o600 });
  }
  assert.equal(report.attempts.length, 10);
  assert.ok(report.attempts.every((a) => a.runtimeStatus === "finished" && a.result.status === "completed"));
  assert.ok(report.attempts.every((a) => Object.values(a.checks).every(Boolean)));
  assert.ok(report.attempts.every((a) => a.compactionsBySeat.every((n) => n > 0)), "both players must actually compact in every game");
  assert.ok(report.attempts.filter((a) => a.parentUnchanged !== null).every((a) => a.parentUnchanged));
  assert.equal(report.analysis.missing, 0);
  for (const row of schedule) assert.ok(!JSON.stringify(report).includes(row.seed));
} finally { await study.close(); }
assert.ok((await readFile(path.join(interruptedGame, "events.jsonl"), "utf8")).startsWith(prefix));

// Compare the actual initialized sessions, not just a public "experienced" label.
let learnedFiles, learnedItems;
for (const row of schedule) {
  const file = path.join(directory, "games", row.id, "events.jsonl");
  const raw = await readFile(file, "utf8");
  const initial = JSON.parse(raw.slice(0, raw.indexOf("\n"))).event;
  const learner = initial.sessions[row.learnerSeat];
  assert.deepEqual(initial.sessions[1 - row.learnerSeat].files, {});
  assert.deepEqual(initial.sessions[1 - row.learnerSeat].items, []);
  if (row.preparation === "fresh" || !learnedFiles) {
    assert.deepEqual(learner.files, {}); assert.deepEqual(learner.items, []);
  } else {
    assert.deepEqual(learner.files, learnedFiles); assert.deepEqual(learner.items, learnedItems);
  }
  if (row.stage === "learning") {
    runtime = await ModelRuntime.open(path.dirname(file), { transports: transports(row) });
    try {
      const checkpoint = runtime.checkpoints()[row.learnerSeat];
      learnedFiles = checkpoint.files; learnedItems = checkpoint.items;
      assert.ok(learnedFiles["last-game.txt"]);
    } finally { await runtime.close(); }
  }
}
const journal = await readFile(path.join(directory, "events.jsonl"), "utf8");
study = await StudyRunner.open(directory, { resumeOnly: true });
try { assert.equal((await study.step()).status, "finished"); }
finally { await study.close(); }
assert.equal(await readFile(path.join(directory, "events.jsonl"), "utf8"), journal);
const acceptance = { sourceDigest: provenance.sourceDigest, configDigest: provenance.configDigest,
  completedGames: 10, compactions: report.attempts.reduce((n, a) => n + a.compactionsBySeat.reduce((x, y) => x + y, 0), 0),
  midgameResumeExact: true, journalPrefixPreserved: true, freshSessionsEmpty: true,
  learningMemoryCarried: true, probesCopiedWithoutParentMutation: true, completedResumeNoOp: true, apiSpendUSD: 0 };
await writeFile(path.join(directory, "acceptance.json"), JSON.stringify(acceptance, null, 2), { mode: 0o600 });
console.log(JSON.stringify({ directory, ...acceptance }, null, 2));
console.log("Open report.json under Memory studies. These results validate mock infrastructure, not model learning.");
