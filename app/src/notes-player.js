// Prompt, reply parsing and notebook text for the notes study.
// Inputs are only a seat's legal view and event stream. No engine state, seeds or provider code.
import { CARDS } from './cards.js';

const BASIC = ['Copper', 'Silver', 'Gold', 'Estate', 'Duchy', 'Province', 'Curse'];
export const DECIDED_KINDS = ['buy', 'gain'];
export const RETRY_MESSAGE = "Reply again in the required form, ending with 'Choice: <one listed number>'.";

// The game is never named, in any condition.
export const RULES = [
  'You are playing a two-player deck-building card game.',
  'Each player starts with a deck of 7 Copper and 3 Estate. On your turn you draw 5 cards, may play Action cards, play Treasures for coins, and buy cards from the shared supply. Cards you buy go to your discard pile and return when your deck is reshuffled.',
  'Victory cards score points at the end but do nothing in your hand. The game ends when the Province pile is empty or any three supply piles are empty. The most victory points wins. A tie goes to the player who took fewer turns.',
  'In this match you only decide what to buy or gain. A fixed routine plays the rest of your turn: it plays every Treasure, and it plays Action cards in a fixed priority order.',
].join('\n');
export const REPLY_FORMAT = 'Reply in exactly this form:\nReason: <at most 80 words>\nChoice: <one option number>';
// Training-study variant: two forecasts the game itself will resolve, so the estimate can be scored.
export const FORECAST_FORMAT = 'Reply in exactly this form:\nReason: <at most 80 words>\nNext hand: <coins you expect to have on your next turn>\nWin chance: <0 to 100>\nChoice: <one option number>';

export const victoryPoints = (deck) => {
  const total = Object.values(deck).reduce((a, b) => a + b, 0);
  return (deck.Estate || 0) + 3 * (deck.Duchy || 0) + 6 * (deck.Province || 0) - (deck.Curse || 0) + (deck.Gardens || 0) * Math.floor(total / 10);
};

/** Both players' full card counts, rebuilt from public gain and trash events. */
export function decksFrom(events) {
  const decks = [{ Copper: 7, Estate: 3 }, { Copper: 7, Estate: 3 }];
  for (const e of events) {
    if (e.kind !== 'gain' && e.kind !== 'trash') continue;
    const deck = decks[e.player];
    deck[e.card] = (deck[e.card] || 0) + (e.kind === 'gain' ? 1 : -1);
    if (deck[e.card] <= 0) delete deck[e.card];
  }
  return decks;
}

/** The seat's own turn number when its deck first held `target` victory points, or null. */
export function milestoneTurn(events, seat, target) {
  const deck = { Copper: 7, Estate: 3 };
  let completed = 0;
  for (const e of events) {
    if (e.player !== seat) continue;
    if (e.kind === 'turn_end') completed = e.completedTurns;
    if (e.kind !== 'gain' && e.kind !== 'trash') continue;
    deck[e.card] = (deck[e.card] || 0) + (e.kind === 'gain' ? 1 : -1);
    if (victoryPoints(deck) >= target) return completed + 1;
  }
  return null;
}

const countsText = (deck) => Object.keys(deck).sort().map((c) => `${c} ${deck[c]}`).join(', ');
const cardLine = (name) => `- ${name} (cost ${CARDS[name].cost}, ${CARDS[name].type}): ${CARDS[name].text}`;

export function optionLines(decision) {
  return decision.options.map((o, i) => `${i}. ${o.card ? `${o.card} (cost ${CARDS[o.card].cost})` : o.label}`);
}

