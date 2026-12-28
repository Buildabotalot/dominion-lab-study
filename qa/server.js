import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { startServer } from "../app/src/server.js";
import { newGame } from "../app/src/engine.js";
import { StudyRunner } from "../app/src/study-runner.js";
import { exportStudyReplays } from "../app/scripts/study-export.js";

const dataRoot = await mkdtemp(path.join(tmpdir(), "dominion-browser-"));
// Exercise real study -> sanitized archive -> HTTP -> browser integration with
// synthetic notes and deliberately truncated games. No credentials or inference.
const fixtureRoot = path.join(dataRoot, 'notebook-study');
const study = await StudyRunner.open(fixtureRoot, { design: 'notebook_transfer', maxDecisions: 1,
  notebook: { version: 'notebook-1', model: 'gpt-6.1-sol', files: { 'fixture.txt': '<img src=x onerror=alert(1)> Synthetic browser fixture.' },
    source: { kind: 'synthetic_fixture', id: 'browser-fixture', game: 0, limitations: 'Synthetic notes, fixed mocks, truncated games; no learning result.' } } });
try {
  while (study.report().status !== 'finished') await study.step();
  await exportStudyReplays(fixtureRoot, study.report(), path.join(dataRoot, 'runs'));
  await mkdir('../private/browser-fixtures', { recursive: true });
  await writeFile('../private/browser-fixtures/notebook-report.json', JSON.stringify(study.report()));
} finally { await study.close(); }
// A public fixture seed only for disposable browser QA, never a study seed or
// an HTTP parameter. Normal server startup uses fresh private randomness.
const server = await startServer({ port: 8767, dataRoot,
  gameFactory: (config) => newGame({ ...config, seed: "browser-acceptance-v1" }) });
async function close() {
  await new Promise((resolve) => server.close(resolve));
  await rm(dataRoot, { recursive: true, force: true });
}
process.once("SIGTERM", () => close().then(() => process.exit(0)));
process.once("SIGINT", () => close().then(() => process.exit(0)));
console.log("Browser QA server uses a disposable data directory at http://127.0.0.1:8767");
