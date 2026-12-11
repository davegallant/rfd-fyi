import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onRequestGet, onRequestOptions, onRequestPost } from "../../mcp";
import { ENRICHMENT_KEY, VOCABULARY_VERSION } from "../enrichment";
import type { Env, Topic } from "../topics";
import { MONITORS_KEY, markSeen, unseenTopicIds, type SavedMonitor } from "./monitors";
import {
  PERSONAL_AUTH_MESSAGE,
  constantTimeEqual,
  dispatchPayload,
  validateArguments,
  type ObjectSchema,
} from "./protocol";
import { ALL_TOOLS, PERSONAL_TOOLS, PUBLIC_TOOLS, freshnessOf, isUnsafeRegex, matchesFilter, searchTopics } from "./tools";

const TOKEN = "s3cret-token";
const NOW = new Date("2026-12-09T12:00:00Z");

function topic(overrides: Partial<Topic> = {}): Topic {
  return {
    topic_id: 1,
    forum_id: 9,
    title: "Deal",
    total_views: 100,
    total_replies: 10,
    web_path: "/deal-1/",
    post_time: "2026-12-09T08:00:00Z",
    last_post_time: "2026-12-09T10:00:00Z",
    score: 1,
    Offer: { dealer_name: "Dealer", url: "https://dealer.example/offer" },
    ...overrides,
  };
}

const TOPICS: Topic[] = [
  topic({
    topic_id: 101,
    title: "Samsung 990 Pro 2TB SSD $159",
    web_path: "/samsung-990-pro-101/",
    score: 42,
    total_replies: 30,
    total_views: 5000,
    Offer: { dealer_name: "Amazon", url: "https://amazon.ca/ssd", expires_at: "2026-12-20" },
  }),
  topic({
    topic_id: 102,
    title: "Crucial P3 1TB SSD",
    web_path: "/crucial-p3-102/",
    score: 12,
    last_post_time: "2026-12-05T12:00:00Z",
    Offer: { dealer_name: "Best Buy", url: "https://bestbuy.ca/p3" },
  }),
  topic({
    topic_id: 103,
    title: "Chicken thighs $1.99/lb",
    web_path: "/chicken-103/",
    score: 5,
    last_post_time: "2026-10-01T12:00:00Z",
    Offer: { dealer_name: "No Frills" },
  }),
  topic({
    topic_id: 104,
    title: "Amazon gift card bonus",
    web_path: "/gc-104/",
    score: -3,
    last_post_time: "2026-11-20T12:00:00Z",
    Offer: { dealer_name: "Amazon" },
  }),
];

const ENRICHMENT = {
  vocabulary_version: VOCABULARY_VERSION,
  updated_at: "2026-12-09T00:00:00Z",
  topics: {
    101: { tags: ["computing"], vv: VOCABULARY_VERSION },
    102: { tags: ["computing"], vv: VOCABULARY_VERSION },
    103: { tags: ["groceries"], vv: VOCABULARY_VERSION },
  },
};

function memoryKv(initial: Record<string, unknown> = {}) {
  const store = new Map<string, string>(
    Object.entries(initial).map(([key, value]) => [key, typeof value === "string" ? value : JSON.stringify(value)]),
  );
  return {
    store,
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
  };
}

function makeEnv(overrides: Partial<Env> = {}, kvData: Record<string, unknown> = {}) {
  const kv = memoryKv({
    "topics.json": TOPICS,
    [ENRICHMENT_KEY]: ENRICHMENT,
    "refresh-status.json": { ok: true, refreshed: 120, stored: 4, completed_at: "2026-12-09T11:50:00Z" },
    ...kvData,
  });
  const env: Env = { TOPICS_KV: kv, ...overrides };
  return { env, kv };
}

