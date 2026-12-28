import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { MUSE, museResponse, museAccess, liveKey } from "../src/openrouter.js";
import { runCompatibilityGame } from "../scripts/compatibility-game.js";
import { newSession, appendFrame } from "../src/agent-session.js";
import { buildRequest, OpenRouterTransport } from "../src/openai-provider.js";
import { MockTransport } from "../src/mock-provider.js";

test("Muse routes by manifest, validates endpoint metadata and rejects missing cost or unexpected provider", async () => {
  assert.equal(liveKey(MUSE, { OPENAI_API_KEY: "wrong" }), undefined);
  assert.equal(liveKey("gpt-6.1-sol", { OPENROUTER_API_KEY: "wrong" }), undefined);
  assert.throws(() => museResponse({provider:"Other"}), /unexpected_route/);
  assert.throws(() => museResponse({provider:"Meta", usage:{}}), /missing_charge/);
  const endpoint = { provider_name: "Meta", context_length: 1048576, supports_tool_choice: {auto:true},
    supported_parameters:["tool_choice","tools","reasoning","structured_outputs","response_format"], pricing:{prompt:"0.0000001",completion:"0.0000005"} };
  const fetchImpl = async (url, options) => {
    if (url.endsWith("/key")) {
      assert.equal(options.headers.Authorization,"Bearer fixture"); return Response.json({data:{label:"fixture"}});
    }
    assert.equal(options.headers, undefined);
    return Response.json({data:{id:MUSE,endpoints:[endpoint]}});
  };
  assert.equal(await museAccess("fixture",fetchImpl),true);
  endpoint.pricing.prompt = "1";
  assert.equal(await museAccess("fixture",fetchImpl),false);
});

test("Muse completes an offline game through the chat wire, private notebook tools and durable resume", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "dominion-router-"));
  t.after(() => rm(root, {recursive:true,force:true}));
  const manifest = JSON.parse(await readFile(new URL("../../experiments/muse-compatibility.example.json", import.meta.url)));
  Object.assign(manifest.runtime, {paidExecution:true, environmentReviewed:true, accessVerified:true,limitMicros:1000000});
  const bot = new MockTransport("engine");
  let calls = 0, compactions = 0;
  const fetchImpl = async (url, req) => {
    assert.equal(url,"https://openrouter.ai/api/v1/chat/completions");
    const b = JSON.parse(req.body);
    assert.equal(b.model,MUSE); assert.deepEqual(b.provider.only,["meta"]);
    assert.equal(b.provider.allow_fallbacks,false);
    assert.equal(b.reasoning.exclude,true);
    assert.doesNotMatch(req.body, /OFFLINE_SECRET|fake-hidden-reasoning|"seed"|encrypted_content|previous_response_id|web_search/);
    calls++;
    if (b.response_format) {
      compactions++;
      assert.equal(b.tools,undefined);
      assert.equal(b.response_format.json_schema.name,"context_summary");
      assert.deepEqual(b.response_format.json_schema.schema.required,["summary"]);
      return Response.json({model:MUSE,provider:"Meta",usage:{prompt_tokens:85,completion_tokens:20,cost:0.00001},
        choices:[{finish_reason:"stop",message:{role:"assistant",content:JSON.stringify({summary:"I bought Silver."})}}]});
    }
    assert.equal(b.tool_choice,"auto");
    const input = b.messages.flatMap(m => m.tool_calls ? m.tool_calls.map(c => ({type:"function_call",name:c.function.name})) : [m]);
    const response = await bot.send({model:MUSE,input,tools:b.tools.map(t => t.function)},req.headers["X-Client-Request-Id"]);
    const c = response.output.find(i => i.type === "function_call");
    if (calls === 1) Object.assign(c,{name:"memory_write",arguments:'{"name":"note.txt","text":"hello"}'});
    if (calls === 2) Object.assign(c,{name:"memory_read",arguments:'{"name":"note.txt","offset":0}'});
    return Response.json({id:"fixture",model:MUSE,provider:"Meta",usage:{prompt_tokens:85,completion_tokens:20,cost:0.00001},
      choices:[{finish_reason:"tool_calls",message:{role:"assistant",reasoning:"fake-hidden-reasoning",content:"Choosing this move.",
        tool_calls:[{id:c.call_id,type:"function",function:{name:c.name,arguments:c.arguments}}]}}]});
  };
  const options = {manifest,fetchImpl,apiKey:"OFFLINE_SECRET"};
  const r = await runCompatibilityGame(root,options);
  assert.equal(r.completed,true,JSON.stringify(r));
  assert.equal(r.actualAPISpendUSD,0); assert.equal(r.provider,"openrouter"); assert.equal(r.harness.type,"fixed");
  assert.equal(r.readsOfOwnWrites,1); assert.equal(r.observedResume,true);
  assert.ok(compactions > 0); assert.equal(r.compactions,compactions);
  assert.equal(r.learnerCalls,calls); assert.equal(r.acceptedNativeContinuations,0);
  assert.deepEqual(await runCompatibilityGame(root,options),r);
});

