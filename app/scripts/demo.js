import { mkdir, writeFile, readFile } from "node:fs/promises";
import { createRun, nextGame } from "../src/runner.js";
import { CARDS, KINGDOMS } from "../src/cards.js";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { runtimeSourceDigest } from "../src/source-digest.js";
let run;
if (process.argv[2] === "--runtime-run") {
  const id = process.argv[3];
  if (!/^[0-9a-f-]{36}$/.test(id || "")) throw new Error("A valid completed mock run ID is required.");
  run = JSON.parse(await readFile(`private/runtime/runs/${id}.json`, "utf8"));
  const stream = createReadStream(`private/model-runtime/${id}/events.jsonl`);
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let initialRecord;
  for await (const line of lines) { initialRecord = JSON.parse(line); break; }
  stream.destroy();
  if (initialRecord?.event.sourceDigest !== await runtimeSourceDigest()) throw new Error("Runtime source changed since this example.");
  if (run.mode !== "mock_api" || run.status !== "completed" || run.games.length !== 10 || run.games.some((g) => !g.checks?.exactReplay || !g.checks?.independentScore))
    throw new Error("Only a completed, validated ten-game free mock run can become the bundled example.");
} else {
  run = createRun();
  await mkdir(`private/demo-replays/${run.id}`, { recursive: true, mode: 0o700 });
  for (let i = 0; i < 10; i++) {
    const next = await nextGame(run);
    run = next.run;
    if (!run.games[i].checks.exactReplay) throw new Error("Replay mismatch");
    await writeFile(
      `private/demo-replays/${run.id}/game-${i + 1}.json`,
      JSON.stringify(next.privateReplay),
      { mode: 0o600 },
    );
    console.log(
      `Game ${i + 1}: ${run.games[i].result.status}, ${run.games[i].result.scores?.join("–")} VP`,
    );
  }
}
const validation = JSON.parse(
  await readFile("app/web/validation.json", "utf8"),
);
const exported = JSON.stringify({
  run,
  cards: CARDS,
  kingdoms: KINGDOMS,
  sourceDigest: validation.sourceDigest,
});
for (const key of [
  "rng",
  "seed",
  "initial",
  "ledger",
  "requests",
  "finalDigest",
  "encrypted_content",
  "Authorization",
  "apiKey",
])
  if (exported.includes(`"${key}"`))
    throw new Error(`Private field in export: ${key}`);
await writeFile("app/web/demo.json", exported);
console.log(
  "Saved ten validated free games. API spend: $0. Private replay and native continuation remain outside the web directory.",
);
