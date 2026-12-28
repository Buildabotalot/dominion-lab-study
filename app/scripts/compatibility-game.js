import { args, requireLive } from "./live-mode.js";
import { liveKey } from "../src/openrouter.js";
// Trusted researcher entry point shared by local live acceptance and the offline rehearsal.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile, rename, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { StudyRunner } from "../src/study-runner.js";
import { PrivateJournal } from "../src/private-journal.js";

const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
async function save(directory, name, value) {
  const target = path.join(directory, name);
  await writeFile(target + ".tmp", JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  await rename(target + ".tmp", target);
}
async function readOptional(file) {
  try { return JSON.parse(await readFile(file, "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; return null; }
}

// Count accepted generations whose actual request carried a previous encrypted
// item from this seat. Retain only digests during inspection.
async function inspectContinuation(directory, learner) {
  const issued = new Set();
  let pending;
  return PrivateJournal.inspect(directory, (count, event) => {
    count ??= 0;
    if (event.type === "reserve") {
      pending = { id: event.id, actor: event.actor, continued: event.actor === learner &&
        event.body.input.some(item => item.type === "reasoning" && issued.has(hash(item))) };
    }
    if (event.type === "response" && pending?.id === event.id && pending.actor === learner && !event.response.error) {
      for (const item of event.response.output) if (item.type === "reasoning" && item.encrypted_content) issued.add(hash(item));
      if (pending.continued) count++;
    }
    return count;
  });
}

export async function runCompatibilityGame(directory, options) {
  const spec = options.manifest.study;
  if (spec.learningGames !== 1 || (spec.design && spec.design !== "learning") ||
      spec.lineages !== 1 || spec.models?.length !== 1) throw new Error("single_training_game_required");
  const exists = await stat(path.join(directory, "events.jsonl")).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  const open = resumeOnly => StudyRunner.openLive(directory, { ...options, resumeOnly });
  let runner = await open(Boolean(exists));
  try {
    let proof = await readOptional(path.join(directory, "resume-check.json"));
    if (runner.report().attempts.length === 0 && !proof) {
      const outcome = await runner.step({ maxSteps: 3 });
      if (outcome.status === "running") {
        const before = runner.snapshot();
        const active = before.active;
        const child = path.join(directory, "games", active.id);
        const fingerprint = () => PrivateJournal.inspect(child, (last, event) => hash([last, event]));
        const prefix = await fingerprint();
        await runner.close();
        runner = null;
        runner = await open(true);
        assert.equal(hash(runner.snapshot()), hash(before));
        assert.equal(await fingerprint(), prefix);
        proof = { studyId: before.provenance.studyId, attemptId: active.id, childPrefix: prefix,
          committedCalls: active.calls, committedDecisions: active.decisions };
        await save(directory, "resume-check.json", proof);
      }
    }
    if (!runner.report().attempts.length && runner.report().status !== "paused") await runner.step();
    const report = runner.report();
    await save(directory, "report.json", report);
    const row = report.schedule.schedule[0], seat = row.learnerSeat, attempt = report.attempts[0];
    const summary = { studyId: report.provenance.studyId, sourceDigest: report.provenance.sourceDigest,
      inferenceSource: report.inferenceSource, provider: report.provider, harness: report.harness, requestedModel: row.model, attemptId: row.id,
      status: attempt?.runtimeStatus ?? report.active?.runtimeStatus ?? report.status,
      error: report.error ?? attempt?.result?.reason ?? null, completed: attempt?.result.status === "completed",
      observedResume: proof?.studyId === report.provenance.studyId && proof.attemptId === row.id,
      costUpperUSD: report.costUpperUSD, reservedUSD: report.reservedUSD,
      ...(report.simulatedAccounting ? { actualAPISpendUSD: 0, simulatedAccounting: true } : {}) };
    if (summary.completed) {
      const child = path.join(directory, "games", row.id);
      const { receipt } = await StudyRunner.trainingCheckpoint(directory);
      const review = JSON.parse(await readFile(path.join(child, "review.json"), "utf8"));
      const writes = new Map();
      let readsOfOwnWrites = 0;
      for (const event of review.memoryEvents.filter(e => e.actor === seat && !e.result.error)) {
        const name = event.args.name;
        if (event.tool === "memory_write") writes.set(name, { version: event.result.version, text: event.after });
        if (event.tool === "memory_delete") writes.delete(name);
        const own = writes.get(name);
        if (event.tool === "memory_read" && own && event.result.found && event.result.text?.length > 0 &&
            own.version === event.result.version &&
            event.result.text === own.text.slice(event.args.offset, event.result.nextOffset)) readsOfOwnWrites++;
      }
      const decisions = review.trace.filter(t => t.actor === seat);
      Object.assign(summary, { returnedModel: receipt.returnedModel, checks: attempt.checks,
        learnerUsage: attempt.usageBySeat[seat], learnerCalls: attempt.callsBySeat[seat],
        decisions: decisions.length, annotatedDecisions: decisions.filter(t => t.decisionNotes?.length).length,
        readsOfOwnWrites, compactions: attempt.compactionsBySeat[seat],
        acceptedNativeContinuations: await inspectContinuation(child, seat) });
    }
    await save(directory, "compatibility.json", summary);
    return summary;
  } finally { if (runner) await runner.close(); }
}


if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  requireLive("use npm run study:offline-smoke");
  if (args.length !== 2) throw new Error("Use node app/scripts/compatibility-game.js --live PRIVATE_MANIFEST STUDY_DIRECTORY");
  const manifest = JSON.parse(await readFile(args[0], "utf8"));
  const summary = await runCompatibilityGame(path.resolve(args[1]), {
    manifest, apiKey: liveKey(manifest.study.models[0]),
  });
  console.log(JSON.stringify(summary, null, 2));
  if (!summary.completed) process.exitCode = 2;
}
