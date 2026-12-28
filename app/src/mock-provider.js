import { choose, Memory } from "./agents.js";
import { chooseOpponent } from "./opponents.js";

// Free deterministic stand-in for Responses, consuming exactly the serialized
// player input. It has no game-state handle, files, clock, credentials or RNG.
export class MockTransport {
  #style; #profile;
  constructor(style = "money", onRequest = () => {}, profile = null) {
    this.#style = style; this.onRequest = onRequest;
    this.#profile = profile ? structuredClone(profile) : null;
  }
  // Private researcher metadata, never included in a request or player observation.
  get policy() { return { style: this.#style, profile: structuredClone(this.#profile) }; }
  get kind() { return "mock"; }
  async count(body) { return Math.ceil(Buffer.byteLength(JSON.stringify(body)) / 4); }
  async send(body, requestId) {
    this.onRequest(JSON.parse(JSON.stringify(body)));
    const frames = [], saved = [];
    for (const item of body.input) {
      if (typeof item.content !== "string") continue;
      let data; try { data = JSON.parse(item.content); } catch { continue; }
      if (data.observation) frames.push(data);
      if (data.mockSummary) saved.push(data);
    }
    const frame = frames.at(-1), view = frame?.observation;
    if (!view) throw new Error("mock_missing_observation");
    const events = new Map();
    for (const old of saved.filter((s) => s.gameId === view.gameId))
      for (const e of old.events) events.set(e.index, e);
    for (const old of frames.filter((f) => f.observation.gameId === view.gameId))
      for (const e of old.events) events.set(e.index, e);
    const visible = [...events.values()].sort((a, b) => a.index - b.index);
    let name, args;
    if (body.tools.length === 1 && body.tools[0].name === "context_compact") {
      name = "context_compact";
      args = { summary: JSON.stringify({ mockSummary: true, gameId: view.gameId,
        events: visible.filter((e) => ["gain", "trash"].includes(e.kind)).map(({ index, player, kind, card }) => ({ index, player, kind, card })) }) };
    } else if (view.result) {
      const lastCall = body.input.findLast((i) => i.type === "function_call");
      if (lastCall?.name === "memory_write") { name = "session_done"; args = {}; }
      else { name = "memory_write"; args = { name: "last-game.txt", text: JSON.stringify({ model: "free_mock", result: view.result, learning: false }) }; }
    } else if (view.decision.kind === "treasure" && body.tools.some(t => t.name === "game_play_treasures")) {
      name = "game_play_treasures"; args = { decisionId: view.decision.id };
    } else {
      const answer = this.#profile ? chooseOpponent(view, visible, this.#profile) : choose(view, visible, new Memory(), this.#style);
      name = "game_act"; args = { decisionId: view.decision.id, selection: answer.selection };
    }
    return {
      id: `mock_${requestId}`, model: body.model, status: "completed", service_tier: "default",
      output: [{ type: "function_call", call_id: `call_${requestId}`, name, arguments: JSON.stringify(args) }],
      usage: { input_tokens: await this.count(body), output_tokens: 64 },
    };
  }
}
