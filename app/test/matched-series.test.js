import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StudyRunner } from "../src/study-runner.js";
import { MUSE } from "../src/openrouter.js";
import { MockTransport } from "../src/mock-provider.js";
import { WIN_SERIES_GOAL } from "../src/agent-session.js";
import { analyzeStudy } from "../src/study.js";
import { publishSnapshot } from "../scripts/matched-analysis.js";
import { playSummary } from "../scripts/muse-matched.js";

test("two matched Muse pairs isolate histories, preserve scores after rejected reflection and carry only the learner checkpoint", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dominion-matched-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const manifest = JSON.parse(await readFile(new URL("../../experiments/muse-matched-50.example.json", import.meta.url)));
  Object.assign(manifest.runtime, { paidExecution: true, accessVerified: true, environmentReviewed: true, limitMicros: 2000000 });
  const bot = new MockTransport("engine");
  let index, firstRequest = true, askedForNote = false;
  const openings = [];
  const fetchImpl = async (_url, req) => {
    const wire = JSON.parse(req.body);
    const usage = { prompt_tokens: 50, completion_tokens: 10, cost: 0.00001 };
    const reply = (message, finish_reason) => Response.json({ model: wire.model, provider: "Meta", usage, choices: [{ message: { role: "assistant", ...message }, finish_reason }] });
    if (wire.response_format?.json_schema.name === "context_summary") return reply({ content: JSON.stringify({ summary: "My game summary." }) }, "stop");
    assert.ok(wire.messages[0].content.startsWith(WIN_SERIES_GOAL));
    assert.equal(wire.tools, undefined);
    assert.equal(wire.response_format.json_schema.name, "dominion_menu");
    assert.equal(wire.response_format.json_schema.strict, true);
    assert.doesNotMatch(req.body, /"seed"|"pairId"|learnerSeat/);
    const { transcript: input, menu } = JSON.parse(wire.messages[1].content);
    if (firstRequest) {
      firstRequest = false;
      openings.push(input.filter(m => m.role === "user").map(m => m.content));
    }
    const frame = JSON.parse(input.findLast(m => m.role === "user" && m.content.startsWith('{"observation":')).content);
    let pick;
    if (menu.includes("session_done")) {
      if (!askedForNote) {
        askedForNote = true;
        pick = { choice: "memory_write", args: { name: "proof.txt", text: "game " + index } };
      } else return reply({ content: index % 2 === 0 ? "My review is complete." : "{}" }, "stop");
    } else if (menu.includes("Play all treasures")) pick = { choice: "Play all treasures" };
    else {
      const result = await bot.send({ model: wire.model, input, tools: [] }, req.headers["X-Client-Request-Id"]);
      const { selection } = JSON.parse(result.output[0].arguments);
      const next = selection.find(id => !frame.selected?.includes(id));
      pick = { choice: next ? menu.find(entry => entry.startsWith(next + " ")) : "Submit selected cards" };
    }
    assert.ok(menu.includes(pick.choice));
    return reply({ content: JSON.stringify({ pick, annotation: "" }) }, "stop");
  };
  const options = { manifest, apiKey: "offline-fixture", fetchImpl };
  let runner = await StudyRunner.openLive(dir, options);
  try {
    const schedule = runner.snapshot().manifest;
    assert.equal(schedule.schedule.length, 100);
    for (let i = 0; i < 100; i += 2) {
      const [a, b] = schedule.schedule.slice(i, i + 2);
      assert.equal(a.pairId, b.pairId); assert.equal(a.seed, b.seed);
      assert.equal(a.learnerSeat, i / 2 % 2); assert.equal(b.learnerSeat, a.learnerSeat);
      assert.deepEqual(a.opponent, b.opponent); assert.notEqual(a.preparation, b.preparation);
    }
    for (index = 0; index < 4; index++) {
      firstRequest = true; askedForNote = false;
      const row = schedule.schedule[index], key = row.model + ":0";
      const parent = runner.snapshot().parents[key];
      assert.equal((await runner.step()).status, "recorded");
      const report = runner.report(), attempt = report.attempts[index];
      assert.equal(attempt.result.status, "completed"); assert.equal(attempt.reflectionRejections, 1);
      assert.ok(attempt.checks.exactReplay && attempt.checks.independentScore && attempt.checks.conservation);
      assert.equal(report.reservedUSD, 0);
      if (row.preparation === "fresh") assert.deepEqual(runner.snapshot().parents[key], parent);
      else assert.equal(runner.snapshot().parents[key].files["proof.txt"], "game " + index);
      const firstFrame = JSON.parse(openings[index].at(-1));
      if (row.preparation === "fresh" || !parent) {
        assert.equal(openings[index].length, 1); assert.equal(firstFrame.memory.usedMemoryBytes, 2);
      } else assert.ok(firstFrame.memory.usedMemoryBytes > 2);
      const review = JSON.parse(await readFile(path.join(dir, "games", row.id, "review.json")));
      assert.equal(playSummary(row, review).opening[0].length > 0, true);
      if (index === 1) { await runner.close(); runner = await StudyRunner.openLive(dir, { ...options, resumeOnly: true }); }
    }
    const savedReport = runner.report();
    const reportPath = path.join(dir,"report.json");
    await writeFile(reportPath, JSON.stringify(savedReport));
    const audited = await publishSnapshot(dir);
    assert.equal(audited.primary.completed, 2);
    assert.ok(audited.atomicActions > 0 && audited.learnerMenuPicks > 0);
    const winsByPair = new Map();
    for (const [i, attempt] of savedReport.attempts.entries()) {
      const row = schedule.schedule[i], wins = winsByPair.get(row.pairId) ?? {};
      wins[row.preparation] = attempt.result.winners.length === 1 && attempt.result.winners[0] === row.learnerSeat;
      winsByPair.set(row.pairId, wins);
    }
    const pairs = [...winsByPair.values()];
    assert.equal(audited.primary.memoryOnly, pairs.filter(p => p.live_experienced && !p.fresh).length);
    assert.equal(audited.primary.freshOnly, pairs.filter(p => p.fresh && !p.live_experienced).length);
    const traces = await readFile(path.join(dir,"analysis","decisions.jsonl"),"utf8");
    assert.doesNotMatch(traces, /"seed"|"rng"|"encrypted_content"/);
    assert.ok(traces.trim().split("\n").every(line => Array.isArray(JSON.parse(line).menu)));
    const reviewPath = path.join(dir,"games",savedReport.attempts[0].id,"review.json");
    const tampered = JSON.parse(await readFile(reviewPath));
    tampered.trace[0].choices=["changed after publication"];
    await writeFile(reviewPath,JSON.stringify(tampered));
    await assert.rejects(publishSnapshot(dir),/saved review differs/);
    const analysis = runner.report().analysis;
    assert.equal(analysis.primary[0].completedPairs, 2);
    const draws = schedule.schedule.slice(0, 2).map(row => ({ id: row.id, result: { status: "completed",
      winners: row.preparation === "fresh" ? [0, 1] : [row.learnerSeat] } }));
    assert.equal(analyzeStudy(schedule, draws).comparisons[0].difference, 1);
  } finally { await runner.close(); }
});