function post(body: unknown, { token, raw }: { token?: string; raw?: string } = {}) {
  return new Request("https://rfd-fyi.example/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: raw ?? JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

let nextId = 1;
function rpc(method: string, params?: unknown) {
  return { jsonrpc: "2.0", id: nextId++, method, ...(params === undefined ? {} : { params }) };
}

async function call(env: Env, method: string, params?: unknown, token?: string) {
  const response = await onRequestPost({ request: post(rpc(method, params), { token }), env });
  expect(response.status).toBe(200);
  return response.json() as Promise<{ result?: any; error?: { code: number; message: string } }>;
}

async function callTool(env: Env, name: string, args: Record<string, unknown> = {}, token?: string) {
  const body = await call(env, "tools/call", { name, arguments: args }, token);
  return body;
}

function textOf(body: { result?: any }): string {
  return (body.result?.content ?? []).map((block: { text: string }) => block.text).join("\n");
}

describe("MCP HTTP transport", () => {
  it("answers OPTIONS with 204 and CORS headers", () => {
    const response = onRequestOptions();
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("access-control-allow-methods")).toBe("GET, POST, OPTIONS");
    expect(response.headers.get("access-control-allow-headers")).toBe("Content-Type, Authorization, Accept, Mcp-Session-Id");
  });

  it("serves discovery metadata on GET with only public tools when unauthenticated", async () => {
    const { env } = makeEnv({ MCP_AUTH_TOKEN: TOKEN });
    const response = await onRequestGet({ request: new Request("https://rfd-fyi.example/mcp"), env });
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    await expect(response.json()).resolves.toEqual({
      enabled: true,
      server: "rfd-fyi",
      version: "1.0.0",
      protocolVersion: "2025-03-26",
      endpoint: "/mcp",
      authenticated: false,
      personalToolsConfigured: true,
      tools: PUBLIC_TOOLS.map((tool) => tool.name),
    });
  });

  it("rejects GET SSE requests with 405 and Allow: POST, OPTIONS", async () => {
    const { env } = makeEnv({ MCP_AUTH_TOKEN: TOKEN });
    const request = new Request("https://rfd-fyi.example/mcp", {
      headers: { accept: "text/event-stream" },
    });
    const response = await onRequestGet({ request, env });
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST, OPTIONS");
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    await expect(response.text()).resolves.toBe("");
  });

  it("rejects GET requests accepting text/event-stream alongside application/json with 405", async () => {
    const { env } = makeEnv({ MCP_AUTH_TOKEN: TOKEN });
    const request = new Request("https://rfd-fyi.example/mcp", {
      headers: { accept: "text/event-stream, application/json" },
    });
    const response = await onRequestGet({ request, env });
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST, OPTIONS");
    await expect(response.text()).resolves.toBe("");
  });

  it("serves discovery metadata on GET when Accept is application/json", async () => {
    const { env } = makeEnv({ MCP_AUTH_TOKEN: TOKEN });
    const request = new Request("https://rfd-fyi.example/mcp", {
      headers: { accept: "application/json" },
    });
    const response = await onRequestGet({ request, env });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      enabled: true,
      server: "rfd-fyi",
      endpoint: "/mcp",
    });
  });

  it("lists personal tools in discovery when the bearer token is valid", async () => {
    const { env } = makeEnv({ MCP_AUTH_TOKEN: TOKEN });
    const request = new Request("https://rfd-fyi.example/mcp", { headers: { authorization: `Bearer ${TOKEN}` } });
    const body = await (await onRequestGet({ request, env })).json();
    expect(body.authenticated).toBe(true);
    expect(body.tools).toEqual(ALL_TOOLS.map((tool) => tool.name));
  });

  it("reports personal tools as unconfigured without MCP_AUTH_TOKEN", async () => {
    const { env } = makeEnv();
    const request = new Request("https://rfd-fyi.example/mcp", { headers: { authorization: "Bearer anything" } });
    const body = await (await onRequestGet({ request, env })).json();
    expect(body).toMatchObject({ authenticated: false, personalToolsConfigured: false });
  });

  it.each(["false", "0", " FALSE "])("is disabled when MCP_ENABLED=%j", async (flag) => {
    const { env } = makeEnv({ MCP_ENABLED: flag });
    const postResponse = await onRequestPost({ request: post(rpc("ping")), env });
    expect(postResponse.status).toBe(404);
    await expect(postResponse.json()).resolves.toEqual({ error: "MCP endpoint is disabled" });

    const getResponse = await onRequestGet({ request: new Request("https://rfd-fyi.example/mcp"), env });
    expect(getResponse.status).toBe(200);
    await expect(getResponse.json()).resolves.toEqual({ enabled: false, server: "rfd-fyi" });
  });

  it("stays enabled for any other MCP_ENABLED value", async () => {
    const { env } = makeEnv({ MCP_ENABLED: "true" });
    const body = await call(env, "ping");
    expect(body.result).toEqual({});
  });

  it("returns a JSON-RPC parse error for malformed JSON", async () => {
    const { env } = makeEnv();
    const response = await onRequestPost({ request: post(null, { raw: "{not json" }), env });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
  });

  it("rejects oversized bodies", async () => {
    const { env } = makeEnv();
    const response = await onRequestPost({ request: post(null, { raw: JSON.stringify({ pad: "x".repeat(300 * 1024) }) }), env });
    expect(response.status).toBe(413);
  });

  it("answers notifications/initialized with 202 and no body", async () => {
    const { env } = makeEnv();
    const response = await onRequestPost({
      request: post({ jsonrpc: "2.0", method: "notifications/initialized" }),
      env,
    });
    expect(response.status).toBe(202);
    await expect(response.text()).resolves.toBe("");
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("answers batches, omitting notifications", async () => {
    const { env } = makeEnv();
    const response = await onRequestPost({
      request: post([
        { jsonrpc: "2.0", id: "a", method: "ping" },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: "b", method: "nope" },
      ]),
      env,
    });
    const body = await response.json();
    expect(body).toEqual([
      { jsonrpc: "2.0", id: "a", result: {} },
      { jsonrpc: "2.0", id: "b", error: { code: -32601, message: "Method not found: nope" } },
    ]);
  });

  it("answers an all-notification batch with 202", async () => {
    const { env } = makeEnv();
    const response = await onRequestPost({ request: post([{ jsonrpc: "2.0", method: "notifications/initialized" }]), env });
    expect(response.status).toBe(202);
  });
});

