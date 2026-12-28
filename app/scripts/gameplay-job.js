// The host supervises the frozen runner. Only the runner can issue paid game calls.
import { args, requireLive } from "./live-mode.js";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PrivateJournal } from "../src/private-journal.js";
import { SONNET } from "../src/openrouter.js";

const project = fileURLToPath(new URL("../../", import.meta.url));
const directory = stage => path.join(project, "private/sonnet-50", stage);
const jobDirectory = stage => path.join(directory(stage), "gameplay-job");

async function optional(read) {
  try { return await read(); }
  catch (error) { if (error.code !== "ENOENT") throw error; return null; }
}
const json = file => optional(async () => JSON.parse(await readFile(file, "utf8")));

async function saveJSON(file, value, createOnly = false) {
  const tmp = file + "." + randomUUID() + ".tmp";
  await writeFile(tmp, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  try {
    if (createOnly) await link(tmp, file);
    else await rename(tmp, file);
  } catch (error) {
    if (!createOnly || error.code !== "EEXIST") throw error;
  } finally {
    await optional(() => unlink(tmp));
  }
}

async function queue(stage) {
  const binding = await PrivateJournal.inspect(path.join(directory(stage), "controller"), (prior, event) => {
    if (prior) throw Error("Unexpected game controller history");
    return event;
  });
  if (binding?.stage !== stage || !/^[a-f0-9]{64}$/.test(binding.commitment) ||
      !Number.isSafeInteger(binding.limitMicros) || (stage === "live" ? binding.limitMicros <= 0 : binding.limitMicros !== 0)) {
    throw Error("Invalid saved gameplay allowance");
  }
  const request = { stage, model: SONNET, commitment: binding.commitment, limitMicros: binding.limitMicros, training: 50, transfer: 30 };
  const file = path.join(jobDirectory(stage), "request.json");
  await mkdir(jobDirectory(stage), { recursive: true, mode: 0o700 });
  await saveJSON(file, request, true);
  if (JSON.stringify(await json(file)) !== JSON.stringify(request)) throw Error("Queued job disagrees with game controller");
  return request;
}

export function verdict(report, request) {
  if (!report) return null;
  if (!request || report.stage !== request.stage || report.model !== request.model ||
      report.commitment !== request.commitment || report.capMicros !== request.limitMicros) throw Error("Game results do not match the queued job");
  const rows = report.records, total = request.training + request.transfer;
  if (!Array.isArray(rows) || rows.length > total) throw Error("Invalid game count");
  for (const [i, row] of rows.entries()) {
    if (row.phase !== (i < request.training ? "training" : "probe")) throw Error("Unexpected game phase");
    if (row.status !== "finished") {
      if (i !== rows.length - 1) throw Error("Unexpected game after unfinished attempt");
      return { state: "stopped", detail: "Game " + (i + 1) + " stopped: " + row.status + " / " + (row.reason ?? "no reason recorded") };
    }
  }
  return rows.length === total ? { state: "complete", detail: "All scheduled games finished." } : null;
}

export function classifyExit({ code, signal, lastLine }, report, request) {
  const ended = verdict(report, request);
  if (ended) return ended;
  if (signal) return { state: "waiting", detail: "Game process interrupted." };
  if (lastLine === "journal_locked") return { state: "waiting", detail: "Another game writer holds the journal." };
  if (lastLine === "OpenRouter key or pinned Sonnet route unavailable") return { state: "waiting", detail: "OpenRouter route unavailable before play." };
  return { state: "stopped", detail: lastLine || "Runner exited " + code + " before the schedule finished." };
}

// This endpoint reads metadata and does not dispatch a model request.
export async function checkAccess(key, send = fetch) {
  if (!key) return { state: "waiting", detail: "Waiting for the OpenRouter key to become available." };
  try {
    const res = await send("https://openrouter.ai/api/v1/key", {
      headers: { Authorization: "Bearer " + key }, redirect: "error", signal: AbortSignal.timeout(12000),
    });
    await res.body?.cancel();
    if (res.ok) return null;
    if ([401, 403].includes(res.status)) return { state: "stopped", detail: "OpenRouter rejected the credential (HTTP " + res.status + ")." };
    return { state: "waiting", detail: "OpenRouter access check returned HTTP " + res.status + "." };
  } catch { return { state: "waiting", detail: "Waiting for a connection to OpenRouter." }; }
}

function childRun(file, args, key) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    if (key) env.OPENROUTER_API_KEY = key;
    else delete env.OPENROUTER_API_KEY;
    const child = spawn(process.execPath, [path.join(project, "app/scripts", file), ...args], { cwd: project, env, stdio: ["ignore", "inherit", "pipe"] });
    let tail = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", text => { process.stderr.write(text); tail = (tail + text).slice(-2048); });
    const stop = () => child.kill("SIGTERM");
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    child.once("error", reject);
    child.once("close", (code, signal) => {
      process.removeListener("SIGTERM", stop);
      process.removeListener("SIGINT", stop);
      resolve({ code, signal, lastLine: tail.trim().split("\n").at(-1) });
    });
  });
}

