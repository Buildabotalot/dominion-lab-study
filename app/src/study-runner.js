import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { stat, writeFile, rename } from "node:fs/promises";
import { PrivateJournal } from "./private-journal.js";
import { ModelRuntime, runtimeConfig } from "./model-runtime.js";
import { MockTransport } from "./mock-provider.js";
import { MUSE } from "./openrouter.js";
import { OpenAITransport, OpenRouterTransport } from "./openai-provider.js";
import { newSession, forkSession, notebookSession, sessionSettings } from "./agent-session.js";
import { createStudySchedule, createNotebookSchedule, publicSchedule, analyzeStudy } from "./study.js";
import { validateNotebook, notebookSummary } from "./study-notebook.js";
import { runtimeSourceDigest } from "./source-digest.js";
import { studyConfig, studyConfigDigest } from "./study-config.js";
import { liveStudyConfig } from "./live-study-config.js";
import { newBudget, reserve, settle } from "./budget-ledger.js";
import { newGame } from "./engine.js";

const digest = (v) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const keyOf = (row) => `${row.model}:${row.lineage}`;
const held = (budget) => Object.values(budget.reservations).reduce((n, v) => n + v, 0);
const remaining = (budget) => budget.limitMicros - budget.spentUpperMicros - held(budget);
const mockExecution = { mode: "mock_study", inferenceSource: "scripted_mock", authorization: null };

function reduce(data, event) {
  if (event.type === "init" && !data) return { manifest: event.manifest, config: event.config,
    provenance: event.provenance, notebook: event.notebook ?? null, execution: event.execution, budget: newBudget(event.config.limitMicros),
    active: null, parents: {}, failedLineages: {}, attempts: [] };
  if (!data) throw new Error("invalid_study_event");
  const row = data.manifest.schedule[data.attempts.length];
  const next = { ...data, budget: structuredClone(data.budget) };
  if (event.type === "started") {
    if (!row || row.id !== event.id || data.active || event.limitMicros !== remaining(data.budget)) throw new Error("invalid_game_allowance");
    // One durable escrow allocation owns all remaining capacity. The study writer
    // lock prevents another game from using it. A crash retains this allocation.
    reserve(next.budget, event.id, event.limitMicros);
    next.active = { id: event.id, limitMicros: event.limitMicros, runtimeStatus: "playing", error: null,
      spentUpperMicros: 0, reservedMicros: 0 };
    return next;
  }
  if (event.type === "progress") {
    if (data.active?.id !== event.id) throw new Error("out_of_order_attempt");
    next.active = { ...data.active, ...event.progress };
    return next;
  }
  if (event.type !== "completed" || row?.id !== event.attempt.id) throw new Error("out_of_order_attempt");
  if (data.active) {
    if (data.active.id !== row.id) throw new Error("out_of_order_attempt");
    settle(next.budget, row.id, event.attempt.costUpperMicros);
  } else if (event.attempt.runtimeStatus !== "blocked_by_learning_failure" || event.attempt.costUpperMicros !== 0)
    throw new Error("game_allowance_missing");
  next.active = null;
  next.attempts = [...data.attempts, event.attempt]; next.parents = { ...data.parents }; next.failedLineages = { ...data.failedLineages };
  if (row.stage === "learning") {
    const retainedForfeit = data.manifest.design === "matched_win_series" && event.attempt.runtimeStatus === "protocol_forfeit";
    if ((event.attempt.runtimeStatus === "finished" || retainedForfeit) && event.checkpoint) next.parents[keyOf(row)] = event.checkpoint;
    else next.failedLineages[keyOf(row)] = true;
  } else if (event.checkpoint) throw new Error("probe_cannot_update_parent");
  return next;
}