describe("MCP JSON-RPC methods", () => {
  it("initializes, echoing a supported protocol version", async () => {
    const { env } = makeEnv();
    const body = await call(env, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "0" },
    });
    expect(body.result).toMatchObject({
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "rfd-fyi", version: "1.0.0" },
    });
  });

  it("falls back to 2025-03-26 for an unknown protocol version", async () => {
    const { env } = makeEnv();
    const body = await call(env, "initialize", { protocolVersion: "1999-01-01" });
    expect(body.result.protocolVersion).toBe("2025-03-26");
  });

  it("returns -32601 for unknown methods", async () => {
    const { env } = makeEnv();
    const body = await call(env, "resources/list");
    expect(body.error).toEqual({ code: -32601, message: "Method not found: resources/list" });
  });

  it.each([
    [{ id: 1, method: "ping" }, "missing jsonrpc"],
    [{ jsonrpc: "2.0", id: 1 }, "missing method"],
    [{ jsonrpc: "2.0", id: { bad: true }, method: "ping" }, "object id"],
    ["ping", "non-object message"],
  ])("returns -32600 for an invalid request (%j, %s)", async (message) => {
    const { env } = makeEnv();
    const body = await (await onRequestPost({ request: post(message), env })).json();
    expect(body.error.code).toBe(-32600);
  });

  it("returns -32600 for an empty batch", async () => {
    const { env } = makeEnv();
    const body = await (await onRequestPost({ request: post([]), env })).json();
    expect(body.error.code).toBe(-32600);
  });

  it("returns -32602 for non-object params", async () => {
    const { env } = makeEnv();
    const body = await call(env, "tools/call", "search_deals");
    expect(body.error.code).toBe(-32602);
  });

  it("lists only public tools without a token, with JSON schemas", async () => {
    const { env } = makeEnv({ MCP_AUTH_TOKEN: TOKEN });
    const body = await call(env, "tools/list");
    const names = body.result.tools.map((tool: { name: string }) => tool.name);
    expect(names).toEqual(["search_deals", "get_deal", "list_top_dealers", "deal_stats"]);
    for (const tool of body.result.tools) {
      expect(tool.inputSchema.type).toBe("object");
      expect(typeof tool.description).toBe("string");
    }
  });

  it("lists only public tools when the token is wrong", async () => {
    const { env } = makeEnv({ MCP_AUTH_TOKEN: TOKEN });
    const body = await call(env, "tools/list", undefined, "wrong");
    expect(body.result.tools).toHaveLength(PUBLIC_TOOLS.length);
  });

  it("lists only public tools when no token is configured, whatever the request sends", async () => {
    const { env } = makeEnv();
    const body = await call(env, "tools/list", undefined, "anything");
    expect(body.result.tools).toHaveLength(PUBLIC_TOOLS.length);
  });

  it("lists all eight tools with a valid token", async () => {
    const { env } = makeEnv({ MCP_AUTH_TOKEN: TOKEN });
    const body = await call(env, "tools/list", undefined, TOKEN);
    expect(body.result.tools.map((tool: { name: string }) => tool.name)).toEqual([
      "search_deals", "get_deal", "list_top_dealers", "deal_stats",
      "monitor_search", "check_monitors", "list_monitors", "delete_monitor",
    ]);
  });

  it("returns -32602 for an unknown tool", async () => {
    const { env } = makeEnv();
    const body = await callTool(env, "rm_rf");
    expect(body.error).toEqual({ code: -32602, message: "Unknown tool: rm_rf" });
  });

  it("returns -32602 for a missing tool name", async () => {
    const { env } = makeEnv();
    const body = await call(env, "tools/call", { arguments: {} });
    expect(body.error?.code).toBe(-32602);
  });

  it.each([
    ["search_deals", { limit: 0 }, "limit must be >= 1"],
    ["search_deals", { limit: 2.5 }, "limit must be integer"],
    ["search_deals", { sort: "dealer" }, "sort must be one of"],
    ["search_deals", { freshness: "ancient" }, "freshness must be one of"],
    ["search_deals", { filters: "ssd" }, "filters must be array of string"],
    ["search_deals", { filters: ["x".repeat(201)] }, "at most 200 characters"],
    ["search_deals", { bogus: true }, "unknown argument: bogus"],
    ["get_deal", {}, "missing required argument: topic_id"],
    ["get_deal", { topic_id: true }, "topic_id must be string or number"],
    ["list_top_dealers", { limit: 51 }, "limit must be <= 50"],
  ])("returns -32602 for invalid %s arguments %j", async (name, args, message) => {
    const { env } = makeEnv();
    const body = await callTool(env, name, args);
    expect(body.error?.code).toBe(-32602);
    expect(body.error?.message).toContain(message);
  });

  it.each(PERSONAL_TOOLS.map((tool) => tool.name))("refuses personal tool %s without a valid token", async (name) => {
    const { env, kv } = makeEnv({ MCP_AUTH_TOKEN: TOKEN });
    const writes = kv.store.size;
    for (const token of [undefined, "wrong"]) {
      const body = await callTool(env, name, { name: "x", id: "x", follow_up_at: "2026-12-10", title: "x" }, token);
      expect(body.result).toEqual({ content: [{ type: "text", text: PERSONAL_AUTH_MESSAGE }], isError: true });
    }
    expect(kv.store.size).toBe(writes);
  });

  it("refuses personal tools when MCP_AUTH_TOKEN is not configured", async () => {
    const { env } = makeEnv();
    const body = await callTool(env, "list_monitors", {}, "anything");
    expect(body.result.isError).toBe(true);
    expect(textOf(body)).toBe(PERSONAL_AUTH_MESSAGE);
  });
});

