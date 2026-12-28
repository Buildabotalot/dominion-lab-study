import test from "node:test";
import assert from "node:assert/strict";
import {
  newGame,
  observe,
  history,
  applyAction,
  advance,
  inventory,
  assertInvariants,
  auditView,
} from "../src/engine.js";
import { CARDS, KINGDOMS, points } from "../src/cards.js";
import { createRun, nextGame, replay, runGame } from "../src/runner.js";
import { Memory, choose } from "../src/agents.js";

async function fixture({
  hand = ["Copper"],
  deck = ["Silver", "Gold", "Estate", "Copper", "Copper"],
  otherHand = ["Estate", "Copper", "Silver", "Gold", "Moat"],
  phase = "action",
  coins = 0,
  buys = 1,
  kingdom = KINGDOMS[0].cards,
} = {}) {
  const s = await newGame({ seed: "test-secret", id: "fixture", kingdom });
  s.players = [
    { hand: [...hand], deck: [...deck], discard: [], play: [], turns: 0 },
    {
      hand: [...otherHand],
      deck: ["Copper", "Copper", "Estate", "Silver", "Gold"],
      discard: [],
      play: [],
      turns: 0,
    },
  ];
  s.current = 0;
  s.phase = phase;
  s.actions = 1;
  s.coins = coins;
  s.buys = buys;
  s.pending = null;
  s.events = [];
  s.ledger = [];
  s.requests = {};
  s.result = null;
  s.inventory = inventory(s);
  await advance(s);
  return s;
}
async function select(s, labels, requestId = `r_${s.ledger.length}`) {
  const used = new Set();
  const selection = labels.map((label) => {
    const o = s.pending.options.find(
      (o) => o.label === label && !used.has(o.id),
    );
    assert.ok(o, `Missing choice ${label} in ${s.pending.kind}`);
    used.add(o.id);
    return o.id;
  });
  return (
    await applyAction(s, s.pending.actor, {
      decisionId: s.pending.id,
      requestId,
      selection,
    })
  ).state;
}
function refreshInventory(s) {
  s.inventory = inventory(s);
}

