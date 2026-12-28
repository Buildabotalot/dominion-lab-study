import { args, requireLive } from "./live-mode.js";
import { liveKey, MUSE, MUSE_CONTEXT, museAccess } from "../src/openrouter.js";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { liveStudyConfig, liveStudyPreview } from "../src/live-study-config.js";
import { validateNotebook, notebookSummary } from "../src/study-notebook.js";
import { runtimeSourceDigest } from "../src/source-digest.js";
import { studyConfigDigest } from "../src/study-config.js";
import { estimateCost } from "../src/budget-ledger.js";

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export async function pilotCheck(manifestInput, notebookInput, { apiKey, checkAccess = false, fetchImpl = globalThis.fetch } = {}) {
  const manifest = liveStudyConfig(manifestInput), model = manifest.study.models[0];
  if (manifest.study.design !== "notebook_transfer") throw new Error("notebook_pilot_required");
  const notebook = validateNotebook(notebookInput, { model, settings: manifest.study });
  const summary = notebookSummary(notebook), preview = liveStudyPreview(manifest);
  const sourceDigest = await runtimeSourceDigest();
  const analysisDigest = createHash("sha256").update(await readFile(new URL("./study-analysis.js", import.meta.url))).digest("hex");
  const protocolDigest = createHash("sha256").update(await readFile(new URL(notebook.source.kind === "native_pilot" ? "../../docs/archive/NOTEBOOK_PILOT_PROTOCOL.md" : "../../docs/archive/CONTROLLED_PILOT.md", import.meta.url))).digest("hex");
  const launcherHash = createHash("sha256");
  for (const file of ["pilot-check.js", "study-run.js"]) launcherHash.update(file).update(await readFile(new URL(file, import.meta.url)));
  const design = { sourceDigest, configDigest: studyConfigDigest(manifest.study), notebookDigest: summary.digest,
    analysisDigest, protocolDigest, launcherDigest: launcherHash.digest("hex") };
  const credentialPresent = typeof apiKey === "string" && apiKey.length >= 10;
  let access = { status: "not_checked" };
  // Optional read-only model metadata lookup. No generation, token count,
  // redirects, custom endpoint, credential echo or automatic retry.
  if (checkAccess) {
    if (!credentialPresent) access = { status: "credential_missing" };
    else if (model === MUSE) {
      access = { status: await museAccess(apiKey, fetchImpl) ? "model_available" : "request_failed" };
    } else {
      try {
        const response = await fetchImpl(`https://api.openai.com/v1/models/${encodeURIComponent(model)}`, {
          method: "GET", redirect: "error", signal: AbortSignal.timeout(10000), headers: { Authorization: `Bearer ${apiKey}` },
        });
        if (!response.ok) access = { status: "request_rejected", httpStatus: response.status };
        else {
          let size = 0, raw = ""; const decoder = new TextDecoder();
          for await (const chunk of response.body) {
            size += chunk.byteLength; if (size > 65536) throw new Error("response_limit");
            raw += decoder.decode(chunk, { stream: true });
          }
          raw += decoder.decode();
          access = { status: JSON.parse(raw)?.id === model ? "model_available" : "model_mismatch" };
        }
      } catch { access = { status: "request_failed" }; }
    }
  }
  const blockers = [];
  if (!credentialPresent) blockers.push("api_key_required");
  if (!preview.executionEnabled) blockers.push("execution_not_authorized");
  if (notebook.source.kind === "synthetic_fixture") blockers.push("synthetic_notebook_live_disabled");
  if (checkAccess && access.status !== "model_available") blockers.push("model_access_unverified");
  return { version: "pilot-preflight-1", model, totalGames: preview.totalGames, pairedProbes: preview.pairedProbes,
    design, designDigest: digest(design), notebook: summary, credentialPresent, access, blockers,
    allowanceUSD: manifest.runtime.limitMicros / 1000000,
    maximumReservedCallUSD: estimateCost(model === MUSE ? MUSE_CONTEXT : manifest.study.maxInputTokens, manifest.study.maxOutputTokens, manifest.runtime.prices[model]) / 1000000,
    inferencePerformed: false, compatibilityVerified: false,
    disclaimer: "Read-only preflight, not live compatibility or learning evidence. Model metadata access does not establish Responses/tool/continuation support. Per-call reservation is a ceiling, not a cost forecast. Funding assertions remain separate from the frozen experimental design." };
}
export function verifyFreeze(frozen, report) {
  if (frozen?.version !== "notebook-pilot-freeze-1" || frozen.designDigest !== digest(frozen.design) ||
      frozen.designDigest !== report.designDigest) throw new Error("pilot_design_changed");
}

async function jsonFile(file, max) {
  const raw = await readFile(file, "utf8");
  if (Buffer.byteLength(raw) > max) throw new Error("input_too_large");
  try { return JSON.parse(raw); } catch { throw new Error("invalid_input_json"); }
}
async function main() {
  const options = {}, argv = args;
  if (argv.includes("--check-access")) requireLive("omit --check-access");
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (Object.hasOwn(options, flag) || !["--manifest", "--notebook", "--check-access", "--freeze", "--verify-freeze"].includes(flag)) throw new Error("invalid_arguments");
    if (flag === "--check-access") { options[flag] = true; continue; }
    const value = argv[++i]; if (!value || value.startsWith("--")) throw new Error("missing_argument"); options[flag] = value;
  }
  if (!options["--manifest"] || !options["--notebook"] || (options["--freeze"] && options["--verify-freeze"])) throw new Error("manifest_and_notebook_required");
  const manifest = await jsonFile(options["--manifest"], 65536);
  const report = await pilotCheck(manifest, await jsonFile(options["--notebook"], 131072), {
    apiKey: liveKey(manifest.study.models[0]), checkAccess: !!options["--check-access"],
  });
  if (options["--verify-freeze"]) { verifyFreeze(await jsonFile(options["--verify-freeze"], 65536), report); report.freezeVerified = true; }
  if (options["--freeze"]) {
    const target = path.resolve(options["--freeze"]);
    if (!target.startsWith(path.resolve("private") + path.sep)) throw new Error("freeze_requires_private_directory");
    await writeFile(target, JSON.stringify({ version: "notebook-pilot-freeze-1", createdAt: new Date().toISOString(),
      design: report.design, designDigest: report.designDigest }, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    report.freezeWritten = true;
  }
  console.log(JSON.stringify(report, null, 2));
  if (options["--check-access"] && report.access.status !== "model_available") process.exitCode = 2;
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main().catch(() => {
  console.error("Pilot preflight failed. Check arguments, manifest, notebook and frozen design; no inference was performed."); process.exitCode = 1;
});
