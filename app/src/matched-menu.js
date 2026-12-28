// Construct capabilities from this request's seat-visible frame and phase only.
export const MENU_INSTRUCTION = "Select one entry from the current menu. For ordered selections, pick one card at a time. Submit when the menu offers that choice. Memory and rules entries remain available.";
const object = properties => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });

export function matchedMenu(body) {
  const frameItem = body.input.findLast(i => i.role === "user" && typeof i.content === "string" &&
    i.content.startsWith('{"observation":'));
  const frame = frameItem && JSON.parse(frameItem.content), moves = new Map();
  const action = body.tools.find(t => t.name === "game_act");
  if (action) {
    const d = frame.observation.decision, selected = frame.selected ?? [];
    if (selected.length < d.max) for (const o of d.options.filter(o => !selected.includes(o.id))) {
      const next = [...selected, o.id];
      const done = next.length === d.max;
      moves.set(o.id + " " + o.label, { name: done ? "game_act" : "game_select",
        args: done ? { decisionId: d.id, selection: next } : { decisionId: d.id, optionId: o.id } });
    }
    if (selected.length >= d.min) moves.set("Submit selected cards", { name: "game_act", args: { decisionId: d.id, selection: selected } });
    if (body.tools.some(t => t.name === "game_play_treasures"))
      moves.set("Play all treasures", { name: "game_play_treasures", args: { decisionId: d.id } });
  }
  const auxiliary = body.tools.filter(t => !["game_act","game_select","game_play_treasures"].includes(t.name));
  const branches = [];
  const simple = [...moves.keys(), ...auxiliary.filter(t => !t.parameters.required.length).map(t => t.name)];
  if (simple.length) branches.push(object({ choice: { type: "string", enum: simple } }));
  for (const t of auxiliary.filter(t => t.parameters.required.length)) {
    branches.push(object({ choice: { type: "string", enum: [t.name], description: t.description }, args: t.parameters }));
  }
  return { moves, auxiliary, schema: object({ pick: { anyOf: branches }, annotation: { type: "string", description: "Brief optional explanation. An empty string is fine." } }) };
}

export function decodeMenu(menu, content) {
  let value;
  try { value = JSON.parse(content); } catch { return null; }
  if (!value || Object.keys(value).sort().join() !== "annotation,pick" || typeof value.annotation !== "string" ||
      !value.pick || typeof value.pick.choice !== "string") return null;
  const pick = value.pick;
  let call = menu.moves.get(pick.choice);
  if (call) {
    if (Object.keys(pick).length !== 1) return null;
  } else {
    const tool = menu.auxiliary.find(t => t.name === pick.choice);
    if (!tool) return null;
    const argsNeeded = tool.parameters.required.length > 0;
    if (Object.keys(pick).sort().join() !== (argsNeeded ? "args,choice" : "choice")) return null;
    if (argsNeeded && (!pick.args || Array.isArray(pick.args) || typeof pick.args !== "object")) return null;
    call = { name: tool.name, args: argsNeeded ? pick.args : {} };
  }
  return { ...call, annotation: value.annotation };
}