test("Setup: legal supply counts, ten starting cards, and no card loss", async () => {
  const s = await newGame({ seed: "setup" });
  assert.equal(s.supply.Copper, 46);
  assert.equal(s.supply.Estate, 8);
  assert.equal(s.supply.Curse, 10);
  for (const card of s.kingdom)
    assert.equal(s.supply[card], CARDS[card].type === "Victory" ? 8 : 10);
  assert.equal(s.players[0].hand.length, 5);
  assert.equal(s.players[0].deck.length, 5);
  assert.equal(s.inventory.Copper, 60);
  assert.equal(s.inventory.Estate, 14);
  assertInvariants(s);
  const gardens = await newGame({ kingdom: KINGDOMS[2].cards });
  assert.equal(gardens.supply.Gardens, 8);
});
test("Scripted validation quarantines incorrect winners and turn-count metadata even when VP agrees", async () => {
  for (const corrupt of ["winners", "turns"]) {
    const s = await fixture();
    const scores = auditView(s).scores, turns = s.players.map(p => p.turns);
    const winners = [scores[0] > scores[1] ? 0 : 1];
    s.result = { status: "completed", reason: "province_empty", scores, turns, winners };
    s.pending = null; s.phase = "finished";
    if (corrupt === "winners") s.result.winners = [1 - winners[0]];
    else s.result.turns = [999, 999];
    const played = await runGame(KINGDOMS[0], 0, [0,1].map(() => ({ name:"fixture", style:"money", memory:{} })), { initialState:s });
    assert.equal(played.review.checks.independentScore, false);
    assert.equal(played.review.result.status, "validation_failed");
  }
});
test("Determinism: independently constructed games with the same private seed and actions agree", async () => {
  let a = await newGame({ seed: "private-seed-fixture", id: "deterministic" });
  let b = await newGame({ seed: "private-seed-fixture", id: "deterministic" });
  for (let n = 0; n < 100; n++) {
    assert.deepEqual(a, b);
    const actor = a.pending.actor,
      view = observe(a, actor);
    const answer = choose(view, history(a, actor), new Memory(), "engine");
    const request = {
      decisionId: view.decision.id,
      requestId: `same_${n}`,
      selection: answer.selection,
    };
    a = (await applyAction(a, actor, request)).state;
    b = (await applyAction(b, actor, request)).state;
  }
  assert.deepEqual(a, b);
});
test("Privacy: unseen draw permutations cannot change observations or event projections", async () => {
  const a = await newGame({ seed: "privacy", id: "same" }),
    b = structuredClone(a);
  b.players[0].deck.reverse();
  b.players[1].deck.reverse();
  assert.deepEqual(observe(a, 0), observe(b, 0));
  assert.deepEqual(history(a, 0), history(b, 0));
  assert.deepEqual(observe(a, 1), observe(b, 1));
});
test("Privacy: hidden opponent hand and deck exchanges do not leak through alternate fields", async () => {
  const a = await fixture({
      otherHand: ["Copper", "Copper", "Copper", "Estate", "Estate"],
    }),
    b = structuredClone(a);
  [b.players[1].hand[0], b.players[1].deck[3]] = [
    b.players[1].deck[3],
    b.players[1].hand[0],
  ];
  assert.deepEqual(observe(a, 0), observe(b, 0));
  assert.deepEqual(history(a, 0), history(b, 0));
  const wire = JSON.stringify(observe(a, 0));
  for (const key of [
    "rng",
    "key",
    "seed",
    "all_cards",
    "discard_pile",
    "ledger",
    "requests",
  ])
    assert.ok(!wire.includes(`"${key}"`));
  assert.equal(observe(a, 0).players[1].hand, undefined);
  assert.equal(observe(a, 0).players[1].deckCount, undefined);
});
test("Privacy: detached observations cannot mutate engine state", async () => {
  const s = await newGame(),
    before = JSON.stringify(s),
    v = observe(s, 0),
    h = history(s, 0);
  v.supply.Province = 0;
  v.players[0].hand.push("Province");
  h[0].text = "forged";
  assert.equal(JSON.stringify(s), before);
});
test("Privacy: only an owner receives drawn identities; public event indices have no private gaps", async () => {
  const s = await newGame();
  const own = history(s, 0).filter((e) => e.kind === "draw");
  assert.equal(own.find((e) => e.player === 0).cards.length, 5);
  assert.equal(own.find((e) => e.player === 1).cards, undefined);
  assert.deepEqual(
    history(s, 1).map((e) => e.index),
    history(s, 0).map((e) => e.index),
  );
});
test("Validation: wrong actor, stale IDs, extra keys, duplicates and non-string choices are atomic", async () => {
  const s = await fixture({ hand: ["Chapel", "Copper", "Estate"] }),
    t = await select(s, ["Chapel"]),
    before = JSON.stringify(t);
  const good = {
    decisionId: t.pending.id,
    requestId: "invalid",
    selection: [t.pending.options[0].id],
  };
  for (const req of [
    { ...good, selection: [good.selection[0], good.selection[0]] },
    { ...good, selection: [-1] },
    { ...good, selection: [true] },
    { ...good, selection: ["c999"] },
    { ...good, seed: "forge" },
    { ...good, decisionId: "old" },
  ]) {
    await assert.rejects(applyAction(t, 0, req));
    assert.equal(JSON.stringify(t), before);
  }
  await assert.rejects(applyAction(t, 1, good));
  assert.equal(JSON.stringify(t), before);
});
test("Validation: retries cannot buy twice or reuse a request ID with different contents", async () => {
  const s = await fixture({ phase: "buy", coins: 6, buys: 2 });
  const req = {
    decisionId: s.pending.id,
    requestId: "once",
    selection: [s.pending.options.find((o) => o.card === "Silver").id],
  };
  const first = await applyAction(s, 0, req),
    before = JSON.stringify(first.state);
  const second = await applyAction(first.state, 0, req);
  assert.equal(second.duplicate, true);
  assert.deepEqual(first.response, second.response);
  assert.equal(JSON.stringify(second.state), before);
  assert.equal(second.state.supply.Silver, 39);
  await assert.rejects(applyAction(first.state, 0, { ...req, selection: [] }));
});
test("Validation: spending the last Action or Buy closes its choices and rejects resubmission", async () => {
  for (const [settings, card] of [
    [{ hand: ["Smithy", "Smithy", "Copper"] }, "Smithy"],
    [{ hand: ["Copper", "Estate"], phase: "buy", coins: 0, buys: 1 }, "Copper"],
  ]) {
    const initial = await fixture(settings), oldDecision = structuredClone(initial.pending);
    const next = await select(initial, [card]);
    assert.equal(oldDecision.kind === "action" ? next.actions : next.buys, 0);
    assert.notEqual(next.pending.kind, oldDecision.kind);
    const before = JSON.stringify(next);
    await assert.rejects(applyAction(next, oldDecision.actor, {
      decisionId: oldDecision.id, requestId: "try_again_with_fresh_id",
      selection: [oldDecision.options.find(o => o.card === card).id],
    }), /stale_or_unauthorized/);
    assert.equal(JSON.stringify(next), before);
    assertInvariants(next);
  }
});
test("Cellar: batch discard exposes only count and chosen top, followed by private replacement draws", async () => {
  let s = await fixture({ hand: ["Cellar", "Estate", "Copper", "Gold"] });
  s = await select(s, ["Cellar"]);
  s = await select(s, ["Estate", "Copper"]);
  const pub = history(s, 1).find((e) => e.kind === "discard");
  assert.equal(pub.count, 2);
  assert.equal(pub.top, "Copper");
  assert.equal(pub.cards, undefined);
  assert.deepEqual(history(s, 0).find((e) => e.kind === "discard").cards, [
    "Estate",
    "Copper",
  ]);
  assert.equal(s.players[0].hand.length, 3);
  assertInvariants(s);
});

