// Researcher-only. Finds buy decisions where the engine can prove the right answer, and grades choices on them.
// A position is kept when some option ends the game this turn. The engine plays each option to the end of the
// turn on a private copy of the state, so every label is exact: win now, lose now, or the game goes on.
// Never register anything here as a player tool. Positions carry only the acting seat's legal view and events.
import { newGame, observe, history, applyAction } from './engine.js';
import { chooseOpponent } from './opponents.js';
import { decksFrom, victoryPoints, fallbackSelection, renderDecision } from './notes-player.js';

let probe = 0;
const act = async (state, actor, decisionId, selection) =>
  (await applyAction(state, actor, { decisionId, requestId: `endgame_probe_${probe++}`, selection })).state;

/** 1, 0.5 or 0 if choosing `optionId` and then ending the turn finishes the game, else null. The input state is not changed. */
export async function settle(state, actor, optionId) {
  const turns = state.players[actor].turns;
  let s = await act(structuredClone(state), actor, observe(state, actor).decision.id, [optionId]);
  while (!s.result && s.pending?.actor === actor && s.players[actor].turns === turns) {
    const decision = observe(s, actor).decision;
    s = await act(s, actor, decision.id, fallbackSelection(decision));
  }
  if (!s.result) return null;
  return s.result.winners.length > 1 ? 0.5 : s.result.winners[0] === actor ? 1 : 0;
}

/**
 * Label one buy decision. Returns null unless the choice is provably decisive:
 *   win_now:  at least one option wins on the spot. Correct = every option that does.
 *   dont_end: every option that ends the game loses, and at least one option keeps the game going. Correct = those.
 * Positions with an immediate tie are skipped, because their best move is not provable.
 */
export async function labelPosition(state, actor) {
  const view = observe(state, actor), decision = view.decision;
  if (decision?.kind !== 'buy' || decision.max !== 1) return null;
  // Cheap screen: the game can only end this turn if the last Province, or a third empty pile, is within reach.
  const piles = Object.values(view.supply);
  if (view.supply.Province > view.buys && piles.filter((n) => n === 0).length + piles.filter((n) => n > 0 && n <= view.buys).length < 3) return null;
  const outcomes = {};
  for (const option of decision.options) outcomes[option.id] = await settle(state, actor, option.id);
  const values = Object.values(outcomes);
  if (values.every((v) => v === null) || values.includes(0.5)) return null;
  const wins = decision.options.filter((o) => outcomes[o.id] === 1).map((o) => o.id);
  const goesOn = decision.options.filter((o) => outcomes[o.id] === null).map((o) => o.id);
  const kind = wins.length ? 'win_now' : goesOn.length ? 'dont_end' : null;
  if (!kind || (kind === 'win_now' && wins.length === decision.options.length)) return null;
  const events = history(state, actor), decks = decksFrom(events);
  return { kind, correct: kind === 'win_now' ? wins : goesOn, outcomes, view, events,
    features: { coins: view.coins, provinces: view.supply.Province, lead: victoryPoints(decks[actor]) - victoryPoints(decks[1 - actor]) } };
}

/** Play one scripted game and return every provable position either seat faced. */
export async function harvestGame({ id, kingdom, seed, first, profiles }) {
  let state = await newGame({ kingdom, names: ['Player', 'Opponent'], first, seed });
  const found = [];
  for (let n = 0; n < 3000 && !state.result; n++) {
    const actor = state.pending.actor, view = observe(state, actor), events = history(state, actor);
    if (view.decision.kind === 'buy') {
      const position = await labelPosition(state, actor);
      if (position) found.push({ id: `${id}:${found.length}`, source: id, ...position });
    }
    const answer = chooseOpponent(structuredClone(view), structuredClone(events), profiles[actor]);
    state = await act(state, actor, view.decision.id, answer.selection);
  }
  return found;
}

/**
 * Match each dont_end position with a win_now position that looks alike (same coins, same Provinces left).
 * A pair looks the same on the surface and has opposite right answers, so a fixed habit cannot get both.
 */
export function pairPositions(positions) {
  const key = (p) => `${p.features.coins}|${p.features.provinces}`;
  const pool = new Map();
  for (const p of positions.filter((x) => x.kind === 'win_now')) pool.set(key(p), [...(pool.get(key(p)) ?? []), p]);
  const pairs = [];
  for (const p of positions.filter((x) => x.kind === 'dont_end')) {
    const partner = pool.get(key(p))?.shift();
    if (partner) pairs.push([p, partner]);
  }
  return pairs.flatMap(([a, b], i) => [{ ...a, pair: i }, { ...b, pair: i }]);
}

/** The task as the model sees it: the same prompt as live play, with an empty notebook. */
export const positionMessages = (position) => renderDecision(position.view, position.events, '');

/** 1 when the chosen option is provably right, else 0. An unusable reply (null) scores 0. */
export const gradePosition = (position, optionId) => (position.correct.includes(optionId) ? 1 : 0);

/** Accuracy by kind, and the share of pairs with both halves right. */
export function summarizePositions(rows) {
  const mean = (list) => (list.length ? list.reduce((a, r) => a + r.correct, 0) / list.length : null);
  const byPair = new Map();
  for (const r of rows) byPair.set(r.pair, [...(byPair.get(r.pair) ?? []), r.correct]);
  const complete = [...byPair.values()].filter((v) => v.length === 2);
  return { positions: rows.length, win_now: mean(rows.filter((r) => r.kind === 'win_now')), dont_end: mean(rows.filter((r) => r.kind === 'dont_end')),
    pairs: complete.length, both_right: complete.length ? complete.filter((v) => v[0] + v[1] === 2).length / complete.length : null };
}
