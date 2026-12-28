import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { newGame, advance, observe, history, inventory, assertInvariants } from "../src/engine.js";
import { KINGDOMS } from "../src/cards.js";
import { ModelRuntime, runtimeConfig } from "../src/model-runtime.js";
import { OpenAITransport } from "../src/openai-provider.js";

async function terminalPair() {
  const a = await newGame({ id: "terminal-order", seed: "terminal-fixture", names: ["Player 1", "Player 2"] });
  a.players[0].hand = []; a.players[0].play = [];
  a.players[1].deck = ["Gold", "Estate", "Copper", "Silver", "Province"];
  a.supply.Province = 0; a.phase = "cleanup"; a.pending = null;
  a.events = []; a.ledger = []; a.requests = {}; a.inventory = inventory(a);
  const b = structuredClone(a);
  b.players[1].deck.reverse();
  // Before the final cleanup, neither player can observe the unseen ordering.
  for (const actor of [0, 1]) {
    assert.equal(JSON.stringify(observe(a, actor)), JSON.stringify(observe(b, actor)));
    assert.equal(JSON.stringify(history(a, actor)), JSON.stringify(history(b, actor)));
  }
  await advance(a); await advance(b);
  assertInvariants(a); assertInvariants(b);
  assert.deepEqual(a.result, b.result);
  assert.notEqual(JSON.stringify(a.result.decks), JSON.stringify(b.result.decks));
  return [a, b];
}

test("Terminal observations and end events conceal unordered deck-map insertion order", async () => {
  const [a, b] = await terminalPair(), saved = structuredClone(a);
  for (const actor of [0, 1]) {
    const view = observe(a, actor), events = history(a, actor);
    assert.equal(JSON.stringify(view), JSON.stringify(observe(b, actor)));
    assert.equal(JSON.stringify(events), JSON.stringify(history(b, actor)));
    assert.deepEqual(view.result.scores, a.result.scores);
    assert.deepEqual(view.result.winners, a.result.winners);
    view.result.decks[1].Gold = 999;
    events.find((event) => event.kind === "end").result.scores[0] = 999;
    assert.deepEqual(a, saved, "Player projections must remain detached from engine state");
  }
});

test("Terminal privacy holds across actual serialized provider requests and history tool outputs", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "dominion-terminal-wire-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const transcripts = [];
  for (const [index, initialState] of (await terminalPair()).entries()) {
    const wire = [], receipts = [], calls = [0, 0];
    const transports = [0, 1].map((actor) => new OpenAITransport({
      enabled: true, apiKey: "made-up-key",
      authorization: { paidExecution: true, accessVerified: true, environmentReviewed: true, limitMicros: 1000000 },
      fetchImpl: async (url, request) => {
        wire.push({ actor, url, body: request.body });
        if (url.endsWith("input_tokens")) return Response.json({ input_tokens: 100 });
        const n = calls[actor]++;
        const [name, args] = [["game_observe", {}], ["game_history", { cursor: 0 }],
          ["game_observe", {}], ["session_done", {}]][n];
        return Response.json({ model: JSON.parse(request.body).model, status: "completed",
          output: [{ type: "function_call", name, arguments: JSON.stringify(args), call_id: `terminal_${actor}_${n}` }],
          usage: { input_tokens: 100, output_tokens: 20 } });
      },
    }));
    const runtime = await ModelRuntime.open(path.join(root, String(index)), {
      initialState, kingdom: KINGDOMS[0], transports,
      config: runtimeConfig({ paidExecution: true, accessVerified: true, environmentReviewed: true,
        limitMicros: 1000000, prices: { "gpt-6.1-sol": { inputCeiling: 5, output: 10 } } }),
    });
    try {
      assert.equal((await runtime.step()).status, "reflecting");
      for (let n = 0; n < 8; n++) {
        const step = await runtime.step();
        assert.ok(step.receipt); receipts.push(step.receipt.result);
      }
      assert.equal((await runtime.step()).status, "finished");
      assert.deepEqual(calls, [4, 4]);
      assert.deepEqual(runtime.snapshot().game, initialState);
      transcripts.push(JSON.stringify({ wire, receipts }));
    } finally { await runtime.close(); }
  }
  assert.equal(transcripts[0], transcripts[1]);
});
