import { CARDS, KINGDOMS, counts, allCards, points } from "./cards.js";
import { secret, makeStream, shuffle } from "./random.js";

export const ENGINE_VERSION = "0.2.0";
export class ActionError extends Error {
  constructor(code = "invalid_action") {
    super(code);
    this.code = code;
  }
}
const copy = (x) => structuredClone(x);
// Counts are public after a game, but their insertion order can encode unseen
// deck order. Preserve raw audit state and canonicalize only player projections.
function publicResult(result) {
  if (!result) return null;
  const value = copy(result);
  value.decks = value.decks.map((deck) =>
    Object.fromEntries(Object.keys(deck).sort().map((card) => [card, deck[card]])),
  );
  return value;
}
const basic = [
  "Copper",
  "Silver",
  "Gold",
  "Estate",
  "Duchy",
  "Province",
  "Curse",
];
export async function newGame({
  kingdom = KINGDOMS[0].cards,
  names = ["Engine Builder", "Money + Smithy"],
  first = 0,
  seed = secret(),
  id = crypto.randomUUID(),
} = {}) {
  if (
    !Array.isArray(kingdom) ||
    kingdom.length !== 10 ||
    new Set(kingdom).size !== 10 ||
    kingdom.some(
      (c) =>
        typeof c !== "string" || !Object.hasOwn(CARDS, c) || basic.includes(c),
    ) ||
    ![0, 1].includes(first) ||
    !Array.isArray(names) ||
    names.length !== 2 ||
    names.some((n) => typeof n !== "string" || n.length > 80)
  )
    throw new Error("Invalid game configuration");
  const state = {
    version: ENGINE_VERSION,
    id,
    kingdom: [...kingdom],
    names: [...names],
    current: first,
    turn: 1,
    phase: "action",
    actions: 1,
    buys: 1,
    coins: 0,
    merchants: 0,
    silverPlayed: false,
    pending: null,
    decisionCounters: [0, 0],
    events: [],
    requests: {},
    ledger: [],
    result: null,
    rng: [
      await makeStream(seed, "player-0"),
      await makeStream(seed, "player-1"),
    ],
    supply: {
      Copper: 46,
      Silver: 40,
      Gold: 30,
      Estate: 8,
      Duchy: 8,
      Province: 8,
      Curse: 10,
    },
    trash: [],
    players: names.map(() => ({
      deck: [...Array(7).fill("Copper"), ...Array(3).fill("Estate")],
      hand: [],
      discard: [],
      play: [],
      turns: 0,
    })),
  };
  for (const c of kingdom) state.supply[c] = c === "Gardens" ? 8 : 10;
  state.inventory = inventory(state);
  emit(state, "setup", `A new kingdom. ${names[first]} plays first.`);
  for (let i = 0; i < 2; i++) {
    await shuffle(state.players[i].deck, state.rng[i]);
    await draw(state, i, 5);
  }
  await advance(state);
  return state;
}
function emit(s, kind, text, data = {}, actor = null, privateData = null) {
  // A private field augments only the entitled viewer's event, never the public text.
  s.events.push({ turn: s.turn, kind, text, data, actor, privateData });
}
export function history(s, actor, cursor = 0) {
  if (![0, 1].includes(actor) || !Number.isSafeInteger(cursor) || cursor < 0)
    throw new ActionError();
  return s.events
    .slice(cursor)
    .map((e, i) => {
      const event = {
        index: cursor + i,
        turn: e.turn,
        kind: e.kind,
        text: e.text,
        ...copy(e.data),
        ...(e.actor === actor ? copy(e.privateData || {}) : {}),
      };
      if (event.result) event.result = publicResult(event.result);
      return event;
    });
}
async function draw(s, actor, amount) {
  const p = s.players[actor],
    cards = [];
  for (let n = 0; n < amount; n++) {
    if (!p.deck.length && p.discard.length) {
      p.deck = p.discard;
      p.discard = [];
      await shuffle(p.deck, s.rng[actor]);
      emit(s, "shuffle", `${s.names[actor]} shuffles their discard pile.`, {
        player: actor,
      });
    }
    if (!p.deck.length) break;
    const card = p.deck.pop();
    p.hand.push(card);
    cards.push(card);
  }
  if (cards.length)
    emit(
      s,
      "draw",
      `${s.names[actor]} draws ${cards.length} card${cards.length === 1 ? "" : "s"}.`,
      { player: actor, count: cards.length },
      actor,
      { cards },
    );
}
function decision(
  s,
  actor,
  kind,
  prompt,
  options,
  min = 1,
  max = 1,
  data = {},
) {
  s.pending = {
    id: `${s.id}:${actor}:${++s.decisionCounters[actor]}`,
    actor,
    kind,
    prompt,
    min,
    max,
    data,
    options: options.map((o, i) => ({ id: `c${i}`, ...o })),
  };
}
const handOptions = (s, actor, filter = () => true) =>
  s.players[actor].hand.flatMap((card, index) =>
    filter(card) ? [{ label: card, card, index }] : [],
  );
