import { randomUUID, createHash } from "node:crypto";
import { newGame, observe, history, applyAction, auditView, assertInvariants, ENGINE_VERSION } from "./engine.js";
import { replay } from "./runner.js";
import { newSession, forkSession, appendFrame, sessionTool, sessionSettings } from "./agent-session.js";
import { parseTool, ProtocolError } from "./player-tools.js";
import { buildRequest, replayableOutput, usageOf, MODEL_IDS, transportSource } from "./openai-provider.js";
import { MockTransport } from "./mock-provider.js";
import { newBudget, reserve, settle, estimateCost } from "./budget-ledger.js";
import { PrivateJournal } from "./private-journal.js";
import { runtimeSourceDigest } from "./source-digest.js";

const copy = (v) => structuredClone(v);
const hash = (v) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
export const RUNTIME_VERSION = "model-runtime-1";
export function runtimeConfig(overrides = {}) {
  return {
    version: RUNTIME_VERSION, paidExecution: false, accessVerified: false, environmentReviewed: false,
    limitMicros: 0, maxCallsPerDecision: 12, maxInvalids: 2, reflectionCalls: 4,
    maxDecisions: 3000, maxTurns: 160, prices: {}, ...overrides,
  };
}
function validateConfig(config) {
  if (config.version !== RUNTIME_VERSION) throw new Error("runtime_version_changed");
  for (const key of ["maxCallsPerDecision", "maxInvalids", "reflectionCalls", "maxDecisions", "maxTurns"])
    if (!Number.isSafeInteger(config[key]) || config[key] < 1) throw new Error("invalid_limits");
  newBudget(config.limitMicros);
}

// A paid response can end optional reflection in prose. Only accept the end of
// the window on a verified terminal board, after the bill has been settled.
function endedReflectionInProse(d) {
  const p = d.pending, reply = p?.response?.rejectedReply;
  return p?.phase === "reflecting" && d.sessions[p.actor].winSeries === true &&
    ["reflecting", "paused"].includes(d.status) && (d.status !== "paused" || d.error === "incomplete_response") &&
    p.response?.error === "incomplete_response" && reply?.finishReason === "stop" &&
    typeof reply.text === "string" && !!reply.text.trim() && Array.isArray(reply.calls) && reply.calls.length === 0 &&
    !p.body.tools.every(t => t.name === "context_compact") && !d.budget.breached &&
    Object.keys(d.budget.reservations).length === 0 && d.game.result?.status === "completed" &&
    d.checks?.exactReplay && d.checks?.independentScore && d.checks?.conservation;
}

function rejectablePlayerReply(d) {
  const p = d.pending;
  // Transport, model, pricing and billing failures remain infrastructure pauses.
  if (!p || !d.sessions[p.actor].matchedSeries || d.budget.breached ||
      Object.keys(d.budget.reservations).length || !["playing", "reflecting"].includes(d.status)) return false;
  const response = p.response;
  return ["invalid_call_count", "duplicate_call_id"].includes(response?.error) ||
    (response?.error === "incomplete_response" && ["stop", "tool_calls", "length"].includes(response.rejectedReply?.finishReason));
}

