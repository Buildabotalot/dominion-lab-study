// A model in the buying seat against a scripted opponent or another copy of the model, practice with a
// self-written notebook, and frozen-notebook tests. Every arm goes through playGame, so prompts, autopilot and scoring are identical.
import { runGame } from './runner.js';
import { choosePaperBot } from './paper-bots.js';
import { chooseOpponent } from './opponents.js';
import { DECIDED_KINDS, RETRY_MESSAGE, renderDecision, parseChoice, parseForecast, scoreForecasts, fallbackSelection, recapGame,
  notebookMessages, cleanNotebook, milestoneTurn } from './notes-player.js';

export const MODEL_SEAT = 0;
/** The opponent name that puts a second copy of the model in the other seat. */
export const MODEL_OPPONENT = 'model';
const AGENTS = [{ name: 'Player', style: 'money', memory: {} }, { name: 'Opponent', style: 'money', memory: {} }];

/** The fixed routine for every model-seat decision the model does not make. Shared by all arms. */
export const autopilot = (view, events) => choosePaperBot(view, events, 'paper_big_money');

/**
 * Play one game. `complete(messages, { temperature, maxTokens })` returns the model's text.
 * The model sees only renderDecision(view, events, notebook). A provider failure rejects, so no partial game is scored.
 * With spec.opponent 'model', the other seat is a second copy of the model holding `opponentNotebook`, and the
 * result also carries `opponent: { row, journal }` from that seat's side.
 */
export async function playGame(spec, { complete, notebook = '', opponentNotebook = '', temperature, maxTokens, milestoneVp = 15, forfeitAfter = 3, forecast = false }) {
  const profile = typeof spec.opponent === 'string' ? { family: spec.opponent } : spec.opponent;
  const twoModels = profile.family === MODEL_OPPONENT, other = 1 - MODEL_SEAT;
  const journals = [[], []], invalid = [0, 0], notebooks = [];
  notebooks[MODEL_SEAT] = notebook;
  notebooks[other] = opponentNotebook;
  let providerError = null;
  const ask = async (messages) => {
    let finish = 'unknown';
    try {
      const text = await complete(messages, { temperature, maxTokens }, (reason) => { finish = reason; });
      return { text, finish };
    } catch (error) { providerError = error; throw error; }
  };
  const policy = async (view, events) => {
    const seat = view.you;
    if (seat !== MODEL_SEAT && !twoModels) return chooseOpponent(view, events, profile);
    const decision = view.decision;
    if (!DECIDED_KINDS.includes(decision.kind)) return autopilot(view, events);
    const messages = renderDecision(view, events, notebooks[seat], { forecast });
    const first = await ask(messages);
    let answer = first, choice = parseChoice(first.text, decision);
    const retried = !choice;
    if (retried) {
      answer = await ask([...messages, { role: 'assistant', content: first.text }, { role: 'user', content: RETRY_MESSAGE }]);
      choice = parseChoice(answer.text, decision);
    }
    if (!choice) invalid[seat]++;
    const selection = choice ? [choice] : fallbackSelection(decision);
    const picked = decision.options.find((o) => o.id === selection[0]);
    journals[seat].push({ turn: view.turn, own_turn: view.players[seat].turns + 1, coins: view.coins, kind: decision.kind,
      reply: answer.text, finish_reason: answer.finish, retried,
      ...(retried ? { first_rejected_reply: first.text, first_finish_reason: first.finish } : {}),
      valid: Boolean(choice), selection, picked: picked ? picked.card ?? picked.label : null,
      ...(forecast ? { forecast: parseForecast(answer.text) } : {}) });
    return { selection, rationale: 'model choice', memoryUsed: [] };
  };
  const played = await runGame({ id: 'custom', name: 'Study kingdom', cards: [...spec.kingdom] },
    spec.model_first ? MODEL_SEAT : 1 - MODEL_SEAT, structuredClone(AGENTS), { seed: spec.seed, policy });
  if (providerError) throw providerError;
  const review = played.review, result = review.result, done = result.status === 'completed';
  const rowFor = (seat) => ({
    id: spec.id, block: spec.block, panel: spec.panel, opponent: profile.family, model_first: review.first === seat, status: result.status,
    points: !done ? null : result.winners.length > 1 ? 0.5 : result.winners[0] === seat ? 1 : 0,
    forfeit: invalid[seat] > forfeitAfter,
    vp_own: done ? result.scores[seat] : null, vp_opponent: done ? result.scores[1 - seat] : null,
    turns_own: result.turns[seat], turns_opponent: result.turns[1 - seat],
    milestone_turn: milestoneTurn(review.perspectives[seat], seat, milestoneVp),
    decisions: journals[seat].length, retried_decisions: journals[seat].filter((entry) => entry.retried).length, invalid: invalid[seat],
  });
  const row = rowFor(MODEL_SEAT), journal = journals[MODEL_SEAT];
  if (forecast) scoreForecasts(journal, row.points).forEach((score, i) => { journal[i].forecast_score = score; });
  return { row, journal, review, ...(twoModels ? { opponent: { row: rowFor(other), journal: journals[other] } } : {}) };
}

