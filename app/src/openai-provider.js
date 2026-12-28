import { PLAYER_TOOLS } from "./player-tools.js";
import { INSTRUCTIONS, WIN_SERIES_INSTRUCTIONS, MATCHED_INSTRUCTIONS, SELF_PLAY_TRAINING, SELF_PLAY_PROBE } from "./agent-session.js";

import { MUSE, SONNET, MUSE_CONTEXT, museRequest, museResponse } from "./openrouter.js";
export const OPENAI_IDS = ["gpt-6.1-sol", "gpt-6-astra"];
export const MODEL_IDS = [...OPENAI_IDS, MUSE, SONNET];
const integer = (n) => Number.isSafeInteger(n) && n >= 0;
function scopedTools(decision, compactOnly, reflecting, matched) {
  const tools = PLAYER_TOOLS.filter(tool => {
    if (compactOnly) return tool.name === "context_compact";
    if (tool.name === "session_done") return reflecting;
    if (tool.name === "game_select") return matched && !reflecting && decision?.max > 1;
    if (tool.name === "game_act") return !reflecting && Boolean(decision);
    if (tool.name === "game_play_treasures") return !reflecting && decision?.kind === "treasure" && decision.options.some(o => o.card);
    return true;
  });
  return tools.map(tool => {
    const spec = structuredClone(tool);
    const properties = spec.parameters.properties;
    if (properties.decisionId) properties.decisionId = { type: "string", enum: [decision.id] };
    if (tool.name === "game_act") {
      const selection = properties.selection;
      const ids = decision.options.map(option => option.id);
      if (ids.length) selection.items = { type: "string", enum: ids };
      selection.minItems = decision.min;
      selection.maxItems = decision.max;
    }
    return spec;
  });
}
function visibleDecision(input) {
  for (let i = input.length - 1; i >= 0; i--) {
    if (input[i].role !== "user" || typeof input[i].content !== "string" || !input[i].content.startsWith("{")) continue;
    const frame = JSON.parse(input[i].content);
    if (frame.observation) return frame.observation.decision;
  }
  return null;
}
export function buildRequest(session, { compactOnly = false, reflecting = false } = {}) {
  if (!MODEL_IDS.includes(session.model)) throw new Error("unsupported_model");
  const tools = scopedTools(session.frame?.observation?.decision, compactOnly, reflecting, session.matchedSeries === true);
  return {
    model: session.model, instructions: session.studyPhase === "training" ? SELF_PLAY_TRAINING : session.studyPhase === "probe" ? SELF_PLAY_PROBE : session.matchedSeries ? MATCHED_INSTRUCTIONS : session.winSeries === true ? WIN_SERIES_INSTRUCTIONS : INSTRUCTIONS, input: structuredClone(session.items),
    tools, tool_choice: "required", parallel_tool_calls: false,
    reasoning: { effort: session.effort, context: "all_turns" }, max_output_tokens: session.maxOutputTokens,
    store: false, include: ["reasoning.encrypted_content"], truncation: "disabled", service_tier: "default",
  };
}
function validateRequest(body) {
  const expected = ["model", "instructions", "input", "tools", "tool_choice", "parallel_tool_calls", "reasoning", "max_output_tokens", "store", "include", "truncation", "service_tier"].sort().join();
  if (!body || Object.keys(body).sort().join() !== expected || !MODEL_IDS.includes(body.model) ||
      ![INSTRUCTIONS, WIN_SERIES_INSTRUCTIONS, MATCHED_INSTRUCTIONS, SELF_PLAY_TRAINING, SELF_PLAY_PROBE].includes(body.instructions) || body.store !== false || body.parallel_tool_calls !== false ||
      body.service_tier !== "default" || body.truncation !== "disabled" || body.tool_choice !== "required" ||
      !integer(body.max_output_tokens) || body.max_output_tokens < 1 || body.max_output_tokens > 16000 ||
      !Array.isArray(body.input) || !Array.isArray(body.tools) || body.tools.length === 0 ||
      JSON.stringify(body.include) !== '["reasoning.encrypted_content"]' ||
      JSON.stringify(body.reasoning) !== '{"effort":"medium","context":"all_turns"}') throw new Error("unsafe_provider_request");
  const compactOnly = body.tools.length === 1 && body.tools[0].name === "context_compact";
  const reflecting = body.tools.some(t => t.name === "session_done");
  const permitted = scopedTools(visibleDecision(body.input), compactOnly, reflecting, [MATCHED_INSTRUCTIONS, SELF_PLAY_TRAINING, SELF_PLAY_PROBE].includes(body.instructions));
  if (JSON.stringify(body.tools) !== JSON.stringify(permitted)) throw new Error("unsafe_provider_tools");
}
export function usageOf(response) {
  const u = response?.usage;
  if (!u || !integer(u.input_tokens) || !integer(u.output_tokens)) throw new Error("missing_usage");
  return { inputTokens: u.input_tokens, outputTokens: u.output_tokens };
}
export function replayableOutput(response, model) {
  if (response?.model !== model) throw new Error("model_changed");
  if (response.status !== "completed" || !Array.isArray(response.output)) throw new Error("incomplete_response");
  if (Buffer.byteLength(JSON.stringify(response.output)) > 2000000) throw new Error("response_too_large");
  return response.output.map((item) => {
    if (item.type === "function_call" && typeof item.call_id === "string" && item.call_id.length <= 200 &&
        typeof item.name === "string" && typeof item.arguments === "string") {
      return { type: "function_call", call_id: item.call_id, name: item.name, arguments: item.arguments };
    }
    if (item.type === "reasoning" && typeof item.id === "string" && typeof item.encrypted_content === "string" && Array.isArray(item.summary)) {
      if (item.summary.some((s) => s.type !== "summary_text" || typeof s.text !== "string")) throw new Error("unsupported_response_item");
      return { type: "reasoning", id: item.id, encrypted_content: item.encrypted_content,
        summary: item.summary.map((s) => ({ type: "summary_text", text: s.text })) };
    }
    if (item.type === "message" && item.role === "assistant" && Array.isArray(item.content)) {
      const content = item.content.map((c) => {
        if (c.type === "output_text" && typeof c.text === "string") return { type: "output_text", text: c.text, annotations: [] };
        if (c.type === "refusal" && typeof c.refusal === "string") return { type: "refusal", refusal: c.refusal };
        throw new Error("unsupported_response_item");
      });
      if (item.phase != null && !["commentary", "final_answer"].includes(item.phase)) throw new Error("unsupported_response_item");
      return { type: "message", id: item.id, role: "assistant", status: "completed", content, ...(item.phase != null ? { phase: item.phase } : {}) };
    }
    throw new Error("unsupported_response_item");
  });
}

