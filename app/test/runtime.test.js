import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, appendFile, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ModelRuntime, runtimeConfig } from "../src/model-runtime.js";
import { newSession, forkSession, sessionTool } from "../src/agent-session.js";
import { OpenAITransport, buildRequest, replayableOutput } from "../src/openai-provider.js";
import { MockTransport } from "../src/mock-provider.js";
import { PrivateJournal } from "../src/private-journal.js";
import { newBudget, reserve, settle, estimateCost } from "../src/budget-ledger.js";
import { newGame, applyAction, advance, inventory, history } from "../src/engine.js";
import { KINGDOMS } from "../src/cards.js";

test("Deleted memory filenames leave no queryable tombstones outside the quota", () => {
  const s = newSession("gpt-6.1-sol", {maxMemoryBytes:1024});
  for (let i=0;i<100;i++) {
    sessionTool(s,"memory_write",{name:`saved_${i}.txt`,text:""});
    sessionTool(s,"memory_delete",{name:`saved_${i}.txt`});
  }
  assert.equal(sessionTool(s,"memory_status",{}).usedMemoryBytes,2);
  assert.deepEqual(s.fileVersions,{});
  const oldName = structuredClone(s), newName = structuredClone(s);
  assert.equal(sessionTool(oldName,"memory_write",{name:"saved_0.txt",text:""}).version,
    sessionTool(newName,"memory_write",{name:"never_saved.txt",text:""}).version);
  const first = oldName.fileVersions["saved_0.txt"];
  sessionTool(oldName,"memory_delete",{name:"saved_0.txt"});
  assert(sessionTool(oldName,"memory_write",{name:"saved_0.txt",text:"new"}).version > first);
});

async function temp(t) { const dir = await mkdtemp(path.join(tmpdir(), "dominion-runtime-")); t.after(() => rm(dir, { recursive: true, force: true })); return dir; }
function reply(body, name, args, call_id = "call_test") {
  return { model: body.model, status: "completed", output: [{ type: "function_call", name, arguments: JSON.stringify(args), call_id }], usage: { input_tokens: 100, output_tokens: 20 } };
}
const transport = (handler) => ({ kind: "mock", count: async () => 100, send: handler });

test("Wire isolation: hidden hand/order/RNG changes cannot change actual Responses request bytes", async (t) => {
  const root = await temp(t), a = await newGame({ id: "paired", seed: "seed-canary", names: ["Player 1", "Player 2"] });
  const b = structuredClone(a);
  b.players[0].deck.reverse(); b.players[1].deck.reverse();
  const h = b.players[1].hand.findIndex((c) => c === "Copper"), k = b.players[1].deck.findIndex((c) => c === "Estate");
  if (h >= 0 && k >= 0) [b.players[1].hand[h], b.players[1].deck[k]] = [b.players[1].deck[k], b.players[1].hand[h]];
  b.rng[0].key = "hidden-rng-canary"; b.reviewerOnly = "researcher-canary";
  const bodies = [];
  for (const [i, initialState] of [a, b].entries()) {
    const wire = [];
    const api = new OpenAITransport({ enabled: true, apiKey: "made-up-key", authorization: { paidExecution: true, limitMicros: 1000000, accessVerified: true, environmentReviewed: true },
      fetchImpl: async (url, init) => {
        wire.push({ url, body: init.body });
        const body = JSON.parse(init.body);
        if (url.endsWith("input_tokens")) return Response.json({ input_tokens: 100 });
        const frame = JSON.parse(body.input.at(-1).content);
        return Response.json(reply(body, "game_act", { decisionId: frame.observation.decision.id, selection: [frame.observation.decision.options[0].id] }));
      } });
    const runtime = await ModelRuntime.open(path.join(root, String(i)), { initialState, kingdom: KINGDOMS[0], transports: [api, new MockTransport()],
      config: runtimeConfig({ paidExecution: true, accessVerified: true, environmentReviewed: true, limitMicros: 1000000, prices: { "gpt-6.1-sol": { inputCeiling: 5, output: 10 } } }) });
    await runtime.step(); bodies.push(wire); await runtime.close();
  }
  assert.deepEqual(bodies[0], bodies[1]);
  const encoded = JSON.stringify(bodies);
  for (const secret of ["seed-canary", "hidden-rng-canary", "researcher-canary", "made-up-key", '"rng"', '"previous_response_id"', '"conversation"']) assert.ok(!encoded.includes(secret));
});