const reportFile = stage => path.join(directory(stage), "results.json");
async function run(stage) {
  const request = await queue(stage), dir = jobDirectory(stage);
  let lock;
  try { lock = await PrivateJournal.open(path.join(dir, "supervisor-lock"), () => null, { recoverDeadLock: true }); }
  catch (error) {
    if (error.message !== "journal_locked") throw error;
    console.log("Another gameplay supervisor is active.");
    return 75;
  }
  const save = result => saveJSON(path.join(dir, "status.json"), { ...result, pid: process.pid, updated: new Date().toISOString() });
  try {
    let report = await json(reportFile(stage));
    let result = verdict(report, request);
    const alreadyReported = result && await optional(() => stat(path.join(directory(stage), "REPORT.md")));
    if (!result) {
      const key = stage === "live" ? process.env.OPENROUTER_API_KEY : null;
      result = stage === "live" ? await checkAccess(key) : null;
      if (!result) {
        await save({ state: "dispatching", detail: "Starting the " + stage + " gameplay runner." });
        const outcome = await childRun("sonnet-series.js", [stage === "live" ? "--live" : "--rehearse"], key);
        report = await json(reportFile(stage));
        result = classifyExit(outcome, report, request);
      }
    }
    await save(result);
    console.log(stage, result.state, result.detail);
    if (result.state === "waiting") return 75;
    if (report && !alreadyReported) {
      const review = await childRun("sonnet-report.js", [stage]);
      if (review.code !== 0) { console.error("Game results saved. Retrying the report on the next wake."); return 75; }
    }
    return 0;
  } finally { await lock.close(); }
}

async function status(stage) {
  const dir = directory(stage);
  const request = await json(path.join(jobDirectory(stage), "request.json"));
  const saved = await json(path.join(jobDirectory(stage), "status.json"));
  const report = await json(reportFile(stage));
  const entries = await optional(() => readdir(dir)) ?? [];
  const latest = entries.filter(s => /^game-\d+$/.test(s)).sort().at(-1);
  const activity = latest && await optional(() => stat(path.join(dir, latest, "events.jsonl")));
  const rows = report?.records ?? [];
  const count = phase => rows.filter(r => r.phase === phase && r.status === "finished").length;
  return { stage, queued: Boolean(request), capUSD: request ? request.limitMicros / 1e6 : null,
    lastSupervisorState: saved?.state ?? null, detail: saved?.detail ?? null, lastSupervisorUpdate: saved?.updated ?? null,
    training: count("training"), transfer: count("probe"), latestJournal: latest ?? null, lastGameActivity: activity?.mtime.toISOString() ?? null,
    reportedSpendUpperMicros: report?.spentUpperMicros ?? 0, verdict: request ? verdict(report, request) : null };
}

async function main() {
  const [action, stage = "live", ...extra] = args;
  if (action === "--run" && stage === "live") requireLive("use --run rehearsal");
  if (!["live", "rehearsal"].includes(stage) || extra.length) throw Error("Unknown game stage or options");
  if (action === "--queue") {
    const q = await queue(stage);
    console.log(stage + " gameplay queued: " + q.training + " training games + " + q.transfer + " transfer games. Saved cap $" + q.limitMicros / 1e6 + ".");
  } else if (action === "--status") console.log(JSON.stringify(await status(stage), null, 2));
  else if (action === "--run") process.exitCode = await run(stage);
  else throw Error("Choose --queue, --run, or --status");
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
