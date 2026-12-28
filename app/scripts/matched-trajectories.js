// Researcher-only offline replay. No player transport or journal writer is opened.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { ModelRuntime, reviewOf } from "../src/model-runtime.js";
import { applyAction, assertInvariants, newGame, observe } from "../src/engine.js";
import { forkSession, newSession, sessionSettings } from "../src/agent-session.js";
import { MockTransport } from "../src/mock-provider.js";
import { matchedMenu } from "../src/matched-menu.js";
import { buildRequest } from "../src/openai-provider.js";
import { auditView } from "../src/engine.js";
import { playSummary } from "./muse-matched.js";

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function equalData(actual, expected, label) {
  if (digest(actual) !== digest(expected)) throw Error(label);
}

// Expand the convenience action so equivalent single and bulk treasure plays align.
export async function replayDecisions(initial, ledger, trace) {
  let state = initial, cursor = 0;
  const atoms = [];
  const first15 = auditView(initial).scores.map(score => score >= 15 ? 0 : null);
  for (const [step, decision] of trace.entries()) {
    const {actor, callId, macro, choices} = decision;
    assert.equal(decision.step, step);
    const begin = state.events.length;
    equalData(decision.observation, observe(state, actor), "trace observation differs from seat view");
    assert.equal(decision.turn, state.turn);
    assert.equal(decision.kind, state.pending.kind);
    assert.equal(decision.prompt, state.pending.prompt);
    const count = macro ? choices.length : 1;
    assert.ok(count > 0);
    for (let i = 0; i < count; i++) {
      const entry = ledger[cursor++];
      assert.ok(entry && entry.actor === actor && state.pending.actor === actor, "actor or ledger mismatch");
      const request = entry.request, view = observe(state, actor), menu = view.decision;
      assert.equal(request.requestId, macro ? callId + "_" + (i + 1) : callId);
      assert.equal(request.decisionId, menu.id);
      if (macro) assert.equal(menu.kind, "treasure");
      const labels = request.selection.map(id => {
        const option = menu.options.find(o => o.id === id);
        assert.ok(option, "action outside legal menu");
        return option.label;
      });
      equalData(labels, macro ? [choices[i]] : choices, "trace choices differ from executed selection");
      const {gameId, decision: {id, ...publicMenu}, ...publicView} = view;
      atoms.push({view: digest([publicView, publicMenu]), actor, turn:view.turn, kind:menu.kind, step,
        selection:request.selection, labels});
      const applied = await applyAction(state, actor, request);
      assert.equal(applied.duplicate, false);
      if (first15.includes(null)) {
        const scores = auditView(applied.state).scores;
        for (const seat of [0,1]) if (first15[seat] === null && scores[seat] >= 15)
          first15[seat] = state.players[seat].turns + Number(state.current === seat);
      }
      state = applied.state;
      assertInvariants(state);
    }
    equalData(decision.eventRange, [begin, state.events.length], "trace event range mismatch");
  }
  assert.equal(cursor, ledger.length, "unattributed engine transition");
  return {state, atoms, first15};
}

export function firstDifference(memory, fresh) {
  for (let i = 0; i < Math.min(memory.length, fresh.length); i++) {
    const m = memory[i], f = fresh[i];
    assert.equal(m.view, f.view, "paired observations diverged before recorded actions did");
    if (JSON.stringify(m.selection) !== JSON.stringify(f.selection))
      return {commonActions:i, kind:m.kind, actor:m.actor, turn:m.turn,
        memory:m.labels, fresh:f.labels, memoryStep:m.step, freshStep:f.step,
        sameLabels:JSON.stringify(m.labels) === JSON.stringify(f.labels)};
  }
  return {commonActions:Math.min(memory.length, fresh.length), end:memory.length === fresh.length ? "identical" : "shorter recorded prefix"};
}

