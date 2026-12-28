import { createHash } from "node:crypto";
import { MODEL_IDS } from "./openai-provider.js";
import { resolveKingdom } from "./kingdom-config.js";
import { SESSION_DEFAULTS, sessionSettings, WIN_SERIES_LENGTH, WIN_SERIES_GOAL } from "./agent-session.js";
import { OPPONENT_FAMILIES, ADMITTED_OPPONENT_FAMILIES } from "./opponents.js";

// Researcher design only. Chance, credentials and spending cannot be supplied
// here. Live execution additionally requires a separate validated manifest.
export const STUDY_DEFAULTS = Object.freeze({
  version: "free-study-1", models: Object.freeze(["gpt-6.1-sol"]),
  design: "learning", probePairs: 5,
  lineages: 1, learningGames: 2, kingdomId: "witching-hour", kingdomCards: null,
  opponentFamilies: Object.freeze([...OPPONENT_FAMILIES]),
  maxDecisions: 3000, maxTurns: 160, maxCallsPerDecision: 12, maxInvalids: 2, reflectionCalls: 4,
  ...SESSION_DEFAULTS,
});
export function studyConfig(options = {}) {
  if (!options || Array.isArray(options) || typeof options !== "object" ||
      Object.keys(options).some((key) => !Object.hasOwn(STUDY_DEFAULTS, key)))
    throw new Error("invalid_study_config");
  const config = Object.fromEntries(Object.entries(STUDY_DEFAULTS).map(([key, value]) => [key, structuredClone(Object.hasOwn(options, key) ? options[key] : value)]));
  if (config.design === "notebook_transfer" && !Object.hasOwn(options, "learningGames")) config.learningGames = 0;
  if (["win_series", "matched_win_series"].includes(config.design)) {
    if (!Object.hasOwn(options, "learningGames")) config.learningGames = WIN_SERIES_LENGTH;
    if (config.learningGames !== WIN_SERIES_LENGTH || config.lineages !== 1 || config.models?.length !== 1)
      throw new Error("invalid_win_series");
  }
  const members = (xs, allowed) => Array.isArray(xs) && xs.length > 0 && new Set(xs).size === xs.length && xs.every((x) => allowed.includes(x));
  if (config.version !== STUDY_DEFAULTS.version || !["learning", "notebook_transfer", "win_series", "matched_win_series"].includes(config.design) || !members(config.models, MODEL_IDS) ||
      !members(config.opponentFamilies, ADMITTED_OPPONENT_FAMILIES))
    throw new Error("invalid_study_config");
  const notebook = config.design === "notebook_transfer";
  if (notebook && (config.models.length !== 1 || config.lineages !== 1 || config.learningGames !== 0)) throw new Error("invalid_notebook_study");
  if (!Number.isSafeInteger(config.probePairs) || config.probePairs < 1 || config.probePairs > 100 ||
      (!notebook && config.probePairs !== STUDY_DEFAULTS.probePairs)) throw new Error("invalid_probe_pairs");
  try {
    const kingdom = resolveKingdom(config.kingdomId, config.kingdomCards);
    if (config.kingdomId === "custom") config.kingdomCards = kingdom.cards;
    sessionSettings(config);
  } catch { throw new Error("invalid_study_config"); }
  for (const [key, max] of Object.entries({ lineages: 100, learningGames: 100, maxDecisions: 10000, maxTurns: 1000, maxCallsPerDecision: 100, maxInvalids: 20, reflectionCalls: 100 }))
    if (!Number.isSafeInteger(config[key]) || config[key] < (notebook && key === "learningGames" ? 0 : 1) || config[key] > max) throw new Error("invalid_study_config");
  if (config.models.length * config.lineages * (config.learningGames + 8) > 20000) throw new Error("study_too_large");
  return config;
}
export const studyConfigDigest = (config) => createHash("sha256").update(JSON.stringify(studyConfig(config))).digest("hex");
export function studyPreview(options = {}) {
  const configuration = studyConfig(options), learners = configuration.models.length * configuration.lineages;
  if (configuration.design === "matched_win_series") return {
    mode: "mock_study", configuration, configDigest: studyConfigDigest(configuration),
    objective: WIN_SERIES_GOAL, totalGames: 2 * WIN_SERIES_LENGTH, learningGames: WIN_SERIES_LENGTH,
    probeGames: WIN_SERIES_LENGTH, pairedProbes: WIN_SERIES_LENGTH, preparationArms: ["fresh", "live_experienced"], apiSpendUSD: 0,
    disclaimer: "Both players play 50 games. Only one carries experience between games.",
  };
  if (configuration.design === "win_series") return {
    mode: "mock_study", configuration, configDigest: studyConfigDigest(configuration),
    objective: WIN_SERIES_GOAL, totalGames: WIN_SERIES_LENGTH, learningGames: WIN_SERIES_LENGTH,
    probeGames: 0, pairedProbes: 0, preparationArms: ["live_experienced"], apiSpendUSD: 0,
    disclaimer: "Schedule preview. Only outright wins count toward the series score.",
  };
  if (configuration.design === "notebook_transfer") return {
    mode: "mock_study", configuration, configDigest: studyConfigDigest(configuration),
    learningGames: 0, probeGames: 2 * configuration.probePairs, totalGames: 2 * configuration.probePairs,
    pairedProbes: configuration.probePairs, apiSpendUSD: 0, preparationArms: ["fresh", "notebook_only"],
    notebookRequired: true,
    disclaimer: "Plan only. One fixed scripted opponent and one imported notebook; no schedule, files or inference. Mock policies do not establish notebook benefit.",
  };
  return { mode: "mock_study", configuration, configDigest: studyConfigDigest(configuration),
    learningGames: learners * configuration.learningGames, probeGames: learners * 8,
    totalGames: learners * (configuration.learningGames + 8), pairedProbes: learners * 4,
    apiSpendUSD: 0, preparationArms: ["fresh", "live_experienced"],
    disclaimer: "Plan only; no schedule sampled, files written or games played. Model IDs label mock sessions, not live inference. New opponent profiles are sampled with replacement." };
}
