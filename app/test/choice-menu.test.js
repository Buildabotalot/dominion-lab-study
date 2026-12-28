import test from "node:test";
import assert from "node:assert/strict";
import { newSession, appendFrame } from "../src/agent-session.js";
import { buildRequest, OpenRouterTransport } from "../src/openai-provider.js";
import { MUSE, museResponse } from "../src/openrouter.js";
import { matchedMenu, decodeMenu } from "../src/matched-menu.js";

function frame(min, max, selected = []) {
  const s = newSession(MUSE);
  s.winSeries = true; s.matchedSeries = true;
  appendFrame(s, { decision: { kind: "discard", id: "current", min, max,
    options: ["Estate","Copper","Copper"].map((label, i) => ({ label, id: "c" + i })) } }, []);
  s.frame.selected = selected;
  s.items.at(-1).content = JSON.stringify(s.frame);
  return buildRequest(s);
}

test("only a single listed choice becomes a move, and the host supplies the id and arguments", () => {
  const body = frame(1,1), wire = new OpenRouterTransport().wire(body), menu = matchedMenu(body);
  assert.equal(wire.tools, undefined);
  assert.equal(wire.response_format.json_schema.strict, true);
  const { menu: choices } = JSON.parse(wire.messages[1].content);
  assert.ok(!choices.includes("game_act") && !choices.includes("game_select") && !choices.includes("Submit selected cards"));
  for (const pick of [{ choice: "game_act", args: { decisionId: "current", selection: '{"items":["c0"]}' } },
    { choice: "c0 Estate", args: { decisionId: "stale" } }, { choice: "c4 Gold" }, { choice: "c0 Estate", selection: ["c0"] }]) {
    assert.equal(decodeMenu(menu, JSON.stringify({ pick, annotation: "" })), null);
  }
  assert.deepEqual(decodeMenu(menu, JSON.stringify({ pick: { choice: "c0 Estate" }, annotation: "" })).args,
    { decisionId: "current", selection: ["c0"] });
  const spoof = museResponse({ model: MUSE, provider: "Meta", usage: { cost: 0, prompt_tokens: 1, completion_tokens: 1 },
    choices: [{ finish_reason: "tool_calls", message: { role: "assistant", tool_calls: [{ type: "function", function: { name: "game_act" } }] } }] },
    { menuBody: body, requestId: "r1" });
  assert.equal(spoof.status, "incomplete"); assert.deepEqual(spoof.output, []);
});

test("multi-card menus reach every legal ordered selection exactly once, including when the hand is empty", () => {
  for (const [min,max] of [[0,0],[0,1],[0,3],[1,3],[2,2],[3,3]]) {
    const legal = new Set();
    function visit(selected) {
      const menu = matchedMenu(frame(min,max,selected));
      for (const choice of menu.moves.values()) {
        if (choice.name === "game_select") { visit([...selected,choice.args.optionId]); continue; }
        const ids = choice.args.selection;
        assert.ok(ids.length >= min && ids.length <= max);
        assert.equal(new Set(ids).size, ids.length);
        const key = ids.join(); assert.ok(!legal.has(key)); legal.add(key);
      }
    }
    visit([]);
    assert.equal(legal.size, [1,3,6,6].slice(min,max + 1).reduce((x,y)=>x+y,0));
  }
});
