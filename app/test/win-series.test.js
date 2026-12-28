import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StudyRunner } from "../src/study-runner.js";
import { studyPreview } from "../src/study-config.js";
import { analyzeStudy } from "../src/study.js";
import { WIN_SERIES_GOAL, forkSession, newSession, sessionTool } from "../src/agent-session.js";
import { buildRequest, OpenRouterTransport } from "../src/openai-provider.js";
import { MUSE } from "../src/openrouter.js";

test("50-game series delivers the win objective through the Muse API and counts outright wins", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dominion-win-series-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const manifest = JSON.parse(await readFile(new URL("../../experiments/muse-50.example.json", import.meta.url)));
  const preview = studyPreview(manifest.study);
  assert.equal(preview.totalGames, 50);
  assert.equal(preview.probeGames, 0);
  assert.throws(() => studyPreview({ ...manifest.study, learningGames: 5 }), /invalid_win_series/);
  Object.assign(manifest.runtime, { paidExecution: true, accessVerified: true, environmentReviewed: true, limitMicros: 1000000 });
  let prompt;
  const runner = await StudyRunner.openLive(dir, { manifest, apiKey: "offline-test", fetchImpl: async (_url, request) => {
    prompt = JSON.parse(request.body).messages[0].content;
    return Response.json({}, { status: 503 });
  } });
  try {
    await runner.step();
    assert.ok(prompt.startsWith(WIN_SERIES_GOAL));
    const { manifest: schedule } = runner.snapshot();
    assert.equal(schedule.schedule.length, 50);
    assert.ok(schedule.schedule.every(row => row.stage === "learning"));
    assert.equal(schedule.schedule.filter(row => row.first === row.learnerSeat).length, 25);
    const attempts = schedule.schedule.slice(0, 3).map(({ id, learnerSeat }, index) => ({
      id, result: { status: "completed", winners: [[learnerSeat], [0, 1], [1 - learnerSeat]][index] }
    }));
    assert.equal(analyzeStudy(schedule, attempts).wins, 1);
    assert.equal(runner.report().analysis.wins, 0);
  } finally { await runner.close(); }
});

test("win objective survives context compaction and seat changes without affecting other studies", () => {
  const session = newSession(MUSE), wire = s => new OpenRouterTransport().wire(buildRequest(s)).messages[0].content;
  assert.ok(!wire(session).includes(WIN_SERIES_GOAL));
  session.winSeries = true;
  sessionTool(session, "context_compact", { summary: "My opening notes." });
  assert.ok(wire(forkSession(session)).startsWith(WIN_SERIES_GOAL));
});
