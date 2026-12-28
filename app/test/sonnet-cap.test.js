import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { raiseCap } from "../scripts/sonnet-cap.js";
import { planSeries, gameSessions } from "../scripts/sonnet-series.js";
import { ModelRuntime, runtimeConfig } from "../src/model-runtime.js";
import { OpenRouterTransport } from "../src/openai-provider.js";
import { SONNET, SONNET_PRICE } from "../src/openrouter.js";
import { PrivateJournal } from "../src/private-journal.js";
import { runtimeSourceDigest } from "../src/source-digest.js";

test("a total-cap amendment resumes the saved decision and charges only new requests", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "sonnet-cap-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const live = path.join(root, "live"), board = path.join(live, "game-01");
  const hash = x => createHash("sha256").update(JSON.stringify(x)).digest("hex");
  const save = (name, data) => writeFile(path.join(live, name), JSON.stringify(data));
  const journal = async (dir, event) => {
    const j = await PrivateJournal.open(dir, (_, e) => e);
    try { await j.commit(event); } finally { await j.close(); }
  };
  const source = await runtimeSourceDigest();
  const design = { ...planSeries(), source, runner: hash(await readFile(new URL("../scripts/sonnet-series.js", import.meta.url), "utf8")) };
  const commitment = hash(design), limitMicros = 4000000;
  await journal(path.join(root, "live-schedule"), design);
  await journal(path.join(live, "controller"), { stage: "live", commitment, limitMicros });
  await mkdir(path.join(live, "gameplay-job"));
  await save("gameplay-job/request.json", { stage: "live", model: SONNET, commitment, limitMicros, training: 50, transfer: 30 });
  const config = runtimeConfig({ runId: commitment + "/0", paidExecution: true, accessVerified: true, environmentReviewed: true,
    limitMicros, prices: { [SONNET]: SONNET_PRICE } });
  let calls = 0;
  const transports = [0, 1].map(() => new OpenRouterTransport({ enabled: true, authorization: config, apiKey: "made-up-key",
    fetchImpl: async (_, options) => {
      calls++;
      const { menu } = JSON.parse(JSON.parse(options.body).messages[1].content);
      const choice = menu.includes("Play all treasures") ? "Play all treasures" : menu.find(m => /^c\d+ /.test(m));
      return Response.json({ provider: "Anthropic", model: SONNET, choices: [{ finish_reason: "stop", message: { role: "assistant",
        content: JSON.stringify({ pick: { choice }, annotation: "Fixture" }) } }], usage: { prompt_tokens: 200, completion_tokens: 30, cost: 0.05 } });
    } }));
  const options = { transports, config, kingdom: { cards: design.deals[0].cards }, seed: design.deals[0].seed, sessions: gameSessions(design.rounds[0], null) };
  const rt = await ModelRuntime.open(board, options);
  try { await rt.run(); } finally { await rt.close(); }
  const paused = await ModelRuntime.inspect(board, source);
  assert.equal(paused.error, "budget_exhausted");
  assert.equal(calls, 1);
  const row = { ...design.rounds[0], status: "paused", reason: paused.error, spentUpperMicros: 50000, heldMicros: 0 };
  const report = { stage: "live", model: SONNET, commitment, capMicros: limitMicros, spentUpperMicros: 50000, records: [row] };
  await save("results.json", { ...report, records: [{ ...row, reason: "uncertain_provider_charge" }] });
  await assert.rejects(raiseCap(root, 25000000), /confirmed budget pause/);
  await save("results.json", report);
  const original = await readFile(path.join(board, "events.jsonl"));
  const amendment = await raiseCap(root, 25000000);
  assert.deepEqual(await readFile(path.join(root, amendment.archivedDirectory, "game-01/events.jsonl")), original);
  assert.equal(amendment.carriedSpendUpperMicros, 50000);
  assert.equal((await raiseCap(root, 25000000)).alreadyApplied, true);
  const resumed = await ModelRuntime.open(board, options);
  try {
    const before = resumed.snapshot();
    assert.equal(before.status, "playing");
    assert.equal(before.budget.limitMicros, 25000000);
    assert.deepEqual(before.sessions, paused.sessions);
    assert.deepEqual(before.game, paused.game);
    assert.equal(calls, 1);
    await resumed.step();
    assert.equal(calls, 2);
    assert.equal(resumed.snapshot().budget.spentUpperMicros, 100000);
  } finally { await resumed.close(); }
});