async function reduce(previous, event) {
  if (event.type === "init") {
    if (previous) throw new Error("duplicate_initialization");
    validateConfig(event.config);
    return { version: RUNTIME_VERSION, config: copy(event.config), budget: newBudget(event.config.limitMicros),
      initial: copy(event.initial), game: copy(event.initial), sessions: copy(event.sessions), initialSessionsDigest: hash(event.sessions),
      kingdom: copy(event.kingdom), first: event.first, pending: null, status: "playing", error: null,
      trace: [], timeline: [auditView(event.initial)], gameIndex: 0, callCount: 0,
      costs: [], memoryEvents: [], reflectionCounts: [0, 0], checks: null, games: [] };
  }
  if (!previous || previous.version !== RUNTIME_VERSION) throw new Error("runtime_version_changed");
  // Detach mutable records; the rules kernel clones the game for accepted moves.
  const d = { ...previous, sessions: copy(previous.sessions), budget: copy(previous.budget), pending: copy(previous.pending),
    trace: previous.trace.slice(), timeline: previous.timeline.slice(), costs: previous.costs.slice(),
    reflectionCounts: [...previous.reflectionCounts], games: previous.games.slice(), memoryEvents: previous.memoryEvents.slice() };
  const s = d.sessions[event.actor];
  if (event.type === "frame") {
    appendFrame(s, observe(d.game, event.actor), history(d.game, event.actor));
    s.decisionCalls = 0; s.invalids = 0;
  } else if (event.type === "reserve") {
    if (d.pending) throw new Error("pending_call_exists");
    reserve(d.budget, event.id, event.amount);
    d.pending = { id: event.id, actor: event.actor, phase: d.status, body: copy(event.body), tokens: event.tokens, mock: event.mock,
      inferenceSource: d.config.transportSources?.[event.actor] ?? "unverified", response: null };
    d.callCount++; s.calls++; s.decisionCalls++; s.lastInputTokens = event.tokens;
    if (d.status === "reflecting") d.reflectionCounts[event.actor]++;
  } else if (event.type === "response") {
    if (!d.pending || d.pending.id !== event.id || d.pending.response) throw new Error("unexpected_response");
    settle(d.budget, event.id, event.cost);
    d.sessions[d.pending.actor].lastInputTokens = event.response.usage.inputTokens;
    d.pending.response = copy(event.response);
    const actor = d.pending.actor;
    d.costs.push({ id: event.id, actor: d.pending.actor, ...event.response.usage, returnedModel: event.response.returnedModel, costUpperMicros: event.cost, mock: d.pending.mock });
    // A settled multi-call reply in optional reflection has no effect on a validated win.
    // Keep the rejected response in the journal, execute none of its calls and close that seat's window.
    if (d.status === "reflecting" && d.sessions[actor].winSeries && !d.budget.breached &&
        event.response.error === "invalid_call_count" && d.checks?.exactReplay && d.checks?.independentScore && d.checks?.conservation) {
      d.reflectionRejections = (d.reflectionRejections ?? 0) + 1;
      d.sessions[actor].reflectionDone = true;
      d.pending = null;
    }
  } else if (event.type === "dispatch") {
    const p = d.pending;
    if (!p?.response || p.id !== event.id || p.response.error) throw new Error("invalid_dispatch");
    const session = d.sessions[p.actor], output = p.response.output;
    const calls = output.filter((i) => i.type === "function_call");
    if (calls.length !== 1) throw new Error("invalid_call_count");
    const call = calls[0];
    session.items.push(...copy(output));
    let result, compacted = false, args, before;
    try {
      if (!p.body.tools.some((t) => t.name === call.name)) throw new ProtocolError("tool_not_allowed");
      args = parseTool(call.name, call.arguments);
      before = args.name ? session.files[args.name] ?? null : null;
      if (call.name === "game_select") {
        const decision = session.frame?.observation?.decision, selected = session.frame?.selected ?? [];
        if (!session.matchedSeries || d.status !== "playing" || !decision || d.game.pending?.actor !== p.actor ||
            d.game.pending.id !== args.decisionId || decision.id !== args.decisionId ||
            selected.length + 1 >= decision.max || selected.includes(args.optionId) || !decision.options.some(o => o.id === args.optionId))
          throw new ProtocolError("invalid_selection");
        session.frame.selected = [...selected, args.optionId];
        session.decisionCalls--; // Bounded by the number of distinct visible cards.
        result = { selected: session.frame.selected };
      } else if (["game_act", "game_play_treasures"].includes(call.name)) {
        if (d.status !== "playing") throw new ProtocolError("not_playing");
        const view = observe(d.game, p.actor), before = d.game.events.length, turns = d.game.turn;
        let chosen;
        if (call.name === "game_play_treasures") {
          if (view.decision?.id !== args.decisionId || view.decision?.kind !== "treasure") throw new ProtocolError("stale_or_unauthorized");
          let next = d.game; chosen = [];
          while (next.pending?.actor === p.actor && next.pending.kind === "treasure") {
            const option = next.pending.options.find((o) => o.card);
            if (!option) break;
            chosen.push(option.card);
            next = (await applyAction(next, p.actor, { decisionId: next.pending.id, requestId: `${p.id}_${chosen.length}`, selection: [option.id] })).state;
          }
          d.game = next; result = { accepted: true, decisionId: args.decisionId, played: chosen.length };
        } else {
          const applied = await applyAction(d.game, p.actor, { ...args, requestId: p.id });
          d.game = applied.state; result = applied.response;
          chosen = args.selection.map((id) => view.decision.options.find((o) => o.id === id).label);
        }
        const notes = output.flatMap((item) => item.type === "message"
          ? item.content.filter((c) => c.type === "output_text").map((c) => ({ source: "assistant_text", text: c.text }))
          : item.type === "reasoning" ? item.summary.map((c) => ({ source: "provider_summary", text: c.text })) : []);
        d.trace.push({ step: d.trace.length, callId: p.id, actor: p.actor, turn: view.turn, kind: view.decision.kind,
          prompt: view.decision.prompt, choices: chosen, macro: call.name === "game_play_treasures",
          observation: view, eventRange: [before, d.game.events.length],
          rationale: notes.length ? notes.map((n) => `[${n.source}] ${n.text}`).join("\n") : "No decision annotation provided. See the recorded tool and memory operations.",
          decisionNotes: notes, annotationCaveat: "Visible self-reports and provider summaries are not verified reasoning or evidence of causation.",
          annotationType: p.mock || p.inferenceSource === "injected_http_fixture" ? "mock_provider" : p.inferenceSource === "remote_api" ? "model_action" : "unverified_provider",
          memoryRead: [...new Set(session.readsSinceAction.map((r) => r.name))], memoryReads: copy(session.readsSinceAction) });
        session.readsSinceAction = [];
        if (d.game.turn !== turns || d.game.result) d.timeline.push(auditView(d.game));
      } else if (call.name === "game_observe") result = observe(d.game, p.actor);
      else if (call.name === "game_history") {
        const events = history(d.game, p.actor, args.cursor).slice(0, 50);
        result = { events, nextCursor: args.cursor + events.length, hasMore: args.cursor + events.length < d.game.events.length };
      } else if (call.name === "session_done") {
        if (d.status !== "reflecting") throw new ProtocolError("not_reflecting");
        session.reflectionDone = true; result = { ok: true };
      } else {
        result = sessionTool(session, call.name, args);
        compacted = call.name === "context_compact";
      }
    } catch (e) {
      if (!(e instanceof ProtocolError) && !["invalid_action", "request_conflict", "stale_or_unauthorized"].includes(e.code)) throw e;
      result = { error: e.code }; session.invalids++;
    }
    // Compaction deliberately discards the closed native chain. Keep the complete
    // call/result in the private journal, not an orphaned tool output in context.
    if (!compacted) session.items.push({ type: "function_call_output", call_id: call.call_id, output: JSON.stringify(result) });
    if (call.name === "game_select" && !result.error) session.items.push({ role: "user", content: JSON.stringify(session.frame) });
    if (call.name.startsWith("memory_") || call.name === "context_compact") {
      d.memoryEvents.push({ callId: p.id, actor: p.actor, tool: call.name, args: copy(args ?? {}), result: copy(result),
        ...(call.name === "memory_write" || call.name === "memory_delete" ? { before, after: session.files[args?.name] ?? null } : {}) });
      if (!result.error && call.name === "memory_read" && result.found && result.text.length) session.readsSinceAction.push({ name: args.name, version: result.version, offset: args.offset, nextOffset: result.nextOffset });
      if (!result.error && call.name === "memory_search") session.readsSinceAction.push(...result.matches.map(({ name, version, offset }) => ({ name, version, offset })));
    }
    d.lastReceipt = { id: p.id, actor: p.actor, name: call.name, result: copy(result), compacted };
    d.pending = null;
    if (session.invalids >= d.config.maxInvalids) { d.status = "protocol_forfeit"; d.error = "invalid_output_limit"; }
  } else if (event.type === "reject_player_reply") {
    if (!rejectablePlayerReply(d) || d.pending.id !== event.id) throw new Error("invalid_player_rejection");
    const session = d.sessions[d.pending.actor];
    if (d.status === "reflecting") {
      session.reflectionDone = true;
      d.reflectionRejections = (d.reflectionRejections ?? 0) + 1;
    } else {
      session.invalids++;
      session.items.push({ role: "user", content: "Your reply could not be used. Make exactly one of the listed tool calls with arguments matching its schema." });
      if (session.invalids >= d.config.maxInvalids) { d.status = "protocol_forfeit"; d.error = "invalid_output_limit"; }
    }
    d.pending = null;
  } else if (event.type === "close_prose_reflection") {
    if (!endedReflectionInProse(d) || d.pending.id !== event.id) throw new Error("invalid_reflection_close");
    d.sessions[d.pending.actor].reflectionDone = true;
    d.reflectionRejections = (d.reflectionRejections ?? 0) + 1;
    d.pending = null; d.error = null; d.status = "reflecting";
  } else if (event.type === "pause") { d.status = "paused"; d.error = event.reason; }
  else if (event.type === "retry_uncertain") {
    if (d.status !== "paused" || d.error !== "uncertain_provider_charge" || !d.pending || d.pending.response) throw new Error("no_uncertain_request");
    // Keep the old reservation. A retry can be billed in addition to the lost call.
    d.status = d.pending.phase; d.pending = null; d.error = null;
  }
  else if (event.type === "forfeit") { d.status = "protocol_forfeit"; d.error = event.reason; }
  else if (event.type === "terminal") {
    d.checks = copy(event.checks); d.status = event.ok ? "reflecting" : "validation_failed";
    d.error = event.ok ? null : "validation_failed";
    if (event.ok) for (let actor = 0; actor < 2; actor++) {
      appendFrame(d.sessions[actor], observe(d.game, actor), history(d.game, actor));
      d.sessions[actor].items.push({ role: "user", content: "The result has been validated. Review your own experience, update your private files if useful, then call session_done. This is the bounded postgame reflection window." });
      d.sessions[actor].decisionCalls = 0; d.sessions[actor].invalids = 0;
    }
  } else if (event.type === "reflection_end") d.sessions[event.actor].reflectionDone = true;
  else if (event.type === "finished") d.status = "finished";
  else if (event.type === "truncated") { d.status = "truncated"; d.error = "turn_or_decision_limit"; }
  else if (event.type === "next_game") {
    if (d.status !== "finished" || d.pending) throw new Error("game_not_finished");
    d.games.push(reviewOf(d)); d.gameIndex++;
    d.initial = copy(event.initial); d.game = copy(event.initial); d.kingdom = copy(event.kingdom); d.first = event.first;
    d.sessions = d.sessions.map((x) => forkSession(x));
    d.trace = []; d.memoryEvents = []; d.timeline = [auditView(d.game)]; d.reflectionCounts = [0, 0];
    d.status = "playing"; d.checks = null; d.error = null;
  } else throw new Error("unknown_journal_event");
  return d;
}