/** Count every model decision reply for the smoke gate. Samples belong in the private state artifact. */
export function smokeReplyStats(journals, { allowEmpty = false } = {}) {
  let decisions = 0, retries = 0, fallbacks = 0;
  const examples = [];
  const finishCounts = { stop: 0, length: 0, other: 0, unknown: 0 };
  for (const { id, journal } of journals) {
    for (const entry of journal) {
      decisions++;
      finishCounts[entry.finish_reason ?? 'unknown']++;
      if (entry.retried) {
        retries++;
        finishCounts[entry.first_finish_reason ?? 'unknown']++;
        if (examples.length < 3) examples.push({ game: id, turn: entry.turn, attempt: 1, reply: entry.first_rejected_reply });
      }
      if (!entry.valid) {
        fallbacks++;
        if (examples.length < 3) examples.push({ game: id, turn: entry.turn, attempt: 2, reply: entry.reply });
      }
    }
  }
  if (!decisions && !allowEmpty) throw new Error('Smoke produced no decision replies');
  const replies = decisions + retries, invalidReplies = retries + fallbacks;
  return { counts: { decisions, decision_replies: replies, invalid_replies: invalidReplies,
    invalid_reply_rate: replies ? invalidReplies / replies : null, finish_reason_counts: finishCounts,
    recovered_on_retry: retries - fallbacks, fallback_decisions: fallbacks }, examples };
}

async function writeNotebook(complete, notebook, recap, config, afterGame, onNotebook, ask = {}) {
  let finish = 'unknown';
  const reply = await complete(notebookMessages(notebook, recap, config.notebook_max_words, ask),
    { temperature: config.practice_temperature, maxTokens: config.notebook_max_tokens }, (reason) => { finish = reason; });
  const note = cleanNotebook(reply, config.notebook_max_chars);
  note.truncated ||= finish === 'length';
  const words = note.text.match(/\S+/gu)?.length ?? 0;
  onNotebook?.({ after_game: afterGame, word_count: words, truncated: note.truncated, finish_reason: finish });
  if (!words) throw new Error('empty_notebook');
  return note;
}

/**
 * Sequential practice for one lineage. The model writes a starting notebook, then rewrites it after every game.
 * store.progress(lineage) -> { done, notebook } | null
 * store.record(lineage, done, { row, journal, notebook, truncated }) persists the state after `done` games.
 * store.snapshot(lineage, done, notebook) freezes a copy for testing.
 */
export async function practiceLineage({ lineage, games, complete, config, store, deadline = () => false, onNotebook, onGame }) {
  let state = await store.progress(lineage);
  if (!state) {
    const first = await writeNotebook(complete, '', null, config, 0, onNotebook);
    await store.record(lineage, 0, { row: null, journal: null, notebook: first.text, truncated: first.truncated });
    if (config.notes_snapshots.includes(0)) await store.snapshot(lineage, 0, first.text);
    state = { done: 0, notebook: first.text };
  }
  if (!state.notebook?.trim()) throw new Error('empty_notebook_checkpoint');
  while (state.done < games.length && !deadline()) {
    const { row, journal, review } = await playGame(games[state.done], { complete, notebook: state.notebook,
      temperature: config.practice_temperature, maxTokens: config.decision_max_tokens,
      milestoneVp: config.milestone_vp, forfeitAfter: config.forfeit_after_invalid });
    onGame?.(row, journal);
    const next = await writeNotebook(complete, state.notebook, recapGame(review, MODEL_SEAT), config, state.done + 1, onNotebook);
    state = { done: state.done + 1, notebook: next.text };
    await store.record(lineage, state.done, { row, journal, notebook: next.text, truncated: next.truncated });
    if (config.notes_snapshots.includes(state.done)) await store.snapshot(lineage, state.done, next.text);
  }
  return { done: state.done, finished: state.done === games.length };
}

/**
 * Sequential practice for one pair: two copies of the model play each other, each with its own notebook.
 * Both write a starting notebook, and both rewrite theirs after every game from their own record of it.
 * Agent 0 sits in the model seat of each scheduled game and agent 1 in the other seat.
 * With `teacher` set, agent 1 holds that text as its notebook for every game and never rewrites it.
 * store.progress(pair) -> { done, notebooks: [text, text] } | null
 * store.record(pair, done, { rows, journals, notebooks, truncated }) persists the state after `done` games.
 */
