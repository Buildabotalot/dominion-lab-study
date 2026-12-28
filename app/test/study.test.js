import test from "node:test";
import assert from "node:assert/strict";
import { createStudySchedule, publicSchedule, analyzeStudy, matchPoints } from "../src/study.js";
import { forkSession, newSession } from "../src/agent-session.js";
import { StudyRunner } from "../src/study-runner.js";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { studyConfig, studyConfigDigest, studyPreview } from "../src/study-config.js";
import { tmpdir } from "node:os";
import path from "node:path";
import { KINGDOMS } from "../src/cards.js";
import { ModelRuntime } from "../src/model-runtime.js";
import { MockTransport } from "../src/mock-provider.js";

test("Resuming a study rejects changed settings instead of silently ignoring them", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "dominion-study-config-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const runner = await StudyRunner.open(directory, { lineages: 1, learningGames: 2 });
  const before = runner.snapshot(); await runner.close();
  const journalBefore = await readFile(path.join(directory, "events.jsonl"), "utf8");
  for (const changes of [{ lineages: 2 }, { learningGames: 3 }, { kingdomId: "first-game" }, { models: ["gpt-6-astra"] },
    { opponentFamilies: ["money"] }, { maxDecisions: 50 }, { maxTurns: 100 }, { maxCallsPerDecision: 10 }, { maxInvalids: 1 }, { reflectionCalls: 3 },
    { maxInputTokens: 64000 }, { compactAtTokens: 8000 }, { maxOutputTokens: 512 }, { maxMemoryBytes: 8192 }, { maxSummaryBytes: 4096 }]) {
    await assert.rejects(async () => {
      const changed = await StudyRunner.open(directory, changes);
      await changed.close();
    }, /study_config_mismatch/);
    assert.equal(await readFile(path.join(directory, "events.jsonl"), "utf8"), journalBefore);
  }
  const resumed = await StudyRunner.open(directory);
  try { assert.deepEqual(resumed.snapshot(), before); } finally { await resumed.close(); }
});

test("A planted child game cannot substitute another deal, starting seat, notebook, opponent policy or limits", async (t) => {
  for (const change of ["seed", "first", "memory", "policy", "limits"]) await t.test(change, async t => {
    const directory = await mkdtemp(path.join(tmpdir(), "dominion-child-binding-"));
    t.after(() => rm(directory, { recursive:true, force:true }));
    let runner = await StudyRunner.open(directory, { learningGames:1, maxDecisions:1 });
    const saved = runner.snapshot(), row = saved.manifest.schedule[0]; await runner.close();
    const sessions = [newSession(row.model, saved.provenance.specification), newSession(row.model, saved.provenance.specification)];
    if (change === "memory") sessions[row.learnerSeat].files["foreign.txt"] = "UNAUTHORIZED_PRIOR_EXPERIENCE";
    const gameDirectory = path.join(directory,"games",row.id);
    const runtime = await ModelRuntime.open(gameDirectory, { transports:[new MockTransport("engine"),new MockTransport("money", undefined, change === "policy" ? { ...row.opponent, family: row.opponent.family === "money" ? "gardens" : "money" } : row.opponent)],
      kingdom:saved.manifest.kingdom, first:change === "first" ? 1-row.first : row.first,
      seed:change === "seed" ? "substituted-deal" : row.seed, sessions,
      config:{...saved.config,...(change === "limits" ? {maxTurns:999} : {})} });
    await runtime.close();
    const before = await readFile(path.join(gameDirectory,"events.jsonl"),"utf8");
    runner = await StudyRunner.open(directory, {resumeOnly:true});
    try {
      await assert.rejects(runner.step(), change === "policy" ? /transport_policy_changed/ : /study_game_.*mismatch/);
      assert.equal(runner.report().attempts.length,0);
      assert.equal(await readFile(path.join(gameDirectory,"events.jsonl"),"utf8"),before);
    } finally { await runner.close(); }
  });
});