async function checkGame(data) {
  assertInvariants(data.game);
  const reconstructed = await replay({ initial: data.initial, ledger: data.game.ledger });
  const exactReplay = hash(reconstructed) === hash(data.game);
  const decks = auditView(data.game).decks;
  const scores = decks.map((d) => (d.Estate || 0) + 3 * (d.Duchy || 0) + 6 * (d.Province || 0) - (d.Curse || 0) + (d.Gardens || 0) * Math.floor(Object.values(d).reduce((a, b) => a + b, 0) / 10));
  const turns = data.game.players.map((p) => p.turns), best = Math.max(...scores);
  const tied = [0, 1].filter((i) => scores[i] === best), least = Math.min(...tied.map((i) => turns[i]));
  const winners = tied.filter((i) => turns[i] === least);
  const independentScore = JSON.stringify(scores) === JSON.stringify(data.game.result.scores) && JSON.stringify(winners) === JSON.stringify(data.game.result.winners) && JSON.stringify(turns) === JSON.stringify(data.game.result.turns);
  return { exactReplay, independentScore, conservation: true };
}
export function reviewOf(data) {
  const validated = data.checks?.exactReplay && data.checks?.independentScore;
  const result = validated ? copy(data.game.result) : { status: data.status, reason: data.error, winners: [], scores: null, turns: data.game.players.map((p) => p.turns) };
  return { id: data.game.id, kingdom: copy(data.kingdom), first: data.first, result,
    trace: copy(data.trace), timeline: copy(data.timeline), perspectives: [history(data.game, 0), history(data.game, 1)],
    finalMemories: data.sessions.map((s) => copy(s.files)), decisions: data.trace.length, checks: copy(data.checks), error: data.error,
    runtimeStatus: data.status, memoryEvents: copy(data.memoryEvents), costUpperMicros: data.budget.spentUpperMicros, costIsCumulative: true,
    inferenceSources: copy(data.config.transportSources ?? ["unverified", "unverified"]) };
}

