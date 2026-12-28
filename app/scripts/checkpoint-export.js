import path from "node:path";
import { link, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { StudyRunner } from "../src/study-runner.js";

const args = process.argv.slice(2);
if (args.length !== 2) throw new Error("Use npm run notebook:export -- TRAINING_DIRECTORY private/NOTEBOOK.json");
const target = path.resolve(args[1]);
if (!target.startsWith(path.resolve("private") + path.sep)) throw new Error("private_output_required");
const { notebook, receipt } = await StudyRunner.trainingCheckpoint(args[0]);
// Publish only complete files and refuse to replace an existing notebook.
const temporary = target + "." + randomUUID();
try {
  await writeFile(temporary, JSON.stringify(notebook) + "\n", { mode: 0o600, flag: "wx" });
  await link(temporary, target);
} finally { await unlink(temporary).catch(error => { if (error.code !== "ENOENT") throw error; }); }
console.log(JSON.stringify(receipt, null, 2));