describe("public tools", () => {
  it("search_deals defaults to score order and formats each deal", async () => {
    const { env } = makeEnv();
    const text = textOf(await callTool(env, "search_deals"));
    expect(text).toContain("Found 4 RFD deal(s)");
    expect(text.indexOf("Samsung")).toBeLessThan(text.indexOf("Crucial"));
    expect(text).toContain("1. **Samsung 990 Pro 2TB SSD $159** — Amazon");
    expect(text).toContain("ID: 101 | Score: 42 | Replies: 30 | Views: 5000 | Expires: 2026-12-20");
    expect(text).toContain("Tags: #computing");
    expect(text).toContain("Thread: https://forums.redflagdeals.com/samsung-990-pro-101/");
    expect(text).toContain("Offer: https://amazon.ca/ssd");
  });

  it("search_deals filters by text, regex, dealer, tag, freshness and score", async () => {
    const { env } = makeEnv({ MCP_AUTH_TOKEN: TOKEN });
    const ids = async (args: Record<string, unknown>) =>
      [...textOf(await callTool(env, "search_deals", args, TOKEN)).matchAll(/ID: (\d+)/g)].map((match) => Number(match[1]));

    expect(await ids({ query: "ssd" })).toEqual([101, 102]);
    expect(await ids({ query: "/^crucial/i" })).toEqual([102]);
    expect(await ids({ query: "ssd", filters: ["/2tb/i"] })).toEqual([101]);
    expect(await ids({ dealer: "amazon" })).toEqual([101, 104]);
    expect(await ids({ tag: "#Computing" })).toEqual([101, 102]);
    expect(await ids({ tag: "groceries" })).toEqual([103]);
    expect(await ids({ freshness: "fresh" })).toEqual([101]);
    expect(await ids({ freshness: "active" })).toEqual([102]);
    expect(await ids({ freshness: "aging" })).toEqual([104]);
    expect(await ids({ freshness: "stale" })).toEqual([103]);
    expect(await ids({ min_score: 5, max_score: 12 })).toEqual([102, 103]);
    expect(await ids({ sort: "title" })).toEqual([104, 103, 102, 101]);
    expect(await ids({ limit: 2 })).toEqual([101, 102]);
  });

  it("search_deals matches /regex/ literally for unauthenticated callers", async () => {
    const titled = [...TOPICS, topic({ topic_id: 200, title: "Literal /^crucial/i in a title" })];
    for (const env of [makeEnv({}, { "topics.json": titled }).env, makeEnv({ MCP_AUTH_TOKEN: TOKEN }, { "topics.json": titled }).env]) {
      for (const token of [undefined, "wrong"]) {
        const text = textOf(await callTool(env, "search_deals", { query: "/^crucial/i" }, token));
        expect(text).toContain("ID: 200");
        expect(text).not.toContain("ID: 102");
      }
    }
  });

  it("search_deals never runs a catastrophic-backtracking pattern", async () => {
    // Against V8 this pattern does not finish on a 28-character title in 60s.
    const evil = "/(.*.*)*X/i";
    const titles = Array.from({ length: 1000 }, (_, index) =>
      topic({ topic_id: 1000 + index, title: `aaaaaaaaaaaaaaaaaaaaaaaaaaaa deal ${index}` }));
    for (const token of [undefined, TOKEN]) {
      const { env } = makeEnv({ MCP_AUTH_TOKEN: TOKEN }, { "topics.json": titles });
      const started = performance.now();
      const body = await callTool(env, "search_deals", { query: evil, filters: ["/(a+)+$/"] }, token);
      expect(performance.now() - started).toBeLessThan(1000);
      expect(textOf(body)).toContain("No RFD deals found");
    }
  });

  it("search_deals reports no results", async () => {
    const { env } = makeEnv();
    const text = textOf(await callTool(env, "search_deals", { query: "playstation" }));
    expect(text).toBe('No RFD deals found for "playstation", sort=score.');
  });

  it("search_deals serves nothing when KV has no topics", async () => {
    const { env, kv } = makeEnv();
    kv.store.delete("topics.json");
    const body = await callTool(env, "search_deals");
    expect(body.result.isError).toBeUndefined();
    expect(textOf(body)).toContain("No RFD deals found");
  });

  it("get_deal accepts string or numeric IDs and includes enrichment and raw data", async () => {
    const { env } = makeEnv();
    for (const topic_id of [101, "101"]) {
      const text = textOf(await callTool(env, "get_deal", { topic_id }));
      expect(text).toContain("# Samsung 990 Pro 2TB SSD $159");
      expect(text).toContain("**Retailer:** Amazon");
      expect(text).toContain("**Tags:** #computing");
      expect(text).toContain("**Direct offer:** https://amazon.ca/ssd");
      expect(text).toContain('"topic_id": 101');
      expect(text).toContain("Enrichment:");
    }
  });

  it("get_deal reports a missing deal without erroring", async () => {
    const { env } = makeEnv();
    const body = await callTool(env, "get_deal", { topic_id: "999" });
    expect(body.result.isError).toBeUndefined();
    expect(textOf(body)).toContain("was not found");
  });

  it("list_top_dealers aggregates count, top score and average", async () => {
    const { env } = makeEnv();
    const text = textOf(await callTool(env, "list_top_dealers", { limit: 2 }));
    expect(text).toContain("1. **Amazon** — 2 deal(s) | top score 42 | avg score 19.5");
    expect(text).toContain("2. **Best Buy** — 1 deal(s) | top score 12 | avg score 12.0");
    expect(text).not.toContain("No Frills");
  });

  it("deal_stats summarizes totals, refresh status, freshness and tags", async () => {
    const { env } = makeEnv();
    const text = textOf(await callTool(env, "deal_stats"));
    expect(text).toContain("**Cached deals:** 4");
    expect(text).toContain("**Last refresh:** 2026-12-09T11:50:00Z (ok)");
    expect(text).toContain("**Freshness:** fresh 1 | active 1 | aging 1 | stale 1");
    expect(text).toContain("**Top tags:** #computing 2, #groceries 1");
  });

  it("deal_stats tolerates an empty cache", async () => {
    const { env, kv } = makeEnv();
    kv.store.clear();
    const text = textOf(await callTool(env, "deal_stats"));
    expect(text).toContain("**Cached deals:** 0");
    expect(text).toContain("**Last refresh:** never (not ok)");
    expect(text).not.toContain("Top tags");
  });
});

