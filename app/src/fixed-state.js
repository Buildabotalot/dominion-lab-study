// Researcher-only intervention runner. Never register this as a player tool.
import { randomUUID } from 'node:crypto';
import { applyAction, observe, assertInvariants } from './engine.js';
import { makeStream } from './random.js';
import { runGame } from './runner.js';
import { chooseOpponent, ADMITTED_OPPONENT_FAMILIES } from './opponents.js';

export async function compareFixedState(snapshot, { candidates, seeds, profiles, maxDecisions = 3000, maxTurns = 160 } = {}) {
  assertInvariants(snapshot);
  const actor = snapshot.pending?.actor, visible = observe(snapshot, actor), d = visible.decision;
  if (snapshot.result || d?.kind !== 'buy' || !Array.isArray(candidates) || candidates.length < 2 ||
      candidates.length > 12 || new Set(candidates).size !== candidates.length ||
      candidates.some(id => !d.options.some(o => o.id === id))) throw new Error('invalid_fixed_state_candidates');
  if (!Array.isArray(seeds) || seeds.length < 1 || seeds.length > 1000 || new Set(seeds).size !== seeds.length ||
      seeds.some(s => typeof s !== 'string' || !s.length) || !Array.isArray(profiles) || profiles.length !== 2 ||
      profiles.some(p => !ADMITTED_OPPONENT_FAMILIES.includes(p.family))) throw new Error('invalid_rollout_configuration');
  const outcomes = [];
  for (const [replicate, seed] of seeds.entries()) {
    const fixed = structuredClone(snapshot);
    // Preserve the exact hidden state. Only FUTURE shuffle streams vary.
    fixed.rng = await Promise.all([0,1].map(p => makeStream(seed, `state-continuation:${p}`)));
    if (JSON.stringify(observe(fixed, actor)) !== JSON.stringify(visible)) throw new Error('rollout_visibility_changed');
    for (const candidate of candidates) {
      const start = (await applyAction(fixed, actor, { decisionId: d.id,
        requestId: `intervention_${randomUUID()}`, selection: [candidate] })).state;
      const agents = profiles.map(p => ({ name: p.family, style: p.family, memory: {} }));
      const played = await runGame({ id: 'fixed-state', name: 'Fixed-state continuation', cards: snapshot.kingdom }, snapshot.first, agents,
        { initialState: start, maxDecisions, maxTurns,
          policy: (view, events) => chooseOpponent(view, events, profiles[view.you]) });
      const r = played.review.result;
      outcomes.push({ replicate, candidate, status: r.status,
        matchPoints: r.status === 'completed' ? (r.winners.length === 2 ? 0.5 : Number(r.winners.includes(actor))) : null,
        scores: r.scores, turns: r.turns, checks: played.review.checks });
    }
  }
  const rows = candidates.map(id => {
    const values = outcomes.filter(o => o.candidate === id), completed = values.filter(o => o.matchPoints !== null);
    const points = completed.reduce((s,o) => s + o.matchPoints,0);
    return { candidate: id, label: d.options.find(o => o.id === id).label,
      completed: completed.length, scheduled: seeds.length,
      meanMatchPoints: completed.length ? points/completed.length : null,
      missingOutcomeBounds: [points/seeds.length,(points + seeds.length-completed.length)/seeds.length] };
  });
  return { version: 'fixed-state-1', mode: 'scripted_counterfactual', actor,
    information: { observation: visible }, profiles: structuredClone(profiles), rows, outcomes,
    inference: 'Conditional on one exact hidden state and fixed continuation policies. Future shuffles vary; current hidden cards do not. Not an optimal-action oracle or a model-memory result.',
    apiSpendUSD: 0 };
}
