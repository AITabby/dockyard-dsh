import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  createRuncomputerCatalogLoader,
  createRuncomputerDriver,
  createRuncomputerModule,
  createRuncomputerNativeExecutor,
  discoverLocalRuncomputerKeys,
  discoverRuncomputerKeysFromDshCredentials,
  isRuncomputerNonChatModel,
  parseRuncomputerCatalog,
  parseRuncomputerPriceBoard,
  runcomputerReasoningFor,
} from "../modules/provider-runcomputer/src/index.mjs";
import { DockyardRuntime, createDefaultProviderEntries } from "../packages/runtime/src/dockyard-runtime.mjs";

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
  return {
    data,
    async write(ref, value) {
      data.set(ref, value);
      return ref;
    },
    async read(ref) {
      return data.get(ref);
    },
  };
}

function memoryStateStore(initial = {}) {
  let state = structuredClone(initial);
  return {
    async load() {
      return structuredClone(state);
    },
    async update(mutator) {
      state = await mutator(structuredClone(state));
      return structuredClone(state);
    },
    async save(next) {
      state = structuredClone(next);
      return structuredClone(state);
    },
    snapshot() {
      return structuredClone(state);
    },
  };
}

function priceRow({ id, name, free = false, input = "$0.119", output = "$0.380" }) {
  const tag = free ? "Gratis" : "Tersedia";
  return `<div class="price-row vip"><div><b><a href="/models/${id}">${name}</a></b>${free ? "<small>Gratis</small>" : ""}</div><span class="num">${input}</span><span class="num">${output}</span><span class="tag">${tag}</span></div>`;
}

test("runcomputer module manifest declares API-key auth and auto discovery", () => {
  const mod = createRuncomputerModule();
  assert.equal(mod.manifest.id, "runcomputer");
  assert.equal(mod.manifest.displayName, "Runcomputer");
  for (const capability of ["api_key_auth", "catalog", "quota", "invoke", "stream", "auto_provision_free_account", "force_live_catalog"]) {
    assert.ok(mod.manifest.capabilities.includes(capability), capability);
  }
});

test("the price board decides which models are free, not the model name", () => {
  const html = [
    priceRow({ id: "deepseek-v4.1-flash-1214-free", name: "DeepSeek V4.1 Flash 1214 Free", free: true, input: "$0", output: "$0" }),
    priceRow({ id: "subq-savant-1.4-free", name: "SubQ Savant 1.4", free: false, input: "$0.005", output: "$0.005" }),
    priceRow({ id: "deepseek-v4.1-flash-1017", name: "DeepSeek V4.1 Flash 1017", free: false, input: "$0.005", output: "$0.005" }),
  ].join("");
  const board = parseRuncomputerPriceBoard(html);
  assert.equal(board.get("deepseek-v4.1-flash-1214-free").free, true);
  assert.equal(board.get("deepseek-v4.1-flash-1214-free").name, "DeepSeek V4.1 Flash 1214 Free");
  // A name suffix is not proof of a free tier: SubQ Savant is paid at $0.005.
  assert.equal(board.get("subq-savant-1.4-free").free, false);
  assert.equal(board.get("deepseek-v4.1-flash-1017").free, false);
});