test("Scripted replay preserves discard selection order instead of menu order", async () => {
  const initial = await fixture({ hand: ["Cellar", "Copper", "Estate", "Gold"] });
  const game = await runGame(KINGDOMS[0], 0, createRun().agents, { initialState: initial, maxDecisions: 2,
    policy: (view) => {
      const labels = view.decision.kind === "action" ? ["Cellar"] : ["Estate", "Copper"];
      return { selection: labels.map((label) => view.decision.options.find((o) => o.label === label).id),
        rationale: "Ordered discard fixture", memoryUsed: [] };
    } });
  assert.deepEqual(game.review.trace[1].choices, ["Estate", "Copper"]);
  assert.equal(game.review.perspectives[1].findLast((e) => e.kind === "discard").top, "Copper");
});
test("Chapel: optional zero, at most four, public trash, and no trashing the played Chapel", async () => {
  let s = await fixture({
    hand: ["Chapel", "Estate", "Copper", "Copper", "Curse", "Gold"],
  });
  s = await select(s, ["Chapel"]);
  assert.equal(s.pending.max, 4);
  assert.ok(!s.pending.options.some((o) => o.card === "Chapel"));
  s = await select(s, ["Estate", "Copper", "Copper", "Curse"]);
  assert.equal(s.trash.length, 4);
  assert.equal(s.players[0].hand[0], "Gold");
  let z = await fixture({ hand: ["Chapel", "Gold"] });
  z = await select(z, ["Chapel"]);
  z = await select(z, []);
  assert.deepEqual(z.trash, []);
});
test("Militia: defender controls discard, can reveal Moat, and no-Moat games still ask for reaction", async () => {
  let s = await fixture({ hand: ["Militia", "Copper"] });
  s = await select(s, ["Militia"]);
  assert.equal(s.pending.actor, 1);
  assert.equal(observe(s, 0).decision, null);
  s = await select(s, ["Allow attack"]);
  assert.equal(s.pending.kind, "discard");
  assert.equal(s.pending.min, 2);
  s = await select(s, ["Estate", "Copper"]);
  assert.equal(s.players[1].hand.length, 3);
  assert.equal(s.coins, 2);
  assert.equal(
    history(s, 0).find((e) => e.kind === "discard").cards,
    undefined,
  );
  let b = await fixture({ hand: ["Militia"] });
  b = await select(b, ["Militia"]);
  b = await select(b, ["Reveal Moat"]);
  assert.equal(b.players[1].hand.length, 5);
  assert.ok(history(b, 0).some((e) => e.kind === "reveal"));
  let n = await fixture({
    hand: ["Militia"],
    otherHand: ["Copper", "Copper", "Estate"],
  });
  n = await select(n, ["Militia"]);
  assert.equal(n.pending.kind, "reaction");
  assert.equal(n.pending.options.length, 1);
  n = await select(n, ["Allow attack"]);
  assert.equal(n.players[1].hand.length, 3);
});
test("Privacy: having a hidden Moat does not change the attacker view before a response", async () => {
  let a = await fixture({
    hand: ["Militia"],
    otherHand: ["Copper", "Copper", "Copper", "Estate", "Moat"],
  });
  let b = structuredClone(a);
  b.players[1].hand[4] = "Estate";
  refreshInventory(b);
  a = await select(a, ["Militia"]);
  b = await select(b, ["Militia"]);
  assert.deepEqual(observe(a, 0), observe(b, 0));
  assert.deepEqual(history(a, 0), history(b, 0));
});
test("Witch: draws two, gains only available Curses, and Moat blocks the attack", async () => {
  let s = await fixture({
    hand: ["Witch", "Copper"],
    kingdom: KINGDOMS[2].cards,
  });
  s = await select(s, ["Witch"]);
  assert.equal(s.players[0].hand.length, 1);
  s = await select(s, ["Allow attack"]);
  assert.equal(s.players[0].hand.length, 3);
  assert.deepEqual(s.players[1].discard, ["Curse"]);
  assert.equal(s.supply.Curse, 9);
  let b = await fixture({ hand: ["Witch"], kingdom: KINGDOMS[2].cards });
  b.supply.Curse = 0;
  refreshInventory(b);
  b = await select(b, ["Witch"]);
  b = await select(b, ["Allow attack"]);
  assert.equal(b.players[1].discard.length, 0);
});
test("Reaction timing: Moat precedes Witch's shuffle/draw and Militia's coins, without blocking attacker benefits", async () => {
  let s = await fixture({ hand: ["Witch"], deck: [], kingdom: KINGDOMS[2].cards });
  s.players[0].discard = ["Gold", "Copper"];
  refreshInventory(s);
  const rng = structuredClone(s.rng);
  s = await select(s, ["Witch"]);
  assert.deepEqual(s.rng, rng);
  assert.equal(s.players[0].hand.length, 0);
  assert.ok(!history(s, 1).some((e) => ["draw", "shuffle"].includes(e.kind)));
  s = await select(s, ["Reveal Moat"]);
  assert.equal(s.players[0].hand.length, 2);
  assert.equal(s.supply.Curse, 10);
  const kinds = history(s, 1).map((e) => e.kind);
  assert.ok(kinds.indexOf("reveal") < kinds.indexOf("shuffle"));
  assert.ok(kinds.indexOf("shuffle") < kinds.indexOf("draw"));
  let m = await fixture({ hand: ["Militia"] });
  m = await select(m, ["Militia"]);
  assert.equal(m.coins, 0);
  m = await select(m, ["Reveal Moat"]);
  assert.equal(m.coins, 2);
});
test("Interaction: Cellar can redraw its batch; Mine's gained Silver gets Merchant's bonus", async () => {
  let c = await fixture({ hand: ["Cellar", "Estate", "Copper"], deck: [] });
  c = await select(c, ["Cellar"]);
  c = await select(c, ["Estate", "Copper"]);
  assert.deepEqual([...c.players[0].hand].sort(), ["Copper", "Estate"]);
  assert.equal(c.players[0].discard.length, 0);
  let m = await fixture({ hand: ["Merchant", "Mine", "Copper"], deck: ["Estate"] });
  m = await select(m, ["Merchant"]); m = await select(m, ["Mine"]);
  m = await select(m, ["Copper"]); m = await select(m, ["Silver"]); m = await select(m, ["Silver"]);
  assert.equal(m.coins, 3);
});
test("Council Room: own four cards and buy; opponent draw stays private", async () => {
  let s = await fixture({ hand: ["Council Room"], kingdom: KINGDOMS[2].cards });
  s = await select(s, ["Council Room"]);
  assert.equal(s.players[0].hand.length, 4);
  assert.equal(s.players[1].hand.length, 6);
  assert.equal(s.buys, 2);
  assert.equal(
    history(s, 0).find((e) => e.kind === "draw" && e.player === 1).cards,
    undefined,
  );
});
test("Mine and Remodel: optional treasure upgrade versus mandatory trash, correct gain destination and caps", async () => {
  let s = await fixture({ hand: ["Mine", "Copper"] });
  s = await select(s, ["Mine"]);
  s = await select(s, ["Copper"]);
  assert.equal(s.pending.kind, "gain");
  assert.ok(
    s.pending.options.every(
      (o) => CARDS[o.card].type === "Treasure" && CARDS[o.card].cost <= 3,
    ),
  );
  s = await select(s, ["Silver"]);
  assert.ok(s.players[0].hand.includes("Silver"));
  assert.deepEqual(s.trash, ["Copper"]);
  let r = await fixture({ hand: ["Remodel", "Estate"] });
  r = await select(r, ["Remodel"]);
  assert.equal(r.pending.min, 1);
  r = await select(r, ["Estate"]);
  assert.ok(r.pending.options.every((o) => CARDS[o.card].cost <= 4));
  r = await select(r, ["Smithy"]);
  assert.ok(r.players[0].discard.includes("Smithy"));
});
test("Workshop: supply gain costs at most four and enters discard", async () => {
  let s = await fixture({ hand: ["Workshop"] });
  s = await select(s, ["Workshop"]);
  assert.ok(s.pending.options.every((o) => CARDS[o.card].cost <= 4));
  s = await select(s, ["Village"]);
  assert.deepEqual(s.players[0].discard, ["Village"]);
});

