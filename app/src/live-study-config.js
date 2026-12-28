import { studyConfig, studyPreview } from "./study-config.js";
import { estimateCost, newBudget } from "./budget-ledger.js";

// Standard, short-context ceilings checked 2026-11-11 at
// https://developers.openai.com/api/docs/pricing (including 12h cache writes).
import { MUSE, MUSE_PRICE } from "./openrouter.js";
function keys(value, expected) {
  return value && !Array.isArray(value) && typeof value === "object" &&
    Object.keys(value).sort().join() === [...expected].sort().join();
}
export function liveStudyConfig(input, { requireEnabled = false } = {}) {
  if (!keys(input, ["version", "study", "runtime"]) || input.version !== "live-study-1" ||
      !keys(input.runtime, ["paidExecution", "accessVerified", "environmentReviewed", "limitMicros", "prices"]))
    throw new Error("invalid_live_manifest");
  const study = studyConfig(input.study);
  const runtime = Object.fromEntries(["paidExecution", "accessVerified", "environmentReviewed", "limitMicros", "prices"].map((k) => [k, structuredClone(input.runtime[k])]));
  const [model] = study.models;
  if (study.models.length !== 1 || !["gpt-6.1-sol", MUSE].includes(model) ||
      ["paidExecution", "accessVerified", "environmentReviewed"].some((k) => typeof runtime[k] !== "boolean") ||
      !keys(runtime.prices, [model]) || !keys(runtime.prices[model], ["inputCeiling", "output"])) throw new Error("invalid_live_manifest");
  newBudget(runtime.limitMicros);
  const price = runtime.prices[model];
  estimateCost(study.maxInputTokens, study.maxOutputTokens, price);
  const floor = model === MUSE ? MUSE_PRICE : { inputCeiling: 5, output: 10 };
  if (price.inputCeiling < floor.inputCeiling || price.output < floor.output) throw new Error("price_below_reviewed_ceiling");
  runtime.prices = { [model]: { inputCeiling: price.inputCeiling, output: price.output } };
  if (requireEnabled && (!runtime.paidExecution || !runtime.accessVerified || !runtime.environmentReviewed || runtime.limitMicros <= 0))
    throw new Error("paid_execution_disabled");
  return { version: input.version, study, runtime };
}
export function liveStudyPreview(input) {
  const manifest = liveStudyConfig(input), { apiSpendUSD, disclaimer, ...preview } = studyPreview(manifest.study);
  return { ...preview, mode: "model_study_plan", manifest,
    executionEnabled: manifest.runtime.paidExecution && manifest.runtime.accessVerified && manifest.runtime.environmentReviewed && manifest.runtime.limitMicros > 0,
    totalAllowanceUSD: manifest.runtime.limitMicros / 1000000,
    disclaimer: "Plan only. No access check or inference, no schedule sampled, no files written. The allowance covers the entire study, including probes and reflection; it is not a per-game budget. Completion and learning are not guaranteed." };
}