/** Chat messages for one buy or gain decision. `notebook` is the model's own text, or '' when it has none. */
export function renderDecision(view, events, notebook = '', { forecast = false } = {}) {
  const decks = decksFrom(events), me = view.you;
  const supply = Object.keys(view.supply).sort().map((c) => `${c} ${view.supply[c]}`).join(', ');
  const user = [
    'Your notebook, written by you after earlier games:',
    notebook.trim() || '(empty)',
    '',
    'Kingdom cards in this game:',
    ...view.kingdom.map(cardLine),
    'Basic cards:',
    ...BASIC.map(cardLine),
    '',
    `Supply left: ${supply}`,
    `Turn ${view.turn}. You have completed ${view.players[me].turns} turns.`,
    `Your whole deck: ${countsText(decks[me])}`,
    `Opponent's whole deck: ${countsText(decks[1 - me])}`,
    '',
    view.decision.prompt,
    'Options:',
    ...optionLines(view.decision),
    '',
    forecast ? FORECAST_FORMAT : REPLY_FORMAT,
  ].join('\n');
  return [{ role: 'system', content: RULES }, { role: 'user', content: user }];
}

/** The two forecasts from a reply, or null for any that is missing or out of range. */
export function parseForecast(reply) {
  const last = (pattern) => { const found = [...String(reply ?? '').matchAll(pattern)]; return found.length ? Number(found[found.length - 1][1]) : null; };
  const coins = last(/^\s*Next hand:\s*\$?(\d{1,2}(?:\.\d+)?)\s*(?:coins?)?\s*\.?\s*$/gim), win = last(/^\s*Win chance:\s*(\d{1,3}(?:\.\d+)?)\s*%?\s*\.?\s*$/gim);
  return { coins: coins !== null && coins <= 40 ? coins : null, win: win !== null && win <= 100 ? win / 100 : null };
}

/**
 * Score each decision's forecasts against what happened. journal entries need own_turn, coins and forecast.
 * coins: 1 at an exact call, falling to 0 at `tolerance` coins off. win: 1 minus the squared error against the result.
 * A forecast that cannot be resolved (no next turn, or missing) scores null and earns nothing.
 */
export function scoreForecasts(journal, points, tolerance = 5) {
  const coinsByTurn = new Map();
  for (const entry of journal) if (entry.kind === 'buy') coinsByTurn.set(entry.own_turn, Math.max(coinsByTurn.get(entry.own_turn) ?? 0, entry.coins));
  return journal.map((entry) => {
    const actual = coinsByTurn.get(entry.own_turn + 1), f = entry.forecast ?? { coins: null, win: null };
    return { coins: f.coins === null || actual === undefined ? null : Math.max(0, 1 - Math.abs(f.coins - actual) / tolerance),
      win: f.win === null || points === null ? null : 1 - (f.win - points) ** 2 };
  });
}

/** The chosen option id from the last 'Choice: N' line, or null when the reply is unusable. */
export function parseChoice(reply, decision) {
  if (typeof reply !== 'string') return null;
  const found = [...reply.matchAll(/^\s*Choice:\s*(\d{1,3})\s*\.?\s*$/gim)];
  if (!found.length) return null;
  const option = decision.options[Number(found[found.length - 1][1])];
  return option ? option.id : null;
}

/** The frozen fallback after an unusable reply: end the phase when allowed, else take the first required options. */
export function fallbackSelection(decision) {
  const end = decision.options.find((o) => o.action === 'end');
  return end ? [end.id] : decision.options.slice(0, decision.min).map((o) => o.id);
}

// The one text of a game record. `own` and `theirs` are { gains: ['turn N: Card'], score, turns }; points is 1, 0.5, 0 or null.
const recapText = ({ kingdom, first, own, theirs, points, extra = [] }) => [
  `Kingdom cards: ${kingdom.join(', ')}`,
  `You played ${first ? 'first' : 'second'}.`,
  `Cards you gained, in order: ${own.gains.join('; ') || 'none'}`,
  `Cards the opponent gained, in order: ${theirs.gains.join('; ') || 'none'}`,
  ...extra,
  points === null ? '' : `Final score: you ${own.score}, opponent ${theirs.score}. Turns taken: you ${own.turns}, opponent ${theirs.turns}.`,
  points === null ? 'The game did not finish.' : points === 0.5 ? 'The game was a tie.' : points === 1 ? 'You won.' : 'You lost.',
].filter(Boolean).join('\n');

