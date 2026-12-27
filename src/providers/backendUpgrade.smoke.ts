import assert from "node:assert/strict";
import { Agent } from "../agent/agent.js";
import { modelRequestBudget } from "../host/modelBudget.js";
import { repeatedReadNote } from "../agent/outputCache.js";
import { condenseHistory, fitContextBudget } from "../agent/memory.js";
import type { Message } from "../agent/types.js";
import { normalizePropertyValue } from "../tools/roblox/propertyValues.js";
import { providerModel } from "./catalog.js";
import { AnthropicAdapter } from "./anthropic.js";
import { ChatGptOAuthAdapter, parseChatGptSession } from "./chatgpt.js";
import { GenericCompatibleAdapter, OpenRouterAdapter } from "./compatible.js";
import { OpenAiAdapter } from "./openai.js";
import { checkToolConnection } from "./compatibility.js";
import type { ProviderAdapter, ProviderRequest, ProviderStreamEvent } from "./types.js";

const originalFetch = globalThis.fetch;
const seen: {url: string; init: RequestInit; body: Record<string, any>}[] = [];
let handler: (url: string, init: RequestInit, body: Record<string, any>) => Promise<Response> | Response;
globalThis.fetch = (async (input, init: RequestInit = {}) => {
  const url = String(input);
  const body = typeof init.body === "string" ? JSON.parse(init.body) : {};
  seen.push({url, init, body});
  return handler(url, init, body);
}) as typeof fetch;
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), {status, headers: {"Content-Type": "application/json"}});
const sse = (...events: unknown[]) => new Response(events.map((event) => "data: " + JSON.stringify(event) + "\n\n").join(""), {headers: {"Content-Type": "text/event-stream"}});
const config = {apiKey: "fake-key", baseUrl: "https://api.openai.com/v1", displayName: "Test"};
const request: ProviderRequest = {
  model: "gpt-6.1-sol", messages: [{role: "system", content: "Stable instructions"}, {role:"user", content:"Test"}],
  tools: [{name:"lookup", description:"Lookup", parameters:{type:"object", properties:{key:{type:"string"}}, required:["key"]}}],
  temperature: 0, maxOutputTokens: 2048, timeoutMs: 1000, reasoningEffort: "high", configureReasoningEffort: true,
  sessionId: "fixture", cache: {enabled:true, ttl:"5m"},
};
async function collect(adapter: ProviderAdapter, value = request) {
  const events: ProviderStreamEvent[] = [];
  for await (const event of adapter.stream(value, new AbortController().signal)) events.push(event);
  return events;
}
try {
  assert.deepEqual(providerModel("openai", "OpenAI", "gpt-6-astra").reasoningEfforts, ["low","medium","high","xhigh","max"]);
  assert(!providerModel("anthropic", "Claude", "claude-sonnet-4-6").reasoningEfforts.includes("xhigh"));
  assert(!providerModel("anthropic", "Claude", "claude-opus-5-5").reasoningEfforts.includes("none"));

  const native = [
    {type:"message", id:"m", role:"assistant", phase:"commentary", content:[{type:"output_text", text:"Looking"}]},
    {type:"reasoning", id:"r", encrypted_content:"opaque", summary:[]},
    {type:"function_call", id:"fc", call_id:"c", name:"lookup", arguments:'{"key":"x"}'},
  ];
  handler = () => sse({type:"response.completed", response:{status:"completed", output: native}});
  const openai = new OpenAiAdapter(config);
  await collect(openai, {...request, serviceTier: "ultrafast", messages:[...request.messages,
    {role:"assistant", content:"Looking", provider_items:{provider:"openai", model:request.model, items:native}},
    {role:"tool", tool_call_id:"c", content:"result"},
  ]});
  const wire = seen.at(-1)!.body;
  assert.equal(wire.service_tier, "ultrafast");
  assert.deepEqual(wire.input.slice(1,4), native);
  assert.equal(wire.temperature, undefined);
  assert.equal(wire.prompt_cache_options.ttl, "30m");
  assert.equal(wire.prompt_cache_key, "wright:fixture:gpt-6.1-sol");

  const blocks = [{type:"text", text:"Before"}, {type:"tool_use", id:"c", name:"lookup", input:{key:"x"}}, {type:"text", text:"After"}];
  handler = () => sse({type:"ping"}, {type:"message_start", message:{usage:{input_tokens:20, cache_read_input_tokens:100, cache_creation_input_tokens:50}}},
    ...blocks.flatMap((block,index) => [{type:"content_block_start",index,content_block:block}, {type:"content_block_stop",index}]),
    {type:"message_delta",delta:{stop_reason:"tool_use"},usage:{output_tokens:10}}, {type:"message_stop"});
  const claude = new AnthropicAdapter({...config, baseUrl:"https://api.anthropic.com/v1"});
  const events = await collect(claude, {...request, model:"claude-opus-5-5", reasoningEffort:"none", messages:[...request.messages,
    {role:"assistant", content:"", tool_calls:[{id:"old",type:"function",function:{name:"lookup",arguments:'{"key":"x"}'}}]},
    {role:"tool",tool_call_id:"old", content:"Invalid property", tool_outcome:{ok:false,code:"invalid_property"}},
  ]});
  assert(events.some((event) => event.type === "activity"));
  const continuation = events.find((event) => event.type === "continuation");
  assert(continuation?.type === "continuation"); assert.deepEqual(continuation.items, blocks);
  const usage = events.find((event) => event.type === "usage");
  assert(usage?.type === "usage"); assert.equal(usage.usage.promptTokens, 170); assert.equal(usage.usage.totalTokens,180);
  const claudeBody = seen.at(-1)!.body;
  assert.equal(claudeBody.messages.at(-1).content[0].is_error,true);
  assert.equal(claudeBody.thinking.type,"adaptive");
  assert.equal(claudeBody.cache_control.type,"ephemeral");

  const directSession = {flow:"direct" as const, clientId:"issued", subject:"personal", accountId:"personal", accessToken:"fake-token", refreshToken:"fake-refresh", scope:"chatgpt.tokens.use.direct resource.invoke", expiresAtMs:Date.now()+3600_000};
  assert.equal(parseChatGptSession(JSON.stringify(directSession))?.clientId,"issued");
  assert.equal(parseChatGptSession(JSON.stringify({...directSession,clientId:"dynamic_agent_client"})),null);
  const direct = new ChatGptOAuthAdapter({...config,oauthSession:directSession});
  handler = (url) => url.endsWith("/models") ? json({models:[{slug:"gpt-6.1-sol",display_name:"Sol",visibility:"list"},{slug:"hidden",visibility:"hidden"}]})
    : sse({type:"response.completed",response:{status:"completed",output:[]}});
  const models = await direct.listModels(new AbortController().signal);
  assert.equal(models.length,1); assert.equal(models[0]!.name,"Sol");
  await collect(direct,{...request,headers:{authorization:"", "content-type":"text/plain"}});
  const subscription = seen.at(-1)!;
  assert.equal(subscription.url,"https://api.openai.com/v1/responses");
  assert.equal(new Headers(subscription.init.headers).get("Authorization"),"Bearer fake-token");
  assert.equal(new Headers(subscription.init.headers).get("Content-Type"),"application/json");
  assert.equal(subscription.body.tools[0].type,"namespace");
  for (const field of ["max_output_tokens","temperature","top_p","previous_response_id","prompt_cache_retention"]) assert.equal(subscription.body[field],undefined);
  await collect(direct,{...request,messages:[...request.messages,
    {role:"assistant",content:"",tool_calls:[{id:"repaired",type:"function",function:{name:"lookup",arguments:'{"key":"x"}'}}]},
    {role:"tool",tool_call_id:"repaired",content:"result"},
  ]});
  assert.equal(seen.at(-1)!.body.input.find((item: any) => item.type === "function_call").namespace,"wright");

  let refreshes = 0, saves = 0, saved = false;
  handler = async (url, init) => {
    if (url.includes("/oauth/token")) {
      refreshes++;
      const form = init.body as URLSearchParams;
      assert.equal(form.get("client_id"),"issued"); assert.equal(form.has("scope"),false);
      await new Promise((resolve) => setTimeout(resolve,15));
      return json({access_token:"rotated",refresh_token:"rotated-refresh",expires_in:3600});
    }
    assert(saved,"inference/model discovery must wait for protected storage");
    assert.equal(new Headers(init.headers).get("Authorization"),"Bearer rotated");
    return json({models:[{slug:"gpt-6.1-sol",visibility:"list"}]});
  };
  const renewed = new ChatGptOAuthAdapter({...config,oauthSession:{...directSession,expiresAtMs:0},persistOAuthSession:async (session, previousAccessToken) => {
    saves++; assert.equal(previousAccessToken,directSession.accessToken); assert.equal(session.refreshToken,"rotated-refresh"); await new Promise((resolve) => setTimeout(resolve,15)); saved=true;
  }});
  await Promise.all([renewed.listModels(new AbortController().signal),renewed.listModels(new AbortController().signal)]);
  assert.equal(refreshes,1); assert.equal(saves,1);

  let persistAttempts = 0;
  saved=false;
  const retrySave = new ChatGptOAuthAdapter({...config,oauthSession:{...directSession,expiresAtMs:0},persistOAuthSession:async (_session, previousAccessToken) => {
    assert.equal(previousAccessToken,directSession.accessToken);
    if (++persistAttempts === 1) throw new Error("storage unavailable"); saved=true;
  }});
  await assert.rejects(retrySave.listModels(new AbortController().signal), /save the renewed/);
  await retrySave.listModels(new AbortController().signal);
  assert.equal(persistAttempts,2); assert.equal(refreshes,2,"retrying persistence must not rotate a token again");

  // Restored browser login emits the original Codex session shape, even if
  // the saved profile previously pointed at the direct-plan API endpoint.
  const codexSession = parseChatGptSession(JSON.stringify({accessToken:"fixture-token",accountId:"fixture-account",refreshToken:"fixture-refresh"}))!;
  assert(codexSession && codexSession.flow !== "direct");
  const codex = new ChatGptOAuthAdapter({...config, oauthSession:codexSession});
  handler = () => sse({type:"response.completed",response:{status:"completed",output:[]}});
  await collect(codex);
  assert.equal(seen.at(-1)!.url,"https://chatgpt.com/backend-api/codex/responses");
  assert.equal(new Headers(seen.at(-1)!.init.headers).get("chatgpt-account-id"),"fixture-account");
  assert.equal(seen.at(-1)!.body.tools[0].type,"function");
  let codexRefreshes = 0, codexSaves = 0;
  handler = (url, init, body) => {
    if (url.endsWith("/oauth/token")) {
      codexRefreshes++;
      assert.equal(url,"https://auth.openai.com/oauth/token");
      assert.equal(new Headers(init.headers).get("Content-Type"),"application/json");
      assert.equal(body.client_id,"app_EMoamEEZ73f0CkXaXp7hrann");
      assert.equal(body.refresh_token,"fixture-refresh");
      assert.equal(body.resource,undefined);
      return json({access_token:"renewed-codex",refresh_token:"renewed-codex-refresh"});
    }
    return sse({type:"response.completed",response:{status:"completed",output:[]}});
  };
  const expiringCodex = new ChatGptOAuthAdapter({...config,oauthSession:{...codexSession,lastRefresh:"2000-01-01T00:00:00Z"},persistOAuthSession:async (session, previousToken) => {
    codexSaves++; assert.equal(previousToken,"fixture-token"); assert.equal(session.refreshToken,"renewed-codex-refresh");
  }});
  await collect(expiringCodex);
  assert.equal(codexRefreshes,1); assert.equal(codexSaves,1);
  assert.equal(new Headers(seen.at(-1)!.init.headers).get("Authorization"),"Bearer renewed-codex");

  const generic = new GenericCompatibleAdapter({...config,apiKey:"",baseUrl:"http://127.0.0.1:11434/v1"});
  handler = () => json({},404);
  assert.deepEqual(await generic.listModels(new AbortController().signal),[]);
  assert.equal(new Headers(seen.at(-1)!.init.headers).has("Authorization"),false);
  const genericResponses = new OpenAiAdapter({...config,apiKey:"",baseUrl:"http://127.0.0.1:11434/v1"},"compatible");
  assert.deepEqual(await genericResponses.listModels(new AbortController().signal),[]);
  handler = () => sse({type:"response.output_text.delta",delta:"ok"},{type:"response.completed",response:{status:"completed",output:[]}});
  await collect(genericResponses,{...request,model:"custom",configureReasoningEffort:false,serviceTier:"priority"});
  const localResponses = seen.at(-1)!;
  assert.equal(new Headers(localResponses.init.headers).has("Authorization"),false);
  for (const field of ["temperature","service_tier","include","prompt_cache_key","reasoning"]) assert.equal(localResponses.body[field],undefined);
  handler = (_url, _init, body) => {
    const output = body.messages.at(-1);
    return output.role === "tool" ? sse({choices:[{delta:{content:output.content},finish_reason:"stop"}]})
      : sse({choices:[{delta:{tool_calls:[{index:0,id:"probe",function:{name:"wright_connection_probe",arguments:'{"sample":{"label":"wright","values":[1,2,3]}}'}}]},finish_reason:"tool_calls"}]});
  };
  await checkToolConnection(generic,"local-model");
  handler = () => sse({choices:[{delta:{content:"I cannot use tools"},finish_reason:"stop"}]});
  await assert.rejects(checkToolConnection(generic,"text-only"),/did not complete/);

  handler = () => sse({choices:[{delta:{content:"ok"},finish_reason:"stop"}]});
  await collect(new OpenRouterAdapter({...config,baseUrl:"https://openrouter.ai/api/v1"}),{...request,model:"anthropic/claude-sonnet-5",messages:[...request.messages,{role:"tool",tool_call_id:"c",content:"large snapshot"}]});
  const routed = seen.at(-1)!.body;
  assert.equal(routed.provider.require_parameters,true);
  assert.equal(routed.messages.at(-1).content[0].cache_control.type,"ephemeral");

  assert.deepEqual(normalizePropertyValue("Color",{rgb:[1,0,0]}).value,{__type:"Color3",r:1/255,g:0,b:0});
  assert.deepEqual(normalizePropertyValue("TextColor3","#FF8000").value,{__type:"Color3",r:1,g:128/255,b:0});
  assert(normalizePropertyValue("Color",{rgb:[256,0,0]}).error);
  const snapshot = "x".repeat(1000), earlier: Message[] = [{role:"tool",tool_call_id:"a",content:snapshot,tool_outcome:{ok:true}}];
  assert.equal(repeatedReadNote([],"get_properties",snapshot),undefined);
  assert.match(repeatedReadNote(earlier,"get_properties",snapshot) ?? "",/tool result a\./);
  assert.equal(repeatedReadNote(earlier,"get_properties",snapshot+"y"),undefined);
  assert.equal(repeatedReadNote([{...earlier[0]!,tool_outcome:{ok:false}}],"get_properties",snapshot),undefined);

  const history: Message[] = [{role:"system",content:"system"},{role:"user",content:"task"}];
  for (let index=0;index<8;index++) history.push(
    {role:"assistant",content:"",tool_calls:[{id:String(index),type:"function",function:{name:"set_property",arguments:'{"path":"Workspace.Part"}'}}]},
    {role:"tool",tool_call_id:String(index),content:snapshot.repeat(5),tool_outcome:{ok:index!==1,code:index===1?"invalid_property":undefined}},
  );
  const historyBudget = 8_000;
  const compact = fitContextBudget(history,historyBudget);
  assert(compact.some((message) => message.content.includes("FAILED:invalid_property")));
  assert(JSON.stringify(compact).length <= historyBudget,"recent tool rounds must compact when they alone exceed the budget");
  assert(compact.some((message) => message.content.includes("Tool result 7:")),"latest executed outcome must survive compaction");
  const condensed = condenseHistory([...history,{role:"assistant",content:"done"},{role:"user",content:"next"},{role:"assistant",content:"answer"}],{maxDetailedTurns:1});
  assert(condensed.some((message) => message.content.includes("FAILED:invalid_property")));
  let overBudgetRequests = 0;
  const budgetAgent = new Agent({model:"fake",tools:[],verbose:false,memory:{maxInputTokens:200},adapter:{
    id:"compatible",displayName:"Offline",listModels:async () => [],
    async *stream() {overBudgetRequests++; yield {type:"finish",reason:"stop"} as const;},
  }});
  const overBudget = await budgetAgent.run("x".repeat(5000));
  assert.equal(overBudget.completed,false);
  assert.equal(overBudgetRequests,0,"oversized context must fail before sending or executing anything");
  assert(overBudget.finalText.includes("local input limit") && !overBudget.finalText.includes("model provider rejected"),"local preflight failures must not be reported as provider rejections");
  const smallContext = modelRequestBudget(48_000,16_000,8192);
  assert(smallContext.maxOutputTokens <= 2048);
  assert(smallContext.maxInputTokens + smallContext.maxOutputTokens < 8192);
  assert.equal(modelRequestBudget(48_000,16_000,1_000_000).maxInputTokens,48_000,"large models must respect the user's input budget");
  console.log("Backend upgrade regressions passed: native continuation, authentication, refresh persistence, provider tools, cache accounting, colors and compaction.");
} finally { globalThis.fetch=originalFetch; }
