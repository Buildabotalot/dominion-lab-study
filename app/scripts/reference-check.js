import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { newGame, advance, applyAction, inventory, auditView } from "../src/engine.js";
import { CARDS, KINGDOMS } from "../src/cards.js";
import { runtimeSourceDigest } from "../src/source-digest.js";

const reference = process.argv[2];
if (!reference) throw new Error("Supply a checkout of the pinned Pyminion commit in research/pyminion-reference.json.");
const admitted = [...new Set(KINGDOMS.flatMap((k) => k.cards))];
const defaults = { Cellar: { discard: ["Estate", "Copper"] }, Chapel: { trash: ["Estate", "Copper"] },
  Workshop: { gain: ["Silver"] }, Remodel: { trash: ["Estate"], gain: ["Silver"] }, Mine: { trash: ["Copper"], gain: ["Silver"] }, Militia: { discard: ["Estate", "Copper"] } };
function fixture(card, extra = {}) {
  return { name: card, kingdom: [...new Set([card, "Moat", ...admitted])].slice(0, 10), actions: 1,
    players: [{ hand: [card, "Copper", "Estate", "Copper", "Silver"], deck: ["Gold", "Copper", "Estate", "Silver", "Gold", "Copper"], discard: [], play: [] },
      { hand: ["Moat", "Estate", "Copper", "Copper", "Copper"], deck: ["Silver", "Estate"], discard: [], play: [] }],
    plays: CARDS[card].type === "Action" ? [card] : [], ...defaults[card], ...extra };
}
const cases = admitted.map((card) => fixture(card));
for (const card of ["Militia", "Witch"]) cases.push(fixture(card, { name: `${card}: blocked`, block: true }));
cases.push(fixture("Mine", { name: "Mine: decline", trash: [], gain: [] }));
cases.push(fixture("Chapel", { name: "Chapel: decline", trash: [] }));
cases.push(fixture("Cellar", { name: "Cellar: decline", discard: [] }));
cases.push(fixture("Witch", { name: "Witch: empty Curses", supplyOverrides: { Curse: 0 } }));
const merchant = fixture("Merchant", { name: "Merchant: two copies and two Silvers", actions: 2, plays: ["Merchant", "Merchant", "Silver", "Silver"] });
merchant.players[0].hand = ["Merchant", "Merchant", "Silver", "Silver", "Copper"];
cases.push(merchant);
const mineMerchant = fixture("Merchant", { name: "Merchant + Mine: gained Silver is the first Silver", plays: ["Merchant", "Mine", "Silver"], trash: ["Copper"], gain: ["Silver"] });
mineMerchant.players[0].hand = ["Merchant", "Mine", "Copper", "Estate"];
mineMerchant.kingdom = [...new Set(["Merchant", "Mine", ...admitted])].slice(0, 10);
cases.push(mineMerchant);
const emptyDraw = fixture("Smithy", { name: "Smithy: only one card remains to draw" });
emptyDraw.players[0].deck = ["Gold"]; cases.push(emptyDraw);
const emptyRemodel = fixture("Remodel", { name: "Remodel: no card remains to trash" });
emptyRemodel.players[0].hand = ["Remodel"]; emptyRemodel.trash = []; cases.push(emptyRemodel);
const noGain = fixture("Workshop", { name: "Workshop: no affordable pile remains", gain: [] });
// Pinned upstream asserts that one gain is selected even when its legal list is
// empty. Retain this known failure separately; never count it as agreement.
noGain.referenceError = { type: "AssertionError", file: "pyminion/expansions/base.py", line: 362 };
noGain.supplyOverrides = Object.fromEntries(Object.keys(CARDS).filter((c) => CARDS[c].cost <= 4 && (["Copper", "Silver", "Estate", "Curse"].includes(c) || noGain.kingdom.includes(c))).map((c) => [c, 0]));
cases.push(noGain);
for (const count of [9, 10, 20]) {
  const c = fixture("Gardens", { name: `Gardens: ${count} cards` });
  c.players[0].deck = Array(count - c.players[0].hand.length).fill("Copper"); cases.push(c);
}

