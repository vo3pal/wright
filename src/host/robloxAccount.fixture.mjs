// Preloaded only in the isolated sidecar spawned by robloxAccount.smoke.
import assert from "node:assert/strict";

globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.href === "https://groups.roblox.com/v1/groups/8") {
    assert(!new Headers(init.headers).has("Authorization"));
    return Response.json({ id: 8, name: "Workshop" });
  }
  if (url.host === "apis.roblox.com") {
    assert.equal(init.redirect, "error");
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer test-access");
    if (url.pathname === "/cloud/v2/universes/77") return Response.json({ path: "universes/77" });
    if (url.pathname === "/cloud/v2/universes/88") return Response.json({ path: "universes/88", group: "groups/8" });
    assert.equal(url.pathname, "/analytics-query-api/v1/universes/77/metrics");
    assert.equal(init.method, "POST");
    const time = JSON.parse(init.body).startTime;
    return Response.json({ done: true, response: { values: [{ dataPoints: [{ time, value: 47 }] }] } });
  }
  assert.equal(url.host, "127.0.0.1:1");
  if (url.pathname.endsWith("/models")) return Response.json({ data: [{ id: "fixture", name: "fixture", supported_parameters: ["tools"] }] });
  const { messages, tools } = JSON.parse(init.body);
  const tool = { index: 0, id: "fixture-read", type: "function", function: { name: "read_analytics", arguments: '{"metric":"Visits","days":2,"compare":false}' } };
  const names = tools?.map(t => t.function.name).sort().join(",");
  const done = messages.some(m => m.role === "tool");
  const delta = !tools?.length ? { content: "Demo" }
    : !done ? { tool_calls: [tool] }
    : { content: `${names} / ${messages.some(m => m.role === "tool" && m.content.includes("47")) ? "verified" : "missing"}` };
  const chunks = [{ delta, finish_reason: null }, { delta: {}, finish_reason: delta.content ? "stop" : "tool_calls" }];
  return new Response(chunks.map(c => `data: ${JSON.stringify({ choices: [c] })}\n\n`).join("") + "data: [DONE]\n\n",
    { headers: { "Content-Type": "text/event-stream" } });
};