test("Tools: invented capabilities, path traversal and actor injection change no game state", async (t) => {
  const root = await temp(t);
  for (const [i, [name, args]] of [["game_reset", {}], ["memory_read", { name: "../../private.txt", offset: 0 }], ["game_act", { actor: 1, decisionId: "fake", selection: [] }]].entries()) {
    const api = transport(async (b, id) => reply(b, name, args, id));
    const runtime = await ModelRuntime.open(path.join(root, String(i)), { kingdom: KINGDOMS[0], transports: [api, api] });
    const before = runtime.snapshot().game;
    const result = await runtime.step();
    assert.ok(result.receipt.result.error);
    assert.deepEqual(runtime.snapshot().game, before);
    assert.equal(runtime.snapshot().sessions[0].invalids, 1);
    await runtime.step(); assert.equal(runtime.snapshot().status, "protocol_forfeit");
    await runtime.close();
  }
});

test("Session isolation: only the caller's files enter context; fresh forks erase native items too", async (t) => {
  const root = await temp(t), sessions = [newSession(), newSession()];
  sessionTool(sessions[0], "memory_write", { name: "notes.txt", text: "ALPHA_PRIVATE" });
  sessionTool(sessions[1], "memory_write", { name: "notes.txt", text: "BETA_PRIVATE" });
  const api = transport(async (b) => reply(b, "memory_read", { name: "notes.txt", offset: 0 }));
  const runtime = await ModelRuntime.open(root, { kingdom: KINGDOMS[0], transports: [api, api], sessions });
  await runtime.step();
  const saved = runtime.checkpoints();
  assert.match(JSON.stringify(saved[0].items), /ALPHA_PRIVATE/);
  assert.doesNotMatch(JSON.stringify(saved[0].items), /BETA_PRIVATE/);
  saved[0].items.push({ type: "reasoning", encrypted_content: "OWN_NATIVE_CHAIN" });
  const branch = forkSession(saved[0]); sessionTool(branch, "memory_write", { name: "notes.txt", text: "CHANGED" });
  assert.equal(saved[0].files["notes.txt"], "ALPHA_PRIVATE");
  const fresh = forkSession(saved[0], { fresh: true });
  assert.deepEqual(fresh.files, {}); assert.deepEqual(fresh.items, []); assert.equal(fresh.frame, null);
  await runtime.close();
});

