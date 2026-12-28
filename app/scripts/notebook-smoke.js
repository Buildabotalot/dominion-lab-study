// Free negative control: the fixed learner ignores notes, so paired outcomes
// must agree. This exercises the real journal/tool/replay path, not inference.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { StudyRunner } from "../src/study-runner.js";
import { validateNotebook, notebookSummary } from "../src/study-notebook.js";
import { exportStudyReplays } from "./study-export.js";

if (process.argv.length !== 4 || process.argv[2] !== "--notebook")
  throw new Error("Use --notebook private/NOTEBOOK_JSON. No live execution is supported.");
const inputPath = path.resolve(process.argv[3]);
let raw = "";
for await (const chunk of createReadStream(inputPath, { encoding: "utf8" })) {
  raw += chunk;
  if (Buffer.byteLength(raw) > 131072) throw new Error("Notebook exceeds 128 KiB.");
}
let parsed; try { parsed = JSON.parse(raw); } catch { throw new Error("Invalid notebook JSON."); }
const config = JSON.parse(await readFile(new URL("../../experiments/notebook-study.example.json", import.meta.url), "utf8"));
config.models = [parsed.model];
const notebook = validateNotebook(parsed, { model: config.models[0], settings: config });
const source = notebookSummary(notebook);
const directory = path.resolve(`private/notebook-smoke/${randomUUID()}`);
let runner = await StudyRunner.open(directory, { ...config, notebook });
let frozen, activeId, prefix;
try {
  frozen = runner.snapshot();
  assert.equal((await runner.step({ maxSteps: 3 })).status, "running");
  activeId = runner.report().active.id;
  prefix = await readFile(path.join(directory, "games", activeId, "events.jsonl"), "utf8");
} finally { await runner.close(); }
runner = await StudyRunner.open(directory, { resumeOnly: true });
try {
  assert.equal(runner.report().active.id, activeId);
  assert.deepEqual(runner.snapshot().manifest, frozen.manifest);
  while (runner.report().status !== "finished") {
    const result = await runner.step(), report = runner.report();
    assert.notEqual(result.status, "paused", result.reason);
    await writeFile(path.join(directory, "report.json"), JSON.stringify(report, null, 2), { mode: 0o600 });
    console.log(`${report.attempts.length}/10 free fixture games; API spend $0`);
  }
  const report = runner.report(), schedule = frozen.manifest.schedule;
  assert.equal(report.attempts.length, 10);
  assert.equal(report.analysis.missing, 0);
  assert.equal(report.analysis.primary[0].completedPairs, 5);
  assert.equal(report.analysis.primary[0].completePairMean, 0);
  assert.deepEqual(runner.snapshot().notebook, frozen.notebook);
  assert.deepEqual(runner.snapshot().parents, {});
  assert.equal(await readFile(inputPath, "utf8"), raw);
  assert((await readFile(path.join(directory, "games", activeId, "events.jsonl"), "utf8")).startsWith(prefix));
  const pairs = new Map();
  let totalDecisions = 0, totalPlayerTurns = 0;
  for (const [i, row] of schedule.entries()) {
    const attempt = report.attempts[i];
    assert.equal(attempt.id, row.id);
    assert.equal(attempt.runtimeStatus, "finished");
    assert.equal(attempt.result.status, "completed");
    assert.ok(Object.values(attempt.checks).every(Boolean));
    assert.equal(attempt.notebookDigest, source.digest);
    assert.equal(attempt.parentUnchanged, true);
    assert.equal(attempt.memoryReadsBySeat[row.learnerSeat], 0);
    const journal = await readFile(path.join(directory, "games", row.id, "events.jsonl"), "utf8");
    const init = JSON.parse(journal.slice(0, journal.indexOf("\n"))).event;
    for (const seat of [0, 1]) {
      const session = init.sessions[seat];
      assert.deepEqual(session.items, []); assert.equal(session.cursor, 0);
      assert.equal(session.calls, 0); assert.equal(session.compactions, 0);
      assert.deepEqual(session.files, seat === row.learnerSeat && row.preparation === "notebook_only" ? notebook.files : {});
    }
    if (pairs.has(row.pairId)) assert.deepEqual(attempt.result, pairs.get(row.pairId));
    else pairs.set(row.pairId, attempt.result);
    assert(!JSON.stringify(report).includes(row.seed));
    totalDecisions += attempt.decisions;
    totalPlayerTurns += attempt.result.turns.reduce((a, b) => a + b, 0);
  }
  const archive = await exportStudyReplays(directory, report, path.resolve("private/runtime/runs"));
  assert.equal(archive.mode, "mock_api"); assert.equal(archive.games.length, 10);
  const acceptance = {
    mode: "mock_notebook_negative_control", actualAPISpendUSD: 0, games: 10, completed: 10, pairs: 5,
    studyId: report.provenance.studyId, sourceDigest: report.provenance.sourceDigest,
    configDigest: report.provenance.configDigest, notebook: source,
    totalDecisions, totalPlayerTurns, pairedMatchPointDifference: 0,
    restoredMidgame: true, sourceNotebookUnchanged: true, cleanContextEveryProbe: true,
    noOpponentMemoryExposure: true, identicalPairedOutcomes: true, replayAndScoreChecks: true,
    caveat: "Fixed policies ignore notes. Zero paired difference is a negative control, not evidence about model learning or a live API compatibility check. Retrieval changes a scripted action in the separate synthetic wire test."
  };
  await writeFile(path.join(directory, "acceptance.json"), JSON.stringify(acceptance, null, 2), { mode: 0o600 });
  console.log(`Evidence: ${directory}/acceptance.json\nUI report: ${directory}/report.json\nReplay archive: ${archive.id}`);
} finally { await runner.close(); }
