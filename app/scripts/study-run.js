import { liveKey } from "../src/openrouter.js";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { writeFile, rename } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { StudyRunner } from "../src/study-runner.js";
import { studyConfig, studyPreview } from "../src/study-config.js";
import { liveStudyConfig, liveStudyPreview } from "../src/live-study-config.js";
import { exportStudyReplays } from "./study-export.js";
import { validateNotebook, notebookSummary } from "../src/study-notebook.js";
import { pilotCheck, verifyFreeze } from "./pilot-check.js";

const options = {}, argv = process.argv.slice(2), seen = new Set();
let directory, trainingDirectory, configFile, manifestFile, liveManifest, notebookFile, notebook, freezeFile, live = false, resumeOnly = false, recoverDeadLock = false, dryRun = false, maxAttempts = Infinity, maxSteps = 20000;
const usage = "Use --config FILE (free) or --live --manifest FILE, --notebook FILE, --pilot-freeze FILE, --dry-run, --directory DIR, --resume DIR, --max-attempts N, --max-steps N, --lineages N, --learning-games N or --recover-dead-lock.";
for (let i = 0; i < argv.length; i++) {
  const flag = argv[i];
  if (seen.has(flag)) throw new Error("Repeated argument. " + usage);
  seen.add(flag);
  if (flag === "--dry-run") { dryRun = true; continue; }
  if (flag === "--live") { live = true; continue; }
  if (flag === "--recover-dead-lock") { recoverDeadLock = true; continue; }
  if (!["--training-directory", "--config", "--manifest", "--notebook", "--pilot-freeze", "--directory", "--resume", "--max-attempts", "--max-steps", "--lineages", "--learning-games"].includes(flag)) throw new Error(usage);
  const value = argv[++i];
  if (!value || value.startsWith("--")) throw new Error("Missing argument value. " + usage);
  if (flag === "--training-directory") trainingDirectory = value;
  else if (flag === "--config") configFile = value;
  else if (flag === "--manifest") manifestFile = value;
  else if (flag === "--notebook") notebookFile = value;
  else if (flag === "--pilot-freeze") freezeFile = value;
  else if (flag === "--directory" || flag === "--resume") {
    if (directory) throw new Error("Choose one study directory.");
    directory = value; resumeOnly = flag === "--resume";
  } else if (flag === "--max-attempts") maxAttempts = Number(value);
  else if (flag === "--max-steps") maxSteps = Number(value);
  else options[flag === "--lineages" ? "lineages" : "learningGames"] = Number(value);
}
if (seen.has("--max-attempts") && (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20000)) throw new Error("Invalid attempt limit.");
if (!Number.isSafeInteger(maxSteps) || maxSteps < 1 || maxSteps > 20000) throw new Error("Invalid step limit.");
if (!live && (manifestFile || freezeFile || process.env.npm_lifecycle_event === "study:live")) throw new Error("Use --live for provider access or npm run study:mock to run offline.");
if (live && (!manifestFile || configFile || Object.keys(options).length)) throw new Error("Live execution requires --live --manifest and cannot override the saved design.");
if (dryRun && (resumeOnly || recoverDeadLock || seen.has("--max-attempts") || seen.has("--max-steps"))) throw new Error("Dry-run previews a new specification; it cannot resume or recover a study.");
if (configFile || manifestFile) {
  if (Object.keys(options).length) throw new Error("Do not override a config file with study settings.");
  let raw = "";
  for await (const chunk of createReadStream(configFile || manifestFile, { encoding: "utf8" })) {
    raw += chunk;
    if (Buffer.byteLength(raw) > 65536) throw new Error("Study config exceeds 64 KiB.");
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch { throw new Error("Invalid study config JSON."); }
  if (live) liveManifest = liveStudyConfig(parsed, { requireEnabled: !dryRun });
  else Object.assign(options, studyConfig(parsed));
}
studyConfig(options); // Validate before creating a directory or sampling chance.
if (notebookFile) {
  let raw = "";
  for await (const chunk of createReadStream(notebookFile, { encoding: "utf8" })) {
    raw += chunk; if (Buffer.byteLength(raw) > 131072) throw new Error("Notebook bundle exceeds 128 KiB.");
  }
  let parsed; try { parsed = JSON.parse(raw); } catch { throw new Error("Invalid notebook JSON."); }
  const spec = live ? liveManifest.study : studyConfig(options);
  if (!resumeOnly && spec.design !== "notebook_transfer") throw new Error("notebook_requires_transfer_design");
  notebook = validateNotebook(parsed, resumeOnly && !configFile && !live ? {} : { model: spec.models[0], settings: spec });
}
if (live && ((!dryRun && liveManifest.study.design === "notebook_transfer") || freezeFile)) {
  if (!freezeFile || !notebook) throw new Error("Live notebook execution requires --notebook and --pilot-freeze, including on resume.");
  let raw = "";
  for await (const chunk of createReadStream(freezeFile, { encoding: "utf8" })) {
    raw += chunk; if (Buffer.byteLength(raw) > 65536) throw new Error("Pilot freeze exceeds 64 KiB.");
  }
  let frozen; try { frozen = JSON.parse(raw); } catch { throw new Error("Invalid pilot freeze JSON."); }
  verifyFreeze(frozen, await pilotCheck(liveManifest, notebook));
}
if (dryRun) {
  console.log(JSON.stringify({ ...(live ? liveStudyPreview(liveManifest) : studyPreview(options)),
    ...(notebook ? { notebook: notebookSummary(notebook) } : {}) }, null, 2));
} else {
  directory = path.resolve(directory || `private/studies/${randomUUID()}`);
  const runner = live
    ? await StudyRunner.openLive(directory, { manifest: liveManifest, notebook, trainingDirectory, apiKey: liveKey(liveManifest.study.models[0]), resumeOnly, recoverDeadLock })
    : await StudyRunner.open(directory, { ...options, notebook, resumeOnly, recoverDeadLock });
  console.log(`${live ? "Live model" : "Free mock"} study: ${directory}`);
  try {
    const target = runner.report().analysis.recorded + maxAttempts;
    do {
      const outcome = await runner.step({ maxSteps }), report = runner.report();
      await writeFile(path.join(directory, "report.json.tmp"), JSON.stringify(report, null, 2), { mode: 0o600 });
      await rename(path.join(directory, "report.json.tmp"), path.join(directory, "report.json"));
      if (live || report.schedule.design === "notebook_transfer") await exportStudyReplays(directory, report, path.resolve("private/runtime/runs"));
      console.log(`${report.analysis.recorded}/${report.analysis.scheduled} attempts recorded; ${outcome.status}; ${live ? `accounting ceiling $${report.costUpperUSD.toFixed(4)} / $${report.allowanceUSD.toFixed(2)} total allowance` : "$0 API spend"}`);
      if (report.error) console.log(`Stopped: ${report.error}. No automatic retry or replacement game.`);
      if (["finished", "paused"].includes(report.status) || outcome.status === "running" || report.analysis.recorded >= target) break;
    } while (true);
    console.log(`Open ${path.join(directory, "report.json")} under Memory studies in the UI.`);
    if (live) console.log(`Completed game replays are also available in the local run selector: ${runner.report().provenance.studyId}`);
    console.log(`Resume with --resume and this directory${live ? ", --live and the same --manifest" : ""}. ${live ? "Probe results never update the learning checkpoint." : "Fixed scripts do not establish model learning."}`);
  } finally { await runner.close(); }
}
