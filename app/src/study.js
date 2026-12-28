import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { sampleOpponent, OPPONENT_FAMILIES, ADMITTED_OPPONENT_FAMILIES } from "./opponents.js";
import { MODEL_IDS, OPENAI_IDS } from "./openai-provider.js";
import { resolveKingdom } from "./kingdom-config.js";

import { WIN_SERIES_LENGTH } from "./agent-session.js";

export const PREPARATIONS = ["fresh", "public_data_prepared", "live_experienced"];
export function createNotebookSchedule({ model, probePairs, kingdomId, kingdomCards, opponentFamilies }) {
  if (!MODEL_IDS.includes(model) || !Number.isSafeInteger(probePairs) || probePairs < 1 || probePairs > 100 ||
      !Array.isArray(opponentFamilies) || !opponentFamilies.length || opponentFamilies.some(f => !ADMITTED_OPPONENT_FAMILIES.includes(f))) throw new Error("invalid_notebook_study");
  const kingdom = resolveKingdom(kingdomId, kingdomCards);
  const opponent = sampleOpponent(opponentFamilies[randomInt(opponentFamilies.length)]), schedule = [];
  const startSeat = randomInt(2);
  for (let p = 0; p < probePairs; p++) {
    const seed = randomBytes(32).toString("hex"), pairId = randomUUID(), learnerSeat = (startSeat + p) % 2;
    const order = randomInt(2) ? ["fresh", "notebook_only"] : ["notebook_only", "fresh"];
    for (const preparation of order) schedule.push({ id: randomUUID(), stage: "probe", model, lineage: 0,
      preparation, condition: "fixed_profile", pairId, kingdomId, learnerSeat, first: 0,
      opponent: structuredClone(opponent), seed });
  }
  return { version: "study-schedule-3", design: "notebook_transfer", kingdom,
    confirmationEnabled: false, publicCorpusVerified: false, preparations: ["fresh", "notebook_only"],
    treatment: "notebook_only", baseline: "fresh", schedule };
}
export function createStudySchedule({ design = "learning", models = OPENAI_IDS, lineages = 5, learningGames = 5, kingdomId = "witching-hour", kingdomCards = null, preparations = PREPARATIONS, opponentFamilies = OPPONENT_FAMILIES } = {}) {
  let kingdom;
  try { kingdom = resolveKingdom(kingdomId, kingdomCards); } catch { throw new Error("invalid_study_config"); }
  if (!Number.isSafeInteger(lineages) || lineages < 1 || lineages > 100 || !Number.isSafeInteger(learningGames) || learningGames < 1 || learningGames > 100 ||
      !Array.isArray(models) || !models.length || new Set(models).size !== models.length || models.some((m) => !MODEL_IDS.includes(m)) ||
      !Array.isArray(preparations) || preparations.length < 2 || new Set(preparations).size !== preparations.length ||
      preparations.some((p) => !PREPARATIONS.includes(p)) || !preparations.includes("live_experienced") ||
      !Array.isArray(opponentFamilies) || !opponentFamilies.length || new Set(opponentFamilies).size !== opponentFamilies.length ||
      opponentFamilies.some((f) => !ADMITTED_OPPONENT_FAMILIES.includes(f))) throw new Error("invalid_study_config");
  const matched = design === "matched_win_series";
  const series = matched || design === "win_series";
  if (series && (models.length !== 1 || lineages !== 1 || learningGames !== WIN_SERIES_LENGTH)) throw new Error("invalid_win_series");
  const schedule = [];
  for (const model of models) for (let lineage = 0; lineage < lineages; lineage++) {
    const sample = () => sampleOpponent(opponentFamilies[randomInt(opponentFamilies.length)]);
    const familiar = sample();
    for (let g = 0; g < learningGames; g++) {
      const row = { id: randomUUID(), stage: "learning", model, lineage, preparation: "live_experienced", kingdomId,
        learnerSeat: (g + lineage) % 2, first: 0, opponent: familiar, seed: randomBytes(32).toString("hex") };
      if (matched) {
        row.pairId = randomUUID();
        row.condition = "fixed_profile";
        const fresh = { ...row, id: randomUUID(), stage: "probe", preparation: "fresh" };
        schedule.push(...(randomInt(2) ? [row, fresh] : [fresh, row]));
      } else schedule.push(row);
    }
    if (series) continue;
    const novel = sample();
    for (const [condition, opponent] of [["familiar_profile", familiar], ["new_profile", novel]]) for (const learnerSeat of [0, 1]) {
      const seed = randomBytes(32).toString("hex"), pairId = randomUUID();
      const order = [...preparations];
      for (let i = order.length - 1; i > 0; i--) { const j = randomInt(i + 1); [order[i], order[j]] = [order[j], order[i]]; }
      for (const preparation of order) schedule.push({ id: randomUUID(), stage: "probe", model, lineage, preparation, condition, pairId, kingdomId, learnerSeat, first: 0, opponent, seed });
    }
  }
  if (series) return { version: "study-schedule-4", design, kingdom, confirmationEnabled: false,
    publicCorpusVerified: false, preparations: matched ? ["fresh", "live_experienced"] : ["live_experienced"], schedule };
  return { version: "study-schedule-2", kingdom, confirmationEnabled: false, publicCorpusVerified: false, preparations: [...preparations], schedule };
}
export function publicSchedule(manifest) {
  return { version: manifest.version, confirmationEnabled: false,
    ...(["win_series", "matched_win_series"].includes(manifest.design) ? { design: manifest.design } : {}),
    ...(manifest.design === "notebook_transfer" ? { design: manifest.design, treatment: manifest.treatment, baseline: manifest.baseline } : {}),
    schedule: manifest.schedule.map(({ id, stage, model, lineage, preparation, condition, pairId, kingdomId, learnerSeat, first }) => ({ id, stage, model, lineage, preparation, condition, pairId, kingdomId, learnerSeat, first })) };
}
export function matchPoints(result, seat) {
  if (![0, 1].includes(seat) || result?.status !== "completed" || !Array.isArray(result.winners) || !result.winners.length ||
      new Set(result.winners).size !== result.winners.length || result.winners.some((w) => ![0, 1].includes(w))) return null;
  return result.winners.length === 2 ? 0.5 : result.winners.includes(seat) ? 1 : 0;
}
export function analyzeStudy(manifest, attempts) {
  const expected = new Set(manifest.schedule.map((s) => s.id)), records = new Map();
  if (expected.size !== manifest.schedule.length) throw new Error("duplicate_scheduled_id");
  for (const attempt of attempts) {
    if (!expected.has(attempt.id) || records.has(attempt.id)) throw new Error("unknown_or_duplicate_attempt");
    records.set(attempt.id, attempt);
  }
  if (manifest.design === "win_series") {
    const wins = manifest.schedule.filter(row => matchPoints(records.get(row.id)?.result, row.learnerSeat) === 1).length;
    return { scheduled: manifest.schedule.length, recorded: attempts.length, missing: manifest.schedule.length - attempts.length,
      wins, contrast: "total_wins", primary: [], transfer: [], comparisons: [] };
  }
  const matched = manifest.design === "matched_win_series";
  const groups = new Map(), scenarios = new Map();
  const preparations = manifest.preparations ?? PREPARATIONS;
  const treatment = manifest.treatment ?? "live_experienced";
  const baseline = manifest.baseline ?? (manifest.preparations?.includes("public_data_prepared") === false ? "fresh" : "public_data_prepared");
  if (!["live_experienced", "notebook_only"].includes(treatment) || !["fresh", "public_data_prepared"].includes(baseline) ||
      !preparations.includes(treatment) || !preparations.includes(baseline)) throw new Error("invalid_study_contrast");
  for (const row of manifest.schedule.filter((s) => matched || s.stage === "probe")) {
    const key = row.pairId;
    // Paired effects require the same scenario, not merely the same public label.
    // Keep this comparison private: neither chance nor opponent parameters enter reports.
    const scenario = JSON.stringify([row.kingdomId, row.first, row.seed, row.opponent]);
    if (scenarios.has(key) && scenarios.get(key) !== scenario) throw new Error("invalid_pair_block");
    scenarios.set(key, scenario);
    if (!groups.has(key)) groups.set(key, { pairId: key, model: row.model, lineage: row.lineage, condition: row.condition, seat: row.learnerSeat, arms: {} });
    const group = groups.get(key);
    if (!key || !preparations.includes(row.preparation) || group.model !== row.model || group.lineage !== row.lineage || group.condition !== row.condition || group.seat !== row.learnerSeat || Object.hasOwn(group.arms, row.preparation)) throw new Error("invalid_pair_block");
    const points = matchPoints(records.get(row.id)?.result, row.learnerSeat);
    group.arms[row.preparation] = matched && points !== null ? Number(points === 1) : points;
  }
  const comparisons = [];
  for (const g of groups.values()) {
    if (preparations.some((p) => !Object.hasOwn(g.arms, p))) throw new Error("incomplete_pair_block");
    const l = g.arms[treatment] ?? null, p = g.arms[baseline] ?? null;
    comparisons.push({ ...g, difference: l === null || p === null ? null : l - p,
      lower: (l ?? 0) - (p ?? 1), upper: (l ?? 1) - (p ?? 0) });
  }
  const summarize = (condition) => [...new Set(comparisons.map((c) => c.model))].map((model) => {
    const selected = comparisons.filter((c) => c.model === model && c.condition === condition);
    const complete = selected.filter((c) => c.difference !== null), mean = (xs, key) => xs.length ? xs.reduce((n, x) => n + x[key], 0) / xs.length : null;
    return { model, scheduledPairs: selected.length, completedPairs: complete.length,
      completePairMean: mean(complete, "difference"), allScheduledBounds: [mean(selected, "lower"), mean(selected, "upper")],
      lineageEffects: [...new Set(selected.map((c) => c.lineage))].map((lineage) => ({ lineage,
        completePairMean: mean(complete.filter((c) => c.lineage === lineage), "difference") })) };
  });
  const failures = {};
  for (const attempt of attempts) if (attempt.result?.status !== "completed") failures[attempt.result?.status || "missing_result"] = (failures[attempt.result?.status || "missing_result"] || 0) + 1;
  return { scheduled: manifest.schedule.length, recorded: attempts.length, missing: manifest.schedule.length - attempts.length,
    contrast: matched ? "memory_minus_reset_wins" : `${treatment}_minus_${baseline}`, failures, primary: summarize(matched || manifest.design === "notebook_transfer" ? "fixed_profile" : "familiar_profile"), transfer: summarize("new_profile"), comparisons,
    inference: "Descriptive paired effects and missing-outcome bounds only. No power or significance claim; turns are not independent learners." };
}