export class ModelRuntime {
  #journal; #transports; #queue = Promise.resolve();
  constructor(journal, transports) { this.#journal = journal; this.#transports = [...transports]; }
  static async inspect(directory, sourceDigest, visit) {
    return PrivateJournal.inspect(directory, async (data, event) => {
      if (event.type === "init" && event.sourceDigest !== sourceDigest) throw new Error("source_changed");
      const next = await reduce(data, event);
      if (visit) await visit(event, next);
      return next;
    });
  }
  static async open(directory, { transports, kingdom, first = 0, sessions, config = runtimeConfig(), seed, initialState, recoverDeadLock = false } = {}) {
    if (!Array.isArray(transports) || transports.length !== 2 || transports.some((t) => !["mock", "openai", "openrouter"].includes(t.kind))) throw new Error("transports_required");
    const policies = transports.map(t => t instanceof MockTransport ? t.policy : null);
    const sourceDigest = await runtimeSourceDigest();
    const journal = await PrivateJournal.open(directory, (data, event) => {
      if (event.type === "init" && event.sourceDigest !== sourceDigest) throw new Error("source_changed");
      return reduce(data, event);
    }, { recoverDeadLock });
    try {
      if (!journal.data) {
        if (!kingdom) throw new Error("kingdom_required");
        const initial = initialState ? copy(initialState) : await newGame({ kingdom: kingdom.cards, names: ["Player 1", "Player 2"], first, ...(seed !== undefined ? { seed } : {}) });
        assertInvariants(initial);
        if (initial.version !== ENGINE_VERSION || JSON.stringify(initial.names) !== '["Player 1","Player 2"]' || JSON.stringify(initial.kingdom) !== JSON.stringify(kingdom.cards)) throw new Error("initial_state_metadata_mismatch");
        const ss = sessions ?? [newSession(), newSession()];
        if (ss.length !== 2) throw new Error("two_sessions_required");
        for (const s of ss) {
          sessionSettings(s);
          if (!MODEL_IDS.includes(s.model) || s.effort !== "medium" || !Number.isSafeInteger(s.maxInputTokens) || s.maxInputTokens < 2000 ||
              !Number.isSafeInteger(s.compactAtTokens) || s.compactAtTokens <= 0 || s.compactAtTokens >= s.maxInputTokens ||
              !Number.isSafeInteger(s.maxOutputTokens) || s.maxOutputTokens < 1 || s.maxOutputTokens > 16000) throw new Error("invalid_session_settings");
        }
        await journal.commit({ type: "init", sourceDigest, config: { ...config, policies, transportKinds: transports.map((t) => t.kind), transportSources: transports.map(transportSource) }, initial, sessions: ss, kingdom, first });
      }
      if (journal.data.version !== RUNTIME_VERSION) throw new Error("runtime_version_changed");
      if (JSON.stringify(journal.data.config.transportKinds) !== JSON.stringify(transports.map((t) => t.kind))) throw new Error("transport_changed");
      if (JSON.stringify(journal.data.config.transportSources) !== JSON.stringify(transports.map(transportSource))) throw new Error("transport_source_changed");
      if (hash(journal.data.config.policies) !== hash(policies)) throw new Error("transport_policy_changed");
      return new ModelRuntime(journal, transports);
    } catch (e) { await journal.close(); throw e; }
  }
  // Researcher-only: never passed as a capability to a model.
  snapshot() { return this.#journal.data; }
  checkpoints() { return this.#journal.data.sessions.map((s) => copy(s)); }
  review() { return reviewOf(this.#journal.data); }
  close() { return this.#queue.then(() => this.#journal.close()); }
  #exclusive(fn) {
    const result = this.#queue.then(fn); this.#queue = result.catch(() => {}); return result;
  }
  step() { return this.#exclusive(() => this.#step()); }
  async #step() {
    let d = this.#journal.data;
    if (endedReflectionInProse(d)) {
      await this.#journal.commit({ type: "close_prose_reflection", id: d.pending.id });
      return { status: "reflecting" };
    }
    if (!["playing", "reflecting"].includes(d.status)) return { status: d.status };
    if (d.pending) {
      if (rejectablePlayerReply(d)) return this.#rejectReply(d.pending.id);
      if (!d.pending.response) return this.#pause("uncertain_provider_charge");
      if (d.pending.response.error || d.budget.breached) return this.#pause(d.pending.response.error || "budget_reservation_exceeded");
      return this.#dispatch();
    }
    if (d.status === "playing" && d.game.result) {
      let checks;
      try { checks = await checkGame(d); } catch { checks = { exactReplay: false, independentScore: false, conservation: false }; }
      await this.#journal.commit({ type: "terminal", checks, ok: Object.values(checks).every(Boolean) });
      return { status: this.#journal.data.status };
    }
    if (d.status === "playing" && (d.trace.length >= d.config.maxDecisions || d.game.turn > d.config.maxTurns)) {
      await this.#journal.commit({ type: "truncated" }); return { status: "truncated" };
    }
    const reflecting = d.status === "reflecting";
    const actor = reflecting ? d.sessions.findIndex((s) => !s.reflectionDone) : d.game.pending.actor;
    if (actor === -1) { await this.#journal.commit({ type: "finished" }); return { status: "finished" }; }
    if (reflecting && d.reflectionCounts[actor] >= d.config.reflectionCalls) {
      await this.#journal.commit({ type: "reflection_end", actor }); return { status: "reflecting" };
    }
    if (!reflecting && d.sessions[actor].frame?.observation?.decision?.id !== d.game.pending.id) {
      await this.#journal.commit({ type: "frame", actor }); d = this.#journal.data;
    }
    const session = d.sessions[actor], transport = this.#transports[actor];
    if (session.decisionCalls >= d.config.maxCallsPerDecision) {
      await this.#journal.commit({ type: "forfeit", reason: "decision_call_limit" }); return { status: "protocol_forfeit" };
    }
    const mock = transport.kind === "mock";
    if (!mock && (!d.config.paidExecution || !d.config.accessVerified || !d.config.environmentReviewed || d.config.limitMicros <= 0)) return this.#pause("paid_execution_disabled");
    const id = randomUUID();
    let body = buildRequest(session, { reflecting }), tokens;
    try {
      tokens = await transport.count(copy(body), id);
      if (!Number.isSafeInteger(tokens) || tokens < 0) throw new Error("invalid_token_count");
      if (tokens >= session.compactAtTokens) {
        body = buildRequest(session, { compactOnly: true, reflecting });
        tokens = await transport.count(copy(body), id);
      }
      if (!Number.isSafeInteger(tokens) || tokens < 0 || tokens > session.maxInputTokens) return this.#pause("context_limit");
      const amount = mock ? 0 : estimateCost(transport.reservationInputTokens ?? tokens, session.maxOutputTokens, d.config.prices[session.model]);
      await this.#journal.commit({ type: "reserve", actor, id, body, tokens, amount, mock });
    } catch (e) { return this.#pause(["budget_exhausted", "unknown_pricing", "invalid_token_count"].includes(e.message) ? e.message : "request_preparation_failed"); }
    let raw;
    try { raw = await transport.send(copy(body), id); }
    catch { return this.#pause("uncertain_provider_charge"); }
    // Unexpected model/tier means the price is unknown: retain the reservation.
    if (raw?.model !== session.model) return this.#pause("model_changed");
    if (raw.service_tier && raw.service_tier !== "default") return this.#pause("service_tier_changed");
    let usage, cost;
    try {
      usage = usageOf(raw);
      cost = mock ? 0 : estimateCost(usage.inputTokens, usage.outputTokens, d.config.prices[session.model]);
      if (transport.kind === "openrouter") cost = Math.max(cost, raw.chargeMicros);
    }
    catch { return this.#pause("missing_usage_or_price"); }
    let output = [], error = null;
    try {
      output = replayableOutput(raw, session.model);
      if (output.filter((i) => i.type === "function_call").length !== 1) throw new Error("invalid_call_count");
      const call = output.find((i) => i.type === "function_call");
      if (session.items.some((i) => i.type === "function_call" && i.call_id === call.call_id)) throw new Error("duplicate_call_id");
    } catch (e) { error = e.message; }
    await this.#journal.commit({ type: "response", id, cost, response: { output, error, usage, ...(raw.rejectedReply ? {rejectedReply:raw.rejectedReply} : {}), providerId: typeof raw.id === "string" ? raw.id : null, returnedModel: raw.model } });
    const settled = this.#journal.data;
    if (endedReflectionInProse(settled)) {
      await this.#journal.commit({ type: "close_prose_reflection", id });
      return { status: "reflecting" };
    }
    if (rejectablePlayerReply(settled)) return this.#rejectReply(id);
    if (!settled.pending) return { status: settled.status };
    if (error || this.#journal.data.budget.breached) return this.#pause(error || "budget_reservation_exceeded");
    return this.#dispatch();
  }
  async #rejectReply(id) {
    await this.#journal.commit({ type: "reject_player_reply", id });
    return { status: this.#journal.data.status };
  }
  async #dispatch() {
    try { await this.#journal.commit({ type: "dispatch", id: this.#journal.data.pending.id }); }
    catch { return this.#pause("dispatch_failed"); }
    const d = this.#journal.data; return { status: d.status, receipt: copy(d.lastReceipt) };
  }
  async #pause(reason) { await this.#journal.commit({ type: "pause", reason }); return { status: "paused", reason }; }
  async run({ maxSteps = 20000 } = {}) {
    for (let i = 0; i < maxSteps; i++) {
      const result = await this.step();
      if (!["playing", "reflecting"].includes(result.status)) return result;
    }
    return { status: this.#journal.data.status, yielded: true };
  }
  nextGame(kingdom, first = 0) {
    return this.#exclusive(async () => {
      const initial = await newGame({ kingdom: kingdom.cards, names: ["Player 1", "Player 2"], first });
      await this.#journal.commit({ type: "next_game", initial, kingdom, first });
    });
  }
  // Researcher-only recovery. Never a player capability and never automatic.
  retryUncertain() { return this.#exclusive(() => this.#journal.commit({ type: "retry_uncertain" })); }
}
