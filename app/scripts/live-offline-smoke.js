// Exercise the live adapter and billing path against an injected HTTP fixture.
// This command cannot reach OpenAI: its fetch implementation is entirely local.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { StudyRunner } from "../src/study-runner.js";
import { MockTransport } from "../src/mock-provider.js";

if (process.argv.length !== 2) throw new Error("This offline acceptance command takes no arguments.");
const manifest = JSON.parse(await readFile(new URL("../../experiments/sol-study.example.json", import.meta.url), "utf8"));
Object.assign(manifest.study, { maxInputTokens: 16000, compactAtTokens: 8000 });
Object.assign(manifest.runtime, { paidExecution: true, accessVerified: true, environmentReviewed: true, limitMicros: 1000000000 });
const directory = path.resolve(`private/offline-live/${randomUUID()}`), fake = new MockTransport("engine");
const readGames = new Set(), openingNotes = new Map();
let requests = 0, wireInputTokens = 0, wireOutputTokens = 0;
const fetchImpl = async (url, request) => {
  const body = JSON.parse(request.body);
  assert.doesNotMatch(request.body, /MADE_UP_KEY|"(?:seed|rng|ledger|initial|prices|apiKey)"\s*:/);
  if (url.endsWith("/input_tokens")) return Response.json({ input_tokens: await fake.count(body) });
  assert.equal(url, "https://api.openai.com/v1/responses"); requests++;
  const frame = body.input.map((item) => { try { return JSON.parse(item.content); } catch { return null; } }).filter((f) => f?.observation).at(-1);
  const id = request.headers['X-Client-Request-Id'];
  let response;
  if (!readGames.has(frame.observation.gameId) && body.tools.some((t) => t.name === "memory_read")) {
    readGames.add(frame.observation.gameId);
    response = { model: body.model, status: "completed", output: [{ type: "function_call", call_id: id,
      name: "memory_read", arguments: JSON.stringify({ name: "last-game.txt", offset: 0 }) }],
      usage: { input_tokens: await fake.count(body), output_tokens: 64 } };
  } else {
    if (!openingNotes.has(frame.observation.gameId)) {
      const output = body.input.findLast((i) => i.type === "function_call_output");
      if (output) {
        const value = JSON.parse(output.output);
        if (typeof value.found === "boolean") openingNotes.set(frame.observation.gameId, value.found);
      }
    }
    response = await fake.send(body, id);
  }
  wireInputTokens += response.usage.input_tokens; wireOutputTokens += response.usage.output_tokens;
  return Response.json(response);
};
const open = (resumeOnly = false) => StudyRunner.openLive(directory, { manifest, apiKey: "MADE_UP_KEY", fetchImpl, resumeOnly });
let runner = await open();
let report, schedule;
try {
  schedule = runner.report().schedule;
  assert.equal((await runner.step({ maxSteps: 3 })).status, "running");
} finally { await runner.close(); }
runner = await open(true);
try {
  assert.deepEqual(runner.report().schedule, schedule);
  while (runner.report().status !== "finished") {
    const outcome = await runner.step(); report = runner.report();
    assert.notEqual(outcome.status, "paused", outcome.reason);
    console.log(`${report.attempts.length}/13 fixture games recorded; actual API spend $0`);
  }
  assert.equal(report.attempts.length, 13);
  assert.ok(report.attempts.every((a) => a.runtimeStatus === "finished" && Object.values(a.checks).every(Boolean)));
  assert.equal(report.analysis.missing, 0);
  assert.ok(report.attempts.filter(a => a.parentUnchanged !== null).every(a => a.parentUnchanged));
  const costs = report.attempts.reduce((n, a) => n + a.costUpperMicros, 0);
  assert.equal(costs, runner.snapshot().budget.spentUpperMicros);
  assert.equal(costs, wireInputTokens * 5 + wireOutputTokens * 10);
  assert.ok(costs <= manifest.runtime.limitMicros);
  let inputs = 0, outputs = 0;
  for(const [i, row] of schedule.schedule.entries()) {
    const a=report.attempts[i], usage=a.usageBySeat[row.learnerSeat];
    inputs += usage.inputTokens; outputs += usage.outputTokens;
    const review=JSON.parse(await readFile(path.join(directory,'games',row.id,'review.json'),'utf8'));
    assert.equal(openingNotes.get(review.id), row.preparation === 'live_experienced' && i !== 0);
    assert.equal(a.memoryReadsBySeat[row.learnerSeat], 1);
    assert.ok(review.trace.some(t => t.memoryRead.includes('last-game.txt')) || row.preparation === 'fresh' || i === 0);
    assert.doesNotMatch(JSON.stringify(review), /MADE_UP_KEY|encrypted_content|"rng"|"seed"/);
  }
  assert.equal(inputs, wireInputTokens); assert.equal(outputs, wireOutputTokens);
  await writeFile(path.join(directory,'acceptance.json'), JSON.stringify({
    mode:'offline_http_fixture', actualAPISpendUSD:0, games:13, completed:13, requests,
    sourceDigest: report.provenance.sourceDigest, configDigest:report.provenance.configDigest,
    fixtureInputUnits:wireInputTokens, fixtureOutputUnits:wireOutputTokens, simulatedCostUpperMicros:costs,
    singleAllowanceAcrossAllGames:true, restoredMidgame:true, priorNotesAvailableOnlyToExperienced:true,
    probeParentsUnchanged:true, replayAndScoreChecks:true,
    caveat:'Injected HTTP fixture, not real Sol inference. Synthetic token counters and simulated charges are not an API cost estimate or learning result.'
  },null,2),{mode:0o600});
  console.log(`Offline evidence: ${directory}/acceptance.json`);
} finally { await runner.close(); }
