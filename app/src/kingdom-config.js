import { CARDS, KINGDOMS } from "./cards.js";

const basic = new Set(["Copper", "Silver", "Gold", "Estate", "Duchy", "Province", "Curse"]);
export const KINGDOM_CARDS = Object.freeze(Object.keys(CARDS).filter((name) => !basic.has(name)).sort());

// Public card selection only. Randomness and engine state are never configuration.
export function resolveKingdom(kingdomId, kingdomCards = null) {
  if (kingdomId !== "custom") {
    const preset = KINGDOMS.find((k) => k.id === kingdomId);
    if (!preset || kingdomCards !== null) throw new Error("invalid_kingdom_config");
    return structuredClone(preset);
  }
  if (!Array.isArray(kingdomCards) || kingdomCards.length !== 10 || new Set(kingdomCards).size !== 10 ||
      kingdomCards.some((name) => !KINGDOM_CARDS.includes(name))) throw new Error("invalid_kingdom_config");
  return { id: "custom", name: "Custom kingdom", theme: "Ten selected cards from the supported pool", cards: [...kingdomCards].sort() };
}
