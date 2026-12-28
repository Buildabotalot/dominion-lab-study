// Researcher export: emit one CSV row per recorded attempt using only public outcome fields.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { matchPoints } from "../src/study.js";
import { ModelRuntime } from "../src/model-runtime.js";

if (process.argv.length !== 3) throw Error("Use node app/scripts/muse-results.js PILOT_DIRECTORY");
const root = path.resolve(process.argv[2]);
const stages = existsSync(path.join(root, "compatibility-protocol-2/events.jsonl"))
  ? [["original_compatibility", "compatibility-study"], ["patched_compatibility", "compatibility-protocol-2"]]
  : [["patched_compatibility", "compatibility-study"]];
stages.push(["training", "training-study"], ["probe", "probe-study"]);
const rows = [["stage", "attempt", "arm", "pair", "learner_seat", "learner_started", "result", "reason",
  "learner_vp", "opponent_vp", "learner_turns", "opponent_turns", "match_points", "learner_calls",
  "successful_notebook_retrievals", "input_tokens", "output_tokens"]];
for (const [stage, directory] of stages) {
  const file = path.join(root, directory, "report.json");
  if (!existsSync(file)) continue;
  const report = JSON.parse(await readFile(file, "utf8"));
  assert.equal(report.provider, "openrouter");
  assert.equal(report.inferenceSource, "remote_api");
  const attempts = [...report.attempts];
  if (report.active?.runtimeStatus === "paused") {
    const scheduled = report.schedule.schedule[attempts.length];
    assert.equal(scheduled.id, report.active.id);
    assert.match(scheduled.id, /^[0-9a-f-]{36}$/i);
    const game = await ModelRuntime.inspect(path.join(root, directory, "games", scheduled.id), report.provenance.sourceDigest);
    assert.equal(game.status, "paused");
    assert.equal(game.budget.spentUpperMicros, report.active.spentUpperMicros);
    const bySeat = [0, 1].map(seat => game.costs.filter(c => c.actor === seat));
    attempts.push({
      id: scheduled.id, result: {status:"paused", reason:game.error, turns:game.game.players.map(p => p.turns)},
      callsBySeat: bySeat.map(calls => calls.length),
      usageBySeat: bySeat.map(calls => calls.reduce((n, c) => ({
        inputTokens:n.inputTokens+c.inputTokens, outputTokens:n.outputTokens+c.outputTokens
      }), {inputTokens:0, outputTokens:0})),
      memoryRetrievalsBySeat: [0,1].map(seat => game.memoryEvents.filter(e => e.actor===seat && !e.result?.error &&
        ((e.tool==="memory_read" && e.result.found && e.result.text?.length) ||
         (e.tool==="memory_search" && e.result.matches?.some(m => m.text?.length)))).length),
    });
  }
  const pairs = new Map();
  for (const [index, attempt] of attempts.entries()) {
    const scheduled = report.schedule.schedule[index];
    assert.equal(scheduled.id, attempt.id);
    assert.equal(scheduled.model, "meta/muse-ember");
    const seat = scheduled.learnerSeat;
    if (scheduled.pairId && !pairs.has(scheduled.pairId)) pairs.set(scheduled.pairId, pairs.size + 1);
    const result = attempt.result;
    const usage = attempt.usageBySeat?.[seat];
    if (result.status === "completed") assert.ok(["exactReplay", "independentScore", "conservation"].every(k => attempt.checks[k]));
    rows.push([stage, index + 1, scheduled.preparation, pairs.get(scheduled.pairId), seat, Number(seat === scheduled.first),
      result.status, result.reason, result.scores?.[seat], result.scores?.[1-seat], result.turns?.[seat],
      result.turns?.[1-seat], matchPoints(result, seat), attempt.callsBySeat?.[seat], attempt.memoryRetrievalsBySeat?.[seat],
      usage?.inputTokens, usage?.outputTokens]);
  }
}
if (rows.length === 1) throw Error("No recorded live attempts found.");
for (const row of rows) {
  const fields = row.map(value => String(value ?? ""));
  if (fields.some(value => /[,"\r\n]/.test(value))) throw Error("Unexpected value in public result fields");
  console.log(fields.join(","));
}
