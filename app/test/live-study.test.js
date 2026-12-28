import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { StudyRunner } from "../src/study-runner.js";
import { liveStudyConfig, liveStudyPreview } from "../src/live-study-config.js";
import { ModelRuntime } from "../src/model-runtime.js";
import { MockTransport } from "../src/mock-provider.js";
import { OpenAITransport } from "../src/openai-provider.js";
import { exportStudyReplays } from "../scripts/study-export.js";

const key = "TEST_ONLY_KEY_NEVER_LIVE";
const manifest = (study = {}, limitMicros = 50000) => ({ version: "live-study-1",
  study: { models: ["gpt-6.1-sol"], learningGames: 1, maxDecisions: 1, maxOutputTokens: 1, ...study },
  runtime: { paidExecution: true, accessVerified: true, environmentReviewed: true, limitMicros,
    prices: { "gpt-6.1-sol": { inputCeiling: 5, output: 10 } } } });
async function directory(t) {
  const root = await mkdtemp(path.join(tmpdir(), "dominion-live-study-"));
  t.after(() => rm(root, { recursive: true, force: true })); return root;
}
function fakeAPI({ fail = false } = {}) {
  const calls = [], fetchImpl = async (url, request) => {
    assert.equal(request.headers.Authorization, `Bearer ${key}`);
    const body = JSON.parse(request.body);
    assert.doesNotMatch(request.body, /TEST_ONLY_KEY_NEVER_LIVE|"(?:rng|seed|ledger|initial|prices|opponent)"\s*:/);
    if (url.endsWith("/input_tokens")) return Response.json({ input_tokens: 1 });
    assert.equal(url, "https://api.openai.com/v1/responses"); calls.push(body);
    if (fail) throw new Error("uncertain_fixture_charge");
    const view = body.input.map((i) => { try { return JSON.parse(i.content).observation; } catch { return null; } }).filter(Boolean).at(-1);
    return Response.json({ model: body.model, status: "completed", service_tier: "default",
      output: [{ type: "function_call", call_id: request.headers["X-Client-Request-Id"], name: "game_act",
        arguments: JSON.stringify({ decisionId: view.decision.id, selection: [view.decision.options[0].id] }) }],
      usage: { input_tokens: 1, output_tokens: 1 } });
  };
  return { calls, fetchImpl };
}

test("Study memory metrics distinguish empty lookups from responses that return text", async t => {
  const root = await directory(t); let calls = 0;
  const script = [
    ['memory_write', { name: 'own.txt', text: 'retrieval fixture' }],
    ['memory_read', { name: 'missing.txt', offset: 0 }],
    ['memory_search', { query: 'absent' }],
    ['memory_read', { name: 'own.txt', offset: 0 }],
    ['memory_search', { query: 'retrieval' }],
    ['memory_read', { name: 'own.txt', offset: 1000 }],
  ];
  const fallback = fakeAPI();
  const runner = await StudyRunner.openLive(root, { manifest: manifest(), apiKey: key,
    fetchImpl: async (url, request) => {
      if (url.endsWith('/input_tokens')) return Response.json({ input_tokens: 1 });
      if (calls >= script.length) return fallback.fetchImpl(url, request);
      const body = JSON.parse(request.body), [name, args] = script[calls++];
      return Response.json({ model: body.model, status: 'completed', output: [{ type: 'function_call',
        call_id: request.headers['X-Client-Request-Id'], name, arguments: JSON.stringify(args) }],
      usage: { input_tokens: 1, output_tokens: 1 } });
    } });
  try {
    assert.equal((await runner.step()).status, 'recorded');
    const attempt = runner.report().attempts[0];
    assert.deepEqual(attempt.memoryReadsBySeat, [5, 0]);
    assert.deepEqual(attempt.memoryRetrievalsBySeat, [2, 0]);
    const review = JSON.parse(await readFile(path.join(root,"games",attempt.id,"review.json"),"utf8"));
    assert.equal(review.trace[0].memoryReads.length,2);
    assert(review.trace[0].memoryReads.every(r => r.offset === 0));
    assert.equal(attempt.result.status, 'truncated');
  } finally { await runner.close(); }
});

test("Live manifest validation fails closed and disabled previews do not authorize inference", () => {
  const valid = manifest();
  assert.equal(liveStudyPreview({ ...valid, runtime: { ...valid.runtime, paidExecution: false } }).executionEnabled, false);
  for (const change of [m => { m.runtime.paidExecution = false; }, m => { m.runtime.accessVerified = false; },
    m => { m.runtime.environmentReviewed = false; }, m => { m.runtime.limitMicros = 0; },
    m => { m.runtime.prices['gpt-6.1-sol'].inputCeiling = 2; }, m => { m.runtime.prices['gpt-6.1-sol'].output = 1; },
    m => { m.apiKey = key; }, m => { m.runtime.endpoint = 'https://example.invalid'; },
    m => { m.study.seed = 'not allowed'; }, m => { m.study.models = ['gpt-6-astra']; }]) {
    const m = structuredClone(valid); change(m);
    assert.throws(() => liveStudyConfig(m, { requireEnabled: true }));
  }
  const reversed = { ...valid, runtime: Object.fromEntries(Object.entries(valid.runtime).reverse()) };
  assert.deepEqual(liveStudyConfig(valid), liveStudyConfig(reversed));
});