test("the catalog merges live ids with names, free markers and context fallbacks", () => {
  const board = parseRuncomputerPriceBoard([
    priceRow({ id: "deepseek-v4.1-flash-1214-free", name: "DeepSeek V4.1 Flash 1214 Free", free: true, input: "$0", output: "$0" }),
    priceRow({ id: "claude-opus-5-5", name: "Claude Opus 5.5", free: false }),
  ].join(""));
  const models = parseRuncomputerCatalog({
    data: [
      { id: "deepseek-v4.1-flash-1214-free" },
      { id: "claude-opus-5-5" },
      { id: "grok-imagine-image" }, // image generation, not chat
      { id: "happywan" }, // video generation, not chat
      { id: "brand-new-model" },
      { id: "deepseek-v4.1-flash-1214-free" }, // duplicate
    ],
  }, board);
  const byId = new Map(models.map((model) => [model.id, model]));
  assert.deepEqual(models.map((model) => model.id), [
    "deepseek-v4.1-flash-1214-free",
    "claude-opus-5-5",
    "brand-new-model",
  ]);
  assert.equal(byId.get("deepseek-v4.1-flash-1214-free").free, true);
  assert.equal(byId.get("deepseek-v4.1-flash-1214-free").name, "DeepSeek V4.1 Flash 1214 Free");
  assert.equal(byId.get("deepseek-v4.1-flash-1214-free").contextWindow, 1_048_576);
  assert.equal(byId.get("deepseek-v4.1-flash-1214-free").reasoning.defaultEffort, "medium");
  assert.deepEqual(byId.get("deepseek-v4.1-flash-1214-free").inputModalities, ["text", "image"]);
  assert.equal(byId.get("claude-opus-5-5").free, undefined);
  // Only the DeepSeek V4 family was verified to accept reasoning_effort; the
  // rest must not get a default effort that some families reject.
  assert.equal(byId.get("claude-opus-5-5").reasoning, undefined);
  assert.equal(byId.get("brand-new-model").contextWindow, 131_072);
  assert.deepEqual(byId.get("brand-new-model").inputModalities, ["text"]);
  assert.equal(isRuncomputerNonChatModel("grok-imagine-image"), true);
  assert.equal(isRuncomputerNonChatModel("happywan"), true);
  assert.equal(isRuncomputerNonChatModel("deepseek-v4.1-flash-1214-free"), false);
  assert.equal(runcomputerReasoningFor("gpt-oss-20b"), null);
  assert.equal(runcomputerReasoningFor("gpt-6-sol"), null);
  assert.equal(runcomputerReasoningFor("mistral-small-3.2-24b"), null);
});

