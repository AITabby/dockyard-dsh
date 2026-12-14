import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  fetchCroliFreeUsage,
  normalizeCroliProxyBaseUrl,
  parseCroliProxyPaste,
  estimateCroliFreeTokens,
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

test("a pasted Croli env line yields both the proxy address and the token", () => {
  const parsed = parseCroliProxyPaste(
    "OPENAI_BASE_URL=http://127.0.0.1:56393/r/abc123 CROLI_FREE_CODEX_KEY=tok-xyz CROLI_COMPUTER_USE=1",
  );
  assert.equal(parsed.baseUrl, "http://127.0.0.1:56393/r/abc123");
  assert.equal(parsed.token, "tok-xyz");
});

test("a pasted proxy URL keeps the address and a bare value is treated as the token", () => {
  const urlOnly = parseCroliProxyPaste("http://127.0.0.1:56393/r/abc123/v1");
  assert.equal(urlOnly.baseUrl, "http://127.0.0.1:56393/r/abc123");
  assert.equal(urlOnly.token, null, "a URL alone carries no token");

  const bare = parseCroliProxyPaste("just-a-token-1234567890");
  assert.equal(bare.baseUrl, null);
  assert.equal(bare.token, "just-a-token-1234567890");
});

test("non-loopback proxy URLs are refused", () => {
  assert.equal(normalizeCroliProxyBaseUrl("https://evil.example/r/x"), null);
  assert.equal(normalizeCroliProxyBaseUrl("http://127.0.0.1:56393/r/abc/v1"), "http://127.0.0.1:56393/r/abc");
  assert.equal(normalizeCroliProxyBaseUrl("http://localhost:1234/r/zz"), "http://localhost:1234/r/zz");
});

test("importSource keeps the proxy address that came with the pasted token", async () => {
  const secretStore = memorySecretStore();
  const driver = createCroliFreeDriver({ proxyResolver: async () => null });
  const [account] = await driver.importSource(
    { apiKey: "OPENAI_BASE_URL=http://127.0.0.1:56393/r/abc123 CROLI_FREE_CODEX_KEY=tok-manual-9876" },
    { secretStore },
  );
  const stored = await secretStore.read(account.auth.credentialRef);
  assert.equal(stored.apiKey, "tok-manual-9876");
  assert.equal(stored.baseUrl, "http://127.0.0.1:56393/r/abc123", "the pasted base must survive import");
});

