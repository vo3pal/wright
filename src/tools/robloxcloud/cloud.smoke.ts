import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolParams, ToolResult } from "../../agent/types.js";
import { ApprovalBroker } from "../../host/approvals.js";
import { accountStatus } from "../../host/robloxAccount.js";
import { parseHostCommand } from "../../host/protocol.js";
import { createAssetTools } from "../opencloud/index.js";
import { feedback, funnel, metrics, type Chart } from "./analytics.js";
import { CloudClient, CloudProblem, oauthClient, published, type Row } from "./client.js";
import { cloudReads } from "./index.js";
import { bindUpload, readShop, shopTool } from "./shop.js";

const game = { id: "place:12", placeName: "Workshop", placeId: 12, universeId: 77 };
const signal = new AbortController().signal;
const run = "chat-one-run-one";
const reply = (body: Row, status = 200) => ({ body, status });
const result = (values: Row[]) => reply({ done: true, response: { values } });
const json = (value: unknown, status = 200) => Response.json(value, { status });
function success(value: ToolResult | string) {
  assert(typeof value !== "string" && value.ok, JSON.stringify(value));
  return value;
}
const chart = (value: ToolResult) => success(value).data as Chart & { ref: string; runId: string; universeId: number };

async function transport() {
  assert.throws(() => published({ ...game, placeId: 0 }), /published/);
  assert.throws(() => published({ ...game, placeId: 13 }), /published/, "stale project key for a different place in the same universe");
  assert.deepEqual(accountStatus({ configured: true, name: "Demo", link: "x".repeat(43), refresh: "never" }),
    { configured: true, name: "Demo", link: "x".repeat(43) });
  for (const type of ["roblox_access_result", "roblox_account_status", "roblox_access_request"]) {
    assert.equal(parseHostCommand(JSON.stringify({ type, id: "1" })), null);
  }
  const tools = cloudReads(async () => { throw new Error(); });
  assert.deepEqual(tools.map(t => t.name), ["read_analytics", "read_funnel", "read_feedback", "read_shop"]);
  assert(tools.every(t => t.risk === "read" && t.readOnly && !t.parameters.some(p => /url|universe|credential|key|scope|path/i.test(p.name))));
  assert(accountStatus({ configured: true, link: "x".repeat(43), name: "Demo", needsReauth: true }).needsReauth);

  let reads = 0;
  const browser = oauthClient(game, async () => "mock-access", () => {}, "read", async (url, init) => {
    reads++;
    assert.equal(String(url), "https://apis.roblox.com/cloud/v2/universes/77");
    assert.equal(init?.redirect, "error");
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer mock-access");
    return json({ message: "mock-access" }, reads === 1 ? 403 : 401);
  });
  await assert.rejects(browser.metadata(signal), /group role/);
  await assert.rejects(browser.metadata(signal), /revoked/);
  await assert.rejects(browser.shop("game-pass", signal, { change: { price: "10" } }), /read only/);
  assert.equal(reads, 2, "no fallback or write");
  const auth: string[] = [];
  const renewed = oauthClient(game, async (_, rejected) => rejected === "old" ? "new" : "old", () => {}, "read", async (_, init) => {
    auth.push(new Headers(init?.headers).get("Authorization")!);
    return auth.length === 1 ? json({}, 401) : json({ path: "universes/77" });
  });
  await renewed.metadata(signal);
  assert.deepEqual(auth, ["Bearer old", "Bearer new"], "one read retry after a rejected access token");
  const controller = new AbortController();
  const stopped = oauthClient(game, async () => { controller.abort(); return "ignored"; }, () => {}, "read", async () => { reads++; return json({}); });
  await assert.rejects(stopped.metadata(controller.signal));
  assert.equal(reads, 2, "stop during refresh prevents a request");
  let polls = 0;
  const path = "v1/universes/77/operations/dimension-values/list-1";
  const discovery = oauthClient(game, async () => "test", () => {}, "read", async (url, init) => {
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer test");
    assert.equal(init?.redirect, "error");
    if (init?.method === "POST") return json({ path, done: false }, 202);
    polls++;
    assert.equal(String(url), "https://apis.roblox.com/analytics-query-api/" + path);
    return json({ path, done: true, response: { values: [{ dimension: "Platform", values: [{ value: "Tablet" }] }] } });
  });
  assert.match(success(await metrics(discovery, { metric: "Visits", dimension: "Platform", discover: true }, run, signal)).display, /Tablet/);
  assert.equal(polls, 1);

  for (const status of [401, 403, 500, 200]) {
    let sent = 0;
    const refused = oauthClient(game, async () => "mock-access", () => {}, "write", async () => {
      sent++;
      return new Response("not JSON: mock-access", { status });
    });
    await assert.rejects(refused.shop("game-pass", signal, { change: { name: "VIP" } }),
      (e: unknown) => e instanceof CloudProblem && !e.message.includes("mock-access") && e.indeterminate === (status === 500 || status === 200));
    assert.equal(sent, 1, "no automatic replay of rejected or uncertain mutations");
  }
}