test("the live catalog loader reads /v1/models and the price page together", async () => {
  const urls = [];
  const loader = createRuncomputerCatalogLoader({
    fetchImpl: async (url) => {
      urls.push(String(url));
      if (String(url).includes("/models")) {
        return new Response(JSON.stringify({ data: [{ id: "deepseek-v4.1-flash-1214-free" }, { id: "claude-opus-5-5" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(priceRow({ id: "deepseek-v4.1-flash-1214-free", name: "DeepSeek V4.1 Flash 1214 Free", free: true, input: "$0", output: "$0" }), { status: 200 });
    },
  });
  const catalog = await loader({ credential: { apiKey: "rc_live_key" } });
  assert.equal(catalog.source, "runcomputer_live_catalog");
  assert.equal(catalog.models.find((model) => model.id === "deepseek-v4.1-flash-1214-free").free, true);
  assert.ok(urls.some((url) => url.endsWith("/v1/models")));
  assert.ok(urls.some((url) => url === "https://runcomputer.id/"));
});

test("pasting a key reuses one account and stores the credential", async () => {
  const driver = createRuncomputerDriver({ env: {}, homeDir: "/nonexistent-runcomputer-home" });
  const secretStore = memorySecretStore();
  const [first] = await driver.importSource({ apiKey: "rc_live_key_123456" }, { secretStore });
  const [second] = await driver.importSource({ apiKey: "rc_live_key_123456" }, { secretStore });
  assert.equal(first.accountId, second.accountId);
  assert.equal(first.providerId, "runcomputer");
  const stored = await secretStore.read(first.auth.credentialRef);
  assert.equal(stored.apiKey, "rc_live_key_123456");
  await assert.rejects(() => driver.importSource({ apiKey: "  " }), /请输入/u);
});

test("discovery reads RUNCOMPUTER_API_KEY from DSH credentials that llm-pi-ai used", () => {
  const raw = [
    "version: 1",
    "env:",
    "  RUNCOMPUTER_API_KEY: rc_from_dsh_credentials",
    "  OTHER_KEY: nope",
  ].join("\n");
  assert.deepEqual(discoverRuncomputerKeysFromDshCredentials(raw).map((entry) => entry.apiKey), ["rc_from_dsh_credentials"]);

  const home = mkdtempSync(join(tmpdir(), "dockyard-runcomputer-"));
  try {
    mkdirSync(join(home, ".dsh"), { recursive: true });
    writeFileSync(join(home, ".dsh", ".credentials.yaml"), raw);
    const keys = discoverLocalRuncomputerKeys({ homeDir: home, env: {} });
    assert.equal(keys.length, 1);
    assert.equal(keys[0].apiKey, "rc_from_dsh_credentials");
    assert.equal(keys[0].source, "dsh_credentials:RUNCOMPUTER_API_KEY");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("refreshAccount reads the prepaid balance from /v1/credits and getQuota reuses it", async () => {
  const calls = [];
  const driver = createRuncomputerDriver({
    env: {},
    homeDir: "/nonexistent-runcomputer-home",
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), auth: init.headers.authorization });
      if (String(url).endsWith("/v1/credits")) {
        return new Response(JSON.stringify({ data: { currency: "IDR", total_credits: 125000, total_usage: 1000 } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (String(url).endsWith("/v1/me")) {
        return new Response(JSON.stringify({ balance_rp: 100000, balance_bonus_rp: 25000, currency: "IDR" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected ${url}`);
    },
  });
  const secretStore = memorySecretStore();
  const [account] = await driver.importSource({ apiKey: "rc_key_for_quota" }, { secretStore });
  const result = await driver.refreshAccount(account, { secretStore });
  assert.equal(result.health.status, "healthy");
  assert.equal(result.balance.amount, 125000);
  assert.equal(result.balance.unit, "IDR");
  assert.equal(result.resources.quotaSource, "runcomputer_credits");
  // The real wallet lives on /v1/me (balance_rp + bonus). /v1/credits is only
  // the fallback, so a healthy wallet costs one lightweight GET.
  assert.deepEqual(calls.map((call) => call.url), ["https://api.runcomputer.id/v1/me"]);
  assert.equal(calls[0].auth, "Bearer rc_key_for_quota");

  // Base runtime calls module.getQuota() after refreshAccount when the driver
  // returned no quota field; this driver returns one, so getQuota is a direct
  // balance read and stays harmless.
  const quota = await driver.getQuota(account, { secretStore });
  assert.equal(quota.balance.amount, 125000);
});

test("a 401 balance read does not invent a balance", async () => {
  const driver = createRuncomputerDriver({
    env: {},
    homeDir: "/nonexistent-runcomputer-home",
    fetchImpl: async (url) => {
      if (String(url).endsWith("/v1/me")) {
        return new Response(JSON.stringify({ error: { message: "bad key" } }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: { message: "bad key" } }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    },
  });
  const secretStore = memorySecretStore();
  const [account] = await driver.importSource({ apiKey: "rc_bad_key_123456" }, { secretStore });
  const result = await driver.refreshAccount(account, { secretStore });
  assert.equal(result.balance, undefined);
  assert.equal(result.health.status, "healthy");
  assert.match(result.resources.quotaDiagnostic, /读取 Runcomputer 余额失败/u);
});

test("refreshAccount falls back to /v1/credits when the profile endpoint is unavailable", async () => {
  const calls = [];
  const driver = createRuncomputerDriver({
    env: {},
    homeDir: "/nonexistent-runcomputer-home",
    fetchImpl: async (url, init) => {
      calls.push(String(url));
      if (String(url).endsWith("/v1/me")) {
        return new Response(JSON.stringify({ error: { message: "not found" } }), { status: 404, headers: { "content-type": "application/json" } });
      }
      if (String(url).endsWith("/v1/credits")) {
        return new Response(JSON.stringify({ data: { currency: "IDR", total_credits: 42000, total_usage: 5 } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected ${url}`);
    },
  });
  const secretStore = memorySecretStore();
  const [account] = await driver.importSource({ apiKey: "rc_key_for_fallback" }, { secretStore });
  const result = await driver.refreshAccount(account, { secretStore });
  assert.deepEqual(calls.map((url) => url.split("/v1/")[1]), ["me", "credits"]);
  assert.equal(result.balance.amount, 42000);
  assert.equal(result.balance.unit, "IDR");
});

test("the executor sends reasoning_effort, tool calls, and a safe thinking-off shape", async () => {
  const sent = [];
  const executor = createRuncomputerNativeExecutor({
    env: {},
    fetchImpl: async (_url, init) => {
      sent.push(JSON.parse(init.body));
      return new Response(sseBody([
        `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
        "data: [DONE]\n\n",
      ]), { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  });
  const tools = [{ name: "echo", description: "echo", parameters: { type: "object", properties: { text: { type: "string" } } } }];

  await collect(await executor({
    request: { model: "deepseek-v4.1-flash-1214-free", messages: [{ role: "user", content: "hi" }], tools, reasoningEffort: "high", maxTokens: 128 },
    credential: { apiKey: "rc_test_key" },
  }));
  assert.equal(sent[0].reasoning_effort, "high");
  assert.equal(sent[0].tools[0].function.name, "echo");
  assert.equal(sent[0].stream, true);

  await collect(await executor({
    request: { model: "deepseek-v4.1-flash-1214-free", messages: [{ role: "user", content: "hi" }], reasoningEffort: "off" },
    credential: { apiKey: "rc_test_key" },
  }));
  // `reasoning_effort: "off"` is answered with 503 upstream; enable_thinking is
  // the documented shape that actually disables DeepSeek reasoning.
  assert.equal(sent[1].reasoning_effort, undefined);
  assert.equal(sent[1].enable_thinking, false);

  await collect(await executor({
    request: { model: "claude-opus-5-5", messages: [{ role: "user", content: "hi" }], reasoningEffort: "high" },
    credential: { apiKey: "rc_test_key" },
  }));
  // Unverified families get no reasoning fields at all: one wrong effort can
  // fail an entire turn.
  assert.equal(sent[2].reasoning_effort, undefined);
  assert.equal(sent[2].enable_thinking, undefined);
});

test("the executor streams reasoning, text, and tool calls and reports usage", async () => {
  const executor = createRuncomputerNativeExecutor({
    env: {},
    fetchImpl: async () => new Response(sseBody([
      `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "thinking" } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: "hello" } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "echo", arguments: JSON.stringify({ text: "hi" }) } }] } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`,
      "data: [DONE]\n\n",
    ]), { status: 200, headers: { "content-type": "text/event-stream" } }),
  });
  const events = await collect(await executor({
    request: { model: "deepseek-v4.1-flash-1214-free", messages: [{ role: "user", content: "hi" }] },
    credential: { apiKey: "rc_test_key" },
  }));
  assert.ok(events.some((event) => event.type === "reasoning-delta" && event.text === "thinking"));
  assert.ok(events.some((event) => event.type === "text-delta" && event.text === "hello"));
  assert.ok(events.some((event) => event.type === "tool-call-delta"));
  assert.deepEqual(events.find((event) => event.type === "usage").usage, {
    inputTokens: 10,
    outputTokens: 5,
    totalTokens: 15,
  });
  assert.equal(events.find((event) => event.type === "finish").reason.kind, "tool-calls");
});

test("the executor resolves DSH image attachments passed at the envelope root", async () => {
  // The route invokes executors with { request, credential, attachments, signal }
  // at the top level; reading attachments only from `context` made every image
  // turn fail with "image attachment could not be resolved".
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  let sentBody = null;
  const executor = createRuncomputerNativeExecutor({
    env: {},
    fetchImpl: async (_url, init) => {
      sentBody = JSON.parse(init.body);
      return new Response(sseBody([
        `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n`,
        "data: [DONE]\n\n",
      ]), { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  });
  let readRef = null;
  const attachments = {
    async readImage(ref) {
      readRef = ref;
      return { data: Buffer.from(png, "base64"), ref: { mediaType: "image/png" } };
    },
  };
  const events = await collect(await executor({
    request: {
      model: "deepseek-v4.1-flash-1214-free",
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "what is this" },
          { type: "image", attachment: { attachmentId: "sha256:abc", mediaType: "image/png" } },
        ],
      }],
    },
    credential: { apiKey: "rc_test_key" },
    attachments,
  }));
  assert.deepEqual(readRef, { attachmentId: "sha256:abc", mediaType: "image/png" });
  const content = sentBody.messages[0].content;
  assert.equal(content[0].text, "what is this");
  assert.equal(content[1].type, "image_url");
  assert.equal(content[1].image_url.url, `data:image/png;base64,${png}`);
  assert.equal(events.find((event) => event.type === "finish").reason.kind, "stop");
});

test("the driver forwards DSH attachments from the invocation context", async () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  let sentBody = null;
  const driver = createRuncomputerDriver({
    env: {},
    homeDir: "/nonexistent-runcomputer-home",
    fetchImpl: async (_url, init) => {
      sentBody = JSON.parse(init.body);
      return new Response(sseBody([
        `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n`,
        "data: [DONE]\n\n",
      ]), { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  });
  const attachments = {
    async readImage() {
      return { data: Buffer.from(png, "base64"), ref: { mediaType: "image/png" } };
    },
  };
  const stream = await driver.stream({
    model: "deepseek-v4.1-flash-1214-free",
    messages: [{
      role: "user",
      content: [{ type: "image", attachment: { attachmentId: "sha256:abc", mediaType: "image/png" } }],
    }],
  }, {
    account: { accountId: "runcomputer-x", auth: { credentialRef: "ref" } },
  }, {
    secretStore: { async read() { return { apiKey: "rc_test_key" }; } },
    attachments,
  });
  for await (const _event of stream) { /* drain */ }
  assert.equal(sentBody.messages[0].content[0].type, "image_url");
  assert.match(sentBody.messages[0].content[0].image_url.url, /^data:image\/png;base64,/u);
});

test("the executor refuses to send anything without a key", async () => {
  let called = false;
  const executor = createRuncomputerNativeExecutor({
    env: {},
    fetchImpl: async () => {
      called = true;
      return new Response("{}", { status: 200 });
    },
  });
  await assert.rejects(
    async () => collect(await executor({ request: { model: "deepseek-v4.1-flash-1214-free", messages: [] }, credential: null })),
    /Runcomputer API Key 未配置/u,
  );
  assert.equal(called, false);
});

test("an upstream 402 is surfaced as quota exhaustion for the pool", async () => {
  const executor = createRuncomputerNativeExecutor({
    env: {},
    fetchImpl: async () => new Response(JSON.stringify({
      error: { message: "Insufficient balance for the estimated cost of this request. Please top up first.", type: "insufficient_quota" },
    }), { status: 402, headers: { "content-type": "application/json" } }),
  });
  let caught = null;
  try {
    await collect(await executor({
      request: { model: "claude-opus-5-5", messages: [{ role: "user", content: "hi" }] },
      credential: { apiKey: "rc_test_key" },
    }));
  } catch (error) {
    caught = error;
  }
  assert.ok(caught);
  assert.equal(caught.status, 402);
  assert.equal(caught.quotaExhausted, true);
});

test("the runtime registers runcomputer in its default provider list", () => {
  const entries = createDefaultProviderEntries();
  assert.ok(entries.some((entry) => entry.module.manifest.id === "runcomputer"));
});

test("runcomputer auto-provisions from DSH credentials and exposes its live catalog", async () => {
  const home = mkdtempSync(join(tmpdir(), "dockyard-runcomputer-runtime-"));
  const previousHome = process.env.DSH_HOME;
  try {
    mkdirSync(join(home, ".dsh"), { recursive: true });
    writeFileSync(join(home, ".dsh", ".credentials.yaml"), "version: 1\nenv:\n  RUNCOMPUTER_API_KEY: rc_auto_provisioned\n");
    process.env.DSH_HOME = join(home, ".dsh");

    const runtime = new DockyardRuntime({
      providers: createDefaultProviderEntries({
        runcomputer: {
          homeDir: home,
          env: {},
          fetchImpl: async (url) => {
            if (String(url).endsWith("/v1/models")) {
              return new Response(JSON.stringify({ data: [{ id: "deepseek-v4.1-flash-1214-free" }] }), { status: 200, headers: { "content-type": "application/json" } });
            }
            return new Response(priceRow({ id: "deepseek-v4.1-flash-1214-free", name: "DeepSeek V4.1 Flash 1214 Free", free: true, input: "$0", output: "$0" }), { status: 200 });
          },
        },
      }),
      stateStore: memoryStateStore(),
      secretStore: memorySecretStore(),
    });
    await runtime.init();
    const snapshot = runtime.snapshot();
    const provider = snapshot.providers.find((entry) => entry.providerId === "runcomputer");
    assert.equal(provider.accounts.length, 1);
    assert.equal(provider.accounts[0].providerId, "runcomputer");
    const catalog = await runtime.getCatalog("runcomputer");
    const model = catalog.models.find((entry) => entry.id === "deepseek-v4.1-flash-1214-free");
    assert.equal(model.free, true);
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  }
});
