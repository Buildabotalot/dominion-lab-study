// The only capabilities advertised to a remote player. No engine/provider imports.
const str = { type: "string" };
const integer = { type: "integer" };
const definition = (name, description, properties) => ({
  type: "function", name, description, strict: true,
  parameters: { type: "object", properties, required: Object.keys(properties), additionalProperties: false },
});
export const PLAYER_TOOLS = [
  definition("game_observe", "Read your current legal view.", {}),
  definition("game_act", "Choose IDs from your current decision. Order matters for discards.", {
    decisionId: str, selection: { type: "array", items: str },
  }),
  definition("game_select", "Stage one available card for an ordered selection.", { decisionId: str, optionId: str }),
  definition("game_play_treasures", "Optionally play all remaining basic Treasures in visible hand order, stopping at the next choice. Available only in the Treasure phase.", { decisionId: str }),
  definition("game_history", "Read up to 50 events from your current game's legal history.", { cursor: integer }),
  definition("rules_lookup", "Read the static rules or a supported card. Use 'rules' for basic rules.", { name: str }),
  definition("memory_list", "List your private text files.", {}),
  definition("memory_status", "Read your memory usage, configured limits and previous request's input token count. Only your own session is accessible.", {}),
  definition("memory_read", "Read up to 4096 characters of your own file, from offset.", { name: str, offset: integer }),
  definition("memory_write", "Replace one private file. Names: letters, digits, _ or -, ending .txt. memory_status reports the byte quota (JSON-encoded names and contents).", { name: str, text: str }),
  definition("memory_delete", "Delete one of your private files.", { name: str }),
  definition("memory_search", "Find a literal phrase in your private files; returns at most 20 bounded excerpts.", { query: str }),
  definition("context_compact", "Replace old context with your own summary within maxSummaryBytes. Rules, current view and private files remain. If this is the only offered tool, compact now; no automatic summary or truncation is provided.", { summary: str }),
  definition("session_done", "Finish the bounded postgame reflection window; unavailable during play.", {}),
];
export class ProtocolError extends Error {
  constructor(code = "invalid_arguments") { super(code); this.code = code; }
}
export function parseTool(name, raw) {
  const tool = PLAYER_TOOLS.find((x) => x.name === name);
  if (!tool) throw new ProtocolError("tool_not_allowed");
  if (typeof raw !== "string" || Buffer.byteLength(raw) > 110000) throw new ProtocolError();
  let args;
  try { args = JSON.parse(raw); } catch { throw new ProtocolError(); }
  if (!args || Array.isArray(args) || typeof args !== "object" ||
      Object.keys(args).sort().join() !== [...tool.parameters.required].sort().join()) throw new ProtocolError();
  for (const [key, spec] of Object.entries(tool.parameters.properties)) {
    const v = args[key];
    if (spec.type === "string" && typeof v !== "string") throw new ProtocolError();
    if (spec.type === "integer" && (!Number.isSafeInteger(v) || v < 0)) throw new ProtocolError();
    if (spec.type === "array" && (!Array.isArray(v) || v.length > 200 || v.some((x) => typeof x !== "string"))) throw new ProtocolError();
  }
  return args;
}