describe("monitor tools", () => {
  it("saves a monitor, reports new deals once, then only genuinely new ones", async () => {
    const { env, kv } = makeEnv({ MCP_AUTH_TOKEN: TOKEN });
    const saved = textOf(await callTool(env, "monitor_search", { name: "SSDs", query: "ssd" }, TOKEN));
    expect(saved).toContain('Monitor "SSDs" saved.');
    expect(saved).toContain('Search: "ssd", sort=score');

    const first = textOf(await callTool(env, "check_monitors", {}, TOKEN));
    expect(first).toContain("SSDs — 2 new deal(s)");
    expect(first).toContain("Samsung");
    const stored = JSON.parse(kv.store.get(MONITORS_KEY)!) as SavedMonitor[];
    expect(stored[0].seenTopicIds).toEqual(["101", "102"]);
    expect(stored[0].lastChecked).toEqual(expect.any(String));

    const second = textOf(await callTool(env, "check_monitors", { monitor_name: "ssds" }, TOKEN));
    expect(second).toBe("### SSDs — no new deals");

    const topics = [...TOPICS, topic({ topic_id: 105, title: "WD SN850X SSD", Offer: { dealer_name: "Newegg" } })];
    kv.store.set("topics.json", JSON.stringify(topics));
    const third = textOf(await callTool(env, "check_monitors", {}, TOKEN));
    expect(third).toContain("SSDs — 1 new deal(s)");
    expect(third).toContain("WD SN850X SSD");
    expect(third).not.toContain("Samsung");
  });

  it("monitors persist tag and freshness filters", async () => {
    const { env } = makeEnv({ MCP_AUTH_TOKEN: TOKEN });
    await callTool(env, "monitor_search", { name: "Fresh tech", tag: "computing", freshness: "fresh" }, TOKEN);
    const text = textOf(await callTool(env, "check_monitors", { monitor_name: "Fresh tech" }, TOKEN));
    expect(text).toContain("1 new deal(s)");
    expect(text).toContain("Samsung");
  });

  it("refuses duplicate monitor names case-insensitively", async () => {
    const { env } = makeEnv({ MCP_AUTH_TOKEN: TOKEN });
    await callTool(env, "monitor_search", { name: "SSDs", query: "ssd" }, TOKEN);
    const body = await callTool(env, "monitor_search", { name: "ssds", query: "nvme" }, TOKEN);
    expect(body.result.isError).toBe(true);
    expect(textOf(body)).toContain("already exists");
  });

  it("lists and deletes monitors", async () => {
    const { env } = makeEnv({ MCP_AUTH_TOKEN: TOKEN });
    expect(textOf(await callTool(env, "list_monitors", {}, TOKEN))).toContain("No monitors saved");
    await callTool(env, "monitor_search", { name: "One", query: "a", dealer: "Amazon", min_score: 3 }, TOKEN);
    await callTool(env, "monitor_search", { name: "Two", query: "b" }, TOKEN);

    const list = textOf(await callTool(env, "list_monitors", {}, TOKEN));
    expect(list).toContain('**One** — "a", dealer="Amazon", min score=3, sort=score');
    expect(list).toContain("Last checked: never");

    expect(textOf(await callTool(env, "delete_monitor", { name: "missing" }, TOKEN))).toContain("was not found");
    expect(textOf(await callTool(env, "delete_monitor", { name: "One" }, TOKEN))).toContain('Monitor "One" deleted.');
    const after = textOf(await callTool(env, "list_monitors", {}, TOKEN));
    expect(after).not.toContain("**One**");
    expect(after).toContain("**Two**");
  });

  it("check_monitors reports a missing monitor and an empty store", async () => {
    const { env } = makeEnv({ MCP_AUTH_TOKEN: TOKEN });
    expect(textOf(await callTool(env, "check_monitors", {}, TOKEN))).toContain("No monitors saved");
    expect(textOf(await callTool(env, "check_monitors", { monitor_name: "Nope" }, TOKEN))).toContain('"Nope" was not found');
  });

  it("caps seen IDs and keeps the newest", () => {
    const monitor: SavedMonitor = {
      id: "m",
      name: "m",
      params: { query: "", sort: "score" },
      seenTopicIds: Array.from({ length: 499 }, (_, index) => String(index)),
      createdAt: NOW.toISOString(),
      lastChecked: null,
    };
    expect(unseenTopicIds(monitor, ["1", "600", "601"])).toEqual(["600", "601"]);
    const updated = markSeen(monitor, ["600", "601"], NOW);
    expect(updated.seenTopicIds).toHaveLength(500);
    expect(updated.seenTopicIds[0]).toBe("1");
    expect(updated.seenTopicIds.at(-1)).toBe("601");
    expect(updated.lastChecked).toBe(NOW.toISOString());
  });
});

