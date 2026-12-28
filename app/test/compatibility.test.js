import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runCompatibilityGame } from "../scripts/compatibility-game.js";
import { MockTransport } from "../src/mock-provider.js";

test("Compatibility evidence survives reopen, counts private note round trips and preserves simulated origin", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "dominion-compatibility-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manifest = JSON.parse(await readFile(new URL("../../experiments/controlled-training.example.json", import.meta.url)));
  manifest.study.learningGames = 1;
  Object.assign(manifest.runtime, { accessVerified: true, environmentReviewed: true, paidExecution: true, limitMicros: 1000000000 });
  const bot = new MockTransport("engine");
  let generations = 0;
  const fetchImpl = async (url, request) => {
    const body = JSON.parse(request.body);
    if (url.endsWith("/input_tokens")) return Response.json({ input_tokens: await bot.count(body) });
    const id = request.headers["X-Client-Request-Id"];
    const reply = await bot.send(body, id);
    generations++;
    const call = reply.output.find(item => item.type === "function_call");
    if (generations === 1) Object.assign(call, { name: "memory_write", arguments: JSON.stringify({ name: "marker.txt", text: "PRIVATE_COMPATIBILITY_MARKER" }) });
    if (generations === 2) Object.assign(call, { name: "memory_read", arguments: JSON.stringify({ name: "marker.txt", offset: 0 }) });
    reply.output.unshift({ type: "reasoning", id: "rs_" + id, encrypted_content: "opaque_fixture_" + id, summary: [] });
    return Response.json(reply);
  };
  const options = { manifest, apiKey: "made-up-key", fetchImpl };
  const result = await runCompatibilityGame(root, options);
  assert.equal(result.inferenceSource, "injected_http_fixture");
  assert.equal(result.actualAPISpendUSD, 0);
  assert.equal(result.observedResume, true);
  assert.equal(result.completed, true);
  assert.equal(result.readsOfOwnWrites, 1);
  assert.ok(result.acceptedNativeContinuations > 0);
  assert.equal(result.learnerCalls, generations);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_COMPATIBILITY_MARKER|opaque_fixture_|made-up-key/);
  const initialCount = generations;
  assert.deepEqual(await runCompatibilityGame(root, options), result);
  assert.equal(generations, initialCount);
});

test("A timed-out compatibility generation keeps its reservation and never generates again on reopen", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "dominion-compatibility-timeout-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manifest = JSON.parse(await readFile(new URL("../../experiments/controlled-training.example.json", import.meta.url)));
  manifest.study.learningGames = 1;
  Object.assign(manifest.runtime, { accessVerified: true, environmentReviewed: true, paidExecution: true, limitMicros: 1000000 });
  let generations = 0;
  const fetchImpl = async url => {
    if (url.endsWith("/input_tokens")) return Response.json({ input_tokens: 100 });
    generations++;
    throw new Error("fixture_timeout");
  };
  const options = { manifest, apiKey: "made-up-key", fetchImpl };
  const result = await runCompatibilityGame(root, options);
  assert.equal(generations, 1);
  assert.equal(result.status, "paused");
  assert.equal(result.completed, false);
  assert.ok(result.reservedUSD > 0);
  assert.deepEqual(await runCompatibilityGame(root, options), result);
  assert.equal(generations, 1);
});