export async function auditAttempt(directory, init, row, recorded, parent, strict) {
  const {attempt, checkpoint} = recorded, seat = row.learnerSeat;
  const sessions = [0, 1].map(() => newSession(row.model, sessionSettings(init.provenance.specification)));
  if (row.preparation === "live_experienced" && parent) sessions[seat] = forkSession(parent);
  sessions[seat].winSeries = true;
  if (strict) sessions[seat].matchedSeries = true;
  const gameDir = path.join(directory, "games", row.id);
  const phases = new Map();
  let previousBoard, rejected = 0, menuPicks = 0, menu, proposed;
  const source = init.provenance.priorGameSources?.[row.id] ?? init.provenance.sourceDigest;
  const game = await ModelRuntime.inspect(gameDir, source, async (event, state) => {
    if (event.type === "init") {
      const expected = await newGame({id:event.initial.id, seed:row.seed, first:row.first,
        kingdom:init.manifest.kingdom.cards, names:["Player 1","Player 2"]});
      equalData(event.initial, expected, "initial deal differs from manifest");
      equalData(event.sessions, sessions, "learner or opponent started with unexpected memory");
      equalData(event.config.policies[1-seat], new MockTransport("money",undefined,row.opponent).policy, "opponent policy changed");
      assert.equal(event.config.transportSources[1-seat], "scripted_mock");
      assert.equal(event.config.transportSources[seat], init.execution.inferenceSource);
    }
    if (event.type === "reserve") {
      phases.set(event.id, state.status);
      if (strict) {
        const compactOnly = event.body.tools.length === 1 && event.body.tools[0].name === "context_compact";
        equalData(event.body, buildRequest(state.sessions[event.actor], {compactOnly, reflecting:state.status === "reflecting"}),
          "recorded request differs from reconstructed seat context");
      }
      menu = strict && event.actor === seat && state.config.transportKinds[seat] === "openrouter" ? matchedMenu(event.body) : null;
      proposed = null;
    }
    if (event.type === "response" && !event.response.error)
      proposed = event.response.output.find(item => item.type === "function_call");
    if (event.type === "dispatch" && !state.lastReceipt.result.error && menu && proposed &&
        ["game_act","game_select","game_play_treasures"].includes(proposed.name)) {
      const args = JSON.parse(proposed.arguments);
      assert.ok([...menu.moves.values()].some(move => move.name === proposed.name && digest(move.args) === digest(args)),
        "dispatched move absent from provider menu");
      menuPicks++;
    }
    if (event.type === "reject_player_reply" || (event.type === "dispatch" && state.lastReceipt.result.error)) {
      assert.equal(state.game, previousBoard, "rejected call changed board");
      rejected++;
    }
    previousBoard = state.game;
  });
  const review = reviewOf(game);
  equalData(JSON.parse(await readFile(path.join(gameDir,"review.json"),"utf8")), review, "saved review differs from journal");
  equalData(attempt.result, review.result, "attempt outcome differs from replay");
  equalData(attempt.checks, review.checks, "attempt validation differs from replay");
  assert.equal(attempt.runtimeStatus, game.status);
  assert.equal(attempt.costUpperMicros, game.budget.spentUpperMicros);
  assert.equal(attempt.calls, game.callCount);
  assert.equal(attempt.decisions, review.trace.length);
  assert.equal(Object.keys(game.budget.reservations).length, 0);
  equalData(attempt.usageBySeat, [0,1].map(actor => game.costs.filter(c=>c.actor===actor).reduce(
    (totals,c)=>({inputTokens:totals.inputTokens+c.inputTokens,outputTokens:totals.outputTokens+c.outputTokens}),
    {inputTokens:0,outputTokens:0})), "reported usage differs from settled responses");
  if (row.preparation === "live_experienced" && ["finished","protocol_forfeit"].includes(game.status))
    equalData(checkpoint, game.sessions[seat], "continuing checkpoint differs from game");
  else assert.equal(checkpoint, undefined);
  if (attempt.result.status === "completed")
    assert.ok(review.checks.exactReplay && review.checks.independentScore && review.checks.conservation);
  const {state, atoms, first15} = await replayDecisions(game.initial, game.game.ledger, review.trace);
  equalData(state, game.game, "final trajectory mismatch");
  if (review.result.status === "completed") {
    const scores = auditView(state).decks.map(deck => {
      const cards = Object.values(deck).reduce((sum,n)=>sum+n,0);
      return (deck.Estate ?? 0) + 3*(deck.Duchy ?? 0) + 6*(deck.Province ?? 0)
        + (deck.Gardens ?? 0)*Math.floor(cards/10) - (deck.Curse ?? 0);
    });
    const turns = state.players.map(p=>p.turns);
    const leaders = [0,1].filter(i=>scores[i]===Math.max(...scores));
    const winners = leaders.filter(i=>turns[i]===Math.min(...leaders.map(j=>turns[j])));
    equalData([scores,turns,winners], [review.result.scores,review.result.turns,review.result.winners], "terminal score or tiebreak mismatch");
  }
  const reads = review.memoryEvents.filter(e => e.actor === seat && !e.result.error).flatMap(e => {
    const refs = e.tool === "memory_search" ? e.result.matches.filter(m => m.text?.length) :
      e.tool === "memory_read" && e.result.text?.length ? [{name:e.args.name,version:e.result.version}] : [];
    return refs.length ? [{phase:phases.get(e.callId), prior:refs.some(r => sessions[seat].fileVersions[r.name] === r.version)}] : [];
  });
  assert.equal(attempt.memoryRetrievalsBySeat[seat], reads.length);
  const decisions = review.trace.filter(d => d.actor === seat);
  const purchases = {};
  for (const d of decisions.filter(d => d.kind === "buy")) for (const choice of d.choices)
    purchases[choice] = (purchases[choice] ?? 0) + 1;
  const actions = decisions.map(d => ({step:d.step, turn:d.turn, ownTurnsCompleted:d.observation.players[seat].turns,
    kind:d.kind, menu:d.observation.decision.options.map(o=>o.label), choices:d.choices, notes:d.decisionNotes,
    reads:d.memoryReads}));
  const {opening, firstProvinceBuyTurn, choicesAfterRetrieval} = playSummary(row,review);
  return {atoms, actions, metrics:{opening, firstProvinceBuyTurn, first15VPTurn:first15[seat], choicesAfterRetrieval, purchases,
    inheritedFiles:Object.keys(sessions[seat].files).length, inheritedItems:sessions[seat].items.length,
    textRetrievals:reads.length, playingRetrievals:reads.filter(r=>r.phase==="playing").length,
    priorPlayingRetrievals:reads.filter(r=>r.phase==="playing" && r.prior).length,
    annotatedDecisions:actions.filter(d=>d.notes.length).length, learnerDecisions:actions.length,
    inputTokens:attempt.usageBySeat[seat].inputTokens, outputTokens:attempt.usageBySeat[seat].outputTokens,
    atomicActions:atoms.length, menuPicks, rejected, costUpperMicros:attempt.costUpperMicros}};
}