test("Custom kingdoms and memory budgets survive study resume and reach both player sessions", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "dominion-custom-study-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const spec = { kingdomId: "custom", kingdomCards: KINGDOMS[1].cards, maxInputTokens: 16000,
    compactAtTokens: 8000, maxOutputTokens: 1024, maxMemoryBytes: 8192, maxSummaryBytes: 4096 };
  assert.equal(studyConfigDigest(spec), studyConfigDigest({ ...spec, kingdomCards: [...spec.kingdomCards].reverse() }));
  let runner = await StudyRunner.open(directory, spec);
  const row = runner.snapshot().manifest.schedule[0];
  assert.equal((await runner.step({ maxSteps: 1 })).status, "running");
  await runner.close();
  const runtime = await ModelRuntime.open(path.join(directory, "games", row.id), { transports: [new MockTransport("engine"), new MockTransport("money", undefined, row.opponent)] });
  try {
    assert.deepEqual(runtime.snapshot().game.kingdom, [...spec.kingdomCards].sort());
    for (const session of runtime.checkpoints()) for (const key of ["maxInputTokens", "compactAtTokens", "maxOutputTokens", "maxMemoryBytes", "maxSummaryBytes"])
      assert.equal(session[key], spec[key]);
    const frame = runtime.checkpoints()[0].frame;
    assert.equal(frame.memory.maxMemoryBytes, 8192);
    assert.equal(frame.memory.remainingMemoryBytes, 8190);
    assert.doesNotMatch(JSON.stringify(frame), /"(?:seed|rng|ledger|initial|opponent)"\s*:/);
  } finally { await runtime.close(); }
  await assert.rejects(StudyRunner.open(directory, { ...spec, kingdomCards: KINGDOMS[2].cards }), /study_config_mismatch/);
  runner = await StudyRunner.open(directory, { ...spec, kingdomCards: [...spec.kingdomCards].reverse(), resumeOnly: true });
  try { assert.equal(runner.report().provenance.specification.maxMemoryBytes, 8192); }
  finally { await runner.close(); }
});

test("Invalid custom card sets and memory limits are rejected before scheduling", () => {
  for (const bad of [{ kingdomId: "custom" }, { kingdomCards: KINGDOMS[0].cards },
    { kingdomId: "custom", kingdomCards: KINGDOMS[0].cards.slice(1) },
    { kingdomId: "custom", kingdomCards: Array(10).fill("Village") },
    { kingdomId: "custom", kingdomCards: [...KINGDOMS[0].cards.slice(1), "Copper"] },
    { kingdomId: "custom", kingdomCards: [...KINGDOMS[0].cards.slice(1), "Sentry"] },
    { maxInputTokens: 8000 }, { maxMemoryBytes: 0 }, { maxMemoryBytes: 98305 },
    { maxInputTokens: null }, { maxSummaryBytes: 16385 }, { compactAtTokens: "8000" }])
    assert.throws(() => studyConfig(bad), /invalid_study_config/);
});

test("Free study specifications reject unauthorized fields and produce stable preview counts and digests", () => {
  for (const bad of [null, [], { seed: "secret" }, { paidExecution: true }, { models: ["unknown"] }, { lineages: "2" },
    { maxTurns: 0 }, { reflectionCalls: -1 }, { opponentFamilies: [] }, { opponentFamilies: ["money", "money"] }, { opponentFamilies: ["unknown"] }])
    assert.throws(() => studyConfig(bad), /invalid_study_config/);
  const preview = studyPreview({ models: ["gpt-6.1-sol", "gpt-6-astra"], lineages: 3, learningGames: 4 });
  assert.equal(preview.learningGames, 24); assert.equal(preview.probeGames, 48);
  assert.equal(preview.totalGames, 72); assert.equal(preview.pairedProbes, 24); assert.equal(preview.apiSpendUSD, 0);
  assert.equal(studyConfigDigest({ learningGames: 4, lineages: 3 }), studyConfigDigest({ lineages: 3, learningGames: 4 }));
  const detached = studyConfig(); detached.models.push("changed");
  assert.deepEqual(studyConfig().models, ["gpt-6.1-sol"]);
});

