import test from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp, writeFile, readdir, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { pilotCheck, verifyFreeze } from "../scripts/pilot-check.js";
import { analyzeNotebookStudy, gamesCSV } from "../scripts/study-analysis.js";
import { createNotebookSchedule, publicSchedule, analyzeStudy } from "../src/study.js";

const model = "gpt-6.1-sol";
const notebook = () => ({ version: "notebook-1", model, files: { "notebook.txt": "PRIVATE_NOTE_CANARY" },
  source: { kind: "agent_checkpoint", id: "synthetic-unit-test", game: 1, limitations: "Unit fixture only; never used for real inference." } });
const manifest = async () => JSON.parse(await readFile(new URL("../../experiments/notebook-live.example.json", import.meta.url), "utf8"));

test("Pilot preflight never generates, reports missing access, and binds notebook/configuration/source to its freeze", async () => {
  const input = await manifest(); let calls = 0;
  const result = await pilotCheck(input, notebook(), { fetchImpl: async () => { calls++; throw new Error("unexpected"); } });
  assert.equal(calls, 0); assert.equal(result.totalGames, 10); assert.equal(result.maximumReservedCallUSD, 0.18048);
  assert.deepEqual(result.blockers, ["api_key_required", "execution_not_authorized"]);
  assert.equal(result.inferencePerformed, false); assert.equal(result.compatibilityVerified, false);
  assert(!JSON.stringify(result).includes("PRIVATE_NOTE_CANARY"));
  const freeze = { version: "notebook-pilot-freeze-1", design: result.design, designDigest: result.designDigest };
  verifyFreeze(freeze, result);
  const changed = notebook(); changed.files["notebook.txt"] += "changed";
  assert.throws(() => verifyFreeze(freeze, { ...result, designDigest: "wrong" }), /design_changed/);
  assert.throws(() => verifyFreeze({ ...freeze, design: {} }, result), /design_changed/);
  const changedResult = await pilotCheck(input, changed);
  assert.throws(() => verifyFreeze(freeze, changedResult), /design_changed/);
  const funded = structuredClone(input); Object.assign(funded.runtime, { paidExecution: true, accessVerified: true, environmentReviewed: true, limitMicros: 5000000 });
  verifyFreeze(freeze, await pilotCheck(funded, notebook())); // Funding is journaled separately from design.
});

test("Optional model access check uses only a fixed metadata GET and redacts failed provider responses", async () => {
  const input = await manifest(), requests = [];
  const result = await pilotCheck(input, notebook(), { apiKey: "KEY_CANARY", checkAccess: true,
    fetchImpl: async (url, request) => { requests.push({ url, request }); return Response.json({ id: model }); } });
  assert.equal(requests.length, 1); assert.equal(requests[0].url, `https://api.openai.com/v1/models/${model}`);
  assert.equal(requests[0].request.method, "GET"); assert.equal(requests[0].request.redirect, "error");
  assert.equal(result.access.status, "model_available"); assert.equal(result.compatibilityVerified, false);
  assert(!JSON.stringify(result).includes("KEY_CANARY"));
  const failed = await pilotCheck(input, notebook(), { apiKey: "KEY_CANARY", checkAccess: true,
    fetchImpl: async () => { throw new Error("KEY_CANARY"); } });
  assert.equal(failed.access.status, "request_failed"); assert(!JSON.stringify(failed).includes("KEY_CANARY"));
  const mismatch = await pilotCheck(input, notebook(), { apiKey: "KEY_CANARY", checkAccess: true,
    fetchImpl: async () => Response.json({ id: "other-model" }) });
  assert.equal(mismatch.access.status, "model_mismatch");
  const absent = await pilotCheck(input, notebook(), { checkAccess: true, fetchImpl: async () => { throw new Error("must_not_fetch"); } });
  assert.equal(absent.access.status, "credential_missing");
});