test("Credentials and explicit live authorization are required before creating any study files", async (t) => {
  const root = await directory(t), target = path.join(root, 'uncreated'), fake = fakeAPI();
  await assert.rejects(StudyRunner.openLive(target, { manifest: manifest(), fetchImpl: fake.fetchImpl }), /api_key_required/);
  const disabled = manifest(); disabled.runtime.paidExecution = false;
  await assert.rejects(StudyRunner.openLive(target, { manifest: disabled, apiKey: key, fetchImpl: fake.fetchImpl }), /paid_execution_disabled/);
  await assert.rejects(StudyRunner.openLive(target, { manifest: manifest(), apiKey: key, fetchImpl:null }), /invalid_fetch_implementation/);
  assert.deepEqual(await readdir(root), []); assert.equal(fake.calls.length, 0);
});

test("Injected HTTP studies remain identifiable as simulations in reports and exports", async t => {
  const root = await directory(t), fake = fakeAPI();
  const runner = await StudyRunner.openLive(root, {manifest:manifest(),apiKey:key,fetchImpl:fake.fetchImpl});
  try {
    await runner.step();
    const report = runner.report();
    assert.equal(report.inferenceSource,"injected_http_fixture");
    assert.equal(report.actualAPISpendUSD,0);
    const archive = await exportStudyReplays(root,report,path.join(root,"ui"));
    assert.equal(archive.mode,"mock_api");
    assert.equal(archive.inferenceSource,"injected_http_fixture");
    assert.equal(archive.costUSD,0);
    assert(archive.games[0].trace.every(t => t.annotationType === "mock_provider"));
  } finally {await runner.close();}
});

test("An injected study cannot resume through the remote transport", async t => {
  const root = await directory(t), fake = fakeAPI(), m = manifest();
  const runner = await StudyRunner.openLive(root,{manifest:m,apiKey:key,fetchImpl:fake.fetchImpl});
  await runner.close();
  const before = await readFile(path.join(root,"events.jsonl"),"utf8");
  await assert.rejects(StudyRunner.openLive(root,{manifest:m,apiKey:key,resumeOnly:true}),/study_authorization_mismatch/);
  assert.equal(await readFile(path.join(root,"events.jsonl"),"utf8"),before);
  assert.equal(fake.calls.length,0);
});

test("A single allowance covers all live learning and probe games, survives resume, and refuses budget changes", async (t) => {
  const root = await directory(t), fake = fakeAPI(), m = manifest({}, 35);
  let runner = await StudyRunner.openLive(root, { manifest: m, apiKey: key, fetchImpl: fake.fetchImpl });
  assert.equal((await runner.step()).status, 'recorded');
  assert.equal(runner.snapshot().budget.spentUpperMicros, 15);
  await assert.rejects(StudyRunner.openLive(root, { manifest: m, apiKey: key, fetchImpl: fake.fetchImpl }), /journal_locked/);
  await runner.close();
  const unchanged = await readFile(path.join(root, 'events.jsonl'), 'utf8');
  await assert.rejects(StudyRunner.open(root), /study_mode_mismatch/);
  await assert.rejects(StudyRunner.openLive(root, { manifest: manifest({}, 100), apiKey: key, fetchImpl: fake.fetchImpl }), /study_authorization_mismatch/);
  assert.equal(await readFile(path.join(root, 'events.jsonl'), 'utf8'), unchanged);
  runner = await StudyRunner.openLive(root, { manifest: m, apiKey: key, fetchImpl: fake.fetchImpl, resumeOnly: true });
  try {
    let outcome;
    for(let i=0;i<12;i++){ outcome=await runner.step(); if(outcome.status==='paused')break; }
    assert.equal(outcome.status, 'paused'); assert.equal(outcome.reason, 'budget_exhausted');
    const data = runner.snapshot();
    assert.equal(fake.calls.length, 2, 'only two 15-microdollar generations fit the 35-microdollar allowance');
    assert.equal(data.budget.spentUpperMicros, 30);
    assert.equal(data.active.limitMicros, 5);
    assert.equal(data.budget.reservations[data.active.id], 5);
    assert.equal(runner.report().costUpperUSD, 30 / 1e6);
    assert.equal(runner.report().apiSpendUSD, undefined);
    assert.ok(runner.report().analysis.missing > 0);
    const count = fake.calls.length; await runner.step(); assert.equal(fake.calls.length, count);
  } finally { await runner.close(); }
  assert.ok(!(await readFile(path.join(root, 'events.jsonl'), 'utf8')).includes(key));
});