function gain(s, actor, card, to = "discard") {
  if (!(s.supply[card] > 0)) return;
  s.supply[card]--;
  s.players[actor][to].push(card);
  emit(
    s,
    "gain",
    `${s.names[actor]} gains ${card}${to === "hand" ? " to hand" : ""}.`,
    { player: actor, card, to },
  );
}
function gainDecision(s, actor, cap, treasureOnly = false, to = "discard") {
  const options = Object.keys(s.supply)
    .sort()
    .filter(
      (c) =>
        s.supply[c] > 0 &&
        CARDS[c].cost <= cap &&
        (!treasureOnly || CARDS[c].type === "Treasure"),
    )
    .map((card) => ({ card, label: card }));
  if (options.length)
    decision(
      s,
      actor,
      "gain",
      `Choose ${treasureOnly ? "a Treasure" : "a card"} priced at $${cap} or less${to === "hand" ? " for your hand" : ""}.`,
      options,
      1,
      1,
      { to },
    );
}
function trashSelected(s, actor, selected) {
  removeFromHand(s, actor, selected);
  for (const o of selected) {
    s.trash.push(o.card);
    emit(s, "trash", `${s.names[actor]} trashes ${o.card}.`, {
      player: actor,
      card: o.card,
    });
  }
}
function removeFromHand(s, actor, selected) {
  const indices = new Set(selected.map((o) => o.index));
  s.players[actor].hand = s.players[actor].hand.filter(
    (_, i) => !indices.has(i),
  );
}
function discardSelected(s, actor, selected) {
  if (!selected.length) return;
  removeFromHand(s, actor, selected);
  const cards = selected.map((o) => o.card);
  s.players[actor].discard.push(...cards);
  emit(
    s,
    "discard",
    `${s.names[actor]} discards ${cards.length}; ${cards.at(-1)} is on top.`,
    { player: actor, count: cards.length, top: cards.at(-1) },
    actor,
    { cards },
  );
}
async function play(s, actor, option) {
  const p = s.players[actor],
    card = option.card,
    def = CARDS[card];
  p.hand.splice(option.index, 1);
  p.play.push(card);
  emit(s, "play", `${s.names[actor]} plays ${card}.`, { player: actor, card });
  if (def.type === "Treasure") {
    s.coins += def.coins;
    if (card === "Silver" && !s.silverPlayed) {
      s.coins += s.merchants;
      s.silverPlayed = true;
    }
    return;
  }
  s.actions--;
  if (def.attack) {
    // Moat is revealed before the Attack does anything, including Witch's draw
    // or Militia's coins. Always suspend, even if the defender has no Moat.
    const target = 1 - actor;
    const options = [{ label: "Allow attack", action: "allow" }];
    if (s.players[target].hand.includes("Moat"))
      options.push({ label: "Reveal Moat", action: "block", card: "Moat" });
    decision(s, target, "reaction", `${card}: allow the attack or reveal Moat.`, options, 1, 1, { attack: card });
    return;
  }
  s.actions += def.actions || 0;
  s.buys += def.buys || 0;
  s.coins += def.coins || 0;
  if (def.draw) await draw(s, actor, def.draw);
  if (card === "Merchant") s.merchants++;
  if (card === "Council Room") await draw(s, 1 - actor, 1);
  if (card === "Chapel")
    decision(
      s,
      actor,
      "trash",
      "Select zero to four cards to trash.",
      handOptions(s, actor),
      0,
      Math.min(4, p.hand.length),
    );
  if (card === "Cellar")
    decision(
      s,
      actor,
      "cellar",
      "Choose discards in order. The last is public. Draw one replacement per discard.",
      handOptions(s, actor),
      0,
      p.hand.length,
    );
  if (card === "Workshop") gainDecision(s, actor, 4);
  if (card === "Remodel" && p.hand.length)
    decision(
      s,
      actor,
      "remodel",
      "Choose a card to trash. Its replacement can cost up to two coins more.",
      handOptions(s, actor),
    );
  if (card === "Mine") {
    const options = handOptions(s, actor, (c) => CARDS[c].type === "Treasure");
    if (options.length)
      decision(
        s,
        actor,
        "mine",
        "Optionally trash a Treasure. Take a replacement Treasure worth up to three coins more into your hand.",
        options,
        0,
        1,
      );
  }
}
function endCondition(s) {
  return (
    s.supply.Province === 0 ||
    Object.values(s.supply).filter((n) => n === 0).length >= 3
  );
}
function finish(s) {
  const scores = s.players.map((p) => points(allCards(p))),
    turns = s.players.map((p) => p.turns);
  const best = Math.max(...scores),
    tied = [0, 1].filter((i) => scores[i] === best),
    fewest = Math.min(...tied.map((i) => turns[i]));
  const winners = tied.filter((i) => turns[i] === fewest);
  s.result = {
    status: "completed",
    scores,
    turns,
    winners,
    reason: s.supply.Province === 0 ? "province_empty" : "three_piles_empty",
    decks: s.players.map((p) => counts(allCards(p))),
  };
  emit(
    s,
    "end",
    winners.length === 2
      ? "The game is a draw."
      : `${s.names[winners[0]]} wins.`,
    { result: copy(s.result) },
  );
  s.pending = null;
  s.phase = "finished";
}
async function cleanup(s, top) {
  const actor = s.current,
    p = s.players[actor],
    cards = [...p.play, ...p.hand];
  if (top) {
    const i = cards.indexOf(top);
    cards.splice(i, 1);
    cards.push(top);
  }
  p.discard.push(...cards);
  p.play = [];
  p.hand = [];
  if (cards.length)
    emit(
      s,
      "cleanup",
      `${s.names[actor]} cleans up; ${cards.at(-1)} is on top.`,
      { player: actor, count: cards.length, top: cards.at(-1) },
    );
  await draw(s, actor, 5);
  p.turns++;
  emit(s, "turn_end", `${s.names[actor]} finishes turn ${p.turns}.`, {
    player: actor,
    completedTurns: p.turns,
  });
  if (endCondition(s)) {
    finish(s);
    return;
  }
  s.current = 1 - actor;
  s.turn++;
  s.phase = "action";
  s.actions = 1;
  s.buys = 1;
  s.coins = 0;
  s.merchants = 0;
  s.silverPlayed = false;
}
export async function advance(s) {
  while (!s.pending && !s.result) {
    const actor = s.current,
      p = s.players[actor];
    if (s.phase === "action") {
      const options =
        s.actions > 0
          ? handOptions(s, actor, (c) => CARDS[c].type === "Action")
          : [];
      if (!options.length) {
        s.phase = "treasure";
        continue;
      }
      decision(
        s,
        actor,
        "action",
        "Play an Action, or finish the Action phase.",
        [...options, { label: "End actions", action: "end" }],
      );
    } else if (s.phase === "treasure") {
      const options = handOptions(
        s,
        actor,
        (c) => CARDS[c].type === "Treasure",
      );
      if (!options.length) {
        s.phase = "buy";
        continue;
      }
      decision(
        s,
        actor,
        "treasure",
        "Play a Treasure, or finish playing Treasures.",
        [...options, { label: "End treasures", action: "end" }],
      );
    } else if (s.phase === "buy") {
      if (s.buys === 0) {
        s.phase = "cleanup";
        continue;
      }
      const options = Object.keys(s.supply)
        .sort()
        .filter((c) => s.supply[c] > 0 && CARDS[c].cost <= s.coins)
        .map((card) => ({ label: card, card }));
      decision(
        s,
        actor,
        "buy",
        `Spend up to $${s.coins}. ${s.buys} buy${s.buys === 1 ? "" : "s"} remaining.`,
        [...options, { label: "End buys", action: "end" }],
      );
    } else if (s.phase === "cleanup") {
      const cards = [...new Set([...p.play, ...p.hand])].sort();
      if (cards.length > 1)
        decision(
          s,
          actor,
          "cleanup",
          "Choose the public top card of your discard pile.",
          cards.map((card) => ({ card, label: card })),
        );
      else await cleanup(s, cards[0]);
    } else throw new Error("Invalid engine phase");
  }
}
export function observe(s, actor) {
  if (![0, 1].includes(actor)) throw new ActionError();
  const d = s.pending;
  return {
    version: s.version,
    gameId: s.id,
    you: actor,
    names: [...s.names],
    turn: s.turn,
    currentPlayer: s.current,
    phase: s.result
      ? "finished"
      : actor === s.current
        ? s.phase
        : "opponent_turn",
    actions: s.actions,
    buys: s.buys,
    coins: s.coins,
    kingdom: [...s.kingdom],
    supply: copy(s.supply),
    trash: [...s.trash],
    players: s.players.map((p, i) => ({
      name: s.names[i],
      handCount: p.hand.length,
      inPlay: [...p.play],
      discardTop: p.discard.at(-1) || null,
      turns: p.turns,
      ...(i === actor ? { hand: [...p.hand], deckCount: p.deck.length } : {}),
    })),
    decision:
      d?.actor === actor
        ? {
            id: d.id,
            kind: d.kind,
            prompt: d.prompt,
            min: d.min,
            max: d.max,
            options: d.options.map(({ id, label, card, action }) => ({
              id,
              label,
              ...(card ? { card } : {}),
              ...(action ? { action } : {}),
            })),
          }
        : null,
    result: publicResult(s.result),
  };
}
export async function applyAction(state, actor, request) {
  if (state?.version !== ENGINE_VERSION) throw new ActionError("engine_version_mismatch");
  if (
    ![0, 1].includes(actor) ||
    !request ||
    typeof request !== "object" ||
    Array.isArray(request)
  )
    throw new ActionError();
  const keys = Object.keys(request).sort().join(",");
  if (
    keys !== "decisionId,requestId,selection" ||
    typeof request.requestId !== "string" ||
    !/^[a-zA-Z0-9_-]{1,100}$/.test(request.requestId) ||
    typeof request.decisionId !== "string" ||
    !Array.isArray(request.selection)
  )
    throw new ActionError();
  const signature = JSON.stringify([request.decisionId, request.selection]);
  const cacheKey = `${actor}:${request.requestId}`;
  if (Object.hasOwn(state.requests, cacheKey)) {
    if (state.requests[cacheKey].signature !== signature)
      throw new ActionError("request_conflict");
    return {
      state,
      response: copy(state.requests[cacheKey].response),
      duplicate: true,
    };
  }
  const d = state.pending;
  if (!d || d.actor !== actor || d.id !== request.decisionId)
    throw new ActionError("stale_or_unauthorized");
  const ids = request.selection;
  if (
    ids.some((x) => typeof x !== "string") ||
    new Set(ids).size !== ids.length ||
    ids.length < d.min ||
    ids.length > d.max ||
    ids.some((id) => !d.options.some((o) => o.id === id))
  )
    throw new ActionError();
  // Clone only mutable fields; prior event/ledger entries are append-only.
  const s = {
    ...state,
    players: copy(state.players),
    supply: { ...state.supply },
    trash: [...state.trash],
    rng: copy(state.rng),
    pending: null,
    decisionCounters: [...state.decisionCounters],
    events: state.events.slice(),
    requests: { ...state.requests },
    ledger: state.ledger.slice(),
  };
  const selected = ids.map((id) => d.options.find((o) => o.id === id)),
    o = selected[0];
  if (["action", "treasure"].includes(d.kind)) {
    if (o.action === "end") s.phase = d.kind === "action" ? "treasure" : "buy";
    else await play(s, actor, o);
  } else if (d.kind === "buy") {
    if (o.action === "end") s.phase = "cleanup";
    else {
      s.coins -= CARDS[o.card].cost;
      s.buys--;
      emit(s, "buy", `${s.names[actor]} buys ${o.card}.`, {
        player: actor,
        card: o.card,
      });
      gain(s, actor, o.card);
    }
  } else if (d.kind === "cleanup") await cleanup(s, o.card);
  else if (d.kind === "trash") trashSelected(s, actor, selected);
  else if (d.kind === "cellar") {
    discardSelected(s, actor, selected);
    await draw(s, actor, selected.length);
  } else if (d.kind === "discard") discardSelected(s, actor, selected);
  else if (d.kind === "gain") gain(s, actor, o.card, d.data.to);
  else if (d.kind === "remodel" || d.kind === "mine") {
    if (o) {
      trashSelected(s, actor, selected);
      gainDecision(
        s,
        actor,
        CARDS[o.card].cost + (d.kind === "mine" ? 3 : 2),
        d.kind === "mine",
        d.kind === "mine" ? "hand" : "discard",
      );
    }
  } else if (d.kind === "reaction") {
    if (o.action === "block")
      emit(
        s,
        "reveal",
        `${s.names[actor]} reveals Moat and blocks ${d.data.attack}.`,
        { player: actor, card: "Moat", attack: d.data.attack },
      );
    const attack = CARDS[d.data.attack];
    s.coins += attack.coins || 0;
    if (attack.draw) await draw(s, s.current, attack.draw);
    if (o.action !== "block" && d.data.attack === "Witch") gain(s, actor, "Curse");
    else if (o.action !== "block" && d.data.attack === "Militia") {
      const n = Math.max(0, s.players[actor].hand.length - 3);
      if (n)
        decision(
          s,
          actor,
          "discard",
          `Discard exactly ${n} cards, in order. Only the last is public.`,
          handOptions(s, actor),
          n,
          n,
        );
    }
  } else throw new Error("Unsupported decision");
  await advance(s);
  assertInvariants(s);
  s.ledger.push({ actor, request: copy(request) });
  const response = { accepted: true, decisionId: request.decisionId };
  s.requests[cacheKey] = { signature, response };
  return { state: s, response, duplicate: false };
}
export function inventory(s) {
  const result = { ...s.supply };
  for (const card of [...s.trash, ...s.players.flatMap(allCards)])
    result[card] = (result[card] || 0) + 1;
  return Object.fromEntries(Object.entries(result).sort());
}
export function assertInvariants(s) {
  if (JSON.stringify(inventory(s)) !== JSON.stringify(s.inventory))
    throw new Error("Card conservation violation");
  if (
    Object.values(s.supply).some((n) => !Number.isInteger(n) || n < 0) ||
    [s.actions, s.buys, s.coins].some((n) => !Number.isInteger(n) || n < 0)
  )
    throw new Error("Invalid counter");
  if (!s.result && !s.pending) throw new Error("No pending decision");
  if (s.result && s.pending) throw new Error("Terminal state has a decision");
}
export function auditView(s) {
  // Researcher-only; never passed to agents. Deliberately excludes RNG and draw order.
  return {
    scores: s.players.map((p) => points(allCards(p))),
    decks: s.players.map((p) => counts(allCards(p))),
    turn: s.turn,
  };
}
