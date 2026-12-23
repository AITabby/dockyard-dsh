import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  BUILTIN_MINIMAX_MODELS,
  claimMinimaxCodeDailyCheckin,
  createMinimaxCatalogLoader,
  createMinimaxDriver,
  createMinimaxModule,
  createMinimaxNativeExecutor,
  discoverLocalMinimaxKeys,
  discoverMinimaxKeysFromDshCredentials,
  loadMinimaxCodeSessions,
  minimaxCodeSigninHeaders,
  minimaxCodeSigninQuery,
  minimaxQuotaWindows,
  parseMinimaxCatalog,
  refreshMinimaxCodeSession,
  summarizeMinimaxCandidate,
  buildMinimaxRequest,
} from "../modules/provider-minimax/src/index.mjs";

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

function jsonResponse(body, { status = 200 } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("minimax is an API-key subscription provider with catalog and quota", () => {
  const manifest = createMinimaxModule().manifest;
  assert.equal(manifest.id, "minimax");
  assert.equal(manifest.displayName, "MiniMax");
  for (const capability of ["api_key_auth", "catalog", "quota", "invoke", "stream"]) {
    assert.ok(manifest.capabilities.includes(capability), capability);
  }
});

test("the live model list keeps the display name and limits of known models", async () => {
  let requestedUrl = null;
  let authHeader = null;
  const loader = createMinimaxCatalogLoader({
    env: {},
    fetchImpl: async (url, init) => {
      requestedUrl = url;
      authHeader = init.headers.authorization;
      return jsonResponse({
        object: "list",
        data: [
          { id: "DeepSeek-Flash" },
          { id: "MiniMax-M4" },
          { id: "brand-new-model" },
        ],
      });
    },
  });

  const catalog = await loader({ credential: { apiKey: "sk-cp-test" }, force: true });
  assert.equal(requestedUrl, "https://api.minimaxi.com/v1/models");
  assert.equal(authHeader, "Bearer sk-cp-test");
  assert.equal(catalog.source, "minimax_live_catalog");
  const byId = new Map(catalog.models.map((model) => [model.id, model]));
  assert.equal(byId.get("DeepSeek-Flash").name, "DeepSeek-Flash-1214");
  assert.equal(byId.get("DeepSeek-Flash").contextWindow, 1_000_000);
  assert.equal(byId.get("DeepSeek-Flash").maxTokens, 128_000);
  assert.deepEqual(byId.get("DeepSeek-Flash").inputModalities, ["text", "image"]);
  assert.equal(byId.get("DeepSeek-Flash").reasoning.defaultEffort, "medium");
  // A future model still appears; sparse API metadata falls back safely.
  assert.equal(byId.get("brand-new-model").contextWindow, 128_000);
  assert.equal(byId.get("brand-new-model").reasoning, undefined);
});

test("explicit live capacities override the built-in metadata", () => {
  const parsed = parseMinimaxCatalog({
    data: [{ id: "DeepSeek-Flash", context_length: 500_000, max_output_tokens: 64_000 }],
  });
  assert.equal(parsed.models[0].contextWindow, 500_000);
  assert.equal(parsed.models[0].maxTokens, 64_000);
  assert.equal(parsed.models[0].name, "DeepSeek-Flash-1214");
});

test("the catalog falls back to advertised models without a key", async () => {
  const loader = createMinimaxCatalogLoader({
    env: {},
    fetchImpl: async () => {
      throw new Error("no key");
    },
  });
  const catalog = await loader({ credential: null });
  assert.deepEqual(catalog.models.map((model) => model.id), BUILTIN_MINIMAX_MODELS.map((model) => model.id));
  assert.equal(catalog.source, "minimax_builtin_catalog");
  assert.match(catalog.diagnostics?.[0] ?? "", /尚未配置 MiniMax API Key/u);
});

test("a failed live catalog read degrades to the fallback with a diagnostic", async () => {
  const loader = createMinimaxCatalogLoader({
    env: {},
    fetchImpl: async () => jsonResponse({ error: { message: "unauthorized" } }, { status: 401 }),
  });
  const catalog = await loader({ credential: { apiKey: "sk-cp-bad" }, force: true });
  assert.equal(catalog.source, "minimax_builtin_catalog");
  assert.match(catalog.diagnostics?.[0] ?? "", /实时模型目录读取失败/u);
  assert.deepEqual(catalog.models.map((model) => model.id), BUILTIN_MINIMAX_MODELS.map((model) => model.id));
});

test("quota windows map the 5-hour and weekly percentages", () => {
  const now = new Date("2026-12-15T04:00:00.000Z");
  const windows = minimaxQuotaWindows({
    model_remains: [
      {
        model_name: "general",
        current_interval_status: 1,
        current_interval_remaining_percent: 95,
        end_time: 1797300000000,
        current_weekly_status: 1,
        current_weekly_remaining_percent: 86,
        weekly_end_time: 1797782400000,
      },
      {
        model_name: "video",
        current_interval_status: 1,
        current_interval_remaining_percent: 100,
        current_weekly_status: 1,
        current_weekly_remaining_percent: 100,
      },
    ],
  }, { now });
  assert.deepEqual(windows.map((window) => [window.id, window.remaining, window.limit, window.unit]), [
    ["minimax:5h", 95, 100, "percent"],
    ["minimax:weekly", 86, 100, "percent"],
  ]);
  assert.equal(windows[0].source, "minimax_token_plan");
  assert.ok(windows[0].resetAt);
  assert.equal(windows.find((window) => window.id === "minimax:weekly").primary, true);
  assert.equal(windows.find((window) => window.id === "minimax:5h").primary, undefined);
});

test("no-limit windows are omitted and an exhausted window is zero", () => {
  const windows = minimaxQuotaWindows({
    model_remains: [{
      model_name: "general",
      current_interval_status: 3,
      current_interval_remaining_percent: 100,
      current_weekly_status: 2,
      current_weekly_remaining_percent: null,
    }],
  });
  assert.deepEqual(windows.map((window) => [window.id, window.remaining]), [["minimax:weekly", 0]]);
  assert.deepEqual(minimaxQuotaWindows({ model_remains: [] }), []);
});

test("discovery reads the CN key from env and DSH credentials without duplicating", () => {
  const home = mkdtempSync(join(tmpdir(), "dockyard-minimax-"));
  mkdirSync(join(home, ".dsh"));
  writeFileSync(join(home, ".dsh", ".credentials.yaml"), [
    "version: 1",
    "refs:",
    "  MINIMAX_CN_API_KEY: sk-cp-from-disk-1234567890",
    "  OTHER_KEY: other-secret",
    "",
  ].join("\n"));

  const fromDisk = discoverLocalMinimaxKeys({ homeDir: home, env: {} });
  assert.equal(fromDisk.length, 1);
  assert.equal(fromDisk[0].apiKey, "sk-cp-from-disk-1234567890");
  assert.equal(fromDisk[0].source, "dsh_credentials:MINIMAX_CN_API_KEY");

  const both = discoverLocalMinimaxKeys({
    homeDir: home,
    env: { MINIMAX_CN_API_KEY: "sk-cp-from-env-1234567890" },
  });
  assert.equal(both.length, 2);

  const duplicate = discoverLocalMinimaxKeys({
    homeDir: home,
    env: { MINIMAX_CN_API_KEY: "sk-cp-from-disk-1234567890" },
  });
  assert.equal(duplicate.length, 1);

  const summary = summarizeMinimaxCandidate({
    providerId: "minimax",
    candidateId: "minimax:abc",
    accountId: "minimax-abc",
    displayName: "MiniMax Key (sk-cp-…890)",
    email: null,
    apiKey: "sk-cp-from-disk-1234567890",
  });
  assert.equal(summary.providerId, "minimax");
  assert.ok(!JSON.stringify(summary).includes("sk-cp-from-disk"));
});

test("the block form of a DSH credential ref is accepted", () => {
  const entries = discoverMinimaxKeysFromDshCredentials([
    "refs:",
    "  MINIMAX_CN_API_KEY:",
    "    value: sk-cp-block-1234567890",
    "",
  ].join("\n"));
  assert.deepEqual(entries, [{ ref: "MINIMAX_CN_API_KEY", apiKey: "sk-cp-block-1234567890" }]);
});

test("importSource stores the subscription key and masks it in the label", async () => {
  const driver = createMinimaxDriver({ env: {}, fetchImpl: async () => { throw new Error("unused"); } });
  const secretStore = memorySecretStore();
  const [account] = await driver.importSource({ apiKey: "sk-cp-secret-1234567890" }, { secretStore });

  assert.equal(account.providerId, "minimax");
  assert.equal(account.auth.kind, "api_key");
  assert.ok(account.accountId.startsWith("minimax-"));
  assert.ok(!account.displayName.includes("sk-cp-secret-1234567890"));
  assert.match(account.displayName, /^MiniMax Key \(/u);
  const stored = await secretStore.read(account.auth.credentialRef);
  assert.equal(stored.apiKey, "sk-cp-secret-1234567890");

  const [second] = await driver.importSource({ apiKey: "sk-cp-secret-1234567890" }, { secretStore });
  assert.equal(account.accountId, second.accountId);
  await assert.rejects(() => driver.importSource({ apiKey: "   " }, { secretStore }), /MiniMax API Key/u);
});

test("getQuota uses the stored key against the token-plan endpoint", async () => {
  let requestedUrl = null;
  let authHeader = null;
  const driver = createMinimaxDriver({
    env: {},
    fetchImpl: async (url, init) => {
      requestedUrl = url;
      authHeader = init.headers.authorization;
      return jsonResponse({
        model_remains: [{
          model_name: "general",
          current_interval_status: 1,
          current_interval_remaining_percent: 95,
          end_time: 1797300000000,
          current_weekly_status: 1,
          current_weekly_remaining_percent: 86,
          weekly_end_time: 1797782400000,
        }],
        base_resp: { status_code: 0, status_msg: "success" },
      });
    },
  });
  const secretStore = memorySecretStore();
  const [account] = await driver.importSource({ apiKey: "sk-cp-quota-1234567890" }, { secretStore });

  const result = await driver.getQuota(account, { secretStore });
  assert.equal(requestedUrl, "https://api.minimaxi.com/v1/token_plan/remains");
  assert.equal(authHeader, "Bearer sk-cp-quota-1234567890");
  assert.equal(result.quota.windows.length, 2);
  // The weekly window gates the flagship M4/DeepSeek usage, so it is the
  // account-level remaining value; the 5-hour window still renders alongside.
  assert.equal(result.quota.remaining, 86);
  assert.equal(result.quota.limit, 100);
  assert.equal(result.resources.quotaSource, "minimax_token_plan");
});

test("getQuota marks an unauthorized key as an authentication failure", async () => {
  const driver = createMinimaxDriver({
    env: {},
    fetchImpl: async () => jsonResponse({ error: { message: "invalid api key" } }, { status: 401 }),
  });
  const secretStore = memorySecretStore();
  const [account] = await driver.importSource({ apiKey: "sk-cp-bad-1234567890" }, { secretStore });
  await assert.rejects(() => driver.getQuota(account, { secretStore }), (error) => {
    assert.equal(error.status, 401);
    assert.equal(error.authExpired, true);
    return true;
  });
});

test("the request carries reasoning effort and disables thinking for compaction", async () => {
  const request = {
    model: "MiniMax-M4",
    system: "be brief",
    messages: [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: [{ type: "tool-call", id: "call_1", name: "echo", arguments: { text: "hi" } }],
      },
      { role: "tool", toolCallId: "call_1", content: "ok" },
    ],
    tools: [{ name: "echo", description: "echo", parameters: { type: "object", properties: { text: { type: "string" } } } }],
    reasoningEffort: "xhigh",
    maxTokens: 2048,
  };
  const body = await buildMinimaxRequest(request);
  assert.equal(body.model, "MiniMax-M4");
  assert.equal(body.stream, true);
  assert.deepEqual(body.stream_options, { include_usage: true });
  assert.equal(body.reasoning_effort, "xhigh");
  assert.equal(body.max_tokens, 2048);
  assert.equal(body.messages[0].role, "system");
  assert.equal(body.messages[2].tool_calls[0].function.name, "echo");
  assert.equal(body.messages[3].role, "tool");
  assert.equal(body.tools[0].function.name, "echo");

  const compact = await buildMinimaxRequest({
    model: "MiniMax-M4",
    messages: [{ role: "user", content: "summarize" }],
    thinking: false,
    reasoningEffort: "minimal",
  });
  assert.deepEqual(compact.thinking, { type: "disabled" });
  assert.equal(compact.reasoning_effort, undefined);
});

test("the executor streams reasoning, text, tool calls and usage", async () => {
  let sentBody = null;
  const chunks = [
    { choices: [{ delta: { reasoning_content: "think" } }] },
    { choices: [{ delta: { content: "hi" } }] },
    {
      choices: [{
        delta: {
          tool_calls: [{ index: 0, id: "call_1", function: { name: "echo", arguments: '{"text":' } }],
        },
      }],
    },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"hi"}' } }] } }] },
    { choices: [{ finish_reason: "tool_calls", delta: {} }] },
    { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
  ];
  const executor = createMinimaxNativeExecutor({
    env: {},
    fetchImpl: async (_url, init) => {
      sentBody = JSON.parse(init.body);
      return new Response(sseBody([
        ...chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`),
        "data: [DONE]\n\n",
      ]), { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  });

  const events = await collect(await executor({
    request: {
      model: "DeepSeek-Flash",
      messages: [{ role: "user", content: "hi" }],
      reasoningEffort: "high",
    },
    credential: { apiKey: "sk-cp-test" },
  }));

  assert.equal(sentBody.reasoning_effort, "high");
  assert.deepEqual(sentBody.stream_options, { include_usage: true });
  assert.ok(events.some((event) => event.type === "reasoning-delta" && event.text === "think"));
  assert.ok(events.some((event) => event.type === "text-delta" && event.text === "hi"));
  const toolEnd = events.find((event) => event.type === "block-end" && event.block?.type === "tool-call");
  assert.equal(toolEnd.block.id, "call_1");
  assert.equal(toolEnd.block.name, "echo");
  assert.equal(toolEnd.block.arguments, '{"text":"hi"}');
  const usage = events.find((event) => event.type === "usage");
  assert.deepEqual(usage.usage, { inputTokens: 10, outputTokens: 5, totalTokens: 15 });
  assert.deepEqual(events.at(-1), { type: "finish", reason: { kind: "tool-calls" } });
});

test("DSH image attachments are resolved into data URLs", async () => {
  let sentBody = null;
  const executor = createMinimaxNativeExecutor({
    env: {},
    fetchImpl: async (_url, init) => {
      sentBody = JSON.parse(init.body);
      return new Response(sseBody([
        `data: ${JSON.stringify({ choices: [{ delta: { content: "red" } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ finish_reason: "stop", delta: {} }] })}\n\n`,
        "data: [DONE]\n\n",
      ]), { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  });
  const bytes = Uint8Array.from([137, 80, 78, 71]);
  let seenRef = null;
  const attachments = {
    async readImage(ref) {
      seenRef = ref;
      return { ref, data: bytes };
    },
  };
  await collect(await executor({
    request: {
      model: "MiniMax-M4",
      messages: [{ role: "user", content: [
        { type: "text", text: "what colour?" },
        {
          type: "image",
          attachment: { attachmentId: "att_1", mediaType: "image/png", bytes: 4, width: 1, height: 1 },
        },
      ] }],
    },
    credential: { apiKey: "sk-cp-test" },
    attachments,
  }));

  assert.equal(seenRef.attachmentId, "att_1");
  const userContent = sentBody.messages.find((message) => message.role === "user").content;
  const imagePart = userContent.find((part) => part.type === "image_url");
  assert.ok(imagePart);
  assert.equal(imagePart.image_url.url, `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`);
});

test("the executor requires a key and reports an unauthorized request", async () => {
  const noKey = createMinimaxNativeExecutor({ env: {}, fetchImpl: async () => { throw new Error("unused"); } });
  await assert.rejects(
    () => collect(noKey({ request: { model: "MiniMax-M4", messages: [] } })),
    (error) => error.code === "AUTH_REQUIRED",
  );

  const unauthorized = createMinimaxNativeExecutor({
    env: {},
    fetchImpl: async () => jsonResponse({ error: { message: "invalid api key" } }, { status: 401 }),
  });
  await assert.rejects(
    () => collect(unauthorized({
      request: { model: "MiniMax-M4", messages: [{ role: "user", content: "hi" }] },
      credential: { apiKey: "sk-cp-bad" },
    })),
    (error) => error.status === 401 && error.authExpired === true,
  );
});

test("the runtime registers minimax in its default provider list", async () => {
  const { createDefaultProviderEntries } = await import("../packages/runtime/src/dockyard-runtime.mjs");
  const entries = createDefaultProviderEntries({});
  assert.ok(entries.some((entry) => entry.module.manifest.id === "minimax"));
});

function writeMinimaxCodeAuth(dir, { expiresAtMs = Date.now() + 3600_000, generation = 5 } = {}) {
  const home = join(dir, ".minimax", "auth", "prod", "cn", "mcode-public");
  mkdirSync(home, { recursive: true });
  const recordKey = "com.minimax.mcode.oauth.prod.cn\u0000test-account";
  writeFileSync(join(home, "auth.json"), JSON.stringify({
    schemaVersion: 1,
    records: {
      [recordKey]: {
        schemaVersion: 1,
        accessToken: "mmoat_test_token",
        refreshToken: "mmort_test_refresh",
        tokenType: "Bearer",
        clientId: "mcode-public",
        scopes: ["agent.default"],
        audience: "agent-backend",
        expiresAtMs,
        generation,
        loginEpoch: "epoch-1",
      },
    },
  }));
  writeFileSync(join(home, "auth-state.json"), JSON.stringify({
    schemaVersion: 2,
    status: "authenticated",
    buildEnv: "prod",
    region: "cn",
    generation,
    expiresAtMs,
  }));
  return { home, recordKey };
}

test("loadMinimaxCodeSessions reads the desktop app's namespaced OAuth login", () => {
  const dir = mkdtempSync(join(tmpdir(), "minimax-code-auth-"));
  try {
    const { recordKey } = writeMinimaxCodeAuth(dir);
    const sessions = loadMinimaxCodeSessions({ homeDir: dir, env: {} });
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].region, "cn");
    assert.equal(sessions[0].accessToken, "mmoat_test_token");
    assert.equal(sessions[0].refreshToken, "mmort_test_refresh");
    assert.equal(sessions[0].recordKey, recordKey);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("minimaxCodeSigninHeaders signs the check-in call like the desktop page", () => {
  const headers = minimaxCodeSigninHeaders({ accessToken: "mmoat_x" }, { nowSeconds: 1700000000, body: "{}" });
  assert.equal(headers.Authorization, "Bearer mmoat_x");
  assert.equal(headers["x-timestamp"], "1700000000");
  assert.match(headers["x-signature"], /^[0-9a-f]{32}$/u);
});

test("minimaxCodeSigninHeaders computes the desktop yy hash", () => {
  const pathQuery = "/minimax-cloud/api/v1/signin/status?device_platform=web&biz_id=3&app_id=3001&version_code=22201&unix=1797956435000&timezone_offset=28800&is_desktop=1&desktop_version=3.1.29&sys_language=zh&lang=zh&uuid=c33e1f2c-cd72-4371-b971-07aa9edbec6b&device_id=97871964&os_name=macOS&browser_name=Chrome&device_memory=16&cpu_core_num=8&browser_language=zh-CN&browser_platform=MacIntel&user_id=494051146054832137&op_ticket=undefined&screen_width=1512&screen_height=982&token=null&client=desktop";
  const headers = minimaxCodeSigninHeaders({ accessToken: "mmoat_x" }, {
    nowSeconds: 1797956435,
    body: "",
    method: "GET",
    pathQuery,
    timeMs: 1797956435000,
  });
  assert.equal(headers.yy, "6c006132f724218f9730c2e0009b726e");
});

test("minimaxCodeSigninQuery carries the desktop client's check-in parameters", () => {
  const query = minimaxCodeSigninQuery({
    session: { recordKey: "minimax-record" },
    nowMs: 1700000000000,
  });
  assert.match(query, /device_platform=web/u);
  assert.match(query, /unix=1700000000000/u);
  assert.match(query, /op_ticket=undefined/u);
  assert.match(query, /token=null/u);
  assert.match(query, /client=desktop/u);
});

test("claimMinimaxCodeDailyCheckin uses the MiniMax Code desktop page's sign-in host", async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(String(url));
    return jsonResponse({
      data: { days: [{ day_no: 1, points: 400, status: 3, is_today: true }] },
      base_resp: { status_code: 0 },
    });
  };
  const result = await claimMinimaxCodeDailyCheckin({
    session: { accessToken: "mmoat_x", expiresAtMs: Date.now() + 3600_000 },
    fetchImpl,
    now: new Date(),
  });
  assert.equal(result.checkedIn, true);
  assert.equal(urls.length, 1);
  assert.ok(urls[0].startsWith("https://code.minimax.cn/minimax-cloud/api/v1/signin/"));
});

test("claimMinimaxCodeDailyCheckin claims only when today is claimable", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), method: init.method, headers: init.headers });
    if (String(url).includes("/signin/status")) {
      return jsonResponse({ data: { days: [{ day_no: 4, points: 1000, status: 2, is_today: true }] }, base_resp: { status_code: 0 } });
    }
    return jsonResponse({
      data: {
        claim_result: 1,
        day_no: 4,
        points: 1000,
        panel: { days: [{ day_no: 4, points: 1000, status: 3, is_today: true }] },
      },
      base_resp: { status_code: 0 },
    });
  };
  const result = await claimMinimaxCodeDailyCheckin({
    session: { accessToken: "mmoat_x", expiresAtMs: Date.now() + 3600_000 },
    fetchImpl,
    now: new Date(1700000000000),
  });
  assert.equal(result.claimed, true);
  assert.equal(result.checkedIn, true);
  assert.equal(result.streakDays, 4);
  assert.equal(calls.filter((call) => call.method === "POST").length, 1);
  const statusCall = calls.find((call) => call.method === "GET");
  assert.match(statusCall.url, /device_platform=web/u);
  assert.match(statusCall.url, /op_ticket=undefined/u);
  assert.match(statusCall.url, /token=null/u);
  assert.match(statusCall.headers.yy, /^[0-9a-f]{32}$/u);
  const statusUrl = new URL(statusCall.url);
  const expectedYy = createHash("md5")
    .update(`${encodeURIComponent(statusUrl.pathname + statusUrl.search)}_{}${createHash("md5").update("1700000000000").digest("hex")}ooui`)
    .digest("hex");
  assert.equal(statusCall.headers.yy, expectedYy);

  const alreadyCalls = [];
  const already = await claimMinimaxCodeDailyCheckin({
    session: { accessToken: "mmoat_x", expiresAtMs: Date.now() + 3600_000 },
    fetchImpl: async (url) => {
      alreadyCalls.push(String(url));
      return jsonResponse({ data: { days: [{ day_no: 4, points: 1000, status: 3, is_today: true }] }, base_resp: { status_code: 0 } });
    },
  });
  assert.equal(already.checkedIn, true);
  assert.equal(already.claimed, false);
  assert.equal(alreadyCalls.filter((url) => url.includes("/claim")).length, 0);
});

test("claimMinimaxCodeDailyCheckin rejects a claim that did not stick", async () => {
  const fetchImpl = async (url) => {
    if (String(url).includes("/signin/status")) {
      return jsonResponse({ data: { days: [{ day_no: 4, points: 1000, status: 2, is_today: true }] }, base_resp: { status_code: 0 } });
    }
    return jsonResponse({
      data: {
        claim_result: 1,
        day_no: 4,
        points: 1000,
        panel: { days: [{ day_no: 4, points: 1000, status: 2, is_today: true }] },
      },
      base_resp: { status_code: 0 },
    });
  };
  const result = await claimMinimaxCodeDailyCheckin({
    session: { accessToken: "mmoat_x", expiresAtMs: Date.now() + 3600_000 },
    fetchImpl,
    now: new Date(),
  });
  assert.equal(result.checkedIn, false);
  assert.equal(result.claimed, false);
  assert.match(result.error, /未生效/u);
});

test("refreshMinimaxCodeSession refreshes an expiring MiniMax Code access token", async () => {
  const fetchImpl = async (url, init) => {
    assert.match(String(url), /account\.minimax\.cn\/oauth2\/token/u);
    assert.match(String(init.body), /grant_type=refresh_token/u);
    return jsonResponse({ access_token: "mmoat_new", refresh_token: "mmort_new", token_type: "Bearer", expires_in: 3600, scope: "agent.default" });
  };
  const refreshed = await refreshMinimaxCodeSession({
    session: { accessToken: "mmoat_old", refreshToken: "mmort_old", clientId: "mcode-public", generation: 5, region: "cn", expiresAtMs: 1 },
    fetchImpl,
    now: new Date(1700000000000),
  });
  assert.equal(refreshed.accessToken, "mmoat_new");
  assert.equal(refreshed.refreshToken, "mmort_new");
  assert.equal(refreshed.expiresAtMs, 1700000000000 + 3600_000);
  assert.equal(refreshed.generation, 6);
});

test("refreshAccount runs MiniMax Code check-in and stores the result in resources", async () => {
  const dir = mkdtempSync(join(tmpdir(), "minimax-checkin-"));
  writeMinimaxCodeAuth(dir);
  const fetchImpl = async (url) => {
    if (String(url).includes("/signin/status")) {
      return jsonResponse({ data: { days: [{ day_no: 2, points: 400, status: 3, is_today: true }] }, base_resp: { status_code: 0 } });
    }
    throw new Error(`unexpected ${url}`);
  };
  const driver = createMinimaxDriver({
    env: {},
    homeDir: dir,
    fetchImpl,
  });
  const secretStore = memorySecretStore();
  const [account] = await driver.importSource({ apiKey: "sk-cp-checkin-1234567890" }, { secretStore });
  const result = await driver.refreshAccount(account, { secretStore });
  assert.equal(result.resources.checkin.checkedIn, true);
  assert.equal(result.resources.checkin.streakDays, 2);
  assert.equal(result.resources.checkin.dailyCredit, 400);
  assert.ok(result.resources.checkin.updatedAt);
  rmSync(dir, { recursive: true, force: true });
});

test("refreshAccount skips the MiniMax Code check-in API when today is already checked in", async () => {
  const dir = mkdtempSync(join(tmpdir(), "minimax-skip-checkin-"));
  try {
    writeMinimaxCodeAuth(dir);
    const calls = [];
    const driver = createMinimaxDriver({
      env: {},
      homeDir: dir,
      fetchImpl: async (url) => {
        calls.push(String(url));
        throw new Error(`unexpected ${url}`);
      },
    });
    const secretStore = memorySecretStore();
    const [account] = await driver.importSource({ apiKey: "sk-cp-skip-1234567890" }, { secretStore });
    const now = new Date();
    const today = new Date(now.getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const already = {
      ...account,
      resources: {
        checkin: {
          active: true,
          checkedIn: true,
          claimed: false,
          streakDays: 3,
          dailyCredit: 400,
          todayCredit: 400,
          dayKey: today,
          updatedAt: now.toISOString(),
        },
      },
    };
    const result = await driver.refreshAccount(already, { secretStore });
    assert.equal(calls.length, 0);
    assert.equal(result.resources.checkin.checkedIn, true);
    assert.equal(result.resources.checkin.streakDays, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
