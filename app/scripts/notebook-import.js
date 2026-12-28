import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { validateNotebook, notebookSummary } from "../src/study-notebook.js";

// One explicit native-pilot notebook, never the full private replay archive.
const options = {}, args = process.argv.slice(2);
for (let i = 0; i < args.length; i += 2) {
  const key = args[i], value = args[i + 1];
  if (!["--source", "--player", "--game", "--out"].includes(key) || !value || value.startsWith("--") || Object.hasOwn(options, key))
    throw new Error("Use --source RESULTS_JSON --player astra|sol --game N --out private/NOTEBOOK_JSON.");
  options[key] = value;
}
if (Object.keys(options).length !== 4) throw new Error("All four import arguments are required.");
const actor = ["astra", "sol"].indexOf(options["--player"]), game = Number(options["--game"]);
if (actor < 0 || !Number.isSafeInteger(game) || game < 1) throw new Error("invalid_notebook_selection");
const target = path.resolve(options["--out"]), privateRoot = path.resolve("private");
if (!target.startsWith(privateRoot + path.sep)) throw new Error("Notebook exports must stay under private/.");
const raw = await readFile(options["--source"], "utf8");
if (Buffer.byteLength(raw) > 2 * 1024 * 1024) throw new Error("Pilot results exceed 2 MiB.");
let source; try { source = JSON.parse(raw); } catch { throw new Error("invalid_pilot_results"); }
if (source.mode !== "codex_head_to_head_exploratory" || !Array.isArray(source.games) || source.models?.length !== 2) throw new Error("invalid_pilot_results");
const row = source.games.find(r => r.game === game);
if (row?.result?.status !== "completed" || typeof row.memoryAfter?.[actor] !== "string") throw new Error("completed_reflection_required");
const notebook = validateNotebook({ version: "notebook-1", model: source.models[actor], files: { "notebook.txt": row.memoryAfter[actor] },
  source: { kind: "native_pilot", id: source.id, game,
    limitations: "Imported exact self-authored text. Native collection used instruction-only isolation, unequal context exposure and uncontrolled compaction. Source model is the requested label, not independently verified provider identity. Earlier pilot terminal-order exposure remains disclosed." } });
await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
await writeFile(target, JSON.stringify(notebook, null, 2), { flag: "wx", mode: 0o600 });
console.log(JSON.stringify({ output: target, ...notebookSummary(notebook) }, null, 2));
