import { createHash } from "node:crypto";
import { notebookSession } from "./agent-session.js";
import { MODEL_IDS } from "./openai-provider.js";

const keys = (v, expected) => v && typeof v === "object" && !Array.isArray(v) &&
  Object.keys(v).sort().join() === [...expected].sort().join();
const bounded = (v, max) => typeof v === "string" && v.trim().length > 0 && Buffer.byteLength(v) <= max;

// Researcher input, never a model capability or an entire session import.
export function validateNotebook(input, { model = input?.model, settings = {} } = {}) {
  if (!keys(input, ["version", "model", "files", "source"]) || input.version !== "notebook-1" ||
      !MODEL_IDS.includes(input.model) || input.model !== model ||
      !keys(input.source, ["kind", "id", "game", "limitations"]) ||
      !["native_pilot", "agent_checkpoint", "synthetic_fixture"].includes(input.source.kind) ||
      !bounded(input.source.id, 200) || !bounded(input.source.limitations, 2000) ||
      !Number.isSafeInteger(input.source.game) || input.source.game < 0 ||
      !input.files || typeof input.files !== "object" || Array.isArray(input.files) ||
      Object.values(input.files).some(text => typeof text !== "string")) throw new Error("invalid_notebook_bundle");
  const files = notebookSession(model, settings, input.files).files;
  return { version: "notebook-1", model, files, source: {
    kind: input.source.kind, id: input.source.id, game: input.source.game, limitations: input.source.limitations,
  } };
}
export function notebookSummary(input) {
  const bundle = validateNotebook(input);
  const hash = v => createHash("sha256").update(JSON.stringify(v)).digest("hex");
  return { digest: hash(bundle), contentDigest: hash(bundle.files), model: bundle.model,
    contentBytes: Object.values(bundle.files).reduce((n, text) => n + Buffer.byteLength(text), 0),
    storedBytes: Buffer.byteLength(JSON.stringify(bundle.files)), fileCount: Object.keys(bundle.files).length,
    source: structuredClone(bundle.source) };
}