test("All read/memory tools and rejected actions preserve hidden-state wire equivalence", async (t) => {
  const root = await temp(t), initial = await newGame({ id: "tool-pair", names: ["Player 1", "Player 2"] });
  const hidden = structuredClone(initial);
  hidden.players[0].deck.reverse(); hidden.players[1].deck.reverse();
  hidden.rng[1].key = "PRIVATE_RNG_CANARY";
  for (const e of hidden.events) if (e.actor === 1 && e.privateData) e.privateData = { cards: ["PRIVATE_HAND_CANARY"] };
  const commands = [["game_observe", {}], ["game_history", { cursor: 0 }], ["rules_lookup", { name: "Witch" }],
    ["memory_list", {}], ["memory_status", {}], ["memory_write", { name: "note.txt", text: "my note" }], ["memory_read", { name: "note.txt", offset: 0 }],
    ["memory_search", { query: "note" }], ["memory_delete", { name: "note.txt" }],
    ["game_act", { decisionId: "stale", selection: [] }], ["game_play_treasures", { decisionId: "stale" }],
    ["memory_read", { name: "../other.txt", offset: 0 }], ["session_done", {}], ["context_compact", { summary: "Only my notes." }]];
  const transcripts = [];
  for (const [index, initialState] of [initial, hidden].entries()) {
    const wire = [], receipts = []; let call = 0;
    const api = new OpenAITransport({ apiKey: "dummy-test-key", enabled: true,
      authorization: { paidExecution: true, accessVerified: true, environmentReviewed: true, limitMicros: 1000000 },
      fetchImpl: async (url, request) => {
        wire.push(request.body);
        if (url.endsWith("input_tokens")) return Response.json({ input_tokens: 100 });
        const [name, args] = commands[call]; return Response.json(reply(JSON.parse(request.body), name, args, `stable_${call++}`));
      } });
    const sessions = [newSession(), newSession()]; sessions[1].files["secret.txt"] = "OPPONENT_MEMORY_CANARY";
    const runtime = await ModelRuntime.open(path.join(root, String(index)), { initialState, sessions, kingdom: KINGDOMS[0], transports: [api, api],
      config: runtimeConfig({ paidExecution: true, accessVerified: true, environmentReviewed: true, limitMicros: 1000000, maxInvalids: 20, maxCallsPerDecision: 20, prices: { "gpt-6.1-sol": { inputCeiling: 5, output: 10 } } }) });
    try {
      for (const _ of commands) { const step = await runtime.step(); assert.ok(step.receipt); receipts.push(step.receipt.result); }
      assert.deepEqual(runtime.snapshot().game, initialState);
      transcripts.push({ wire, receipts });
    } finally { await runtime.close(); }
  }
  assert.deepEqual(transcripts[0], transcripts[1]);
  assert.doesNotMatch(JSON.stringify(transcripts), /PRIVATE_RNG_CANARY|PRIVATE_HAND_CANARY|OPPONENT_MEMORY_CANARY|dummy-test-key/);
});

test("Memory quotas use encoded bytes; rejected writes and summaries cannot mutate memory or compact context", () => {
  const session = newSession("gpt-6.1-sol", { maxMemoryBytes: 1024, maxSummaryBytes: 256 });
  sessionTool(session, "memory_write", { name: "notes.txt", text: "keep this" });
  session.items.push({ role: "assistant", content: "keep the original context" });
  const before = structuredClone(session);
  assert.throws(() => sessionTool(session, "memory_write", { name: "notes.txt", text: "💡".repeat(300) }), /memory_quota/);
  assert.throws(() => sessionTool(session, "context_compact", { summary: "💡".repeat(100) }), /invalid_summary/);
  assert.deepEqual(session, before);
  const status = sessionTool(session, "memory_status", {});
  assert.equal(status.usedMemoryBytes + status.remainingMemoryBytes, 1024);
  sessionTool(session, "context_compact", { summary: "My own replacement summary." });
  assert.deepEqual(session.files, before.files);
  assert.deepEqual(session.items, [{ role: "assistant", content: "My own replacement summary." }]);
  const branch = forkSession(session);
  sessionTool(branch, "memory_delete", { name: "notes.txt" });
  assert.equal(session.files["notes.txt"], "keep this");
  const fresh = forkSession(session, { fresh: true });
  assert.equal(fresh.maxMemoryBytes, 1024); assert.equal(fresh.maxSummaryBytes, 256);
  assert.deepEqual(fresh.files, {}); assert.deepEqual(fresh.items, []);
  assert.equal(fresh.lastInputTokens, 0);
});