export async function practicePair({ pair, games, complete, config, store, deadline = () => false, onNotebook, teacher = null }) {
  const settings = { temperature: config.practice_temperature, maxTokens: config.decision_max_tokens,
    milestoneVp: config.milestone_vp, forfeitAfter: config.forfeit_after_invalid };
  const fixed = (agent) => (agent === 1 && teacher ? { text: teacher, truncated: false } : null);
  let state = await store.progress(pair);
  if (!state) {
    const first = await Promise.all([0, 1].map((agent) => fixed(agent) ?? writeNotebook(complete, '', null, config, 0, onNotebook)));
    state = { done: 0, notebooks: first.map((note) => note.text) };
    await store.record(pair, 0, { rows: null, journals: null, notebooks: state.notebooks, truncated: first.map((note) => note.truncated) });
  }
  if (state.notebooks.some((text) => !text?.trim())) throw new Error('empty_notebook_checkpoint');
  while (state.done < games.length && !deadline()) {
    const game = await playGame({ ...games[state.done], opponent: MODEL_OPPONENT },
      { complete, notebook: state.notebooks[0], opponentNotebook: state.notebooks[1], ...settings });
    const sides = [game, game.opponent];
    const next = await Promise.all([MODEL_SEAT, 1 - MODEL_SEAT].map((seat, agent) =>
      fixed(agent) ?? writeNotebook(complete, state.notebooks[agent], recapGame(game.review, seat), config, state.done + 1, onNotebook)));
    state = { done: state.done + 1, notebooks: next.map((note) => note.text) };
    await store.record(pair, state.done, { rows: sides.map((side) => side.row), journals: sides.map((side) => side.journal),
      notebooks: state.notebooks, truncated: next.map((note) => note.truncated) });
  }
  return { done: state.done, finished: state.done === games.length };
}

/**
 * Rewrite a notebook through saved games without playing any: after each saved game's record, the writer rewrites the notebook.
 * The games were played with another notebook, so this changes only the write-up step. `recaps` holds one record per game, in order.
 * store.progress() -> { done, notebook } | null; store.record(done, notebook, truncated) persists the state after `done` records.
 */
export async function replayWriteups({ start, recaps, complete, config, store, compare = false, deadline = () => false, onNotebook }) {
  let state = (await store.progress()) ?? { done: 0, notebook: start };
  if (!state.notebook?.trim()) throw new Error('empty_notebook_checkpoint');
  while (state.done < recaps.length && !deadline()) {
    const next = await writeNotebook(complete, state.notebook, recaps[state.done], config, state.done + 1, onNotebook, { compare });
    state = { done: state.done + 1, notebook: next.text };
    await store.record(state.done, next.text, next.truncated);
  }
  return { done: state.done, finished: state.done === recaps.length };
}

/**
 * Play test games with a frozen notebook at the test temperature. The notebook never changes here.
 * `notebook` is one text for every game, or a function from a game to its text. A model opponent holds no notebook.
 * `done` holds ids already recorded. onRow(row, journal, spec) persists one finished game.
 */
export async function evaluate({ games, complete, notebook, config, done = new Set(), onRow, concurrency = 8, deadline = () => false }) {
  const queue = games.filter((game) => !done.has(game.id));
  let next = 0, finished = 0, failure = null;
  async function worker() {
    while (next < queue.length && !failure && !deadline()) {
      const spec = queue[next++];
      try {
        const { row, journal } = await playGame(spec, { complete, notebook: typeof notebook === 'function' ? await notebook(spec) : notebook,
          temperature: config.test_temperature,
          maxTokens: config.decision_max_tokens, milestoneVp: config.milestone_vp, forfeitAfter: config.forfeit_after_invalid });
        await onRow(row, journal, spec);
        finished++;
      } catch (error) { failure = error; }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  if (failure) throw failure;
  return { played: finished, remaining: queue.length - finished };
}

/** The test conditions for a study: a fresh model with no notebook, then each lineage's frozen notebooks. */
export function testConditions(config, panels) {
  const all = Object.keys(panels), last = Math.max(...config.notes_snapshots);
  const conditions = [{ name: 'empty', lineage: null, snapshot: null, panels: all }];
  for (let lineage = 0; lineage < config.notes_lineages; lineage++)
    for (const snapshot of config.notes_snapshots)
      conditions.push({ name: `n${snapshot}`, lineage, snapshot, panels: snapshot === 0 || snapshot === last ? all : ['familiar'] });
  return conditions;
}