async function analytics() {
  const path = "v1/universes/77/operations/metrics/abc-1";
  const requests: Row[] = [];
  const c = new CloudClient(game, async req => {
    if (req.method === "POST") {
      requests.push(req.body!);
      return reply({ path, done: false }, 202);
    }
    assert.equal(req.endpoint, `/analytics-query-api/${path}`);
    return result([{ dataPoints: [0, 0, 0, 4, 20, 8].map((value,i) => ({
      value, time: `2026-01-0${i+1}T00:00:00Z`, status: i === 4 ? "Partial" : "Valid",
    })) }]);
  });
  const p = { metric: "DailyActiveUsers", through: "2026-01-06", days: 3 };
  const daily = success(await metrics(c, p, run, signal));
  const data = chart(daily);
  assert.equal(requests[0]?.startTime, "2026-01-01T00:00:00.000Z");
  assert.equal(requests[0]?.endTime, "2026-01-07T00:00:00.000Z");
  assert.equal(data.runId, run);
  assert.equal(data.universeId, 77);
  assert.deepEqual(data.series.map(s => s.values), [[4, null, 8], [0, 0, 0]]);
  assert.deepEqual(data.previousDates, ["2026-01-01", "2026-01-02", "2026-01-03"]);
  assert.match(daily.display, /Zero baseline/);
  assert.doesNotMatch(daily.display, / total:/);
  const invalidQueries: ToolParams[] = [{ dimension: "RevenueSource" }, { through: "2026-02-30" }, { days: 91 }, { metric: "ForwardD1Retention", granularity: "None" }];
  for (const invalid of invalidQueries) {
    await assert.rejects(metrics(c, { ...p, ...invalid }, run, signal), CloudProblem);
  }
  assert.equal(requests.length, 1, "reject invalid queries before sending");
  const ratios = new CloudClient(game, async () => result([{ dataPoints: [
    { time: "2026-01-03", value: .21 }, { time: "2026-01-06", value: .25 },
  ] }]));
  assert.match(success(await metrics(ratios, { ...p, metric: "ForwardD7Retention" }, run, signal)).display, /4.00 percentage points/);
  const wrong = new CloudClient(game, async req => {
    assert.equal(req.method, "POST");
    return reply({ done: false, path: path.replace("77", "78") }, 202);
  });
  await assert.rejects(metrics(wrong, p, run, signal), /unexpected operation/);
  await assert.rejects(metrics(new CloudClient(game, async () => reply({ done: true, error: { code: 3000 } })), p, run, signal), /limited/);
  const step = (id: string, name: string, value: number) => ({ breakdowns: [{ value: id, displayValue: name }], dataPoints: [{ value }] });
  const flow = new CloudClient(game, async ({ body }) => {
    if (body?.dimensions) {
      assert.deepEqual(body.dimensions, ["FunnelName"]);
      return result([{ dimension: "FunnelName", values: [{ value: "First play" }] }]);
    }
    assert.equal(body?.granularity, "None");
    assert.deepEqual(body.breakdown, ["FunnelStep"]);
    const filters = body.filter as Row[];
    assert.equal(filters[0]?.dimension, "FunnelName");
    if (filters.length === 1) return result([step("10","Reward",200),step("2","Equip",350),step("1","Join",500)]);
    assert.deepEqual(filters[1]?.values, ["1", "2", "10"]);
    return result([step("2","Equip",60),step("1","Join",100)]);
  });
  assert.match(success(await funnel(flow, { name: "Unknown" }, run, signal)).display, /Available funnels.*First play/);
  const progression = success(await funnel(flow, { name: "First play" }, run, signal));
  assert.deepEqual(chart(progression).labels, ["Join", "Equip", "Reward"]);
  assert.deepEqual(chart(progression).series[0]?.values, [100, 60, null]);
  assert.match(progression.display, /40 of 100/);
  assert.match(progression.display, /Completion unavailable/);
  const reports = new CloudClient(game, async () => reply({ insights: [{
    universeId: 77, insightType: "INSIGHT_TYPE_PLAYER_FEEDBACK_REPORT_7_DAYS",
    summaryReportEvidence: { totalNumberOfExamples: 51, startUtcTime: "2026-01-01", endUtcTime: "2026-01-08",
      report: { sections: [{ content: 'Slow joins. "private comment" @playerOne 1234567 https://example.org', signals: ["raw"] }] } },
  }] }));
  const report = success(await feedback(reports, {}, signal));
  assert.match(report.display, /2026-01-01.*examples: 51.*Slow joins/);
  assert.doesNotMatch(report.display, /private comment|playerOne|1234567|example.org|raw/);
  assert.match(success(await feedback(reports, { days: 28 }, signal)).display, /does not mean/);
}