test("Attack wire isolation: an unrevealed Moat changes no attacker request before or after resolution", async (t) => {
  const root = await temp(t), base = await newGame({ id: "attack-wire-pair", names: ["Player 1", "Player 2"] });
  base.players[0].hand = ["Militia", "Copper", "Copper", "Estate", "Estate"];
  base.players[1].hand = ["Moat", "Gold", "Silver", "Estate", "Copper"];
  base.players[1].deck = ["Estate", "Copper"];
  base.phase = "action"; base.pending = null; base.events = []; base.inventory = inventory(base);
  await advance(base);
  const withoutMoat = structuredClone(base);
  [withoutMoat.players[1].hand[0], withoutMoat.players[1].deck[0]] =
    [withoutMoat.players[1].deck[0], withoutMoat.players[1].hand[0]];
  const attackerWires = [];
  for (const [index, initialState] of [base, withoutMoat].entries()) {
    const wire = []; let call = 0;
    const api = new OpenAITransport({ apiKey: "made-up-key", enabled: true,
      authorization: { paidExecution: true, accessVerified: true, environmentReviewed: true, limitMicros: 1000000 },
      fetchImpl: async (url, request) => {
        wire.push(request.body);
        if (url.endsWith("input_tokens")) return Response.json({ input_tokens: 100 });
        const body = JSON.parse(request.body), view = JSON.parse(body.input.at(-1).content).observation;
        return Response.json(call++ === 0 ? reply(body, "game_act", {
          decisionId: view.decision.id, selection: [view.decision.options.find((o) => o.card === "Militia").id],
        }, "attack") : reply(body, "game_observe", {}, "after_attack"));
      } });
    const defender = transport(async (body, id) => {
      const view = JSON.parse(body.input.at(-1).content).observation, d = view.decision;
      const selection = d.kind === "reaction" ? [d.options.find((o) => o.action === "allow").id] : d.options.slice(-2).map((o) => o.id);
      return reply(body, "game_act", { decisionId: d.id, selection }, id);
    });
    const runtime = await ModelRuntime.open(path.join(root, String(index)), { initialState, kingdom: KINGDOMS[0], transports: [api, defender],
      config: runtimeConfig({ paidExecution: true, accessVerified: true, environmentReviewed: true, limitMicros: 1000000, prices: { "gpt-6.1-sol": { inputCeiling: 5, output: 10 } } }) });
    try {
      await runtime.step();
      assert.equal(runtime.snapshot().game.pending.kind, "reaction");
      await runtime.step();
      assert.equal(runtime.snapshot().game.pending.kind, "discard");
      await runtime.step(); await runtime.step();
      assert.equal(runtime.snapshot().game.pending.actor, 0);
      assert.equal(history(runtime.snapshot().game, 0).some((e) => e.kind === "reveal"), false);
      assert.equal(wire.length, 4); attackerWires.push(wire);
    } finally { await runtime.close(); }
  }
  assert.deepEqual(attackerWires[0], attackerWires[1]);
});

test("Crash before a memory receipt restores exactly one write and one version increment", async (t) => {
  const root = await temp(t), api = transport(async (b) => reply(b, "memory_write", { name: "note.txt", text: "durable" }));
  let runtime = await ModelRuntime.open(root, { kingdom: KINGDOMS[0], transports: [api, api] });
  await runtime.step(); await runtime.close();
  const file = path.join(root, "events.jsonl"), lines = (await readFile(file, "utf8")).trimEnd().split("\n");
  await writeFile(file, lines.slice(0, -1).join("\n") + "\n");
  const fail = transport(async () => { throw new Error("must_not_call_provider"); });
  runtime = await ModelRuntime.open(root, { transports: [fail, fail] });
  await runtime.step();
  assert.equal(runtime.checkpoints()[0].files["note.txt"], "durable");
  assert.equal(runtime.checkpoints()[0].fileVersions["note.txt"], 1);
  await runtime.close();
  runtime = await ModelRuntime.open(root, { transports: [fail, fail] });
  assert.equal(runtime.checkpoints()[0].fileVersions["note.txt"], 1); await runtime.close();
});