test("Workshop with no legal gain continues the current turn; no pile or winner is invented", async () => {
  let s = await fixture({ hand: ["Workshop", "Gold"] });
  for (const card of Object.keys(s.supply)) if (CARDS[card].cost <= 4) s.supply[card] = 0;
  refreshInventory(s);
  const supply = structuredClone(s.supply);
  s = await select(s, ["Workshop"]);
  assert.equal(s.result, null);
  assert.equal(s.pending.kind, "treasure");
  assert.deepEqual(s.supply, supply);
  assert.equal(history(s, 0).some((e) => e.kind === "gain"), false);
  assertInvariants(s);
});
test("Village, Market, Laboratory and Festival: action, buy, coin and draw arithmetic", async () => {
  for (const [card, draw, actions, buys, coins] of [
    ["Village", 1, 2, 1, 0],
    ["Market", 1, 1, 2, 1],
    ["Laboratory", 2, 1, 1, 0],
    ["Festival", 0, 2, 2, 2],
  ]) {
    let s = await fixture({
      hand: [card, "Smithy"],
      kingdom: KINGDOMS[1].cards,
    });
    s = await select(s, [card]);
    assert.equal(s.players[0].hand.length, 1 + draw, card);
    assert.equal(s.actions, actions, card);
    assert.equal(s.buys, buys, card);
    assert.equal(s.coins, coins, card);
  }
});
test("Smithy and Moat draw exactly their printed number of cards", async () => {
  for (const [card, n] of [
    ["Smithy", 3],
    ["Moat", 2],
  ]) {
    let s = await fixture({ hand: [card] });
    s = await select(s, [card]);
    assert.equal(s.players[0].hand.length, n);
  }
});
test("Merchant bonuses stack and apply to the first Silver only", async () => {
  let s = await fixture({
    hand: ["Merchant", "Merchant", "Silver", "Silver"],
    deck: ["Copper", "Copper", "Copper", "Copper"],
  });
  s = await select(s, ["Merchant"]);
  s = await select(s, ["Merchant"]);
  s = await select(s, ["Silver"]);
  assert.equal(s.coins, 4);
  s = await select(s, ["Silver"]);
  assert.equal(s.coins, 6);
});
test("Reshuffle: exhausted deck shuffles only discard, conserves cards, and draws as much as possible", async () => {
  let s = await fixture({ hand: ["Smithy"], deck: [] });
  s.players[0].discard = ["Gold", "Estate"];
  refreshInventory(s);
  s = await select(s, ["Smithy"]);
  assert.equal(s.players[0].hand.length, 2);
  assert.equal(s.players[0].discard.length, 0);
  assertInvariants(s);
});
test("Endgame: final Province does not terminate before remaining buys and cleanup", async () => {
  let s = await fixture({ hand: ["Copper"], phase: "buy", coins: 13, buys: 2 });
  s.supply.Province = 1;
  refreshInventory(s);
  s = await select(s, ["Province"]);
  assert.equal(s.result, null);
  assert.equal(s.pending.kind, "buy");
  s = await select(s, ["Duchy"]);
  if (s.pending?.kind === "cleanup")
    s = await select(s, [s.pending.options[0].label]);
  assert.equal(s.result.status, "completed");
  assert.equal(s.players[0].turns, 1);
  assert.ok(s.result.decks[0].Duchy);
  assert.equal(s.result.reason, "province_empty");
});
test("Endgame: third empty pile also waits for the end of the turn", async () => {
  let s = await fixture({ phase: "buy", coins: 3, buys: 2 });
  s.supply.Curse = 0;
  s.supply.Estate = 0;
  s.supply.Silver = 1;
  refreshInventory(s);
  s = await select(s, ["Silver"]);
  assert.equal(s.result, null);
  assert.equal(s.pending.kind, "buy");
  s = await select(s, ["End buys"]);
  if (s.pending?.kind === "cleanup")
    s = await select(s, [s.pending.options[0].label]);
  assert.equal(s.result.reason, "three_piles_empty");
});
test("Scoring: equal VP favors fewer turns; equal turns shares victory; Gardens rounds down", async () => {
  for (const equalTurns of [false, true]) {
    let s = await fixture({
      hand: ["Copper"],
      deck: ["Estate"],
      otherHand: ["Estate"],
      phase: "buy",
    });
    s.players[1].deck = [];
    s.players[1].turns = equalTurns ? 1 : 0;
    s.supply.Province = 0;
    refreshInventory(s);
    s = await select(s, ["End buys"]);
    assert.deepEqual(s.result.scores, [1, 1]);
    assert.deepEqual(s.result.winners, equalTurns ? [0, 1] : [1]);
  }
  assert.equal(points(["Gardens", ...Array(8).fill("Copper")]), 0);
  assert.equal(points(["Gardens", ...Array(9).fill("Copper")]), 1);
  assert.equal(points(["Curse", "Province", "Estate", "Duchy"]), 9);
});
test("Memory: separate namespaces, traversal rejected, quota enforced, snapshots detached", () => {
  const a = new Memory(),
    b = new Memory();
  a.write("notes.txt", "private");
  assert.equal(b.read("notes.txt"), null);
  assert.throws(() => a.read("../seed.txt"));
  assert.throws(() => a.write("huge.txt", "x".repeat(100000)));
  const snap = a.snapshot();
  snap["notes.txt"] = "changed";
  assert.equal(a.read("notes.txt"), "private");
});
test("Replay: recorded actions reproduce complete state, events, and terminal score", async () => {
  const run = await nextGame(createRun(), { seed: "replay-test" }),
    state = await replay(run.privateReplay),
    g = run.run.games[0];
  assert.deepEqual(state.result, g.result);
  assert.deepEqual(history(state, 0), g.perspectives[0]);
  assert.deepEqual(history(state, 1), g.perspectives[1]);
  assert.ok(g.checks.independentScore);
  const tampered = structuredClone(run.privateReplay);
  tampered.finalDigest = "forged";
  await assert.rejects(replay(tampered), /digest mismatch/);
});
test("Scoring failure is recorded and cannot become a reported win", async () => {
  const original = CARDS.Silver.vp;
  try {
    CARDS.Silver.vp = 99;
    const initial = await fixture({
      hand: ["Copper"],
      deck: ["Silver"],
      otherHand: ["Estate"],
      phase: "buy",
    });
    initial.supply.Province = 0;
    refreshInventory(initial);
    const r = await runGame(KINGDOMS[0], 0, createRun().agents, {
      initialState: initial,
    });
    assert.equal(r.review.result.status, "validation_failed");
    assert.deepEqual(r.review.result.winners, []);
    assert.equal(r.review.checks.independentScore, false);
  } finally {
    if (original === undefined) delete CARDS.Silver.vp;
    else CARDS.Silver.vp = original;
  }
});
test("Configuration rejects prototype properties, duplicate cards and unsupported player counts", async () => {
  await assert.rejects(
    newGame({ kingdom: [...KINGDOMS[0].cards.slice(0, 9), "toString"] }),
  );
  await assert.rejects(newGame({ kingdom: Array(10).fill("Village") }));
  await assert.rejects(newGame({ names: ["one"] }));
});
test("Protocol: caps produce an explicit truncation, never a VP winner", async () => {
  const r = await runGame(KINGDOMS[0], 0, createRun().agents, {
    maxDecisions: 1,
  });
  assert.equal(r.review.result.status, "truncated");
  assert.equal(r.review.result.scores, null);
  assert.deepEqual(r.review.result.winners, []);
});
test("Replay failures are quarantined before feedback reaches either private memory", async () => {
  const initial = await fixture({ hand: ["Copper"], phase: "buy", coins: 8 });
  initial.supply.Province = 1;
  refreshInventory(initial);
  initial.ledger.push({
    actor: 0,
    request: { decisionId: "forged", requestId: "forged", selection: [] },
  });
  const run = createRun();
  const prior = JSON.stringify([
    { game: 1, kingdom: "Earlier game", score: 12, outcome: "win" },
  ]);
  run.agents[0].memory = { "record.txt": prior };
  const played = await runGame(KINGDOMS[0], 0, run.agents, {
    initialState: initial,
  });
  assert.equal(played.review.result.status, "validation_failed");
  assert.equal(played.review.checks.exactReplay, false);
  assert.deepEqual(played.review.result.winners, []);
  for (const files of played.memories) {
    const last = JSON.parse(files["record.txt"]).at(-1);
    assert.equal(last.outcome, "validation_failed");
    assert.equal(last.score, null);
  }
  assert.deepEqual(
    JSON.parse(played.memories[0]["record.txt"])[0],
    JSON.parse(prior)[0],
  );
  assert.ok(played.review.trace.every((t) => t.memoryRead.length === 0));
});
test("Batch: ten scheduled games, balanced seats, persistent records and isolated checkpoints", async () => {
  let run = createRun();
  for (let n = 0; n < 10; n++)
    run = (await nextGame(run, { seed: `batch-${n}` })).run;
  assert.equal(run.games.length, 10);
  assert.equal(run.status, "completed");
  assert.equal(run.games.filter((g) => g.first === 0).length, 5);
  assert.ok(
    run.games.every(
      (g) => g.result.status === "completed" && g.checks.independentScore,
    ),
  );
  assert.deepEqual(
    run.checkpoints.map((c) => c.afterGame),
    [0, 5, 10],
  );
  assert.equal(JSON.parse(run.agents[0].memory["record.txt"]).length, 10);
  assert.equal(
    JSON.parse(run.checkpoints[1].memories[0]["record.txt"]).length,
    5,
  );
  run.checkpoints[1].memories[0]["policy.txt"] = "probe mutation";
  assert.notEqual(run.agents[0].memory["policy.txt"], "probe mutation");
  const serialized = JSON.stringify(run);
  for (const key of ["rng", "seed", "initial", "requests", "ledger"])
    assert.ok(!serialized.includes(`"${key}"`));
});
