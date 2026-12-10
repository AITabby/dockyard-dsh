import assert from "node:assert/strict";
import test from "node:test";

import {
  BUILTIN_CROLI_FREE_MODELS,
  CROLI_FREE_USER_AGENT,
  buildCroliFreeRequest,
  createCroliFreeCatalogLoader,
  createCroliFreeDriver,
  createCroliFreeModule,
  createCroliFreeNativeExecutor,
  discoverCroliProxy,
  parseCroliFreeCatalog,
} from "../modules/provider-croil-free/src/index.mjs";

function sseBody(lines) {
  return new ReadableStream({
    start(controller) {
      for (const line of lines) controller.enqueue(new TextEncoder().encode(line));
      controller.close();
    },
  });
}

async function collect(stream) {
  const events = [];
  for await (const event of stream) events.push(event);
  return events;
}

function memorySecretStore() {
  const data = new Map();
  return { data, async write(ref, value) { data.set(ref, value); }, async read(ref) { return data.get(ref); } };
}

const LIVE_ROSTER = {
  data: [
    { id: "gpt-5.6-luna", object: "model", owned_by: "croli", supported_endpoint_types: ["anthropic", "openai"] },
    { id: "bytedance-seed/seedream-5-5", object: "model", owned_by: "croli", supported_endpoint_types: ["openai"] },
    { id: "gpt-6.1-sol", object: "model", owned_by: "croli", supported_endpoint_types: ["anthropic", "openai"] },
    { id: "claude-opus-5.5", object: "model", owned_by: "croli", supported_endpoint_types: ["anthropic", "openai"] },
    { id: "DeepSeek-V4.1-Flash", object: "model", owned_by: "croli", supported_endpoint_types: ["anthropic", "openai"] },
  ],
};

test("module manifest registers the croli-free provider", () => {
  const module = createCroliFreeModule({ driver: createCroliFreeDriver({}) });
  assert.equal(module.manifest.id, "croli-free");
  assert.equal(module.manifest.displayName, "Croli Free");
  assert.ok(module.manifest.capabilities.includes("catalog"));
  assert.ok(module.manifest.capabilities.includes("invoke"));
});

test("the live roster drops non-chat models and keeps the four rostered chat models", () => {
  const models = parseCroliFreeCatalog(LIVE_ROSTER);
  const ids = models.map((model) => model.id);
  // 2026-12-10 live roster: 4 chat models + 1 image model (seedream).
  assert.deepEqual(ids.sort(), ["DeepSeek-V4.1-Flash", "claude-opus-5.5", "gpt-5.6-luna", "gpt-6.1-sol"]);
  assert.ok(!ids.some((id) => /seedream/u.test(id)), "image model must not enter the chat catalog");
  const windows = Object.fromEntries(models.map((model) => [model.id, model.contextWindow]));
  // Measured against the live proxy on 2026-12-10; see CROLI_FREE_CONTEXT.
  assert.equal(windows["claude-opus-5.5"], 200_000);
  assert.equal(windows["gpt-5.6-luna"], 400_000);
  assert.equal(windows["gpt-6.1-sol"], 600_000);
  assert.equal(windows["DeepSeek-V4.1-Flash"], 800_000);
  for (const model of models) assert.ok(model.reasoning?.efforts?.length >= 3);
});

test("requests carry both auth headers and the official-CLI user agent the edge requires", async () => {
  let seen = null;
  const executor = createCroliFreeNativeExecutor({
    env: {},
    baseUrl: "http://127.0.0.1:56422/r/32e4034a3074324d",
    fetchImpl: async (url, init) => {
      seen = { url, headers: init.headers };
      return new Response(sseBody([
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "group/auto-x", usage: { input_tokens: 0, output_tokens: 0 } } })}\n\n`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } })}\n\n`,
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: 4, output_tokens: 1 } })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
      ]), { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  });

  const events = await collect(await executor({
    request: { model: "gpt-5.6-luna", messages: [{ role: "user", content: "Reply OK only" }] },
    credential: { apiKey: "proxy-token-1234567890" },
  }));

  assert.equal(seen.url, "http://127.0.0.1:56422/r/32e4034a3074324d/v1/messages");
  assert.equal(seen.headers["x-api-key"], "proxy-token-1234567890");
  assert.equal(seen.headers.authorization, "Bearer proxy-token-1234567890");
  assert.equal(seen.headers["anthropic-version"], "2023-06-01");
  assert.equal(seen.headers["user-agent"], CROLI_FREE_USER_AGENT);
  assert.ok(events.some((event) => event.type === "text-delta" && event.text === "OK"));
  assert.ok(events.some((event) => event.type === "finish"));
});