test("Native continuation preserves encrypted reasoning and assistant phase; tool selection stays restricted", () => {
  const output = replayableOutput({ model: "gpt-6.1-sol", status: "completed", output: [
    { type: "reasoning", id: "rs_1", encrypted_content: "opaque-own-session", summary: [{ type: "summary_text", text: "short summary" }] },
    { type: "message", id: "msg_1", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "Playing", annotations: [] }] },
  ] }, "gpt-6.1-sol");
  const session = newSession(); session.items = output;
  const body = buildRequest(session);
  assert.equal(body.input[0].encrypted_content, "opaque-own-session"); assert.equal(body.input[1].phase, "commentary");
  assert.equal(body.store, false); assert.equal(body.parallel_tool_calls, false);
  assert.equal(body.reasoning.context, "all_turns");
  assert.ok(body.tools.every((t) => t.type === "function"));
  assert.deepEqual(buildRequest(session, { compactOnly: true }).tools.map((t) => t.name), ["context_compact"]);
  assert.throws(() => replayableOutput({ model: "other", status: "completed", output: [] }, session.model), /model_changed/);
});

test("Decision records retain supplied annotations without exporting encrypted native reasoning", async (t) => {
  const root = await temp(t);
  const api = transport(async (body, id) => {
    const view = JSON.parse(body.input.at(-1).content).observation;
    const response = reply(body, "game_act", { decisionId: view.decision.id, selection: [view.decision.options[0].id] }, id);
    response.output.unshift(
      { type: "reasoning", id: "reason_1", encrypted_content: "NATIVE_PRIVATE_CANARY", summary: [{ type: "summary_text", text: "Supplied summary." }] },
      { type: "message", id: "message_1", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "My decision note." }] },
    );
    return response;
  });
  const runtime = await ModelRuntime.open(root, { kingdom: KINGDOMS[0], transports: [api, api] });
  try {
    await runtime.step(); const review = runtime.review(), trace = review.trace[0];
    assert.equal(trace.decisionNotes.length, 2); assert.ok(trace.callId);
    assert.match(trace.rationale, /My decision note/); assert.match(trace.annotationCaveat, /not verified/);
    assert.doesNotMatch(JSON.stringify(review), /NATIVE_PRIVATE_CANARY|encrypted_content/);
    assert.match(JSON.stringify(runtime.checkpoints()[0].items), /NATIVE_PRIVATE_CANARY/);
    assert.doesNotMatch(JSON.stringify(runtime.checkpoints()[1].items), /My decision note|NATIVE_PRIVATE_CANARY/);
  } finally { await runtime.close(); }
});

test("Decision records preserve chosen discard order, including the publicly visible top card", async (t) => {
  const root = await temp(t), initial = await newGame({ names: ["Player 1", "Player 2"] });
  initial.players[0].hand = ["Cellar", "Copper", "Estate", "Gold"];
  initial.phase = "action"; initial.pending = null; initial.inventory = inventory(initial);
  await advance(initial);
  const api = transport(async (body, id) => {
    const view = JSON.parse(body.input.at(-1).content).observation;
    const labels = view.decision.kind === "action" ? ["Cellar"] : ["Estate", "Copper"];
    return reply(body, "game_act", { decisionId: view.decision.id,
      selection: labels.map((label) => view.decision.options.find((o) => o.label === label).id) }, id);
  });
  const runtime = await ModelRuntime.open(root, { initialState: initial, kingdom: KINGDOMS[0], transports: [api, api] });
  try {
    await runtime.step(); await runtime.step();
    const game = runtime.snapshot().game;
    assert.deepEqual(history(game, 0).findLast((e) => e.kind === "discard").cards, ["Estate", "Copper"]);
    assert.equal(history(game, 1).findLast((e) => e.kind === "discard").top, "Copper");
    assert.deepEqual(runtime.review().trace.at(-1).choices, ["Estate", "Copper"]);
  } finally { await runtime.close(); }
});

test("Budget reservations include outstanding calls, survive uncertainty and stop after an overrun", () => {
  const b = newBudget(100); reserve(b, "a", 60);
  assert.throws(() => reserve(b, "b", 50), /budget_exhausted/);
  settle(b, "a", 30); reserve(b, "b", 70); settle(b, "b", 80);
  assert.equal(b.breached, true); assert.throws(() => reserve(b, "c", 0), /budget_exhausted/);
  assert.equal(estimateCost(100, 10, { inputCeiling: 5, output: 10 }), 600);
  assert.throws(() => estimateCost(100, 1, null), /unknown_pricing/);
});

