import { mkdir, readFile, writeFile } from "node:fs/promises";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import assert from "node:assert/strict";
import { ModelRuntime } from "../src/model-runtime.js";
import { MockTransport } from "../src/mock-provider.js";
import { newSession, forkSession } from "../src/agent-session.js";
import { KINGDOMS } from "../src/cards.js";

const parentDirectory = process.argv[2];
if (!parentDirectory) throw new Error("Supply the directory printed by model:mock. This command runs free mocks only.");
const digest = async () => createHash("sha256").update(await readFile(`${parentDirectory}/events.jsonl`)).digest("hex");
const before = await digest();
const parent = await ModelRuntime.open(parentDirectory, { transports: [new MockTransport("engine"), new MockTransport("money")] });
const checkpoint = parent.checkpoints()[0], state = parent.snapshot();
await parent.close();
if (state.status !== "finished") throw new Error("Complete the parent game before probing.");
const root = `private/probes/${randomUUID()}`;
await mkdir(root, { recursive: true, mode: 0o700 });
const report = { mode: "free_mock_probe", parentUnchanged: false, games: [], apiSpendUSD: 0,
  disclaimer: "Fixed scripts do not learn. This checks paired private chance, checkpoint restoration and isolation with a different scripted opponent." };
for (const first of [0, 1]) {
  const seed = randomBytes(32).toString("hex");
  for (const condition of ["experienced", "fresh"]) {
    const runtime = await ModelRuntime.open(`${root}/${first}-${condition}`, {
      kingdom: KINGDOMS[0], first, seed,
      sessions: [forkSession(checkpoint, { fresh: condition === "fresh" }), newSession()],
      transports: [new MockTransport("engine"), new MockTransport("engine")],
    });
    try {
      const outcome = await runtime.run();
      const review = runtime.review();
      report.games.push({ first, condition, status: outcome.status, result: review.result, checks: review.checks, decisions: review.decisions });
      console.log(`Probe first=${first} ${condition}: ${outcome.status}`);
    } finally { await runtime.close(); }
  }
}
assert.equal(await digest(), before, "Probe changed the parent journal");
report.parentUnchanged = true;
for (const first of [0, 1]) {
  const pair = report.games.filter((g) => g.first === first);
  assert.ok(pair.every((g) => g.status === "finished"));
  assert.deepEqual(pair[0].result.scores, pair[1].result.scores, "Nonlearning mock should have identical paired outcomes");
}
await writeFile(`${root}/report.json`, JSON.stringify(report, null, 2), { mode: 0o600 });
console.log(`Probe evidence: ${root}/report.json; parent unchanged; $0 API spend.`);