test("Windows discovery reads the coordinates Croli wrote to disk instead of calling ps", async () => {
  const home = await mkdtemp(join(tmpdir(), "croli-win-home-"));
  const appData = join(home, "AppData", "Roaming");
  try {
    await mkdir(join(home, ".codex"), { recursive: true });
    await writeFile(join(home, ".codex", "config.toml"),
      'model_provider = "croli"\n\n[model_providers.croli]\nbase_url = "http://127.0.0.1:56393/r/abc123"\n', "utf8");
    await mkdir(join(appData, "Croli", "cli"), { recursive: true });
    await writeFile(join(appData, "Croli", "cli", "endpoint-4242.json"),
      JSON.stringify({ baseUrl: "http://127.0.0.1:56393/r/abc123", token: "tok-win-abcdef" }), "utf8");

    const exec = async () => { throw new Error("ps must not be used on win32"); };
    const found = await discoverCroliProxy({
      exec,
      platform: "win32",
      env: { USERPROFILE: home, APPDATA: appData },
      fetchImpl: async (url, init) => {
        assert.match(url, /\/r\/abc123\/v1\/models$/u);
        assert.equal(init.headers["x-api-key"], "tok-win-abcdef");
        return new Response(JSON.stringify(LIVE_ROSTER), { status: 200 });
      },
    });
    assert.equal(found?.baseUrl, "http://127.0.0.1:56393/r/abc123");
    assert.equal(found?.token, "tok-win-abcdef");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Windows discovery refuses coordinates the proxy does not answer for", async () => {
  const home = await mkdtemp(join(tmpdir(), "croli-win-home-dead-"));
  const appData = join(home, "AppData", "Roaming");
  try {
    await mkdir(join(appData, "Croli", "cli"), { recursive: true });
    await writeFile(join(appData, "Croli", "cli", "endpoint-1.json"),
      JSON.stringify({ baseUrl: "http://127.0.0.1:59999/r/stale", token: "tok-stale" }), "utf8");
    const found = await discoverCroliProxy({
      exec: async () => { throw new Error("ps must not be used on win32"); },
      platform: "win32",
      env: { USERPROFILE: home, APPDATA: appData },
      fetchImpl: async () => new Response("nope", { status: 401 }),
    });
    assert.equal(found, null, "a stale endpoint must not be reported as usable");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("the executor sends to the address stored in the credential, not the built-in fallback", async () => {
  // Regression: resolveEndpoint only honoured the constructor's baseUrl, so an
  // address imported through the panel was stored and then ignored — every
  // request went to the hard-coded macOS fallback port. On Windows that port
  // is never Croli's, so "account added" still failed everything.
  const seenUrls = [];
  const executor = createCroliFreeNativeExecutor({
    env: {},
    fetchImpl: async (url) => {
      seenUrls.push(String(url));
      return new Response(anthropicSse("ok"), { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  });
  await collect(await executor({
    request: { model: "claude-opus-5.5", messages: [{ role: "user", content: "hi" }] },
    credential: { apiKey: "tok-stored-123456", baseUrl: "http://127.0.0.1:60123/r/storedroute" },
  }));
  assert.equal(seenUrls.length, 1);
  assert.match(seenUrls[0], /127\.0\.0\.1:60123\/r\/storedroute\/v1\/messages$/u);
  assert.ok(!seenUrls[0].includes("56422"), "the fallback port must not be used when a stored address exists");
});

test("a credential token wins over the token discovery returns", async () => {
  let authHeader = null;
  const executor = createCroliFreeNativeExecutor({
    env: {},
    proxyResolver: async () => ({ baseUrl: "http://127.0.0.1:60001/r/discovered", token: "tok-from-discovery" }),
    fetchImpl: async (_url, init) => {
      authHeader = init.headers["x-api-key"];
      return new Response(anthropicSse("ok"), { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  });
  await collect(await executor({
    request: { model: "claude-opus-5.5", messages: [{ role: "user", content: "hi" }] },
    credential: { apiKey: "tok-mine" },
  }));
  assert.equal(authHeader, "tok-mine");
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

function anthropicSse(text) {
  return sseBody([
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "group/auto-x", usage: { input_tokens: 0, output_tokens: 0 } } })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: 4, output_tokens: 1 } })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ]);
}

test("catalog declares text-only input for every Croli model", () => {
  for (const model of BUILTIN_CROLI_FREE_MODELS) {
    assert.deepEqual(model.inputModalities, ["text"], `${model.id} must not advertise image input`);
  }
  for (const model of parseCroliFreeCatalog(LIVE_ROSTER)) {
    assert.deepEqual(model.inputModalities, ["text"], `${model.id} must not advertise image input`);
  }
});

test("image blocks are replaced with a text placeholder instead of being forwarded", async () => {
  let seenBody = null;
  const executor = createCroliFreeNativeExecutor({
    env: {},
    baseUrl: "http://127.0.0.1:56422/r/32e4034a3074324d",
    fetchImpl: async (_url, init) => {
      seenBody = JSON.parse(init.body);
      return new Response(anthropicSse("OK"), { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  });
  await collect(await executor({
    request: {
      model: "claude-opus-5.5",
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "What color is this?" },
          { type: "image", attachment: { attachmentId: "img-1" } },
        ],
      }],
    },
    credential: { apiKey: "proxy-token-1234567890" },
  }));
  assert.ok(seenBody, "request should have been sent");
  assert.ok(!JSON.stringify(seenBody).includes('"type":"image"'), "no image block may reach the Croli relay");
  assert.match(JSON.stringify(seenBody), /图片，已省略/u);
});

test("an oversized conversation is rejected locally with CONTEXT_WINDOW_EXCEEDED before any fetch", async () => {
  let called = false;
  const executor = createCroliFreeNativeExecutor({
    env: {},
    baseUrl: "http://127.0.0.1:56422/r/32e4034a3074324d",
    fetchImpl: async () => { called = true; return new Response(anthropicSse("OK"), { status: 200 }); },
  });
  const longText = "长".repeat(210_000);
  const run = async () => collect(await executor({
    request: { model: "claude-opus-5.5", messages: [{ role: "user", content: longText }] },
    credential: { apiKey: "proxy-token-1234567890" },
  }));
  await assert.rejects(
    run,
    (error) => error.code === "CONTEXT_WINDOW_EXCEEDED" && error.contextOverflow === true,
  );
  assert.equal(called, false, "an obviously-too-large request must not reach the upstream");
});

test("compaction requests are exempt from the local pre-flight overflow check", async () => {
  let called = false;
  const executor = createCroliFreeNativeExecutor({
    env: {},
    baseUrl: "http://127.0.0.1:56422/r/32e4034a3074324d",
    fetchImpl: async () => { called = true; return new Response(anthropicSse("summary"), { status: 200, headers: { "content-type": "text/event-stream" } }); },
  });
  const events = await collect(await executor({
    request: {
      model: "claude-opus-5.5",
      purpose: "compaction",
      messages: [{ role: "user", content: "长".repeat(210_000) }],
    },
    credential: { apiKey: "proxy-token-1234567890" },
  }));
  assert.equal(called, true, "compaction must be allowed through");
  assert.ok(events.some((event) => event.type === "finish"));
});

test("an upstream 400 overflow is mapped to CONTEXT_WINDOW_EXCEEDED so the bridge compacts", async () => {
  const executor = createCroliFreeNativeExecutor({
    env: {},
    baseUrl: "http://127.0.0.1:56422/r/32e4034a3074324d",
    fetchImpl: async () => new Response(
      JSON.stringify({ error: { code: "context_length_exceeded", message: "上下文长度超限，The input is too long" } }),
      { status: 400, headers: { "content-type": "application/json" } },
    ),
  });
  const run = async () => collect(await executor({
    request: { model: "gpt-5.6-luna", messages: [{ role: "user", content: "hi" }] },
    credential: { apiKey: "proxy-token-1234567890" },
  }));
  await assert.rejects(
    run,
    (error) => error.code === "CONTEXT_WINDOW_EXCEEDED" && error.contextOverflow === true,
  );
});

test("a 503 pool-empty reply is classified as MODEL_UNAVAILABLE instead of a generic failure", async () => {
  const executor = createCroliFreeNativeExecutor({
    env: {},
    baseUrl: "http://127.0.0.1:56422/r/32e4034a3074324d",
    fetchImpl: async () => new Response(
      JSON.stringify({ error: { code: "model_not_found", message: "Model gpt-5.6-sol is temporarily unavailable; please retry later" } }),
      { status: 503, headers: { "content-type": "application/json" } },
    ),
  });
  const run = async () => collect(await executor({
    request: { model: "gpt-5.6-sol", messages: [{ role: "user", content: "hi" }] },
    credential: { apiKey: "proxy-token-1234567890" },
  }));
  await assert.rejects(
    run,
    (error) => error.code === "MODEL_UNAVAILABLE" && error.modelUnavailable === true,
  );
});

test("a 5xx gateway failure is classified as UPSTREAM_ERROR", async () => {
  const executor = createCroliFreeNativeExecutor({
    env: {},
    baseUrl: "http://127.0.0.1:56422/r/32e4034a3074324d",
    fetchImpl: async () => new Response("upstream error", { status: 522 }),
  });
  const run = async () => collect(await executor({
    request: { model: "DeepSeek-V4.1-Flash", messages: [{ role: "user", content: "hi" }] },
    credential: { apiKey: "proxy-token-1234567890" },
  }));
  await assert.rejects(
    run,
    (error) => error.code === "UPSTREAM_ERROR" && error.upstreamError === true,
  );
});

test("thinking budget never starves the visible answer (xhigh/max regression)", async () => {
  // Regression: high/xhigh used a flat 16,000-token thinking budget against a
  // 16,384 max_tokens, leaving only 384 tokens for visible output. A long
  // xhigh turn on claude-opus-5.5 spent its entire output budget inside
  // reasoning and stopped with no text at all. The budget must now stay at
  // most half of max_tokens.
  for (const [effort, maxTokens, expected] of [
    ["xhigh", 16384, 8192],
    ["high", 16384, 8192],
    ["max", 32768, 16000],
    ["medium", 16384, 8000],
    ["low", 16384, 4000],
    ["low", 8192, 4000],
  ]) {
    const body = await buildCroliFreeRequest({
      model: "claude-opus-5.5",
      reasoningEffort: effort,
      maxTokens,
      messages: [{ role: "user", content: "hi" }],
    }, {});
    assert.equal(body.thinking?.budget_tokens, expected, `${effort}/${maxTokens}`);
    assert.ok(body.max_tokens > body.thinking.budget_tokens, `${effort}/${maxTokens} must leave room for text`);
  }
  const noEffort = await buildCroliFreeRequest({
    model: "claude-opus-5.5",
    maxTokens: 16384,
    messages: [{ role: "user", content: "hi" }],
  }, {});
  assert.equal(noEffort.thinking, undefined, "no effort means no thinking block");
});

test("the bridge does not clamp Croli Free models to the 16,384 output ceiling", async () => {
  // providerCatalogModels caps defaultMaxTokens at 16,384 for general
  // providers. Croli Free reasoning is relay-unbounded, so opus needs its
  // full 32,768: at 16,384 it measured finish=length with zero visible text
  // on a from-scratch implementation task, and completed at 32,768.
  const { createDockyardLlmAdapter } = await import("../packages/dsh-bridge/src/llm-adapter.mjs");
  const runtime = {
    snapshot: () => ({ providers: [{ providerId: "croli-free", accounts: [{ accountId: "croli-free-local" }] }] }),
    listProviderIds: () => ["croli-free"],
    getCatalog: async () => ({ models: BUILTIN_CROLI_FREE_MODELS.map((model) => ({ ...model })) }),
    async whenPrepared() {},
  };
  const adapter = createDockyardLlmAdapter({ runtime });
  const models = await adapter.listModels("croli-free");
  const opus = models.find((model) => model.id === "claude-opus-5.5");
  assert.equal(opus.defaultMaxTokens, 32768);
  const luna = models.find((model) => model.id === "gpt-5.6-luna");
  assert.equal(luna.defaultMaxTokens, 32768);
});

test("the token estimator counts CJK at one token per character", () => {
  const body = { messages: [{ role: "user", content: [{ type: "text", text: "长".repeat(10_000) }] }] };
  assert.ok(estimateCroliFreeTokens(body) >= 10_000);
  assert.ok(estimateCroliFreeTokens({ messages: [{ role: "user", content: "hello" }] }) < 5_000);
});

test("the bridge lets image input reach the Croli transport (which strips it) instead of rejecting the turn", async () => {
  // The bridge rejects image turns for text-only catalog models with
  // UNSUPPORTED_CONTENT. croli-free is exempt because its transport strips
  // images to a placeholder, so an attached screenshot degrades to text
  // instead of sinking the turn. Drive the real bridge path with an injected
  // runtime: warm the catalog through listModels first (the generation path
  // only consults the in-memory cache), then assert the stream reaches the
  // provider instead of throwing.
  const { createDockyardLlmAdapter } = await import("../packages/dsh-bridge/src/llm-adapter.mjs");
  const catalogModels = BUILTIN_CROLI_FREE_MODELS.map((model) => ({ ...model }));
  let streamedModel = null;
  const runtime = {
    snapshot: () => ({ providers: [{ providerId: "croli-free", accounts: [{ accountId: "croli-free-local" }] }] }),
    listProviderIds: () => ["croli-free"],
    getCatalog: async () => ({ models: catalogModels }),
    async whenPrepared() {},
    async stream(_provider, request) {
      streamedModel = request?.model ?? null;
      return (async function* () {
        yield { type: "finish", reason: { kind: "stop" } };
      })();
    },
  };
  const adapter = createDockyardLlmAdapter({ runtime });
  await adapter.listModels("croli-free");
  const events = [];
  for await (const chunk of adapter.stream({
    provider: "croli-free",
    model: "claude-opus-5.5",
    messages: [{
      role: "user",
      content: [{ type: "text", text: "看这张图" }, { type: "image", attachment: { attachmentId: "img-1" } }],
    }],
  })) {
    events.push(chunk);
  }
  assert.equal(streamedModel, "claude-opus-5.5");
  assert.ok(events.some((chunk) => chunk.type === "finish"));
});

test("quota shows cumulative usage from the OpenAI-compatible billing endpoint, not the placeholder balance", async () => {
  const calls = [];
  const driver = createCroliFreeDriver({
    proxyResolver: async () => ({ baseUrl: "http://127.0.0.1:61001/r/32e4034a3074324d", token: "tok-test", source: "test" }),
    fetchImpl: async (url) => {
      calls.push(String(url));
      if (String(url).includes("/v1/dashboard/billing/usage")) {
        return new Response(JSON.stringify({ object: "list", total_usage: 686.493 }), { status: 200 });
      }
      if (String(url).includes("/v1/dashboard/billing/subscription")) {
        return new Response(JSON.stringify({
          object: "billing_subscription", has_payment_method: true,
          soft_limit_usd: 100000000, hard_limit_usd: 100000000,
          system_hard_limit_usd: 100000000, access_until: 0,
        }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    },
  });
  const result = await driver.getQuota(
    { auth: { credentialRef: "ref" }, resources: { proxyBase: "http://127.0.0.1:61001/r/32e4034a3074324d" } },
    { secretStore: { async read() { return { apiKey: "tok-test", baseUrl: "http://127.0.0.1:61001/r/32e4034a3074324d" }; } } },
  );
  assert.ok(calls.some((url) => url.includes("/v1/dashboard/billing/usage")), "must fetch cumulative usage");
  assert.equal(result.quota.unit, "美元");
  assert.equal(result.quota.windows?.length, 1);
  const window = result.quota.windows[0];
  assert.equal(window.name, "已用");
  assert.ok(Math.abs(window.remaining - 6.86493) < 1e-9, `expected 6.86493, got ${window.remaining}`);
  assert.equal(window.limit, null, "placeholder hard limit must not become a real cap");
  assert.notEqual(result.quota.remaining ?? null, 99999993.13507);
  assert.match(result.resources.quotaDiagnostic ?? "", /累计已用/u);
});

test("quota degrades to a plain diagnostic when the proxy is unreachable", async () => {
  const driver = createCroliFreeDriver({
    proxyResolver: async () => null,
    fetchImpl: async () => { throw new Error("ECONNREFUSED"); },
  });
  const result = await driver.getQuota(
    { auth: { credentialRef: "ref" }, resources: {} },
    { secretStore: { async read() { return { apiKey: "tok-test", baseUrl: "http://127.0.0.1:61001/r/32e4034a3074324d" }; } } },
  );
  assert.equal(result.quota.windows?.length ?? 0, 0);
  assert.equal(result.resources.quotaSource, "croli_free_credits");
  assert.match(result.resources.quotaDiagnostic ?? "", /未取到代理用量|read/u);
});

test("fetchCroliFreeUsage keeps the subscription probe but never uses its placeholder limit", async () => {
  const usage = await fetchCroliFreeUsage({
    baseUrl: "http://127.0.0.1:61001/r/abc",
    token: "tok-test",
    fetchImpl: async (url) => {
      if (String(url).includes("subscription")) {
        return new Response(JSON.stringify({ hard_limit_usd: 100000000 }), { status: 200 });
      }
      return new Response(JSON.stringify({ total_usage: 100 }), { status: 200 });
    },
  });
  assert.equal(usage.totalUsageUsd, 1);
  assert.equal(usage.reason, null);
});

test("refreshAccount rediscovers rotated proxy coordinates and persists them for local accounts", async () => {
  const secretStore = memorySecretStore();
  await secretStore.write("ref", {
    type: "croli_free_proxy",
    providerId: "croli-free",
    apiKey: "tok-old",
    baseUrl: "http://127.0.0.1:56422/r/old",
    displayName: "Croli Free",
  });
  const driver = createCroliFreeDriver({
    proxyResolver: async () => ({ baseUrl: "http://127.0.0.1:61001/r/32e4034a3074324d", token: "tok-new", source: "test" }),
    fetchImpl: async () => new Response(JSON.stringify({ object: "list", total_usage: 686.493 }), { status: 200 }),
  });
  const result = await driver.refreshAccount(
    { auth: { credentialRef: "ref" }, resources: { proxyBase: "http://127.0.0.1:56422/r/old" } },
    { secretStore },
  );
  assert.equal(result.health.status, "healthy");
  assert.equal(result.resources.proxyBase, "http://127.0.0.1:61001/r/32e4034a3074324d");
  const updated = await secretStore.read("ref");
  assert.equal(updated.baseUrl, "http://127.0.0.1:61001/r/32e4034a3074324d");
  assert.equal(updated.apiKey, "tok-new");
});

test("executor rediscovers live proxy and token when stored endpoint fails to connect, then caches it", async () => {
  const attempts = [];
  let discoverCalls = 0;
  const executor = createCroliFreeNativeExecutor({
    env: {},
    proxyResolver: async () => {
      discoverCalls += 1;
      return { baseUrl: "http://127.0.0.1:49932/r/32e4034a3074324d", token: "tok-live-new" };
    },
    fetchImpl: async (url, init) => {
      attempts.push({ url: String(url), token: init.headers["x-api-key"] });
      if (String(url).includes(":56422")) {
        throw new TypeError("fetch failed");
      }
      return new Response(anthropicSse("ok"), { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  });

  await collect(await executor({
    request: { model: "claude-opus-5.5", messages: [{ role: "user", content: "hi" }] },
    credential: { apiKey: "tok-stale-old", baseUrl: "http://127.0.0.1:56422/r/32e4034a3074324d" },
  }));
  await collect(await executor({
    request: { model: "claude-opus-5.5", messages: [{ role: "user", content: "hi again" }] },
    credential: { apiKey: "tok-stale-old", baseUrl: "http://127.0.0.1:56422/r/32e4034a3074324d" },
  }));

  assert.equal(discoverCalls, 1);
  assert.deepEqual(attempts, [
    { url: "http://127.0.0.1:56422/r/32e4034a3074324d/v1/messages", token: "tok-stale-old" },
    { url: "http://127.0.0.1:49932/r/32e4034a3074324d/v1/messages", token: "tok-live-new" },
    { url: "http://127.0.0.1:49932/r/32e4034a3074324d/v1/messages", token: "tok-live-new" },
  ]);
});

test("executor rediscovers live token when stored endpoint rejects with 401 invalid proxy token", async () => {
  const attempts = [];
  const executor = createCroliFreeNativeExecutor({
    env: {},
    proxyResolver: async () => ({ baseUrl: "http://127.0.0.1:49932/r/32e4034a3074324d", token: "tok-live-new" }),
    fetchImpl: async (url, init) => {
      attempts.push({ url: String(url), token: init.headers["x-api-key"] });
      if (init.headers["x-api-key"] === "tok-stale-old") {
        return new Response("invalid proxy token", { status: 401 });
      }
      return new Response(anthropicSse("ok"), { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  });

  await collect(await executor({
    request: { model: "claude-opus-5.5", messages: [{ role: "user", content: "hi" }] },
    credential: { apiKey: "tok-stale-old", baseUrl: "http://127.0.0.1:49932/r/32e4034a3074324d" },
  }));

  assert.deepEqual(attempts, [
    { url: "http://127.0.0.1:49932/r/32e4034a3074324d/v1/messages", token: "tok-stale-old" },
    { url: "http://127.0.0.1:49932/r/32e4034a3074324d/v1/messages", token: "tok-live-new" },
  ]);
});

test("catalog loader recovers via live discovery when stored credential coordinates are stale", async () => {
  const seen = [];
  const loader = createCroliFreeCatalogLoader({
    proxyResolver: async () => ({ baseUrl: "http://127.0.0.1:49932/r/32e4034a3074324d", token: "tok-live-new" }),
    fetchImpl: async (url, init) => {
      seen.push({ url: String(url), token: init.headers["x-api-key"] });
      if (String(url).includes(":56422")) {
        throw new Error("ECONNREFUSED");
      }
      return new Response(JSON.stringify(LIVE_ROSTER), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  const catalog = await loader({
    credential: { apiKey: "tok-stale-old", baseUrl: "http://127.0.0.1:56422/r/32e4034a3074324d" },
  });
  assert.equal(catalog.source, "croli_free_live_catalog");
  assert.equal(catalog.models.length, 4);
  assert.deepEqual(seen, [
    { url: "http://127.0.0.1:56422/r/32e4034a3074324d/v1/models", token: "tok-stale-old" },
    { url: "http://127.0.0.1:49932/r/32e4034a3074324d/v1/models", token: "tok-live-new" },
  ]);
});
