// Researcher-only chance coupling for complete games. No player tool imports this script.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { newGame, applyAction } from "../src/engine.js";
import { CARDS, KINGDOMS } from "../src/cards.js";

const reference = process.argv[2];
if (!reference) throw new Error("Pinned Pyminion directory required");
function zones(p) {
  return { deck: p.deck, hand: p.hand, discard: [...p.discard].sort(), play: p.play, turns: p.turns };
}
const attackKingdom = ["Witch", "Militia", "Moat", "Smithy", "Village", "Market", "Festival", "Laboratory", "Merchant", "Gardens"];
function select(state, turn, focus, drainPiles) {
  const d = state.pending, actor = turn.actor;
  const offered = card => d.options.find(o => o.card === card);
  let choice = [];
  if (d.kind === "action" || d.kind === "treasure") {
    const option = d.kind === "action" ? offered(focus) ?? offered("Moat") : d.options.find(o => o.card);
    if (option) { choice = [option]; turn.plays.push({ card: option.card }); }
  } else if (d.kind === "reaction") {
    const block = offered("Moat") && state.turn % 3 !== 0;
    choice = [d.options.find(o => o.action === (block ? "block" : "allow"))];
    turn.reactions.push({ block: Boolean(block), canBlock: Boolean(offered("Moat")), discard: [] });
  } else if (d.kind === "discard") {
    choice = d.options.slice(0, d.min);
    turn.reactions.at(-1).discard = choice.map(o => o.card);
  } else if (["trash", "cellar", "mine", "remodel", "gain"].includes(d.kind)) {
    const play = turn.plays.at(-1);
    if (d.kind === "mine" || d.kind === "remodel") {
      const card = (d.kind === "mine" ? ["Copper", "Silver"] : ["Estate", "Copper"]).map(offered).find(Boolean);
      choice = card ? [card] : d.options.slice(0, d.min);
      play.trash = choice.map(o => o.card);
    } else if (d.kind === "gain") {
      const target = ["Gold", "Silver", "Estate", "Copper"].map(offered).find(Boolean);
      choice = [target ?? d.options[0]];
      play.gain = choice.map(o => o.card);
    } else {
      choice = d.options.filter(o => o.card === "Estate").slice(0, d.max);
      play[d.kind === "cellar" ? "discard" : "trash"] = choice.map(o => o.card);
    }
  } else if (d.kind === "buy") {
    turn.buyBalances.push([state.actions, state.buys, state.coins]);
    let priority = ["Province", "Gold", "Silver"];
    if (focus) {
      const setup = state.players[actor].turns < 8;
      priority = setup ? [focus, "Silver", "Moat"] : ["Province", "Gold", "Silver", "Moat"];
      // Acquire defenses early, ensuring both allowed and blocked attacks occur.
      if (state.players[actor].turns % 4 === 1 && setup) priority.unshift("Moat");
      if (drainPiles) priority = [focus, "Moat", "Estate", "Silver"];
    }
    const option = priority.map(offered).find(Boolean);
    if (option) { choice = [option]; turn.purchases.push(option.card); }
  }
  if (!choice.length && d.min > 0) choice = [d.options.find(o => o.action === "end") ?? d.options[0]];
  return choice.map(o => o.id);
}
async function scenario(index, focus = null) {
  let state = await newGame({ first: index % 2, kingdom: focus ? [...new Set([focus, ...attackKingdom])].slice(0, 10) : KINGDOMS[index % KINGDOMS.length].cards,
    seed: focus ? "public-attack-reference-v1-" + focus + index : "public-economy-reference-v1-" + index });
  const data = { focus, kingdom: state.kingdom, players: state.players.map(zones), supply: state.supply, turns: [] };
  while (!state.result) {
    assert.ok(data.turns.length < 220);
    const actor = state.current;
    const turn = { actor, plays: [], reactions: [], purchases: [], buyBalances: [], shuffles: [] };
    do {
      const d = state.pending;
      assert.equal(d.actor, ["discard", "reaction"].includes(d.kind) ? 1 - actor : actor);
      const selection = select(state, turn, focus, index === 3);
      const before = state;
      state = (await applyAction(before, d.actor, { decisionId: d.id, requestId: "ref_" + before.ledger.length,
        selection })).state;
      const events = state.events.slice(before.events.length);
      for (const event of events.filter(e => e.kind === "shuffle")) {
        const seat = event.data.player;
        const draws = events.filter(e => e.kind === "draw" && e.actor === seat);
        assert.equal(draws.length, 1);
        const drawn = draws[0].privateData.cards.slice(before.players[seat].deck.length);
        turn.shuffles.push({ seat, order: [...state.players[seat].deck, ...drawn.reverse()] });
      }
    } while (!state.result && state.current === actor);
    data.turns.push({ ...turn, players: state.players.map(zones), supply: state.supply, trash: [...state.trash].sort(), terminal: Boolean(state.result) });
  }
  data.result = state.result;
  return data;
}
const games = [];
for (let n = 0; n < 8; n++) games.push(await scenario(n));
for (const attack of ["Militia", "Witch"]) {
  for (let n = 0; n < 4; n++) games.push(await scenario(n, attack));
}
const extra = Object.keys(CARDS).filter(name => !["Militia", "Witch", "Moat"].includes(name) &&
  (CARDS[name].type === "Action" || name === "Gardens"));
for (const focus of extra) games.push(await scenario(0, focus));
const child = spawnSync("python3", ["-E", "app/scripts/reference-oracle.py", reference, "--games"], {
  input: JSON.stringify(games), encoding: "utf8", maxBuffer: 2 * 1024 * 1024 });
if (child.status !== 0) throw new Error(child.stderr || "reference_process_failed");
console.log(child.stdout.trim());
