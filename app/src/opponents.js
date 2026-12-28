import { randomInt, randomUUID } from "node:crypto";
import { choose, Memory } from "./agents.js";
import { PAPER_BOT_IDS, choosePaperBot } from "./paper-bots.js";

export const OPPONENT_FAMILIES = ["money", "engine", "pressure", "gardens"];
export const ADMITTED_OPPONENT_FAMILIES = [...OPPONENT_FAMILIES, ...PAPER_BOT_IDS];
export function sampleOpponent(family = OPPONENT_FAMILIES[randomInt(4)]) {
  if (!ADMITTED_OPPONENT_FAMILIES.includes(family)) throw new Error("unknown_opponent_family");
  if (PAPER_BOT_IDS.includes(family)) return { id: randomUUID(), family };
  // Sampling is independent of game randomness. Parameters are researcher-only.
  return { id: randomUUID(), family, duchyAt: randomInt(2, 5), estateAt: randomInt(1, 3), attackCopies: randomInt(1, 3) };
}
export function chooseOpponent(view, events, profile) {
  if (PAPER_BOT_IDS.includes(profile.family)) return choosePaperBot(view, events, profile.family);
  const base = choose(view, events, new Memory(), profile.family === "money" ? "money" : "engine");
  if (!["buy", "gain"].includes(view.decision.kind)) return base;
  const own = { Copper: 7, Estate: 3 };
  for (const e of events) if (e.player === view.you && ["gain", "trash"].includes(e.kind))
    own[e.card] = (own[e.card] ?? 0) + (e.kind === "gain" ? 1 : -1);
  const offered = (name) => view.decision.options.find((o) => o.card === name);
  let wanted = ["Province"];
  if (view.supply.Province <= profile.duchyAt) wanted.push("Duchy");
  if (view.supply.Province <= profile.estateAt) wanted.push("Estate");
  if (profile.family === "pressure" && view.supply.Province > profile.duchyAt) {
    if (view.supply.Curse > 0 && (own.Witch ?? 0) < profile.attackCopies) wanted.push("Witch");
    if ((own.Militia ?? 0) < profile.attackCopies) wanted.push("Militia");
  }
  if (profile.family === "gardens" && view.supply.Gardens > 0) wanted.push("Gardens");
  if (profile.family === "money") wanted.push("Gold", ...((own.Smithy ?? 0) < 1 ? ["Smithy"] : []), "Silver");
  const preferred = wanted.map(offered).find(Boolean);
  return preferred ? { selection: [preferred.id], rationale: "Fixed parameterized policy using its legal history and the visible supply.", memoryUsed: [] } : base;
}