const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
async function shopIcons(dir: string) {
  for (const kind of ["pass", "product"]) {
    const pass = kind === "pass";
    const root = pass ? "/game-passes/v1/universes/77/game-passes" : "/developer-products/v2/universes/77/developer-products";
    const icon = `${kind}.png`;
    const params = { kind, name: "Speed", price: 149, icon };
    const listing = { name: "Speed", isForSale: false, isManagedPricingEnabled: false, priceInformation: { defaultPriceInRobux: 149 },
      ...(pass ? { gamePassId: 19, iconAssetId: 8, isTrialEnabled: false } : { productId: 19, iconImageAssetId: 8 }) };
    let sends = 0;
    const client = oauthClient(game, async () => "fixture", () => {}, "write", async (input, init) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      assert.equal(init?.redirect, "error");
      assert(!headers.has("x-api-key"));
      if (url.host === "groups.roblox.com") {
        assert(!headers.has("Authorization"));
        return json({ id: 8, name: "Workshop" });
      }
      assert.equal(url.origin, "https://apis.roblox.com");
      assert.equal(headers.get("Authorization"), "Bearer fixture");
      if (url.pathname === "/cloud/v2/universes/77") return json({ path: "universes/77", group: "groups/8" });
      if (url.pathname === `${root}/creator`) return json(pass ? { gamePasses: [] } : { developerProducts: [] });
      if (url.pathname === `${root}/19/creator`) return json(listing);
      assert(init?.body instanceof FormData && !headers.has("Content-Type"));
      sends++;
      if (init.method === "PATCH") {
        assert.equal(url.pathname, `${root}/19`);
        assert.equal(init.body.get("price"), "199");
        listing.priceInformation.defaultPriceInRobux = 199;
        return new Response(null, { status: 204 });
      }
      assert.equal(init.method, "POST");
      assert.equal(url.pathname, root);
      assert.equal(init.body.get("name"), "Speed");
      assert.equal(init.body.get("price"), "149");
      assert.equal(init.body.get("isForSale"), "false");
      const image = init.body.get("imageFile") as File;
      assert.equal(image.name, icon);
      assert.equal(image.type, "image/png");
      assert.deepEqual(Buffer.from(await image.arrayBuffer()), bytes);
      return json(listing);
    });
    const tool = shopTool(async () => client, dir);
    writeFileSync(join(dir, icon), bytes);
    const stale = await tool.prepareApproval!(params, run, signal);
    assert("summary" in stale && stale.summary.image?.file === icon);
    writeFileSync(join(dir, icon), "changed");
    assert.equal((await stale.execute(params) as ToolResult).ok, false);
    writeFileSync(join(dir, icon), bytes);
    const create = await tool.prepareApproval!(params, run, signal);
    assert("summary" in create);
    assert.equal(sends, 0);
    assert.match(success(await create.execute(params)).display, /#19.*off sale/);
    const edit = await tool.prepareApproval!({ kind, id: 19, price: 199 }, run, signal);
    assert("summary" in edit);
    assert.match(success(await edit.execute({})).display, /#19/);
    assert.equal(sends, 2);
  }
}

async function uploads(dir: string) {
  const file = "badge.png";
  writeFileSync(join(dir, file), bytes);
  let linked = true, writes = 0;
  const client = new CloudClient(game, async req => {
    if (req.scope === "universe:read") return reply({ path: "universes/77", group: "groups/8" });
    writes++;
    assert.equal(req.endpoint, "/assets/v1/assets");
    assert.equal(req.file?.name, "fileContent");
    const request = req.body?.request as Row;
    assert.deepEqual(request.creationContext, { creator: { groupId: "8" }, expectedPrice: 0 });
    return reply({ done: true, response: { assetId: "351", moderationResult: { moderationState: "Approved" } } });
  }, () => { if (!linked) throw new CloudProblem("Account changed."); }, async () => json({ id: 8, name: "Workshop" }));
  const options = { uploadsDir: dir, creator: () => null };
  const upload = createAssetTools(options).find(t => t.name === "upload_asset")!;
  const bound = bindUpload(upload, options, async () => client);
  const params = { file, name: "Badge", type: "Decal" };
  const prepare = async () => {
    const preview = await bound.prepareApproval!(params, run, signal);
    assert("summary" in preview);
    assert.match(preview.summary.detail!, /Workshop \(group 8\)/);
    assert.equal(preview.summary.image?.file, file);
    return preview;
  };
  const changed = await prepare();
  writeFileSync(join(dir, file), "other");
  assert.equal((await changed.execute(params) as ToolResult).ok, false);
  writeFileSync(join(dir, file), bytes);
  const switched = await prepare();
  linked = false;
  assert.equal((await switched.execute(params) as ToolResult).ok, false);
  assert.equal(writes, 0);
  linked = true;
  const approved = await prepare();
  assert.match(success(await approved.execute(params)).display, /rbxassetid:\/\/351/);
  assert.equal(writes, 1);
}

async function shopSettings(dir: string) {
  const pass = { gamePassId: 42, name: "VIP", isForSale: true, isManagedPricingEnabled: true, isTrialEnabled: false,
    priceInformation: { defaultPriceInRobux: 99, enabledFeatures: ["RegionalPricing"] } };
  const coins = { productId: 15, name: "Coins", isForSale: false, isManagedPricingEnabled: true };
  const writes: Row[] = [];
  const client = new CloudClient(game, async req => {
    if (req.scope === "universe:read") return reply({ path: "universes/77", user: "users/8" });
    const isPass = req.scope.startsWith("game-pass:");
    if (req.method === "GET") return reply(req.endpoint.includes("?") ? { gamePasses: [pass] } : isPass ? pass : coins);
    assert.equal(req.method, "PATCH");
    writes.push(req.body!);
    if (isPass && writes.length === 1) pass.isTrialEnabled = true;
    if (!isPass) coins.isManagedPricingEnabled = false;
    return reply({}, 204);
  }, () => {}, async () => json({ id: 8, name: "Creator" }));
  const tool = shopTool(async () => client, dir);
  const prepare = (p: ToolParams) => tool.prepareApproval!(p, run, signal);
  const request = { kind: "pass", id: 42, trial: true };
  assert(tool.validate!({ ...request, onSale: true }));
  assert(tool.validate!({ kind: "pass", id: 42, managedPricing: false, onSale: true }));
  assert(tool.validate!({ kind: "product", id: 15, trial: false }));
  const stale = await prepare(request);
  assert("summary" in stale && stale.summary.preview?.text.includes("Free trials: off -> on"));
  pass.isManagedPricingEnabled = false;
  assert.equal((await stale.execute({}) as ToolResult).ok, false);
  assert.equal(writes.length, 0);
  const enable = await prepare(request);
  assert("summary" in enable && enable.summary.preview?.text.includes("temporary access"));
  assert.match(success(await enable.execute({})).display, /Free trials: on/);
  assert.match(success(await readShop(client, { kind: "pass" }, signal)).display, /"trial":true/);
  const pricing = await prepare({ kind: "product", id: 15, managedPricing: false });
  assert("summary" in pricing && pricing.summary.preview?.text.includes("Managed pricing: on -> off"));
  assert.match(success(await pricing.execute({})).display, /Managed pricing: off/);
  const disable = await prepare({ ...request, trial: false });
  assert("summary" in disable);
  const uncertain = await disable.execute({}) as ToolResult;
  assert(!uncertain.ok && uncertain.indeterminate, "a 204 without the setting change is not success");
  assert.deepEqual(writes, [{ isTrialEnabled: "true" }, { isManagedPricingEnabled: "false" }, { isTrialEnabled: "false" }]);
}

async function subscriptions(dir: string) {
  const root = "/experience-subscriptions/v1/experiences/77/experience-subscriptions";
  let calls = 0;
  const browser = oauthClient(game, async () => "test", () => {}, "read", async (url, init) => {
    calls++;
    assert.equal(String(url), `https://apis.roblox.com${root}/analytics`);
    assert.equal(init?.method, "POST");
    const body = JSON.parse(String(init.body));
    assert.equal(body.granularity, "Day");
    assert.equal(body.startTime, "2026-01-01T00:00:00.000Z");
    assert.equal(body.endTime, "2026-01-06T23:59:59.999Z");
    return json({ values: [{ breakdowns: [], datapoints: [
      { timestamp: "2026-01-01T00:00:00Z", value: 0 }, { timestamp: "2026-01-05T00:00:00Z", value: 9 },
    ] }] });
  });
  const query = { metric: "DeveloperSubscriptionSales", through: "2026-01-06", days: 3 };
  const report = chart(await metrics(browser, query, run, signal));
  assert.deepEqual(report.series.map(s => s.values), [[null, 9, null], [0, null, null]]);
  await assert.rejects(metrics(browser, { ...query, dimension: "Country" }, run, signal));
  await assert.rejects(metrics(browser, { ...query, metric: "Visits", dimension: "SubscriptionType" }, run, signal));
  await assert.rejects(readShop(browser, { kind: "subscription" }, signal), /analytics only/);
  assert.equal(calls, 1);
  const split = new CloudClient(game, async req => {
    assert.deepEqual(req.body?.breakdown, ["DeveloperSubscriptionProduct"]);
    assert.equal(req.body?.granularity, "None");
    return reply({ values: ["Club", "Season"].map((value, i) => ({
      breakdowns: [{ dimension: "DeveloperSubscriptionProduct", value }],
      datapoints: [{ timestamp: "2026-01-04T00:00:00Z", value: i * 5 }],
    })) });
  });
  const revenue = chart(await metrics(split, { ...query, metric: "DeveloperSubscriptionRevenue",
    granularity: "None", dimension: "DeveloperSubscriptionProduct" }, run, signal));
  assert.equal(revenue.unit, "Robux");
  assert.deepEqual(revenue.labels, ["Club", "Season"]);
  assert.deepEqual(revenue.series[0]?.values, [0, 5]);
  const empty = new CloudClient(game, async () => reply({ values: [] }));
  assert.match(success(await metrics(empty, { ...query, metric: "DeveloperSubscriptionCancellations" }, run, signal)).display, /Missing values are not zero/);
  const writer = oauthClient(game, async () => assert.fail("no catalog credential request"), () => {}, "write");
  await assert.rejects(writer.subscriptionCatalog(signal, { id: "EXP-12345678", description: "Monthly emotes" }), /Creator Dashboard/);
  const id = "EXP-12345678";
  const item = { id, universeId: 77, name: "Club", description: "Two emotes", updatedTimestampMs: 1, priceInRobux: 99 };
  const writes: Row[] = [];
  const client = new CloudClient(game, async req => {
    if (req.scope === "universe:read") return reply({ path: "universes/77", user: "users/8" });
    if (req.endpoint.includes("?")) return reply({ developerSubscriptions: [item], hasMoreResults: false });
    assert.equal(req.endpoint, `${root}/${id}`);
    if (req.method === "GET") return reply(item);
    assert.equal(req.method, "PATCH");
    assert.equal(req.scope, "universe.subscription-product:write");
    writes.push(req.body!);
    item.description = String(req.body?.description);
    item.updatedTimestampMs++;
    return reply({ success: true });
  }, () => {}, async () => json({ id: 8, name: "Creator" }));
  const tool = shopTool(async () => client, dir);
  const change = { kind: "subscription", subscriptionId: id, description: "Two monthly emotes" };
  const invalidChanges: ToolParams[] = [{ subscriptionId: "EXP-../other" }, { price: 123 }, { trial: true }, { onSale: true }, { id: 3 }];
  for (const invalid of invalidChanges) {
    assert(tool.validate!({ ...change, ...invalid }));
  }
  assert(tool.validate!({ kind: "subscription", name: "Club" }));
  assert.match(success(await readShop(client, { kind: "subscription" }, signal)).display, /Club/);
  const prepare = () => tool.prepareApproval!(change, run, signal);
  const stale = await prepare();
  assert("summary" in stale && stale.summary.preview?.text.includes("Two emotes"));
  item.updatedTimestampMs++;
  assert.equal((await stale.execute({}) as ToolResult).ok, false);
  assert.equal(writes.length, 0);
  const reviewed = await prepare();
  assert("summary" in reviewed);
  assert.match(success(await reviewed.execute({})).display, /Verified.*Club/);
  item.universeId++;
  assert("error" in await prepare());
  assert.deepEqual(writes, [{ description: change.description }]);
}

async function passActivation(dir: string) {
  const pass = { gamePassId: 42, name: "VIP", isForSale: false, isManagedPricingEnabled: true, isTrialEnabled: false,
    priceInformation: { defaultPriceInRobux: 99 } };
  const root = "/game-passes/v1/universes/77/game-passes/42";
  let writes = 0;
  const client = new CloudClient(game, async req => {
    if (req.scope === "universe:read") return reply({ path: "universes/77", user: "users/8" });
    if (req.method === "GET") {
      assert.equal(req.endpoint, `${root}/creator`);
      return reply(pass);
    }
    assert.equal(req.endpoint, root);
    assert.equal(req.method, "PATCH");
    assert.deepEqual(req.body, { isForSale: "true" });
    writes++;
    pass.isForSale = true;
    pass.priceInformation.defaultPriceInRobux = 199;
    return reply({}, 204);
  }, () => {}, async () => json({ id: 8, name: "Creator" }));
  const tool = shopTool(async () => client, dir);
  const prepare = () => tool.prepareApproval!({ kind: "pass", id: 42, onSale: true }, run, signal);
  const stale = await prepare();
  assert("summary" in stale && stale.summary.detail?.includes("99 Robux"));
  pass.priceInformation.defaultPriceInRobux = 89;
  assert.equal((await stale.execute({}) as ToolResult).ok, false);
  assert.equal(writes, 0, "a changed price requires a new approval");
  const reviewed = await prepare();
  assert("summary" in reviewed && reviewed.summary.detail?.includes("89 Robux"));
  const outcome = await reviewed.execute({}) as ToolResult;
  assert(!outcome.ok && outcome.indeterminate && /#42.*may be on sale.*price/.test(outcome.error));
  assert.equal(writes, 1, "unexpected live price is not silently accepted or retried");
}

async function shop(dir: string) {
  let writes = 0, group = 8, uncertain = false;
  const entries: Row[] = [];
  const c = new CloudClient(game, async req => {
    if (req.scope === "universe:read") return reply({ path: "universes/77", group: `groups/${group}` });
    if (req.method === "GET") return req.endpoint.includes("/91/creator") ? reply(entries[0]!) : reply({ developerProducts: entries });
    writes++;
    if (uncertain) throw new Error("Connection dropped");
    if (req.method === "PATCH") {
      assert.deepEqual(req.body, { isForSale: "true" });
      entries[0]!.isForSale = true;
      return reply({}, 204);
    }
    assert.equal(req.body?.isForSale, "false");
    entries.push({ name: req.body.name, productId: 91, universeId: 77, isForSale: false, isManagedPricingEnabled: true, priceInformation: { defaultPriceInRobux: 99 } });
    return reply(entries[0]!);
  }, () => {}, async () => json({ id: group, name: "Example Group" }));
  const tool = shopTool(async () => c, dir);
  const prepare = (p: ToolParams) => tool.prepareApproval!(p, run, signal);
  const create = { kind: "product", name: "Coins", price: 99 };
  assert(tool.validate!({ ...create, onSale: true }));
  const held = await prepare(create);
  assert("summary" in held && held.summary.detail?.includes("Example Group") && held.summary.detail.includes("Off sale"));
  group++;
  assert.equal((await held.execute({}) as ToolResult).ok, false, "owner changed while waiting");
  writeFileSync(join(dir, "bad.png"), "not an icon");
  assert("error" in await prepare({ ...create, icon: "bad.png" }));
  const action = await prepare(create);
  assert("summary" in action);
  assert.equal(writes, 0);
  assert.match(success(await action.execute({})).display, /#91.*off sale/);
  assert("error" in await prepare(create), "duplicate blocked");
  const sale = await prepare({ kind: "product", id: 91, onSale: true });
  assert("summary" in sale && sale.summary.title.includes("Enable sales"));
  assert.equal(writes, 1);
  assert.match(success(await sale.execute({})).display, /#91.*on sale/);
  uncertain = true;
  for (let n = 0; n < 2; n++) {
    const attempt = await prepare({ ...create, name: "Gems" });
    assert("summary" in attempt);
    const failed = await attempt.execute({}) as ToolResult;
    assert(!failed.ok && failed.indeterminate);
  }
  assert.equal(writes, 3, "uncertain creation cannot be repeated against a stale inventory");
  const broker = new ApprovalBroker();
  const pending = broker.request({ approvalId: "id", runId: run, toolCallId: "call", risk: "irreversible", summary: sale.summary, name: tool.name }, signal);
  assert.equal(broker.resolve("id", "other", "approve"), false);
  assert.equal(broker.resolve("id", run, "approve_run"), false);
  assert(broker.resolve("id", run, "deny"));
  assert.equal(await pending, "deny");
}

async function ownerCaching() {
  let metadataCalls = 0, nameCalls = 0, groupId = 8, title = "Workshop";
  const publicFetch: typeof fetch = async (input) => {
    nameCalls++;
    const id = Number(String(input).split("/").pop());
    return json({ id, name: id === 8 ? "Studio Group" : "Other Group" });
  };
  const makeClient = () => new CloudClient(game, async req => {
    assert.equal(req.scope, "universe:read");
    metadataCalls++;
    return reply({ path: "universes/77", group: `groups/${groupId}`, displayName: title });
  }, () => {}, publicFetch);

  const first = await makeClient().owner(signal);
  assert.deepEqual(first, { type: "group", id: "8", name: "Studio Group", game: "Workshop" });
  title = "Renamed Workshop";
  const second = await makeClient().owner(signal);
  assert.deepEqual(second, { type: "group", id: "8", name: "Studio Group", game: "Renamed Workshop" });
  assert.equal(metadataCalls, 2, "universe ownership is rechecked every time");
  assert.equal(nameCalls, 1, "owner display name is cached across clients");

  groupId = 9;
  const moved = await makeClient().owner(signal);
  assert.deepEqual(moved, { type: "group", id: "9", name: "Other Group", game: "Renamed Workshop" });
  assert.equal(nameCalls, 2, "a new owner id fetches its own name");

  // Concurrent lookups share one public request, and one caller aborting does not fail another.
  let release!: (value: Response) => void;
  let concurrentFetches = 0;
  const slowFetch: typeof fetch = () => {
    concurrentFetches++;
    return new Promise<Response>(resolve => { release = resolve; });
  };
  const makeSlow = () => new CloudClient(game, async () => reply({ path: "universes/77", group: "groups/10" }), () => {}, slowFetch);
  const cancelled = new AbortController();
  const waiterA = makeSlow().owner(cancelled.signal);
  const waiterB = makeSlow().owner(signal);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(concurrentFetches, 1, "concurrent owner lookups coalesce into one public fetch");
  cancelled.abort(new Error("stop"));
  await assert.rejects(waiterA, /stop/);
  release(json({ id: 10, name: "Shared Group" }));
  assert.equal((await waiterB).name, "Shared Group");

  // Rate limits and 5xx report their real codes instead of blaming Roblox Cloud access, and are not cached.
  let attempts = 0;
  const flakyFetch: typeof fetch = async () => {
    attempts++;
    if (attempts === 1) return json({}, 429);
    if (attempts === 2) return json({}, 503);
    return json({ id: 11, name: "Recovered" });
  };
  const flaky = new CloudClient(game, async () => reply({ path: "universes/77", group: "groups/11" }), () => {}, flakyFetch);
  await assert.rejects(flaky.owner(signal), (e: unknown) => e instanceof CloudProblem && e.code === "cloud_rate");
  await assert.rejects(flaky.owner(signal), (e: unknown) => e instanceof CloudProblem && e.code === "cloud_unavailable");
  assert.equal((await flaky.owner(signal)).name, "Recovered");
  assert.equal(attempts, 3);
}

const dir = mkdtempSync(join(tmpdir(), "wright-cloud-"));
try {
  await transport();
  await ownerCaching();
  await analytics();
  await shopIcons(dir);
  await uploads(dir);
  await shop(dir);
  await passActivation(dir);
  await shopSettings(dir);
  await subscriptions(dir);
  console.log("Cloud: OAuth, game isolation, analytics, privacy, trials, managed pricing, subscriptions and approvals passed.");
} finally { rmSync(dir, { recursive: true, force: true }); }