test("Configured opponent family, kingdom and limits are frozen and resume from provenance", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "dominion-study-spec-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const spec = { kingdomId: "first-game", opponentFamilies: ["money"], maxTurns: 20, maxDecisions: 90 };
  let runner = await StudyRunner.open(directory, spec);
  const before = runner.snapshot(), report = runner.report();
  assert.equal(before.config.maxTurns, 20); assert.equal(before.config.maxDecisions, 90);
  assert.ok(before.manifest.schedule.every((r) => r.kingdomId === "first-game" && r.opponent.family === "money"));
  assert.equal(report.provenance.configDigest, studyConfigDigest(spec));
  for (const row of before.manifest.schedule) {
    assert.ok(!JSON.stringify(report).includes(row.seed));
    assert.ok(!JSON.stringify(report).includes(row.opponent.id));
  }
  await runner.close();
  runner = await StudyRunner.open(directory, { resumeOnly: true });
  try { assert.deepEqual(runner.snapshot(), before); } finally { await runner.close(); }
});

test("Study schedules contain 85 games/model with isolated paired probes and no public seeds/profiles", () => {
  const m = createStudySchedule();
  assert.equal(m.schedule.length, 170);
  assert.equal(m.schedule.filter((s) => s.stage === "learning").length, 50);
  const pairs = new Map();
  for (const row of m.schedule.filter((s) => s.stage === "probe")) {
    if (!pairs.has(row.pairId)) pairs.set(row.pairId, []);
    pairs.get(row.pairId).push(row);
  }
  for (const rows of pairs.values()) {
    assert.equal(rows.length, 3); assert.equal(new Set(rows.map((r) => r.seed)).size, 1);
    assert.equal(new Set(rows.map((r) => r.preparation)).size, 3);
  }
  assert.equal(new Set([...pairs.values()].map((rows) => rows[0].seed)).size, pairs.size);
  const exposed = JSON.stringify(publicSchedule(m));
  for (const row of m.schedule) assert.ok(!exposed.includes(row.seed) && !exposed.includes(row.opponent.id));
});
test("Analysis retains missing outcomes, keeps lineages separate and rejects duplicate attempts", () => {
  const m = createStudySchedule({ models: ["gpt-6.1-sol"], lineages: 2, learningGames: 1 });
  const attempts = m.schedule.filter((r) => r.stage === "probe").map((row) => ({ id: row.id, result: { status: "completed", winners: [row.preparation === "live_experienced" ? row.learnerSeat : 1 - row.learnerSeat] } }));
  const complete = analyzeStudy(m, attempts);
  assert.equal(complete.primary[0].completePairMean, 1);
  assert.deepEqual(complete.primary[0].allScheduledBounds, [1, 1]);
  const missing = analyzeStudy(m, []);
  assert.equal(missing.primary[0].completePairMean, null);
  assert.deepEqual(missing.primary[0].allScheduledBounds, [-1, 1]);
  assert.equal(missing.primary[0].lineageEffects.length, 2);
  assert.throws(() => analyzeStudy(m, [attempts[0], attempts[0]]), /unknown_or_duplicate_attempt/);
});
test("Probe sessions cannot merge writes or retained context into their parent checkpoint", () => {
  const parent = newSession(); parent.files["plan.txt"] = "remember opponent";
  parent.items.push({ role: "assistant", content: "retained strategy" });
  const before = structuredClone(parent), probe = forkSession(parent);
  probe.files["plan.txt"] = "probe result"; probe.items[0].content = "leaked outcome";
  assert.deepEqual(parent, before);
  const fresh = forkSession(parent, { fresh: true });
  assert.deepEqual(fresh.files, {}); assert.deepEqual(fresh.items, []);
});

test("Study validation rejects duplicate models, unknown kingdoms and malformed winner lists", () => {
  for (const options of [{ models: [] }, { models: ["gpt-6.1-sol", "gpt-6.1-sol"] }, { kingdomId: "unknown" }, { preparations: ["fresh", "fresh"] }])
    assert.throws(() => createStudySchedule(options), /invalid_study_config/);
  assert.equal(matchPoints({ status: "completed", winners: [0, 0] }, 0), null);
  assert.equal(matchPoints({ status: "completed", winners: [0, 1] }, 3), null);
  const m = createStudySchedule({ models: ["gpt-6.1-sol"], lineages: 1, learningGames: 1 });
  m.schedule.push(m.schedule[0]); assert.throws(() => analyzeStudy(m, []), /duplicate_scheduled_id/);
});