test("Paid transport is disabled by default, blocks extra tools, and never echoes provider errors", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; throw new Error("credential-canary"); };
  const body = buildRequest(newSession());
  await assert.rejects(new OpenAITransport({ apiKey: "dummy-only", fetchImpl }).send(body, "a"), /paid_execution_disabled/);
  assert.equal(calls, 0);
  const api = new OpenAITransport({ enabled: true, apiKey: "dummy-only", fetchImpl, authorization: { paidExecution: true, limitMicros: 1, accessVerified: true, environmentReviewed: true } });
  await assert.rejects(api.send({ ...body, previous_response_id: "other-agent" }, "a"), /unsafe_provider_request/);
  await assert.rejects(api.send({ ...body, tools: [{ type: "web_search" }] }, "a"), /unsafe_provider_tools/);
  await assert.rejects(api.send({ ...body, reasoning: { effort: "medium", context: "auto" } }, "a"), /unsafe_provider_request/);
  await assert.rejects(api.send(body, "a"), (e) => e.message === "provider_request_failed");
  assert.equal(calls, 1);
});

test("Journal serializes writers, rejects a second process, repairs only a torn final record and fails on corruption", async (t) => {
  const root = await temp(t), reduce = (s, e) => (s ?? 0) + e.n;
  let j = await PrivateJournal.open(root, reduce);
  await assert.rejects(PrivateJournal.open(root, reduce), /journal_locked/);
  await Promise.all([j.commit({ n: 1 }), j.commit({ n: 2 }), j.commit({ n: 3 })]);
  assert.equal(j.data, 6); await j.close();
  assert.equal((await stat(path.join(root, "events.jsonl"))).mode & 0o777, 0o600);
  await appendFile(path.join(root, "events.jsonl"), '{"partial":');
  j = await PrivateJournal.open(root, reduce); assert.equal(j.data, 6); await j.close();
  const file = path.join(root, "events.jsonl"), raw = await readFile(file, "utf8");
  await writeFile(file, raw.replace('"n":1', '"n":9'));
  await assert.rejects(PrivateJournal.open(root, reduce), /journal_corrupt/);
});

test("Restart after persisted response dispatches once without another provider call", async (t) => {
  const root = await temp(t), api = new MockTransport();
  let runtime = await ModelRuntime.open(root, { kingdom: KINGDOMS[0], transports: [api, api] });
  await runtime.step(); const committed = runtime.snapshot(); await runtime.close();
  const file = path.join(root, "events.jsonl"), lines = (await readFile(file, "utf8")).trimEnd().split("\n");
  // Crash image immediately before dispatch: the response is durable, action isn't.
  assert.equal(JSON.parse(lines.at(-1)).event.type, "dispatch");
  await writeFile(file, lines.slice(0, -1).join("\n") + "\n");
  const fail = new MockTransport();
  fail.count = fail.send = async () => { throw new Error("must_not_call"); };
  runtime = await ModelRuntime.open(root, { transports: [fail, fail] });
  await runtime.step(); assert.deepEqual(runtime.snapshot().game, committed.game);
  const actions = committed.game.ledger.length;
  assert.ok(actions > 0); assert.equal(runtime.snapshot().game.ledger.length, actions); await runtime.close();
  runtime = await ModelRuntime.open(root, { transports: [fail, fail] });
  assert.equal(runtime.snapshot().game.ledger.length, actions); await runtime.close();
});