// Researcher-only orchestration. Free and live entry points are distinct; a
// failed live call never falls back to a mock. Credentials stay in the transport.
export class StudyRunner {
  #directory; #journal; #recover; #provider; #queue = Promise.resolve();
  constructor(directory, journal, recover, provider) { this.#directory = directory; this.#journal = journal; this.#recover = recover; this.#provider = provider; }
  // Replay the designated training lineage from trusted local journals.
  // No provider, credential, repair operation or study step is involved.
  static async trainingCheckpoint(directory) {
    const study = await PrivateJournal.inspect(directory, reduce);
    const { specification, sourceDigest, configDigest, studyId } = study.provenance;
    if (sourceDigest !== await runtimeSourceDigest() || configDigest !== studyConfigDigest(specification) ||
        study.provenance.executionDigest !== digest(study.execution)) throw new Error("training_provenance_mismatch");
    if (specification.design !== "learning" || specification.models.length !== 1 ||
        specification.lineages !== 1 || study.notebook) throw new Error("single_clean_training_lineage_required");
    const model = specification.models[0], settings = sessionSettings(specification);
    const rows = study.manifest.schedule.filter(row => row.stage === "learning");
    if (rows.length !== specification.learningGames) throw new Error("training_schedule_mismatch");
    const source = study.execution.inferenceSource;
    let checkpoint;
    for (const [index, row] of rows.entries()) {
      const attempt = study.attempts[index];
      if (row.model !== model || row.lineage !== 0 || attempt?.id !== row.id ||
          attempt.runtimeStatus !== "finished" || attempt.result.status !== "completed")
        throw new Error("incomplete_training");
      const game = await ModelRuntime.inspect(path.join(directory, "games", row.id), sourceDigest);
      const sessions = [newSession(model, settings), newSession(model, settings)];
      if (checkpoint) sessions[row.learnerSeat] = forkSession(checkpoint);
      const initial = await newGame({ id: game.initial.id, seed: row.seed, first: row.first,
        kingdom: study.manifest.kingdom.cards, names: ["Player 1", "Player 2"] });
      const policies = [null, null];
      if (source === "scripted_mock") policies[row.learnerSeat] = new MockTransport("engine").policy;
      policies[1 - row.learnerSeat] = new MockTransport("money", undefined, row.opponent).policy;
      const costs = game.costs.filter(call => call.actor === row.learnerSeat);
      if (game.initialSessionsDigest !== digest(sessions) || digest(game.initial) !== digest(initial) ||
          digest(game.config.policies) !== digest(policies) ||
          game.status !== "finished" || digest(game.game.result) !== digest(attempt.result) ||
          !["independentScore", "exactReplay", "conservation"].every(key => game.checks?.[key] === true) ||
          game.config.transportKinds[row.learnerSeat] !== (study.execution.provider ?? "mock") ||
          game.config.transportSources[row.learnerSeat] !== source ||
          game.config.transportSources[1 - row.learnerSeat] !== "scripted_mock" ||
          !costs.length || costs.some(call => call.returnedModel !== model))
        throw new Error("training_game_mismatch");
      checkpoint = game.sessions[row.learnerSeat];
    }
    if (!checkpoint || digest(checkpoint) !== digest(study.parents[keyOf(rows.at(-1))]))
      throw new Error("training_checkpoint_mismatch");
    const notebook = validateNotebook({ version: "notebook-1", model, files: checkpoint.files,
      source: { kind: source === "remote_api" ? "agent_checkpoint" : "synthetic_fixture",
        id: studyId, game: rows.length, limitations: "Exact final notebook from a single training lineage. Training origin: " + source } },
      { model, settings });
    const receipt = { studyId, sourceDigest, configDigest, inferenceSource: source, requestedModel: model,
      returnedModel: model, maxMemoryBytes: settings.maxMemoryBytes, completedGames: rows.length,
      attemptIds: rows.map(row => row.id), ...notebookSummary(notebook) };
    return { notebook, receipt };
  }
  static async open(directory, options = {}) {
    if (!options || Array.isArray(options) || typeof options !== "object") throw new Error("invalid_study_config");
    const { recoverDeadLock = false, resumeOnly = false, notebook, ...requested } = options;
    return this.#open(directory, requested, { recoverDeadLock, resumeOnly, notebook, execution: mockExecution, provider: null });
  }
  static async openLive(directory, { manifest, apiKey, fetchImpl, notebook, trainingDirectory, recoverDeadLock = false, resumeOnly = false } = {}) {
    const approved = liveStudyConfig(manifest, { requireEnabled: true });
    if (typeof apiKey !== "string" || apiKey.length < 10) throw new Error("api_key_required");
    const Adapter = approved.study.models[0] === MUSE ? OpenRouterTransport : OpenAITransport;
    const provider = new Adapter({ apiKey, enabled: true, authorization: approved.runtime, ...(fetchImpl !== undefined ? { fetchImpl } : {}) });
    const execution = { mode: "model_study", provider: provider.kind, inferenceSource: provider.inferenceSource, authorization: approved.runtime };
    if (approved.study.design === "notebook_transfer" && provider.inferenceSource === "remote_api") {
      if (notebook?.source.kind === "synthetic_fixture") throw new Error("synthetic_notebook_live_disabled");
      if (!trainingDirectory) throw new Error("verified_training_directory_required");
      const training = await this.trainingCheckpoint(trainingDirectory);
      if (training.receipt.inferenceSource !== "remote_api" || training.receipt.maxMemoryBytes !== approved.study.maxMemoryBytes ||
          training.notebook.model !== approved.study.models[0] || !notebook ||
          training.receipt.digest !== notebookSummary(notebook).digest) throw new Error("training_checkpoint_mismatch");
    }
    return this.#open(directory, approved.study, { recoverDeadLock, resumeOnly, notebook, execution, provider });
  }
  // Book an already-finished game after offline journal recovery. This transport
  // has no key and cannot issue requests. The study lock pins the active row.
  static async recordFinishedMuseGame(directory, manifest) {
    const approved = liveStudyConfig(manifest, { requireEnabled: true });
    if (approved.study.design !== "matched_win_series" || approved.study.models[0] !== MUSE) throw new Error("matched_muse_required");
    const provider = new OpenRouterTransport();
    const execution = { mode: "model_study", provider: provider.kind, inferenceSource: provider.inferenceSource, authorization: approved.runtime };
    const runner = await this.#open(directory, approved.study, { resumeOnly: true, recoverDeadLock: false, provider, execution });
    try {
      const data = runner.snapshot(), row = data.manifest.schedule[data.attempts.length];
      if (!row || row.id !== data.active?.id) throw new Error("active_game_required");
      const game = await ModelRuntime.inspect(path.join(directory, "games", row.id), data.provenance.sourceDigest);
      if (game.status !== "finished" || game.pending || held(game.budget) !== 0 || game.budget.breached) throw new Error("finished_game_required");
      if ((await runner.step()).status !== "recorded") throw new Error("game_not_recorded");
      return runner.report();
    } finally { await runner.close(); }
  }
  static async #open(directory, requested, { recoverDeadLock, resumeOnly, notebook, execution, provider }) {
    if (typeof recoverDeadLock !== "boolean" || typeof resumeOnly !== "boolean") throw new Error("invalid_study_config");
    const specification = studyConfig(requested);
    const imported = notebook === undefined ? null : validateNotebook(notebook);
    if (provider && imported?.source.kind === "synthetic_fixture") throw new Error("synthetic_notebook_live_disabled");
    if (!resumeOnly) {
      if (specification.design === "notebook_transfer") {
        if (!imported) throw new Error("notebook_required");
        validateNotebook(imported, { model: specification.models[0], settings: specification });
      } else if (imported) throw new Error("notebook_requires_transfer_design");
    }
    if (resumeOnly) {
      try { if (!(await stat(path.join(directory, "events.jsonl"))).isFile()) throw new Error(); }
      catch { throw new Error("study_not_found"); }
    }
    const sourceDigest = await runtimeSourceDigest();
    const journal = await PrivateJournal.open(directory, (data, event) => {
      if (event.type === "init" && event.sourceDigest !== sourceDigest) throw new Error("source_changed");
      return reduce(data, event);
    }, { recoverDeadLock });
    try {
      if (!journal.data) {
        if (resumeOnly) throw new Error("study_not_found");
        const { models, lineages, learningGames, kingdomId, kingdomCards, opponentFamilies, maxDecisions, maxTurns, maxCallsPerDecision, maxInvalids, reflectionCalls } = specification;
        const manifest = specification.design === "notebook_transfer"
          ? createNotebookSchedule({ model: models[0], probePairs: specification.probePairs, kingdomId, kingdomCards, opponentFamilies })
          : createStudySchedule({ design: specification.design, models, lineages, learningGames, kingdomId, kingdomCards, opponentFamilies, preparations: ["fresh", "live_experienced"] });
        const provenance = { studyId: randomUUID(), createdAt: new Date().toISOString(), sourceDigest,
          configDigest: studyConfigDigest(specification), specification, executionDigest: digest(execution),
          ...(imported ? { notebook: notebookSummary(imported) } : {}) };
        await journal.commit({ type: "init", sourceDigest, manifest, provenance, execution,
          notebook: imported,
          config: runtimeConfig({ maxDecisions, maxTurns, maxCallsPerDecision, maxInvalids, reflectionCalls, ...execution.authorization }) });
      } else {
        const data = journal.data, saved = data.provenance;
        if (data.execution.mode !== execution.mode) throw new Error("study_mode_mismatch");
        if (!saved || saved.configDigest !== studyConfigDigest(saved.specification) || saved.executionDigest !== digest(data.execution)) throw new Error("study_config_corrupt");
        if (saved.executionDigest !== digest(execution)) throw new Error("study_authorization_mismatch");
        if (data.notebook) {
          validateNotebook(data.notebook, { model: saved.specification.models[0], settings: saved.specification });
          if (notebookSummary(data.notebook).digest !== saved.notebook?.digest) throw new Error("notebook_corrupt");
        }
        if (imported && notebookSummary(imported).digest !== saved.notebook?.digest) throw new Error("notebook_mismatch");
        if (Object.keys(requested).some((key) => JSON.stringify(specification[key]) !== JSON.stringify(saved.specification[key])))
          throw new Error("study_config_mismatch");
      }
      if (provider && journal.data.notebook?.source.kind === "synthetic_fixture") throw new Error("synthetic_notebook_live_disabled");
      return new StudyRunner(directory, journal, recoverDeadLock, provider);
    } catch (e) { await journal.close(); throw e; }
  }
  static async inspectReport(directory) {
    const data = await PrivateJournal.inspect(directory, reduce);
    if (data.provenance.sourceDigest !== await runtimeSourceDigest()) throw new Error("source_changed");
    return new StudyRunner(directory, { data }, false, null).report();
  }
  snapshot() { return this.#journal.data; }
  report() {
    const d = this.#journal.data, live = d.execution.mode === "model_study";
    const finished = d.attempts.length === d.manifest.schedule.length;
    const exhausted = d.budget.breached || (live && !d.active && remaining(d.budget) <= 0);
    const inferenceSource = d.execution.inferenceSource ?? "unverified";
    return { mode: d.execution.mode, inferenceSource, provider: d.execution.provider ?? "mock",
      harness: { name: "dominion-lab", type: "fixed", version: d.provenance.sourceDigest,
        history: d.execution.provider === "openrouter" ? "visible_chat_and_tools" : live ? "responses_items" : "scripted",
        toolChoice: d.execution.provider === "openrouter" && d.manifest.design === "matched_win_series" ? "strict_visible_menu" : d.execution.provider === "openrouter" ? "phase_scoped_tools_and_schema_only_compaction" : "required",
        upstream: d.execution.provider === "openrouter" ? "Meta" : d.execution.provider ?? "mock",
        contextMeter: d.execution.provider === "openrouter" ? "serialized_request_bytes" : live ? "provider_tokens" : "fixture_units" },
      ...(inferenceSource === "injected_http_fixture" ? {actualAPISpendUSD:0, simulatedAccounting:true} : {}),
      status: finished ? "finished" : d.active?.runtimeStatus === "paused" || exhausted ? "paused" : "running",
      provenance: d.provenance, active: d.active, error: d.active?.error || (exhausted ? "budget_exhausted" : null),
      schedule: publicSchedule(d.manifest), attempts: d.attempts, analysis: analyzeStudy(d.manifest, d.attempts),
      ...(live ? { costUpperUSD: (d.budget.spentUpperMicros + (d.active?.spentUpperMicros || 0)) / 1000000,
        allowanceUSD: d.budget.limitMicros / 1000000, reservedUSD: (d.active?.reservedMicros || 0) / 1000000,
        costIsUpperBound: true } : { apiSpendUSD: 0 }),
      disclaimer: inferenceSource === "injected_http_fixture"
        ? "Injected HTTP simulation. No remote model inference; tokens and charges are synthetic. Results test infrastructure, not model memory."
        : d.manifest.design === "matched_win_series"
        ? "50 paired deals. Outright wins count once. Only the continuing player retains prior games."
        : d.manifest.design === "win_series"
        ? "50 scheduled games against one fixed opponent. The series score counts outright wins."
        : d.manifest.design === "notebook_transfer"
        ? `${live ? "Live model" : "Free fixed mock"} notebook-transfer study: one frozen notebook, one fixed scripted opponent, fresh conversation in both arms. No public-data baseline or population learning claim. ${live ? "Costs are accounting ceilings." : "Mocks do not establish notebook benefit."}`
        : live
        ? "Live model versus fixed scripted opponents. Descriptive feasibility study, not a confirmed learning result. No public-data preparation baseline. Costs are conservative accounting ceilings, not the provider invoice."
        : "Free fixed policies, not model performance. Fresh versus experienced infrastructure rehearsal only; the public-data baseline is absent and no public-preparation claim is supported." };
  }
  step(options = {}) {
    const work = this.#queue.then(() => this.#step(options)); this.#queue = work.catch(() => {}); return work;
  }
  async #step({ maxSteps = 20000 } = {}) {
    if (!Number.isSafeInteger(maxSteps) || maxSteps < 1 || maxSteps > 20000) throw new Error("invalid_step_limit");
    let data = this.#journal.data;
    const row = data.manifest.schedule[data.attempts.length];
    if (!row) return { status: "finished" };
    const parentKey = keyOf(row), parent = data.parents[parentKey], parentBefore = digest(parent ?? null);
    const notebookBefore = data.notebook ? notebookSummary(data.notebook).digest : null;
    if (data.manifest.design === "notebook_transfer" && (!notebookBefore || notebookBefore !== data.provenance.notebook?.digest)) throw new Error("notebook_corrupt");
    if (data.failedLineages[parentKey] && row.preparation === "live_experienced") {
      await this.#journal.commit({ type: "completed", attempt: { id: row.id, runtimeStatus: "blocked_by_learning_failure", result: { status: "blocked_by_learning_failure", winners: [] }, parentUnchanged: true, costUpperMicros: 0 } });
      return { status: "recorded", id: row.id };
    }
    if (row.stage === "probe" && row.preparation === "live_experienced" && !parent) throw new Error("missing_parent_checkpoint");
    if (!data.active) {
      if (data.budget.breached || (this.#provider && remaining(data.budget) <= 0)) return { status: "paused", reason: "budget_exhausted" };
      await this.#journal.commit({ type: "started", id: row.id, limitMicros: remaining(data.budget) }); data = this.#journal.data;
    }
    const settings = sessionSettings(data.provenance.specification);
    const sessions = [newSession(row.model, settings), newSession(row.model, settings)];
    sessions[row.learnerSeat] = row.preparation === "notebook_only"
      ? notebookSession(row.model, settings, data.notebook.files)
      : row.preparation === "live_experienced" && parent ? forkSession(parent) : newSession(row.model, settings);
    if (["win_series", "matched_win_series"].includes(data.manifest.design)) sessions[row.learnerSeat].winSeries = true;
    if (data.manifest.design === "matched_win_series") sessions[row.learnerSeat].matchedSeries = true;
    const transports = [null, null];
    transports[row.learnerSeat] = this.#provider || new MockTransport("engine");
    transports[1 - row.learnerSeat] = new MockTransport("money", () => {}, row.opponent);
    const runtime = await ModelRuntime.open(path.join(this.#directory, "games", row.id), {
      transports, sessions, config: { ...data.config, limitMicros: data.active.limitMicros }, seed: row.seed, first: row.first,
      kingdom: data.manifest.kingdom, recoverDeadLock: this.#recover,
    });
    try {
      const resumed = runtime.snapshot(), stored = resumed.config;
      if (stored.limitMicros !== data.active.limitMicros ||
          ["paidExecution", "accessVerified", "environmentReviewed", "prices"].some((key) => JSON.stringify(stored[key]) !== JSON.stringify(data.config[key])))
        throw new Error("study_game_authorization_mismatch");
      // Bind the child journal's actual initial state/context to this scheduled
      // attempt. A valid journal for another deal is still the wrong experiment.
      const expected = await newGame({ id:resumed.initial.id, seed:row.seed, first:row.first,
        kingdom:data.manifest.kingdom.cards, names:["Player 1","Player 2"] });
      if (digest(resumed.initial) !== digest(expected) || digest(resumed.kingdom) !== digest(data.manifest.kingdom) ||
          resumed.first !== row.first || resumed.initialSessionsDigest !== digest(sessions) ||
          Object.keys(data.config).some(key => key !== "limitMicros" && digest(stored[key]) !== digest(data.config[key])))
        throw new Error("study_game_initialization_mismatch");
      const outcome = await runtime.run({ maxSteps }), state = runtime.snapshot();
      if (outcome.yielded || outcome.status === "paused") {
        const progress = { runtimeStatus: state.status, error: state.error, spentUpperMicros: state.budget.spentUpperMicros,
          reservedMicros: held(state.budget), decisions: state.trace.length, calls: state.callCount };
        if (Object.entries(progress).some(([k, v]) => data.active[k] !== v)) await this.#journal.commit({ type: "progress", id: row.id, progress });
        return { status: outcome.yielded ? "running" : "paused", id: row.id, reason: state.error };
      }
      if (held(state.budget) !== 0) throw new Error("unsettled_game_cannot_release_allowance");
      const review = runtime.review(), checkpoints = runtime.checkpoints(), checkpoint = checkpoints[row.learnerSeat];
      // Researcher-only artifact: legal perspectives, annotations and memory
      // operations. Never a player tool; encrypted continuation stays private.
      const reviewPath = path.join(this.#directory, "games", row.id, "review.json");
      await writeFile(`${reviewPath}.tmp`, JSON.stringify(review), { mode: 0o600 });
      await rename(`${reviewPath}.tmp`, reviewPath);
      if (digest(this.#journal.data.parents[parentKey] ?? null) !== parentBefore) throw new Error("parent_changed_during_probe");
      if (notebookBefore && notebookSummary(this.#journal.data.notebook).digest !== notebookBefore) throw new Error("notebook_changed_during_probe");
      const retain = row.stage === "learning" && (outcome.status === "finished" ||
        (data.manifest.design === "matched_win_series" && outcome.status === "protocol_forfeit"));
      await this.#journal.commit({ type: "completed", attempt: {
        id: row.id, runtimeStatus: outcome.status, result: review.result, checks: review.checks,
        ...(state.reflectionRejections ? { reflectionRejections: state.reflectionRejections } : {}),
        decisions: review.decisions, memoryOperations: review.memoryEvents.length, calls: state.callCount,
        costUpperMicros: state.budget.spentUpperMicros,
        usageBySeat: [0, 1].map((seat) => state.costs.filter((c) => c.actor === seat).reduce((a, c) =>
          ({ inputTokens: a.inputTokens + c.inputTokens, outputTokens: a.outputTokens + c.outputTokens }), { inputTokens: 0, outputTokens: 0 })),
        callsBySeat: checkpoints.map((s, seat) => s.calls - sessions[seat].calls),
        compactionsBySeat: checkpoints.map((s, seat) => s.compactions - sessions[seat].compactions),
        memoryReadsBySeat: [0, 1].map((seat) => review.memoryEvents.filter((e) => e.actor === seat && ["memory_read", "memory_search"].includes(e.tool) && !e.result.error).length),
        memoryRetrievalsBySeat: [0, 1].map((seat) => review.memoryEvents.filter((e) => e.actor === seat && !e.result.error &&
          ((e.tool === "memory_read" && e.result.found && e.result.text?.length > 0) ||
           (e.tool === "memory_search" && e.result.matches?.some(m => m.text?.length > 0)))).length),
        ...(notebookBefore ? { notebookDigest: notebookBefore } : {}),
        parentUnchanged: row.stage === "probe" ? true : null,
      }, ...(retain ? { checkpoint } : {}) });
      return { status: "recorded", id: row.id };
    } finally { await runtime.close(); }
  }
  async close() { await this.#queue; await this.#journal.close(); }
}
