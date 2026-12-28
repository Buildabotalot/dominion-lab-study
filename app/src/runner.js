import {
  newGame,
  applyAction,
  observe,
  history,
  auditView,
  assertInvariants,
  ENGINE_VERSION,
} from "./engine.js";
import { KINGDOMS } from "./cards.js";
import { Memory, choose, reflect, BOT_NAMES } from "./agents.js";

async function privateDigest(state) {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(state)),
  );
  return Array.from(new Uint8Array(bytes), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

export function createRun() {
  return {
    id: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    version: ENGINE_VERSION,
    mode: "scripted",
    status: "running",
    agents: BOT_NAMES.map((name, i) => ({
      name,
      style: i === 0 ? "engine" : "money",
      kind: "scripted",
      memory: {},
    })),
    games: [],
    checkpoints: [{ afterGame: 0, memories: [{}, {}] }],
    scheduled: 10,
    costUSD: 0,
    disclaimer:
      "Fixed scripted policies. These results test the environment; they measure neither model performance nor learning.",
  };
}
export async function runGame(
  kingdom,
  first,
  agents,
  { seed, initialState, maxDecisions = 3000, maxTurns = 160, policy = choose } = {},
) {
  let state = initialState
    ? structuredClone(initialState)
    : await newGame({
        kingdom: kingdom.cards,
        names: agents.map((a) => a.name),
        first,
        ...(seed ? { seed } : {}),
      });
  const initial = structuredClone(state),
    memories = agents.map((a) => new Memory(a.memory));
  const requestPrefix = initialState ? `continuation_${crypto.randomUUID()}` : 'step';
  const trace = [],
    timeline = [{ turn: 0, ...auditView(state) }];
  let error = null;
  for (
    let n = 0;
    n < maxDecisions && !state.result && state.turn <= maxTurns;
    n++
  ) {
    const actor = state.pending.actor;
    const view = observe(state, actor),
      events = history(state, actor);
    let answer;
    try {
      answer = await policy(
        structuredClone(view),
        structuredClone(events),
        memories[actor],
        agents[actor].style,
      );
    } catch {
      error = "scripted_policy_error";
      break;
    }
    const before = state.events.length,
      turns = state.players.map((p) => p.turns).join(",");
    try {
      const applied = await applyAction(state, actor, {
        decisionId: view.decision.id,
        requestId: `${requestPrefix}_${n}`,
        selection: answer.selection,
      });
      state = applied.state;
    } catch (e) {
      error = e.message;
      break;
    }
    trace.push({
      step: n,
      actor,
      turn: view.turn,
      kind: view.decision.kind,
      prompt: view.decision.prompt,
      choices: answer.selection.map((id) => view.decision.options.find((o) => o.id === id).label),
      rationale: answer.rationale,
      annotationType: "scripted_rule",
      memoryRead: answer.memoryUsed,
      observation: view,
      eventRange: [before, state.events.length],
    });
    if (turns !== state.players.map((p) => p.turns).join(","))
      timeline.push(auditView(state));
  }
  assertInvariants(state);
  let result = state.result || {
    status: error ? "engine_error" : "truncated",
    reason: error ? "engine_error" : "decision_or_turn_limit",
    winners: [],
    scores: null,
    turns: state.players.map((p) => p.turns),
  };
  // Independent terminal recomputation uses counts and a separate scoring expression.
  const audit = auditView(state);
  const independentScores = audit.decks.map((deck) => {
    const total = Object.values(deck).reduce((a, b) => a + b, 0);
    return (
      (deck.Estate || 0) +
      3 * (deck.Duchy || 0) +
      6 * (deck.Province || 0) -
      (deck.Curse || 0) +
      (deck.Gardens || 0) * Math.floor(total / 10)
    );
  });
  const turns = state.players.map(p => p.turns), best = Math.max(...independentScores);
  const tied = [0, 1].filter(i => independentScores[i] === best);
  const fewestTurns = Math.min(...tied.map(i => turns[i]));
  const independentWinners = tied.filter(i => turns[i] === fewestTurns);
  const scoreVerified = state.result
    ? JSON.stringify(independentScores) === JSON.stringify(state.result.scores) &&
      JSON.stringify(independentWinners) === JSON.stringify(state.result.winners) &&
      JSON.stringify(turns) === JSON.stringify(state.result.turns)
    : null;
  if (scoreVerified === false) {
    error = "independent_score_mismatch";
    result = {
      status: "validation_failed",
      reason: error,
      winners: [],
      scores: null,
      turns: state.players.map((p) => p.turns),
    };
  }
  const review = {
    id: state.id,
    kingdom: structuredClone(kingdom),
    first,
    result,
    trace,
    timeline,
    // Two legal event projections, not a raw omniscient log. No seeds or permutations.
    perspectives: [history(state, 0), history(state, 1)],
    finalMemories: memories.map((m) => m.snapshot()),
    decisions: trace.length,
    checks: { conservation: true, independentScore: scoreVerified },
    error,
  };
  const privateReplay = {
    initial,
    ledger: state.ledger.slice(initial.ledger.length),
    finalDigest: await privateDigest(state),
  };
  // Validate before any postgame feedback enters persistent memory.
  try {
    await replay(privateReplay);
    review.checks.exactReplay = true;
  } catch {
    review.checks.exactReplay = false;
    review.error = "replay_mismatch";
    review.result = {
      status: "validation_failed",
      reason: "replay_mismatch",
      winners: [],
      scores: null,
      turns: result.turns,
    };
  }
  for (let i = 0; i < 2; i++)
    reflect(memories[i], review.result, i, kingdom.name);
  review.finalMemories = memories.map((m) => m.snapshot());
  return { review, privateReplay, memories: memories.map((m) => m.snapshot()) };
}
export async function nextGame(run, options = {}) {
  if (run.status !== "running" || run.games.length >= run.scheduled)
    return { run, privateReplay: null };
  const index = run.games.length;
  const played = await runGame(KINGDOMS[index], index % 2, run.agents, options);
  const next = structuredClone(run);
  next.games.push(played.review);
  next.agents.forEach((a, i) => {
    a.memory = played.memories[i];
  });
  if ([5, 10].includes(next.games.length))
    next.checkpoints.push({
      afterGame: next.games.length,
      memories: structuredClone(played.memories),
    });
  if (played.review.error) next.status = "failed";
  else if (next.games.length === next.scheduled) next.status = "completed";
  return { run: next, privateReplay: played.privateReplay };
}
export async function replay(record) {
  let state = structuredClone(record.initial);
  // A continuation snapshot already contains its accepted prefix. Check it
  // against the idempotency receipts instead of executing those actions again.
  const accepted = new Set();
  for (const entry of state.ledger) {
    const key = `${entry.actor}:${entry.request.requestId}`;
    if (accepted.has(key) || !(await applyAction(state, entry.actor, entry.request)).duplicate)
      throw new Error('Invalid snapshot ledger');
    accepted.add(key);
  }
  for (const entry of record.ledger)
    state = (await applyAction(state, entry.actor, entry.request)).state;
  assertInvariants(state);
  if (record.finalDigest && (await privateDigest(state)) !== record.finalDigest)
    throw new Error("Replay digest mismatch");
  return state;
}
export function summary(run) {
  const totals = [0, 0],
    wins = [0, 0];
  let draws = 0,
    completed = 0;
  for (const g of run.games) {
    if (g.result.status !== "completed") continue;
    completed++;
    if (g.result.winners.length === 2) {
      draws++;
      totals[0] += 0.5;
      totals[1] += 0.5;
    } else {
      const w = g.result.winners[0];
      wins[w]++;
      totals[w]++;
    }
  }
  return {
    id: run.id,
    createdAt: run.createdAt,
    status: run.status,
    mode: run.mode,
    agents: run.agents.map((a) => ({ name: a.name, kind: a.kind })),
    scheduled: run.scheduled,
    played: run.games.length,
    completed,
    unfinished: run.games.length - completed,
    totals,
    wins,
    draws,
    costUSD: run.costUSD ?? 0,
    decisions: run.games.reduce((n, g) => n + g.decisions, 0),
    disclaimer: run.disclaimer,
  };
}