test("An uncertain provider response retains the game allowance and never advances or retries on resume", async (t) => {
  const root = await directory(t), fake = fakeAPI({ fail: true }), m = manifest();
  let runner = await StudyRunner.openLive(root, { manifest: m, apiKey: key, fetchImpl: fake.fetchImpl });
  assert.equal((await runner.step()).status, 'paused');
  const before = runner.snapshot();
  assert.equal(before.active.error, 'uncertain_provider_charge');
  assert.equal(before.active.reservedMicros, 15);
  assert.equal(before.budget.reservations[before.active.id], 50000);
  assert.equal(before.attempts.length, 0); await runner.close();
  runner = await StudyRunner.openLive(root, { manifest: m, apiKey: key, fetchImpl: fake.fetchImpl, resumeOnly: true });
  try {
    assert.equal((await runner.step()).status, 'paused');
    assert.deepEqual(runner.snapshot(), before);
    assert.equal(fake.calls.length, 1);
  } finally { await runner.close(); }
});

test("Crash after game completion but before study settlement neither double-charges nor regenerates actions", async (t) => {
  const root = await directory(t), fake = fakeAPI(), m = manifest();
  let runner = await StudyRunner.openLive(root, { manifest: m, apiKey: key, fetchImpl: fake.fetchImpl });
  await runner.step(); const completed = runner.snapshot(); await runner.close();
  const file = path.join(root, 'events.jsonl'), lines = (await readFile(file, 'utf8')).trimEnd().split('\n');
  assert.equal(JSON.parse(lines.at(-1)).event.type, 'completed');
  await writeFile(file, lines.slice(0,-1).join('\n')+'\n');
  runner = await StudyRunner.openLive(root, { manifest: m, apiKey: key, fetchImpl: fake.fetchImpl });
  try {
    assert.ok(runner.snapshot().active); assert.equal(runner.snapshot().attempts.length, 0);
    await runner.step();
    assert.deepEqual(runner.snapshot(), completed);
    assert.equal(fake.calls.length, 1);
  } finally { await runner.close(); }
});

test("A pre-existing game with a larger budget cannot bypass the study's reserved allowance", async (t) => {
  const root = await directory(t), fake = fakeAPI(), m = manifest({}, 35);
  let runner = await StudyRunner.openLive(root, { manifest: m, apiKey: key, fetchImpl: fake.fetchImpl });
  const data = runner.snapshot(), row = data.manifest.schedule[0]; await runner.close();
  const runtime = await ModelRuntime.open(path.join(root,'games',row.id), {
    kingdom:data.manifest.kingdom, seed:row.seed, first:row.first,
    config:{...data.config,limitMicros:50000},
    transports:[new OpenAITransport({apiKey:key, fetchImpl:fake.fetchImpl}),new MockTransport("money", undefined, row.opponent)],
  });
  await runtime.close();
  runner = await StudyRunner.openLive(root, { manifest: m, apiKey: key, fetchImpl: fake.fetchImpl });
  try {
    await assert.rejects(runner.step(),/study_game_authorization_mismatch/);
    assert.equal(fake.calls.length,0);
    assert.equal(runner.snapshot().active.limitMicros,35);
    assert.equal(runner.snapshot().budget.spentUpperMicros,0);
  } finally { await runner.close(); }
});

test("The local replay archive labels actual seats and exports only sanitized completed-attempt reviews", async (t) => {
  const root = await directory(t), fake = fakeAPI();
  const runner = await StudyRunner.openLive(root, { manifest: manifest(), apiKey: key, fetchImpl: fake.fetchImpl });
  try {
    await runner.step();
    const report = runner.report();
    const archive = await exportStudyReplays(root, report, path.join(root,'ui'));
    assert.equal(archive.games.length,1); assert.equal(archive.mode,'mock_api');
    assert.equal(archive.agents[0].name,'Seat 1');
    assert.equal(archive.games[0].agents[0].name,'gpt-6.1-sol');
    assert.equal(archive.games[0].agents[1].kind,'mock');
    assert.equal(archive.games[0].studyAttempt.stage,'learning');
    assert.equal(archive.costUSD,0);
    assert.equal(archive.simulatedCostUpperUSD,report.costUpperUSD);
    const raw=await readFile(path.join(root,'ui',`${archive.id}.json`),'utf8');
    assert.doesNotMatch(raw,/TEST_ONLY_KEY_NEVER_LIVE|encrypted_content|"rng"|"seed"|"initial"/);
    assert.match(archive.disclaimer,/not model performance/);
  } finally { await runner.close(); }
});