// Only the trusted host holds this credential. No endpoint override, redirects,
// automatic retry, hosted tool, remote conversation, shell or file-access tool.
const post = Symbol("provider post");
class ProviderConnection {
  #key; #fetch; #enabled; #source;
  constructor({ apiKey, enabled = false, authorization, fetchImpl } = {}) {
    this.#enabled = enabled && authorization?.paidExecution === true && authorization?.limitMicros > 0 &&
      authorization?.accessVerified === true && authorization?.environmentReviewed === true;
    if (fetchImpl !== undefined && typeof fetchImpl !== "function") throw new Error("invalid_fetch_implementation");
    this.#key = apiKey; this.#fetch = fetchImpl ?? globalThis.fetch;
    this.#source = fetchImpl === undefined ? "remote_api" : "injected_http_fixture";
  }
  get inferenceSource() { return this.#source; }
  async [post](url, body, requestId) {
    if (!(this.kind === "openrouter" ? url === "https://openrouter.ai/api/v1/chat/completions" :
      ["https://api.openai.com/v1/responses", "https://api.openai.com/v1/responses/input_tokens"].includes(url))) throw new Error("unsupported_endpoint");
    if (!this.#enabled) throw new Error("paid_execution_disabled");
    if (typeof this.#key !== "string" || this.#key.length < 10) throw new Error("api_key_required");
    try {
      const response = await this.#fetch(url, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(120000),
        headers: { "Authorization": `Bearer ${this.#key}`, "Content-Type": "application/json", "X-Client-Request-Id": requestId },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error("provider_http_error");
      let raw = "", size = 0;
      const decoder = new TextDecoder();
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > 2000000) throw new Error("provider_response_limit");
        raw += decoder.decode(chunk, { stream: true });
      }
      raw += decoder.decode();
      return JSON.parse(raw);
    } catch { throw new Error("provider_request_failed"); }
  }
}
export class OpenAITransport extends ProviderConnection {
  get kind() { return "openai"; }
  async count(body, requestId) {
    if (!OPENAI_IDS.includes(body.model)) throw new Error("unsupported_model");
    validateRequest(body);
    const { model, instructions, input, tools, tool_choice, parallel_tool_calls, reasoning, truncation } = body;
    const result = await this[post]("https://api.openai.com/v1/responses/input_tokens", { model, instructions, input, tools, tool_choice, parallel_tool_calls, reasoning, truncation }, requestId);
    if (!integer(result.input_tokens)) throw new Error("invalid_token_count");
    return result.input_tokens;
  }
  async send(body, requestId) {
    validateRequest(body);
    if (!OPENAI_IDS.includes(body.model)) throw new Error("unsupported_model");
    return this[post]("https://api.openai.com/v1/responses", body, requestId);
  }
}
export class OpenRouterTransport extends ProviderConnection {
  get kind() { return "openrouter"; }
  get reservationInputTokens() { return MUSE_CONTEXT; }
  wire(body) {
    validateRequest(body);
    if (![MUSE, SONNET].includes(body.model)) throw new Error("unsupported_model");
    return museRequest(body);
  }
  async count(body) {
    // Context pressure uses serialized request bytes. Billing reserves the entire model window.
    return Buffer.byteLength(JSON.stringify(this.wire(body)));
  }
  async send(body, requestId) {
    const wire = this.wire(body);
    const response = await this[post]("https://openrouter.ai/api/v1/chat/completions", wire, requestId);
    return museResponse(response, { provider: body.model === SONNET ? "anthropic" : "meta", compactOnly: wire.response_format?.json_schema.name === "context_summary", menuBody: wire.response_format?.json_schema.name === "dominion_menu" ? body : null, requestId });
  }
}

// Source provenance describes the configured execution path, not independent
// attestation. Custom test transports must never silently count as remote calls.
export function transportSource(transport) {
  return transport.kind === "mock" ? "scripted_mock" :
    transport instanceof ProviderConnection ? transport.inferenceSource : "unverified";
}