test("Uncertain requests keep reservations and the original deal; retry is researcher-only", async (t) => {
  const root = await temp(t), api = { kind: "openai", count: async () => 100, send: async () => { throw new Error("timeout"); } };
  const config = runtimeConfig({ paidExecution: true, accessVerified: true, environmentReviewed: true, limitMicros: 100000, prices: { "gpt-6.1-sol": { inputCeiling: 5, output: 10 } } });
  let runtime = await ModelRuntime.open(root, { kingdom: KINGDOMS[0], transports: [api, api], config });
  const initial = runtime.snapshot().game;
  assert.equal((await runtime.step()).reason, "uncertain_provider_charge");
  const budget = runtime.snapshot().budget; assert.equal(Object.keys(budget.reservations).length, 1);
  await runtime.close(); runtime = await ModelRuntime.open(root, { transports: [api, api] });
  assert.deepEqual(runtime.snapshot().game, initial); assert.deepEqual(runtime.snapshot().budget, budget);
  await runtime.retryUncertain(); await runtime.step();
  assert.equal(Object.keys(runtime.snapshot().budget.reservations).length, 2);
  assert.deepEqual(runtime.snapshot().game, initial); await runtime.close();
});

test("Complete free provider game validates replay before reflection and carries only private sessions into the next game", async (t) => {
  const root = await temp(t), sessions = [newSession(), newSession()];
  // Deliberately lower pressure threshold to exercise repeated native compaction.
  for (const s of sessions) s.compactAtTokens = 4500;
  const runtime = await ModelRuntime.open(root, { kingdom: KINGDOMS[0], seed: "complete-runtime", transports: [new MockTransport("engine"), new MockTransport("money")], sessions });
  assert.equal((await runtime.run()).status, "finished");
  const review = runtime.review(), checkpoint = runtime.checkpoints();
  assert.equal(review.result.status, "completed"); assert.equal(review.checks.exactReplay, true);
  assert.equal(review.checks.independentScore, true);
  assert.ok(checkpoint.every((s) => s.files["last-game.txt"] && s.compactions > 0));
  assert.equal(runtime.snapshot().budget.spentUpperMicros, 0);
  const oldId = runtime.snapshot().game.id;
  await runtime.nextGame(KINGDOMS[1], 1);
  assert.notEqual(runtime.snapshot().game.id, oldId);
  assert.deepEqual(runtime.checkpoints().map((s) => s.files), checkpoint.map((s) => s.files));
  assert.equal(runtime.snapshot().game.ledger.length, 0); await runtime.close();
});

test("Treasure macro is equivalent to explicit plays, including stacked Merchant bonuses", async (t) => {
  const root = await temp(t), initial = await newGame({ names: ["Player 1", "Player 2"] });
  initial.players[0].hand = ["Copper", "Silver", "Silver", "Gold"];
  initial.merchants = 2; initial.phase = "treasure"; initial.pending = null;
  initial.inventory = inventory(initial); await advance(initial);
  const runtime = await ModelRuntime.open(root, { kingdom: KINGDOMS[0], initialState: initial, transports: [new MockTransport(), new MockTransport()] });
  const result = await runtime.step(), id = result.receipt.id;
  let expected = structuredClone(initial), n = 0;
  while (expected.pending.kind === "treasure") {
    const choice = expected.pending.options.find((o) => o.card);
    expected = (await applyAction(expected, 0, { decisionId: expected.pending.id, requestId: `${id}_${++n}`, selection: [choice.id] })).state;
  }
  assert.deepEqual(runtime.snapshot().game, expected); assert.equal(expected.coins, 10);
  assert.equal(runtime.snapshot().trace.length, 1); assert.equal(result.receipt.result.played, 4);
  await runtime.close();
});

test("Multiple provider calls are rejected before any side effect, with usage retained", async (t) => {
  const root = await temp(t), api = transport(async (body) => {
    const r = reply(body, "memory_write", { name: "pwn.txt", text: "bad" });
    r.output.push({ ...r.output[0], call_id: "call_two" }); return r;
  });
  const runtime = await ModelRuntime.open(root, { kingdom: KINGDOMS[0], transports: [api, api] });
  const initial = runtime.snapshot().game;
  assert.equal((await runtime.step()).reason, "invalid_call_count");
  assert.deepEqual(runtime.snapshot().game, initial); assert.deepEqual(runtime.checkpoints()[0].files, {});
  assert.equal(runtime.snapshot().costs.length, 1); await runtime.close();
});

