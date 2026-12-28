import { readFile, writeFile, mkdir, rename } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { ModelRuntime, runtimeConfig, reviewOf } from "../src/model-runtime.js";
import { MockTransport } from "../src/mock-provider.js";
import { OpenAITransport } from "../src/openai-provider.js";
import { newSession } from "../src/agent-session.js";
import { KINGDOMS } from "../src/cards.js";

// Researcher CLI, deliberately separate from HTTP/player tools.
const options = { games: 10, live: false, directory: null, manifest: null, recover: false, retry: false };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--games") options.games = Number(argv[++i]);
  else if (argv[i] === "--directory") options.directory = argv[++i];
  else if (argv[i] === "--manifest") options.manifest = argv[++i];
  else if (argv[i] === "--live") options.live = true;
  else if (argv[i] === "--recover-dead-lock") options.recover = true;
  else if (argv[i] === "--retry-uncertain") options.retry = true;
  else throw new Error("Unknown argument. Use --games, --directory, --manifest, --live, --recover-dead-lock, --retry-uncertain.");
}
if (!Number.isSafeInteger(options.games) || options.games < 1 || options.games > 10) throw new Error("Choose 1–10 feasibility games.");
let config = runtimeConfig({ runId: randomUUID(), createdAt: new Date().toISOString() });
let models = ["gpt-6.1-sol", "gpt-6-astra"], transportKinds = ["mock", "mock"];
if (!options.live && (options.manifest || process.env.npm_lifecycle_event === "model:run")) throw new Error("Use --live for provider access or npm run model:mock to run offline.");
if (options.live) {
  if (!options.manifest) throw new Error("Live execution requires a reviewed manifest and an explicit authorized budget.");
  const manifest = JSON.parse(await readFile(options.manifest, "utf8"));
  config = runtimeConfig({ ...config, ...manifest.runtime });
  models = manifest.models; transportKinds = manifest.transports;
  if (!config.paidExecution || !config.accessVerified || !config.environmentReviewed || config.limitMicros <= 0)
    throw new Error("Paid execution disabled: access, review and a positive authorized allowance are required.");
}
if (!Array.isArray(models) || models.length !== 2 || !Array.isArray(transportKinds) || transportKinds.length !== 2) throw new Error("Two model/transport entries required.");
const transports = transportKinds.map((kind, i) => {
  if (kind === "mock") return new MockTransport(i === 0 ? "engine" : "money");
  if (kind !== "openai" || !options.live) throw new Error("Unsupported transport.");
  return new OpenAITransport({ enabled: true, authorization: config, apiKey: process.env[`DOMINION_OPENAI_KEY_${i}`] || process.env.OPENAI_API_KEY });
});
const directory = path.resolve(options.directory || `private/model-runtime/${config.runId}`);
const runtime = await ModelRuntime.open(directory, { config, transports, sessions: models.map((m) => newSession(m)), kingdom: KINGDOMS[0], recoverDeadLock: options.recover });
try {
  const stored = runtime.snapshot().config;
  if (options.live && ["paidExecution", "accessVerified", "environmentReviewed", "limitMicros", "prices"].some((key) => JSON.stringify(stored[key]) !== JSON.stringify(config[key]))) {
    throw new Error("Stored live configuration differs; resuming cannot silently change authorization or prices.");
  }
  models = runtime.checkpoints().map((s) => s.model);
  const isMock = stored.transportKinds.every((k) => k === "mock");
  const runId = stored.runId, createdAt = stored.createdAt;
  if (!/^[0-9a-f-]{36}$/.test(runId)) throw new Error("Invalid stored run ID.");
  const outputRoot = path.resolve("private/runtime/runs");
  await mkdir(outputRoot, { recursive: true, mode: 0o700 });
  async function saveReport() {
    const data = runtime.snapshot();
    const games = [...data.games, reviewOf(data)];
    const report = { id: runId, createdAt, version: data.game.version, mode: isMock ? "mock_api" : "model_api",
      inferenceSource:isMock ? "scripted_mock" : stored.transportSources.every(s => ["remote_api","scripted_mock"].includes(s)) ? "remote_api" : "unverified",
      status: data.status === "finished" && games.length >= options.games ? "completed" : "paused",
      scheduled: options.games, games, costUSD: isMock ? 0 : data.budget.spentUpperMicros / 1000000,
      costIsUpperBound: !isMock, reservedMicros: Object.values(data.budget.reservations).reduce((a, b) => a + b, 0),
      agents: models.map((model, i) => ({ name: isMock ? (i === 0 ? "Engine Builder (API mock)" : "Money + Smithy (API mock)") : (stored.transportKinds[i] === "mock" ? "Scripted opponent" : model), kind: stored.transportKinds[i] })),
      checkpoints: [], disclaimer: isMock ? "Free deterministic scripts through the model API protocol. No live inference or learning result." : "Feasibility only. Model, protocol and infrastructure failures must be reported separately." };
    const target = path.join(outputRoot, `${runId}.json`), temporary = `${target}.tmp`;
    await writeFile(temporary, JSON.stringify(report), { mode: 0o600 }); await rename(temporary, target);
    return report;
  }
  console.log(`Runtime: ${directory}`);
  if (options.retry) await runtime.retryUncertain();
  while (true) {
    const d = runtime.snapshot();
    if (d.status === "finished" && d.gameIndex + 1 < options.games) await runtime.nextGame(KINGDOMS[d.gameIndex + 1], (d.gameIndex + 1) % 2);
    const outcome = await runtime.run();
    const report = await saveReport();
    console.log(`Game ${report.games.length}: ${outcome.status}; completed ${report.games.filter((g) => g.result.status === "completed").length}; ${isMock ? "$0 API spend" : "accounting ceiling $" + report.costUSD.toFixed(2)}`);
    if (outcome.status !== "finished" || report.games.length >= options.games) break;
  }
  console.log(`Review in the local experiment selector: ${runId}`);
  console.log("The UI contains legal observations and memory records; private journals and native continuation stay outside its routes.");
} finally { await runtime.close(); }