function fixture() {
  const schedule = createNotebookSchedule({ model, probePairs: 2, kingdomId: "witching-hour", opponentFamilies: ["engine"] });
  const reviews = {}, attempts = schedule.schedule.map((row, index) => {
    const winner = row.preparation === "notebook_only" ? row.learnerSeat : 1 - row.learnerSeat;
    const result = { status: "completed", winners: [winner], scores: winner === 0 ? [40, 30] : [30, 40], turns: [20, 20] };
    const trace = [{ step: 0, actor: row.learnerSeat, turn: 1, kind: "buy", choices: ["Silver"], decisionNotes: index === 0 ? [] : [{ source: "assistant_text", text: "Short decision annotation." }], memoryReads: [] }];
    reviews[row.id] = { result, runtimeStatus: "finished", first: row.first, decisions: 1, trace,
      perspectives: [[], []], memoryEvents: [
        { actor: row.learnerSeat, tool: "memory_read", result: { found: false } },
        { actor: row.learnerSeat, tool: "memory_read", result: { found: true, text: "" } },
        { actor: row.learnerSeat, tool: "memory_search", result: { matches: [{ text: "own note" }] } },
        { actor: 1 - row.learnerSeat, tool: "memory_read", result: { found: true, text: "other private note" } },
      ] };
    return { id: row.id, result, runtimeStatus: "finished", decisions: 1, costUpperMicros: 0,
      checks: { exactReplay: true, independentScore: true, conservation: true } };
  });
  return { report: { mode: "mock_study", schedule: publicSchedule(schedule), attempts, analysis: analyzeStudy(schedule, attempts) }, reviews, schedule };
}
test("Pilot analysis retains every pair, missing outcomes and absent annotations without inventing memory use", () => {
  const { report, reviews, schedule } = fixture(), analysis = analyzeNotebookStudy(report, reviews);
  assert.equal(analysis.games.length, 4); assert.equal(analysis.decisions.length, 4);
  assert(analysis.pairs.every(p => p.matchPointDifference === 1));
  assert.equal(analysis.diagnostics.annotationsAbsent.length, 1);
  assert(analysis.games.every(g => g.memoryReadSearchCalls === 3 && g.memoryResponsesWithText === 1));
  assert(analysis.games.every(g => g.totalPlayerTurns === 40));
  assert(!JSON.stringify(analysis).includes("other private note"));
  const missing = structuredClone(report); missing.attempts = missing.attempts.slice(1); missing.analysis = analyzeStudy(schedule, missing.attempts);
  const partial = analyzeNotebookStudy(missing);
  assert.equal(partial.games.length, 4); assert.equal(partial.analysis.missing, 1);
  assert.equal(partial.pairs.filter(p => p.matchPointDifference === null).length, 1);
  assert.equal(partial.games[0].runtimeStatus, "unplayed");
  assert(partial.games.every(g => g.annotationCoverage === null));
  missing.active = { id: missing.schedule.schedule[0].id, runtimeStatus: "paused", error: "budget_exhausted" };
  const paused = analyzeNotebookStudy(missing);
  assert.equal(paused.games[0].runtimeStatus, "paused"); assert.equal(paused.games[0].matchPoints, null);
  assert.equal(paused.activeAttempt.error, "budget_exhausted"); assert.equal(paused.analysis.missing, 1);
  const tampered = structuredClone(report); tampered.analysis.primary[0].completePairMean = -1;
  assert.throws(() => analyzeNotebookStudy(tampered), /inconsistent/);
  const wrongReview = structuredClone(reviews); wrongReview[report.attempts[0].id].result.scores[0]++;
  assert.throws(() => analyzeNotebookStudy(report, wrongReview), /mismatch/);
  const badPath = structuredClone(report); badPath.schedule.schedule[0].id = "../../secret";
  assert.throws(() => analyzeNotebookStudy(badPath), /invalid_attempt/);
  const csv = gamesCSV([{ id: '=HYPERLINK("unsafe")', vpMargin: -3 }]);
  assert(csv.includes("'=HYPERLINK")); assert(csv.includes('"-3"'));
});

test("Live notebook CLI refuses a missing or altered freeze before creating a journal or requesting inference", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "dominion-pilot-cli-")); t.after(() => rm(directory, { recursive: true, force: true }));
  const input = await manifest(); Object.assign(input.runtime, { paidExecution: true, accessVerified: true, environmentReviewed: true, limitMicros: 5000000 });
  const m = path.join(directory, "manifest.json"), n = path.join(directory, "notebook.json"), f = path.join(directory, "freeze.json");
  await writeFile(m, JSON.stringify(input)); await writeFile(n, JSON.stringify(notebook())); await writeFile(f, JSON.stringify({ version: "notebook-pilot-freeze-1", design: {}, designDigest: "wrong" }));
  const base = ["app/scripts/study-run.js", "--live", "--manifest", m, "--notebook", n, "--directory", path.join(directory, "uncreated")];
  const missing = spawnSync(process.execPath, base, { encoding: "utf8", env: { ...process.env, OPENAI_API_KEY: "", DOMINION_OPENAI_KEY_0: "" } });
  assert.notEqual(missing.status, 0); assert.match(missing.stderr, /requires --notebook and --pilot-freeze/);
  const changed = spawnSync(process.execPath, [...base, "--pilot-freeze", f], { encoding: "utf8", env: { ...process.env, OPENAI_API_KEY: "", DOMINION_OPENAI_KEY_0: "" } });
  assert.notEqual(changed.status, 0); assert.match(changed.stderr, /pilot_design_changed/);
  const check = await pilotCheck(input, notebook());
  await writeFile(f, JSON.stringify({ version: "notebook-pilot-freeze-1", design: check.design, designDigest: check.designDigest }));
  const valid = spawnSync(process.execPath, [...base, "--pilot-freeze", f], { encoding: "utf8", env: { ...process.env, OPENAI_API_KEY: "", DOMINION_OPENAI_KEY_0: "" } });
  assert.notEqual(valid.status, 0); assert.match(valid.stderr, /api_key_required/);
  assert.deepEqual((await readdir(directory)).sort(), ["freeze.json", "manifest.json", "notebook.json"]);
});