test("the request body is Anthropic Messages with streaming enabled", async () => {
  const body = await buildCroliFreeRequest({
    model: "claude-opus-5.5",
    system: "You are helpful.",
    messages: [{ role: "user", content: "hi" }],
    maxTokens: 128,
  }, {});
  assert.equal(body.model, "claude-opus-5.5");
  assert.equal(body.stream, true);
  assert.equal(body.max_tokens, 128);
  assert.equal(body.system, "You are helpful.");
  assert.deepEqual(body.messages, [{ role: "user", content: "hi" }]);
});

test("discovery reads the injected ACP proxy address and ignores non-loopback noise", async () => {
  const exec = async (cmd, args) => {
    if (cmd === "ps" && args[0] === "aux") {
      return { stdout: "user 4242 0.0 node /path/claude-agent-acp/dist/index.js\nuser 999 curl example\n" };
    }
    if (cmd === "ps" && args[0] === "eww") {
      return { stdout: "4242 ANTHROPIC_BASE_URL=http://127.0.0.1:56422/r/32e4034a3074324d ANTHROPIC_AUTH_TOKEN=tok-abc CROLI_COMPUTER_USE=1" };
    }
    throw new Error("unexpected exec");
  };
  const found = await discoverCroliProxy({ exec });
  assert.equal(found.baseUrl, "http://127.0.0.1:56422/r/32e4034a3074324d");
  assert.equal(found.token, "tok-abc");
});

test("discovery returns null when no ACP child is running", async () => {
  const exec = async () => ({ stdout: "user 1 init\n" });
  assert.equal(await discoverCroliProxy({ exec }), null);
});

test("the catalog loader fetches the live roster through the proxy", async () => {
  const loader = createCroliFreeCatalogLoader({
    fetchImpl: async (url, init) => {
      assert.match(url, /\/r\/32e4034a3074324d\/v1\/models$/u);
      assert.equal(init.headers["x-api-key"], "tok-live");
      assert.equal(init.headers["user-agent"], CROLI_FREE_USER_AGENT);
      return new Response(JSON.stringify(LIVE_ROSTER), { status: 200, headers: { "content-type": "application/json" } });
    },
    proxyResolver: async () => ({ baseUrl: "http://127.0.0.1:56422/r/32e4034a3074324d", token: "tok-live", source: "test" }),
  });
  const catalog = await loader({ credential: null });
  assert.equal(catalog.source, "croli_free_live_catalog");
  assert.equal(catalog.models.length, 4); // seedream image model dropped
});

test("the catalog falls back to the built-in roster when the proxy is down", async () => {
  const loader = createCroliFreeCatalogLoader({
    fetchImpl: async () => { throw new Error("connection refused"); },
    proxyResolver: async () => null,
  });
  const catalog = await loader({ credential: null });
  assert.equal(catalog.source, "croli_free_builtin_catalog");
  assert.equal(catalog.models.length, BUILTIN_CROLI_FREE_MODELS.length);
});

test("driver discover + import + getActiveSession wire an account end to end", async () => {
  const secretStore = memorySecretStore();
  const driver = createCroliFreeDriver({
    proxyResolver: async () => ({ baseUrl: "http://127.0.0.1:56422/r/32e4034a3074324d", token: "tok-import-123456", source: "test" }),
  });
  const discovered = await driver.discover();
  assert.equal(discovered.candidates.length, 1);
  const account = await driver.importAccount(discovered.candidates[0], { secretStore });
  assert.equal(account.providerId, "croli-free");
  const stored = await secretStore.read(account.auth.credentialRef);
  assert.equal(stored.apiKey, "tok-import-123456");
  assert.match(stored.baseUrl, /127\.0\.0\.1/u);

  const active = await driver.getActiveSession({ secretStore });
  assert.equal(active.status, "completed");
  assert.equal(active.accounts.length, 1);
});

test("refreshAccount rediscovers rotated proxy coordinates", async () => {
  const driver = createCroliFreeDriver({
    proxyResolver: async () => ({ baseUrl: "http://127.0.0.1:61001/r/32e4034a3074324d", token: "tok-new", source: "test" }),
  });
  const result = await driver.refreshAccount(
    { auth: { credentialRef: "ref" }, resources: { proxyBase: "http://127.0.0.1:56422/r/old" } },
    { secretStore: { async read() { return { apiKey: "tok-old", baseUrl: "http://127.0.0.1:56422/r/old" }; } } },
  );
  assert.equal(result.health.status, "healthy");
  assert.equal(result.resources.proxyBase, "http://127.0.0.1:61001/r/32e4034a3074324d");
});