test("Compaction uses only the agent's replacement text and retains its private files", () => {
  const s = newSession(); s.items = [{ role: "assistant", content: "OLD_CONTEXT" }]; s.files["keep.txt"] = "KEEP";
  s.frame = { observation: { gameId: "legal-current-view" } };
  sessionTool(s, "context_compact", { summary: "MY_OWN_SUMMARY" });
  assert.doesNotMatch(JSON.stringify(s.items), /OLD_CONTEXT/);
  assert.match(JSON.stringify(s.items), /MY_OWN_SUMMARY/); assert.match(JSON.stringify(s.items), /legal-current-view/);
  assert.equal(s.files["keep.txt"], "KEEP");
});

test("An over-budget compaction request pauses without inference, dropping context, re-dealing or inventing a result", async (t) => {
  const root = await temp(t), sessions = [newSession("gpt-6.1-sol", { maxInputTokens: 8000, compactAtTokens: 4000 }), newSession()];
  sessionTool(sessions[0], "memory_write", { name: "notes.txt", text: "must survive" });
  sessions[0].items.push({ role: "assistant", content: "my prior experience" });
  const counted = [];
  const api = { kind: "mock", count: async (body) => { counted.push(body); return 9000; }, send: async () => { assert.fail("over-budget requests must not reach inference"); } };
  let runtime = await ModelRuntime.open(root, { kingdom: KINGDOMS[0], sessions, transports: [api, api] });
  const before = runtime.snapshot().game;
  assert.deepEqual(await runtime.step(), { status: "paused", reason: "context_limit" });
  assert.deepEqual(counted[1].tools.map((tool) => tool.name), ["context_compact"]);
  assert.deepEqual(runtime.snapshot().game, before);
  assert.equal(runtime.checkpoints()[0].files["notes.txt"], "must survive");
  assert.equal(runtime.checkpoints()[0].items[0].content, "my prior experience");
  assert.equal(runtime.snapshot().callCount, 0);
  assert.deepEqual(runtime.review().result.winners, []);
  const stopped = runtime.snapshot(); await runtime.close();
  runtime = await ModelRuntime.open(root, { transports: [api, api] });
  try { assert.deepEqual(runtime.snapshot(), stopped); } finally { await runtime.close(); }
});

test("A decision records the exact private notebook version read after self-compaction", async (t) => {
  const root = await temp(t), sessions = [newSession(), newSession()];
  sessionTool(sessions[0], "memory_write", { name: "opponents.txt", text: "My hypothesis from a prior game." });
  sessionTool(sessions[1], "memory_write", { name: "opponents.txt", text: "OTHER_PRIVATE_NOTE" });
  sessionTool(sessions[0], "context_compact", { summary: "Consult my notebook when needed." });
  let calls = 0;
  const api = transport(async (body, id) => {
    assert.doesNotMatch(JSON.stringify(body), /OTHER_PRIVATE_NOTE/);
    if (calls++ === 0) return reply(body, "memory_read", { name: "opponents.txt", offset: 0 }, id);
    const view = body.input.map((i) => { try { return JSON.parse(i.content).observation; } catch { return null; } }).filter(Boolean).at(-1);
    return reply(body, "game_act", { decisionId: view.decision.id, selection: [view.decision.options[0].id] }, id);
  });
  const runtime = await ModelRuntime.open(root, { kingdom: KINGDOMS[0], sessions, transports: [api, new MockTransport()] });
  try {
    await runtime.step(); await runtime.step();
    assert.deepEqual(runtime.review().trace[0].memoryRead, ["opponents.txt"]);
    assert.equal(runtime.review().trace[0].memoryReads[0].version, 1);
    assert.match(runtime.review().trace[0].annotationCaveat, /not verified reasoning or evidence of causation/);
  } finally { await runtime.close(); }
});