async function run(c) {
  let s = await newGame({ kingdom: c.kingdom });
  s.players = c.players.map((p) => ({ ...structuredClone(p), turns: 0 }));
  Object.assign(s.supply, c.supplyOverrides); s.events = []; s.ledger = []; s.requests = {};
  s.actions = c.actions; s.buys = 1; s.coins = 0; s.phase = "action"; s.current = 0; s.pending = null;
  s.inventory = inventory(s); await advance(s);
  const reactionFrames = [];
  const act = async (names) => {
    const options = [...s.pending.options];
    const selection = names.map((name) => { const index = options.findIndex((o) => o.card === name || o.action === name); if (index < 0) throw new Error(`${c.name}: unavailable ${name}`); return options.splice(index, 1)[0].id; });
    s = (await applyAction(s, s.pending.actor, { decisionId: s.pending.id, requestId: `ref_${s.ledger.length}`, selection })).state;
  };
  for (const name of c.plays) {
    if (CARDS[name].type === "Treasure" && s.pending.kind === "action") await act(["end"]);
    await act([name]);
    while (!["action", "treasure", "buy", "cleanup"].includes(s.pending.kind)) {
      const kind = s.pending.kind;
      if (kind === "reaction") { reactionFrames.push({ attackerHand: s.players[0].hand.length, coins: s.coins }); await act([c.block ? "block" : "allow"]); }
      else await act(c[["mine", "remodel"].includes(kind) ? "trash" : kind === "cellar" ? "discard" : kind] || []);
    }
  }
  if (c === noGain && (s.players[0].discard.length || s.events.some((e) => e.kind === "gain") || s.pending.kind !== "treasure" || s.result))
    throw new Error("Workshop with no legal gain must continue the current turn without a gain.");
  return { state: { actions: s.actions, buys: s.buys, coins: s.coins,
    players: s.players.map(({ hand, deck, discard, play }) => ({ hand, deck, discard, play })), trash: s.trash, supply: s.supply, scores: auditView(s).scores }, reactionFrames };
}
const local = [];
for (const c of cases) local.push(await run(c));
const child = spawnSync("python3", ["app/scripts/reference-oracle.py", reference], { input: JSON.stringify(cases), encoding: "utf8", maxBuffer: 5 * 1024 * 1024 });
if (child.status !== 0) throw new Error(child.stderr || "Reference process failed");
const external = JSON.parse(child.stdout), mismatches = [], timingDifferences = [], timingFailures = [], referenceLimitations = [], referenceFailures = [];
if (external.length !== cases.length) throw new Error("Reference result count mismatch");
for (let i = 0; i < cases.length; i++) {
  if (external[i].error || cases[i].referenceError) {
    const record = { name: cases[i].name, error: external[i].error ?? null };
    if (cases[i].referenceError && isDeepStrictEqual(external[i].error, cases[i].referenceError)) referenceLimitations.push(record);
    else referenceFailures.push(record);
    continue;
  }
  if (!isDeepStrictEqual(local[i].state, external[i].state)) mismatches.push({ name: cases[i].name, local: local[i].state, reference: external[i].state });
  if (!isDeepStrictEqual(local[i].reactionFrames, external[i].reactionFrames)) timingDifferences.push({ name: cases[i].name, local: local[i].reactionFrames, reference: external[i].reactionFrames });
  // The official rule takes precedence over matching a second implementation:
  // Moat's reaction occurs before the attack's own draw or coin effects.
  const attack = cases[i].plays.find((c) => CARDS[c].attack);
  const expected = attack ? [{ attackerHand: cases[i].players[0].hand.length - 1, coins: 0 }] : [];
  if (!isDeepStrictEqual(local[i].reactionFrames, expected)) timingFailures.push(cases[i].name);
}
const fullGameRun = spawnSync(process.execPath, ["app/scripts/reference-games.js", reference], { encoding: "utf8" });
if (fullGameRun.status !== 0) throw new Error(fullGameRun.stderr || "full_game_reference_failed");
const completeGames = JSON.parse(fullGameRun.stdout);
console.log(`${completeGames.games} complete games, ${completeGames.matchedTurnBoundaries} matched turn boundaries`);
const report = { completeGames, checkedAt: new Date().toISOString(), sourceDigest: await runtimeSourceDigest(), reference: JSON.parse(await readFile("research/pyminion-reference.json", "utf8")),
  cases: cases.length, comparableCases: cases.length - referenceLimitations.length - referenceFailures.length,
  matchingFinalStates: cases.length - mismatches.length - referenceLimitations.length - referenceFailures.length,
  mismatches, timingDifferences, timingFailures, referenceLimitations, referenceFailures,
  scope: "Card-effect fixtures and complete games covering all admitted cards, optional attack reactions, multiple buys and both ending conditions. The engines receive matched choices and chance outcomes. Discard order is normalized at turn boundaries. Independent human review remains open." };
await mkdir("private/conformance", { recursive: true, mode: 0o700 });
await writeFile("private/conformance/report.json", JSON.stringify(report, null, 2), { mode: 0o600 });
console.log(`${report.matchingFinalStates}/${report.comparableCases} comparable final effect states agree; ${referenceLimitations.length} known reference exceptions; ${timingDifferences.length} timing differences; private/conformance/report.json`);
if (mismatches.length || timingFailures.length || referenceFailures.length) process.exitCode = 1;