test("Move menus bind the active decision, visible choices and cardinality on the wire", () => {
  const transport = new OpenRouterTransport();
  for (const kind of ["treasure","buy","action","discard","cleanup"]) {
    const s = newSession(MUSE);
    const decision = {id:"current",kind,min:1,max:2,options:[{id:"c0",card:"Copper"},{id:"c1",card:"Silver"}]};
    appendFrame(s,{decision},[]);
    const wire = transport.wire(buildRequest(s));
    const tools = wire.tools.map(t=>t.function);
    const props = tools.find(t=>t.name==="game_act").parameters.properties;
    assert.deepEqual(props.decisionId.enum,["current"]);
    assert.deepEqual(props.selection.items.enum,["c0","c1"]);
    assert.deepEqual([props.selection.minItems,props.selection.maxItems],[1,2]);
    assert.equal(tools.some(t=>t.name==="game_play_treasures"),kind==="treasure");
    assert.equal(tools.some(t=>t.name==="session_done"),false);
  }
  const s = newSession(MUSE);
  appendFrame(s,{decision:null,result:{status:"completed"}},[]);
  const reflection = transport.wire(buildRequest(s,{reflecting:true})).tools.map(t=>t.function.name);
  assert.ok(reflection.includes("session_done")); assert.ok(!reflection.includes("game_act") && !reflection.includes("game_play_treasures"));
});

test("Muse compaction accepts only the model's summary and settles malformed or injected action replies", () => {
  const reply = (message,finish_reason="stop")=>museResponse({
    model:MUSE,provider:"Meta",usage:{prompt_tokens:8,completion_tokens:4,cost:0.000003},
    choices:[{finish_reason,message:{role:"assistant",...message}}]}, {compactOnly:true,requestId:"host-id"});
  const tool_calls=[{id:"bad",type:"function",function:{name:"game_act",arguments:"{}"}}];
  for (const [msg,reason] of [
    [{tool_calls},"tool_calls"],[{content:'{"summary":"valid","selection":["c0"]}'}],
    [{content:'{"summary":"valid"}',tool_calls}],[{content:"{}"}],[{content:"bad json"}],
    [{content:'{"summary":"  "}'}],[{content:'{"summary":"partial"}'},"length"],
  ]) {
    const result=reply(msg,reason);
    assert.equal(result.status,"incomplete"); assert.deepEqual(result.output,[]);
    assert.equal(result.chargeMicros,3);
  }
  const ok=reply({content:'{"summary":"Remember Smithy."}'});
  assert.deepEqual(ok.output,[{type:"function_call",call_id:"host-id",name:"context_compact",arguments:'{"summary":"Remember Smithy."}'}]);
});