/** A factual record of one finished game from the seat's own legal event stream. No hidden draws of the opponent. */
export function recapGame(review, seat) {
  const events = review.perspectives[seat], result = review.result;
  const gains = [[], []];
  for (const e of events) if (e.kind === 'gain') gains[e.player].push(`turn ${e.turn}: ${e.card}`);
  const side = (player) => ({ gains: gains[player], score: result.scores?.[player], turns: result.turns[player] });
  return recapText({ kingdom: review.kingdom.cards, first: review.first === seat, own: side(seat), theirs: side(1 - seat),
    points: !result.scores ? null : result.winners.length > 1 ? 0.5 : result.winners[0] === seat ? 1 : 0 });
}

const COIN_LEVELS = [[8, Infinity, '8 or more coins'], [7, 7, '7 coins'], [6, 6, '6 coins'], [5, 5, '5 coins'], [4, 4, '4 coins'], [3, 3, '3 coins'], [0, 2, '2 or fewer coins']];

/** What each player bought at each coin level, from both seats' saved buy decisions. A buy that was passed up counts as 'nothing'. */
export function buysByCoins(ownJournal, theirJournal) {
  const tally = (journal, low, high) => {
    const counts = new Map();
    for (const entry of journal) {
      if (entry.kind !== 'buy' || entry.coins < low || entry.coins > high) continue;
      const name = CARDS[entry.picked] ? entry.picked : 'nothing';
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name, count]) => `${name} ${count}`).join(', ');
  };
  const lines = [];
  for (const [low, high, label] of COIN_LEVELS) {
    const mine = tally(ownJournal, low, high), theirs = tally(theirJournal, low, high);
    if (mine || theirs) lines.push(`- With ${label}: ${[mine && `you bought ${mine}`, theirs && `the opponent bought ${theirs}`].filter(Boolean).join('; ')}.`);
  }
  return ['What each player bought, by the coins they had for that buy:', ...lines];
}

/**
 * The same record as recapGame, rebuilt from a saved game: the seat's result row and both seats' decision journals.
 * Every card a seat gains in the study comes from one of its own buy or gain decisions, so the journals hold the full list.
 * With `coins`, the record also lists what each player bought at each coin level. A seat sees every card its opponent plays,
 * so the opponent's coins at each buy are public to it.
 */
export function recapFromSaved({ kingdom, row, own, theirs, coins = false }) {
  const gains = (journal) => journal.filter((entry) => CARDS[entry.picked]).map((entry) => `turn ${entry.turn}: ${entry.picked}`);
  return recapText({ kingdom, first: row.model_first, points: row.points,
    own: { gains: gains(own), score: row.vp_own, turns: row.turns_own }, theirs: { gains: gains(theirs), score: row.vp_opponent, turns: row.turns_opponent },
    extra: coins ? buysByCoins(own, theirs) : [] });
}

/**
 * Messages asking the model to write or rewrite its notebook. `recap` is null before the first game.
 * With `compare`, the ask adds one step before the rewrite: compare the two players' buys at each coin level.
 */
export function notebookMessages(notebook, recap, maxWords, { compare = false } = {}) {
  const ask = `It replaces the old one. Keep what will help you win future games against different opponents and different card sets. Use at most ${maxWords} words. Reply with the notebook text only.`;
  const step = compare ? 'Before you rewrite it, compare what you and the opponent bought at each coin level. ' : '';
  const user = recap === null
    ? `You have not played yet. You keep a private notebook between games. Write the notebook you want to start with. ${ask}`
    : `Your notebook before this game:\n${notebook.trim() || '(empty)'}\n\nRecord of the game you just played:\n${recap}\n\n${step}Rewrite your notebook now. ${ask}`;
  return [{ role: 'system', content: RULES }, { role: 'user', content: user }];
}

/** Trim a model-written notebook to the frozen size limit. Returns { text, truncated }. */
export function cleanNotebook(text, maxChars) {
  const trimmed = String(text ?? '').trim();
  return { text: trimmed.slice(0, maxChars), truncated: trimmed.length > maxChars };
}