test("all 50 matched pairs advance past player forfeits while preserving both the continuing history and fresh starts", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dominion-50-forfeits-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const manifest = JSON.parse(await readFile(new URL("../../experiments/muse-matched-50.example.json", import.meta.url)));
  Object.assign(manifest.runtime, { paidExecution: true, accessVerified: true, environmentReviewed: true, limitMicros: 1000000 });
  let firstFrame, calls = 0;
  const fetchImpl = async (_url, req) => {
    const wire = JSON.parse(req.body);
    const compact = wire.response_format.json_schema.name === "context_summary";
    if (!compact) {
      const {transcript} = JSON.parse(wire.messages[1].content);
      firstFrame ??= transcript;
      calls++;
    }
    const content = compact ? JSON.stringify({summary:"My earlier game notes."}) : JSON.stringify({ pick: {choice:"invented move"}, annotation:"" });
    return Response.json({ model:MUSE, provider:"Meta", usage:{prompt_tokens:5,completion_tokens:2,cost:0.00001},
      choices:[{finish_reason:"stop",message:{role:"assistant",content}}] });
  };
  const options={manifest,apiKey:"offline-fixture",fetchImpl};
  let runner = await StudyRunner.openLive(dir,options);
  try {
    const schedule = runner.report().schedule.schedule;
    for (const [i,row] of schedule.entries()) {
      firstFrame = undefined;
      assert.equal((await runner.step()).status,"recorded");
      const snap = runner.snapshot(), attempt = snap.attempts[i];
      assert.equal(attempt.runtimeStatus,"protocol_forfeit");
      assert.deepEqual(attempt.result.winners,[]);
      if (row.preparation === "fresh") assert.equal(firstFrame.length,1);
      else {
        assert.ok(snap.parents[row.model+":0"]);
        if(i>=2) assert.ok(firstFrame.length>1);
      }
      if(i===3) { await runner.close(); runner=await StudyRunner.openLive(dir,{...options,resumeOnly:true}); }
    }
    const report=runner.report();
    assert.equal(calls,200); assert.equal(report.attempts.length,100);
    assert.equal(report.status,"finished"); assert.equal(report.analysis.primary[0].completedPairs,0);
    assert.equal(report.reservedUSD,0); assert.equal(report.actualAPISpendUSD,0);
  } finally {await runner.close();}
});