test("Study analysis does not overwrite repeated scenario pairs and declares the absent public baseline", () => {
  const m = createStudySchedule({ models: ["gpt-6.1-sol"], lineages: 1, learningGames: 1, preparations: ["fresh", "live_experienced"] });
  const pair = m.schedule.filter((r) => r.stage === "probe" && r.condition === "familiar_profile" && r.learnerSeat === 0);
  m.schedule.push(...pair.map((r) => ({ ...r, id: r.id + "_repeat", pairId: r.pairId + "_repeat" })));
  const a = analyzeStudy(m, []);
  assert.equal(a.primary[0].scheduledPairs, 3);
  assert.equal(a.contrast, "live_experienced_minus_fresh");
});

test("Analysis rejects mismatched paired conditions instead of reporting a paired effect", () => {
  const original = createStudySchedule({ models: ["gpt-6.1-sol"], lineages: 1, learningGames: 1, preparations: ["fresh", "live_experienced"] });
  for (const change of [
    (row) => { row.seed = "different-private-chance"; },
    (row) => { row.opponent = { ...row.opponent, duchyAt: 99 }; },
    (row) => { row.kingdomId = "first-game"; },
    (row) => { row.first = 1; },
  ]) {
    const manifest = structuredClone(original);
    change(manifest.schedule.find((r) => r.stage === "probe"));
    assert.throws(() => analyzeStudy(manifest, []), /invalid_pair_block/);
  }
  const missingArm = structuredClone(original);
  missingArm.schedule.splice(missingArm.schedule.findIndex((r) => r.stage === "probe"), 1);
  assert.throws(() => analyzeStudy(missingArm, []), /incomplete_pair_block/);
});

test("Transfer estimates remain separate from familiar-opponent effects and retain missing outcomes", () => {
  const m = createStudySchedule({ models: ["gpt-6.1-sol"], lineages: 1, learningGames: 1, preparations: ["fresh", "live_experienced"] });
  const attempts = m.schedule.filter((r) => r.stage === "probe").map((r) => ({ id: r.id, result: { status: "completed",
    winners: [(r.preparation === "live_experienced") === (r.condition === "familiar_profile") ? r.learnerSeat : 1 - r.learnerSeat] } }));
  const report = analyzeStudy(m, attempts);
  assert.equal(report.primary[0].completePairMean, 1);
  assert.equal(report.transfer[0].completePairMean, -1);
  assert.deepEqual(report.transfer[0].allScheduledBounds, [-1, -1]);
  assert.deepEqual(analyzeStudy(m, []).transfer[0].allScheduledBounds, [-1, 1]);
});

test("Free study resumes the original schedule and in-progress game, retaining failed learning attempts", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "dominion-study-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let runner = await StudyRunner.open(dir, { learningGames: 1, maxDecisions: 1 });
  const manifest = runner.snapshot().manifest;
  await runner.step({ maxSteps: 1 });
  assert.equal(runner.snapshot().attempts.length, 0);
  await runner.close();
  runner = await StudyRunner.open(dir);
  try {
    assert.deepEqual(runner.snapshot().manifest, manifest);
    while (runner.report().status !== "finished") await runner.step();
    const report = runner.report();
    assert.equal(report.attempts.length, 9);
    assert.equal(report.analysis.failures.truncated, 5);
    assert.equal(report.analysis.failures.blocked_by_learning_failure, 4);
    assert.equal(report.analysis.primary[0].completePairMean, null);
    assert.deepEqual(report.analysis.primary[0].allScheduledBounds, [-1, 1]);
    assert.deepEqual(runner.snapshot().parents, {});
    for (const attempt of report.attempts.filter((a) => a.calls !== undefined))
      assert.equal(attempt.callsBySeat.reduce((a, b) => a + b, 0), attempt.calls);
    const serialized = JSON.stringify(report);
    for (const row of manifest.schedule) assert.ok(!serialized.includes(row.seed) && !serialized.includes(row.opponent.id));
  } finally { await runner.close(); }
});