describe("helpers", () => {
  it("matchesFilter handles substrings, regexes, stateful flags and invalid regexes", () => {
    expect(matchesFilter("Samsung SSD [Amazon]", "ssd", true)).toBe(true);
    expect(matchesFilter("Samsung SSD [Amazon]", "/^samsung/i", true)).toBe(true);
    expect(matchesFilter("Samsung SSD [Amazon]", "/^ssd/", true)).toBe(false);
    // The g flag must not make consecutive tests alternate.
    expect(matchesFilter("ssd", "/ssd/g", true)).toBe(true);
    expect(matchesFilter("ssd", "/ssd/g", true)).toBe(true);
    // An invalid regex falls back to a literal match on the whole term.
    expect(matchesFilter("odd /(cad/ title", "/(cad/", true)).toBe(true);
    expect(matchesFilter("anything", "  ", true)).toBe(true);
  });

  it("matchesFilter is literal unless regexes are allowed, and for unsafe patterns", () => {
    expect(matchesFilter("Samsung SSD", "/^samsung/i")).toBe(false);
    expect(matchesFilter("see /^samsung/i here", "/^samsung/i")).toBe(true);
    expect(matchesFilter("aaaa", "/(a+)+$/", true)).toBe(false);
    expect(matchesFilter("x (a+)+$ y", "/(a+)+$/", true)).toBe(false);
    expect(matchesFilter("x /(a+)+$/ y", "/(a+)+$/", true)).toBe(true);
  });

  it.each([
    ["(.*.*)*X", true],
    ["(a+)+$", true],
    // Overlapping alternation is not caught: the heuristic is a backstop, and
    // regexes are limited to authenticated callers for that reason.
    ["(a|aa)*b", false],
    ["(\\w+\\s?){2,}", true],
    ["(ab*)?c", true],
    ["^samsung", false],
    ["ssd|nvme", false],
    ["(990|980) pro", false],
    ["a".repeat(65), true],
  ])("isUnsafeRegex(%j) is %s", (pattern, unsafe) => {
    expect(isUnsafeRegex(pattern)).toBe(unsafe);
  });

  it("freshnessOf falls back to post_time and reports unknown timestamps", () => {
    expect(freshnessOf(topic({ last_post_time: "", post_time: "2026-12-09T00:00:00Z" }), NOW)).toBe("fresh");
    expect(freshnessOf(topic({ last_post_time: "nope", post_time: "" }), NOW)).toBe("unknown");
  });

  it("searchTopics treats unknown sort keys as score", () => {
    const enrichment = { topics: {} } as Parameters<typeof searchTopics>[1];
    const result = searchTopics(TOPICS, enrichment, { query: "", sort: "bogus" as "score" }, 10, NOW);
    expect(result[0].topic_id).toBe(101);
  });

  it("constantTimeEqual compares exactly", async () => {
    await expect(constantTimeEqual("abc", "abc")).resolves.toBe(true);
    await expect(constantTimeEqual("abc", "abd")).resolves.toBe(false);
    await expect(constantTimeEqual("abc", "abcd")).resolves.toBe(false);
    await expect(constantTimeEqual("", "")).resolves.toBe(true);
  });

  it("validateArguments applies defaults, treats null as absent and rejects non-objects", () => {
    const schema: ObjectSchema = {
      type: "object",
      properties: {
        q: { type: "string", description: "", default: "" },
        n: { type: "integer", description: "", default: 5 },
      },
    };
    expect(validateArguments(schema, undefined)).toEqual({ ok: true, value: { q: "", n: 5 } });
    expect(validateArguments(schema, { q: null, n: 2 })).toEqual({ ok: true, value: { q: "", n: 2 } });
    expect(validateArguments(schema, [])).toEqual({ ok: false, error: "arguments must be an object" });
  });

  it("dispatchPayload converts unexpected handler errors into isError results", async () => {
    const response = await dispatchPayload(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "boom" } },
      {
        tools: [{
          name: "boom",
          description: "",
          personal: false,
          inputSchema: { type: "object", properties: {} },
          handler: async () => {
            throw new Error("kv down");
          },
        }],
        authenticated: false,
        toolContext: {},
      },
    );
    expect(response).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text: "Error running boom: kv down" }], isError: true },
    });
  });
});
