import { CARDS, counts } from "./cards.js";

export const BOT_NAMES = ["Engine Builder", "Money + Smithy"];
export class Memory {
  #files;
  constructor(files = {}) {
    this.#files = structuredClone(files);
  }
  read(name) {
    this.#check(name);
    return this.#files[name] ?? null;
  }
  write(name, text) {
    this.#check(name);
    if (typeof text !== "string") throw new Error("Memory values must be text");
    const next = { ...this.#files, [name]: text };
    if (new TextEncoder().encode(JSON.stringify(next)).length > 98304)
      throw new Error("Memory quota exceeded");
    this.#files = next;
  }
  list() {
    return Object.keys(this.#files).sort();
  }
  snapshot() {
    return structuredClone(this.#files);
  }
  #check(name) {
    if (typeof name !== "string" || !/^[a-zA-Z0-9_-]{1,64}\.txt$/.test(name))
      throw new Error("Invalid memory name");
  }
}

// Trusted, fixed heuristic policies. These consume detached observations, never engine state.
// Their annotations are rule explanations, not model reasoning or evidence of learning.
export function choose(observation, events, memory, style = "engine") {
  const d = observation.decision;
  if (!d) throw new Error("No decision");
  const you = observation.you;
  const deck = { Copper: 7, Estate: 3 };
  for (const e of events) {
    if (e.player !== you) continue;
    if (e.kind === "gain") deck[e.card] = (deck[e.card] || 0) + 1;
    if (e.kind === "trash") deck[e.card] = (deck[e.card] || 0) - 1;
  }
  const own = (c) => deck[c] || 0;
  const available = (c) => d.options.find((o) => o.card === c);
  const end = () => d.options.find((o) => o.action === "end");
  const province = observation.supply.Province;
  let selected = [],
    rationale = "";
  const pick = (option, why) => {
    selected = option ? [option.id] : [];
    rationale = why;
  };
  if (d.kind === "treasure")
    pick(
      d.options.find((o) => o.card),
      "Play an available Treasure; there is no benefit to withholding it in this policy.",
    );
  else if (d.kind === "action") {
    const priority = [
      "Chapel",
      "Village",
      "Festival",
      "Laboratory",
      "Market",
      "Merchant",
      "Cellar",
      "Witch",
      "Militia",
      "Council Room",
      "Smithy",
      "Moat",
      "Mine",
      "Remodel",
      "Workshop",
    ];
    const hand = counts(observation.players[you].hand);
    const options = d.options.filter(
      (o) =>
        o.card &&
        !(
          o.card === "Chapel" &&
          !(
            hand.Curse ||
            hand.Estate ||
            (hand.Copper > 2 && own("Silver") + own("Gold") > 0)
          )
        ),
    );
    const o = options.sort(
      (a, b) => priority.indexOf(a.card) - priority.indexOf(b.card),
    )[0];
    pick(
      o || end(),
      o
        ? `Play ${o.card} using the fixed action priority.`
        : "No useful action under this heuristic.",
    );
  } else if (d.kind === "buy" || d.kind === "gain") {
    const desired = [];
    if (d.kind === "buy") {
      desired.push("Province");
      if (province <= 4) desired.push("Duchy");
      if (province <= 2) desired.push("Estate");
    }
    if (style === "engine") {
      if (own("Witch") < 1 && observation.supply.Curse > 0 && province > 3)
        desired.push("Witch");
      if (own("Chapel") < 1 && observation.players[you].turns < 5)
        desired.push("Chapel");
      const terminals = [
        "Smithy",
        "Witch",
        "Militia",
        "Council Room",
        "Moat",
        "Remodel",
        "Mine",
        "Workshop",
      ].reduce((n, c) => n + own(c), 0);
      if (terminals > own("Village") + own("Festival") && own("Village") < 4)
        desired.push("Village");
      if (own("Laboratory") < 4) desired.push("Laboratory");
      if (own("Market") < 2) desired.push("Market");
      if (own("Festival") < 2 && terminals > 1) desired.push("Festival");
      if (own("Militia") < 1 && !own("Witch") && province > 3)
        desired.push("Militia");
      if (own("Smithy") < Math.min(3, 1 + own("Village") + own("Festival")))
        desired.push("Smithy");
      if (own("Council Room") < 1 && own("Village") + own("Festival") > 0)
        desired.push("Council Room");
      desired.push("Gold");
      if (own("Merchant") < 1 && own("Silver")) desired.push("Merchant");
      desired.push("Silver");
    } else {
      desired.push("Gold");
      if (own("Smithy") < 1) desired.push("Smithy");
      desired.push("Silver");
    }
    const preferred = desired.map(available).find(Boolean);
    if (preferred)
      pick(
        preferred,
        `${d.kind === "gain" ? "Gain" : "Buy"} ${preferred.card}: ${style === "engine" ? "prioritize the available engine components" : "follow a treasure economy with one Smithy"}.`,
      );
    else if (d.kind === "gain") {
      const o = [...d.options].sort(
        (a, b) => CARDS[b.card].cost - CARDS[a.card].cost,
      )[0];
      pick(o, "Choose the highest-cost legal gain as a fallback.");
    } else pick(end(), "Save deck space: no desired purchase is affordable.");
  } else if (d.kind === "reaction")
    pick(
      d.options.find((o) => o.action === "block") || d.options[0],
      "Reveal Moat when available; otherwise accept the attack.",
    );
  else if (d.kind === "trash") {
    const desirable = d.options.filter(
      (o) =>
        o.card === "Curse" ||
        (o.card === "Estate" && province > 2) ||
        (o.card === "Copper" && own("Silver") + own("Gold") > 1),
    );
    selected = desirable
      .sort(
        (a, b) =>
          ["Curse", "Estate", "Copper"].indexOf(a.card) -
          ["Curse", "Estate", "Copper"].indexOf(b.card),
      )
      .slice(0, d.max)
      .map((o) => o.id);
    rationale = "Remove Curses, early Estates, and replaceable Coppers.";
  } else if (d.kind === "cellar") {
    selected = d.options
      .filter((o) => ["Victory", "Curse"].includes(CARDS[o.card].type))
      .map((o) => o.id);
    rationale = "Exchange cards that cannot help this turn.";
  } else if (d.kind === "discard") {
    const value = (c) =>
      CARDS[c].type === "Victory" || c === "Curse"
        ? 0
        : c === "Copper"
          ? 1
          : CARDS[c].cost + 2;
    selected = [...d.options]
      .sort((a, b) => value(a.card) - value(b.card))
      .slice(0, d.min)
      .map((o) => o.id);
    rationale =
      "Keep higher-value resources while meeting the attack requirement.";
  } else if (d.kind === "mine")
    pick(
      available("Silver") || available("Copper"),
      "Upgrade Silver first, then Copper; decline if only Gold is available.",
    );
  else if (d.kind === "remodel") {
    const rank = [
      "Curse",
      "Estate",
      "Copper",
      "Silver",
      "Moat",
      "Chapel",
      "Gold",
    ];
    pick(
      [...d.options].sort(
        (a, b) =>
          (rank.includes(a.card) ? rank.indexOf(a.card) : 20) -
          (rank.includes(b.card) ? rank.indexOf(b.card) : 20),
      )[0],
      "Remodel a weak card into a more valuable gain.",
    );
  } else if (d.kind === "cleanup")
    pick(
      d.options[0],
      "Choose a deterministic discard top; this baseline does not model signaling.",
    );
  else throw new Error("Unsupported policy decision");
  // This fixed policy does not retrieve prior-game memory to choose actions.
  return { selection: selected, rationale, memoryUsed: [] };
}

export function reflect(memory, result, actor, kingdomName) {
  const previous = JSON.parse(memory.read("record.txt") || "[]");
  previous.push({
    game: previous.length + 1,
    kingdom: kingdomName,
    score: result.scores?.[actor] ?? null,
    outcome:
      result.status !== "completed"
        ? result.status
        : result.winners.length === 2
          ? "draw"
          : result.winners.includes(actor)
            ? "win"
            : "loss",
  });
  memory.write("record.txt", JSON.stringify(previous, null, 2));
  memory.write(
    "policy.txt",
    "I am a fixed scripted baseline. I retain my outcomes, but do not learn or change my policy from them.",
  );
}
