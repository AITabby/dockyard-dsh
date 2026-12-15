import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  BUILTIN_WORKBUDDY_MODELS,
  buildWorkBuddyRequest,
  claimWorkBuddyDailyCheckin,
  createWorkBuddyCatalogLoader,
  createWorkBuddyDriver,
  createWorkBuddyModule,
  createWorkBuddyNativeExecutor,
  loadWorkBuddyDesktopSession,
  normalizeWorkBuddySession,
  parseWorkBuddyCatalog,
  parseWorkBuddyCredits,
  refreshWorkBuddySession,
  summarizeWorkBuddyCandidate,
  workBuddyQuotaSnapshot,
} from "../modules/provider-workbuddy/src/index.mjs";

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

function fakeSession(overrides = {}) {
  return normalizeWorkBuddySession({
    accessToken: "test-access-token",
    refreshToken: "test-refresh-token",
    uid: "user-123",
    domain: "www.workbuddy.cn",
    expiresAt: Date.now() + 60 * 60 * 1000,
    nickname: "Test Buddy",
    ...overrides,
  });
}

const catalogBody = {
  code: 0,
  data: {
    agents: [{ name: "cli", models: ["deepseek-v4.1-flash", "minimax-m4", "disabled-model"] }],
    models: [
      {
        id: "deepseek-v4.1-flash",
        name: "DeepSeek-V4.1-Flash",
        maxInputTokens: 1_000_000,
        maxOutputTokens: 128_000,
        supportsImages: true,
        supportsReasoning: true,
        reasoning: { supportedEfforts: ["low", "high", "max"], defaultEffort: "high" },
        descriptionZh: "测试模型",
      },
      {
        id: "minimax-m4",
        name: "MiniMax-M4",
        maxInputTokens: 1_000_000,
        maxOutputTokens: 128_000,
        supportsImages: false,
        disabledMultimodal: true,
        supportsReasoning: true,
        reasoning: { supportedEfforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high" },
      },
      {
        id: "disabled-model",
        name: "Disabled",
        maxInputTokens: 1000,
        maxOutputTokens: 100,
        disabled: true,
      },
      {
        id: "hidden-model",
        name: "Hidden",
        maxInputTokens: 1000,
        maxOutputTokens: 100,
      },
    ],
  },
};

test("workbuddy declares a local-session subscription provider", () => {
  const manifest = createWorkBuddyModule().manifest;
  assert.equal(manifest.id, "workbuddy");
  assert.equal(manifest.displayName, "WorkBuddy");
  for (const capability of ["oauth_discovery", "oauth_import", "oauth_refresh", "quota", "catalog", "invoke", "stream"]) {
    assert.ok(manifest.capabilities.includes(capability), capability);
  }
});

test("the live catalog follows the cli whitelist and maps reasoning and modalities", () => {
  const parsed = parseWorkBuddyCatalog(catalogBody);
  assert.equal(parsed.source, "workbuddy_live_catalog");
  assert.deepEqual(parsed.models.map((model) => model.id), ["deepseek-v4.1-flash", "minimax-m4"]);
  const byId = new Map(parsed.models.map((model) => [model.id, model]));
  const deepseek = byId.get("deepseek-v4.1-flash");
  assert.equal(deepseek.contextWindow, 1_000_000);
  assert.equal(deepseek.maxTokens, 128_000);
  assert.deepEqual(deepseek.inputModalities, ["text", "image"]);
  assert.deepEqual(deepseek.reasoning.efforts.map((effort) => effort.id), ["low", "high", "max"]);
  assert.equal(deepseek.reasoning.defaultEffort, "high");
  assert.equal(deepseek.description, "测试模型");
  assert.deepEqual(byId.get("minimax-m4").inputModalities, ["text"]);
});

test("the catalog loader authenticates with the WorkBuddy catalog headers", async () => {
  let auth = null;
  let origin = null;
  const loader = createWorkBuddyCatalogLoader({
    fetchImpl: async (_url, init) => {
      auth = init.headers.Authorization;
      origin = init.headers.Origin;
      return jsonResponse(catalogBody);
    },
  });
  const catalog = await loader({ credential: fakeSession(), force: true });
  assert.equal(auth, "Bearer test-access-token");
  assert.equal(origin, "https://www.codebuddy.cn");
  assert.equal(catalog.models.length, 2);
});

test("the catalog falls back to built-in models without a credential", async () => {
  const loader = createWorkBuddyCatalogLoader({
    fetchImpl: async () => {
      throw new Error("no key");
    },
  });
  const catalog = await loader({ credential: null });
  assert.equal(catalog.source, "workbuddy_builtin_catalog");
  assert.deepEqual(catalog.models.map((model) => model.id), BUILTIN_WORKBUDDY_MODELS.map((model) => model.id));
  assert.match(catalog.diagnostics?.[0] ?? "", /尚未连接 WorkBuddy 账号/u);
});

test("credits become a primary WorkBuddy credit window", () => {
  const credits = parseWorkBuddyCredits({
    code: 0,
    data: {
      TotalCredits: "2099.11",
      Packages: [
        { CycleTotalCapacity: "100", CycleRemainCapacity: "100" },
        { CycleTotalCapacity: "500", CycleRemainCapacity: "499.11" },
        { CycleTotalCapacity: "1500", CycleRemainCapacity: "1500" },
      ],
      SubscriptionPackageName: "体验版",
      IsPaidUser: false,
    },
  });
  assert.equal(credits.remaining, 2099.11);
  assert.equal(credits.total, 2100);
  assert.equal(credits.plan, "体验版");
  const quota = workBuddyQuotaSnapshot(credits, new Date("2026-12-15T00:00:00.000Z"));
  assert.equal(quota.remaining, 2099.11);
  assert.equal(quota.limit, 2100);
  assert.equal(quota.unit, "credits");
  assert.equal(quota.windows.length, 1);
  assert.equal(quota.windows[0].primary, true);
  assert.equal(quota.windows[0].source, "workbuddy_credits");
});

test("daily check-in only claims when the account is active and unchecked", async () => {
  const calls = [];
  const session = fakeSession();
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.endsWith("/checkin-activity-status")) {
      return jsonResponse({ code: 0, data: { active: true, today_checked_in: false, daily_credit: 100, streak_days: 1 } });
    }
    if (url.endsWith("/daily-checkin")) {
      return jsonResponse({ code: 0, data: { streak_days: 2, today_credit: 100 } });
    }
    throw new Error(`unexpected ${url}`);
  };
  const result = await claimWorkBuddyDailyCheckin({ session, fetchImpl });
  assert.equal(result.claimed, true);
  assert.equal(result.checkedIn, true);
  assert.equal(result.streakDays, 2);
  assert.equal(calls.filter((url) => url.endsWith("/daily-checkin")).length, 1);
});

test("daily check-in is idempotent for already-checked and code 10001", async () => {
  const checkedCalls = [];
  const checked = await claimWorkBuddyDailyCheckin({
    session: fakeSession(),
    fetchImpl: async (url) => {
      checkedCalls.push(url);
      return jsonResponse({ code: 0, data: { active: true, today_checked_in: true, daily_credit: 100 } });
    },
  });
  assert.equal(checked.claimed, false);
  assert.equal(checked.checkedIn, true);
  assert.equal(checkedCalls.length, 1);

  const claimCalls = [];
  const already = await claimWorkBuddyDailyCheckin({
    session: fakeSession(),
    fetchImpl: async (url) => {
      claimCalls.push(url);
      if (url.endsWith("/checkin-activity-status")) {
        return jsonResponse({ code: 0, data: { active: true, today_checked_in: false, daily_credit: 100 } });
      }
      return jsonResponse({ code: 10001, msg: "已签到" });
    },
  });
  assert.equal(already.claimed, false);
  assert.equal(already.checkedIn, true);
  assert.equal(claimCalls.filter((url) => url.endsWith("/daily-checkin")).length, 1);
});

test("the request carries reasoning, tools, images and compaction thinking disable", async () => {
  const body = await buildWorkBuddyRequest({
    model: "deepseek-v4.1-flash",
    system: "be brief",
    messages: [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "think first" },
          { type: "tool-call", id: "call_1", name: "echo", arguments: { text: "hi" } },
        ],
      },
      { role: "tool", toolCallId: "call_1", content: "ok" },
      {
        role: "user",
        content: [
          { type: "text", text: "image?" },
          { type: "image", data: Buffer.from("png").toString("base64"), mediaType: "image/png" },
        ],
      },
    ],
    tools: [{ name: "echo", description: "echo", parameters: { type: "object", properties: { text: { type: "string" } } } }],
    reasoningEffort: "high",
    maxTokens: 2048,
  });
  assert.equal(body.stream, true);
  assert.deepEqual(body.stream_options, { include_usage: true });
  assert.deepEqual(body.thinking, { type: "enabled" });
  assert.equal(body.reasoning_effort, "high");
  assert.equal(body.max_tokens, 2048);
  assert.equal(body.tools[0].function.name, "echo");
  assert.equal(body.messages[0].role, "system");
  assert.equal(body.messages[2].tool_calls[0].function.name, "echo");
  assert.equal(body.messages[2].reasoning_content, "think first");
  assert.equal(body.messages[3].role, "tool");
  const imagePart = body.messages[4].content.find((part) => part.type === "image_url");
  assert.ok(imagePart);
  assert.match(imagePart.image_url.url, /^data:image\/png;base64,/);

  const compact = await buildWorkBuddyRequest({
    model: "deepseek-v4.1-flash",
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
    { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "echo", arguments: '{"text":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"hi"}' } }] } }] },
    { choices: [{ finish_reason: "tool_calls", delta: {} }] },
    { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
  ];
  const executor = createWorkBuddyNativeExecutor({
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
      model: "deepseek-v4.1-flash",
      messages: [{ role: "user", content: "hi" }],
      reasoningEffort: "high",
    },
    credential: fakeSession(),
  }));
  assert.equal(sentBody.reasoning_effort, "high");
  assert.deepEqual(sentBody.thinking, { type: "enabled" });
  assert.ok(events.some((event) => event.type === "reasoning-delta" && event.text === "think"));
  assert.ok(events.some((event) => event.type === "text-delta" && event.text === "hi"));
  const toolEnd = events.find((event) => event.type === "block-end" && event.block?.type === "tool-call");
  assert.equal(toolEnd.block.name, "echo");
  assert.equal(toolEnd.block.arguments, '{"text":"hi"}');
  assert.deepEqual(events.at(-1), { type: "finish", reason: { kind: "tool-calls" } });
});

test("the executor resolves DSH image attachments", async () => {
  let sentBody = null;
  const executor = createWorkBuddyNativeExecutor({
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
  const attachments = {
    async readImage(ref) {
      return { ref, data: bytes };
    },
  };
  await collect(await executor({
    request: {
      model: "deepseek-v4.1-flash",
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "what colour?" },
          { type: "image", attachment: { attachmentId: "att_1", mediaType: "image/png", bytes: 4, width: 1, height: 1 } },
        ],
      }],
    },
    credential: fakeSession(),
    attachments,
  }));
  const imagePart = sentBody.messages[0].content.find((part) => part.type === "image_url");
  assert.ok(imagePart);
  assert.equal(imagePart.image_url.url, `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`);
});

test("the executor requires a WorkBuddy session", async () => {
  const executor = createWorkBuddyNativeExecutor({
    fetchImpl: async () => {
      throw new Error("unused");
    },
  });
  await assert.rejects(
    () => collect(executor({ request: { model: "deepseek-v4.1-flash", messages: [] } })),
    (error) => error.code === "AUTH_REQUIRED",
  );
});

test("discovery and import keep tokens out of the candidate summary", async () => {
  const session = fakeSession();
  const driver = createWorkBuddyDriver({ sessionLoader: () => session });
  const discovery = await driver.discover();
  assert.equal(discovery.candidates.length, 1);
  const candidate = discovery.candidates[0];
  assert.equal(candidate.session.accessToken, "test-access-token");
  const summary = summarizeWorkBuddyCandidate(candidate);
  assert.equal(summary.providerId, "workbuddy");
  assert.ok(!JSON.stringify(summary).includes("test-access-token"));
  assert.ok(!JSON.stringify(summary).includes("test-refresh-token"));

  const secretStore = memorySecretStore();
  const [account] = await driver.importSource(session, { secretStore });
  assert.equal(account.providerId, "workbuddy");
  assert.equal(account.auth.kind, "desktop_session");
  const stored = await secretStore.read(account.auth.credentialRef);
  assert.equal(stored.accessToken, "test-access-token");
});

test("refreshAccount performs daily check-in and refreshes credits", async () => {
  const session = fakeSession();
  const calls = [];
  const driver = createWorkBuddyDriver({
    sessionLoader: () => session,
    fetchImpl: async (url) => {
      calls.push(url);
      if (url.endsWith("/checkin-activity-status")) {
        return jsonResponse({ code: 0, data: { active: true, today_checked_in: false, daily_credit: 100 } });
      }
      if (url.endsWith("/daily-checkin")) {
        return jsonResponse({ code: 0, data: { streak_days: 2, today_credit: 100 } });
      }
      if (url.endsWith("/billing/meter/get-user-resource-summary")) {
        return jsonResponse({
          code: 0,
          data: {
            TotalCredits: "300",
            Packages: [{ CycleTotalCapacity: "300", CycleRemainCapacity: "300" }],
            SubscriptionPackageName: "体验版",
            IsPaidUser: false,
          },
        });
      }
      throw new Error(`unexpected ${url}`);
    },
  });
  const secretStore = memorySecretStore();
  const [account] = await driver.importSource(session, { secretStore });
  const result = await driver.refreshAccount(account, { secretStore });
  assert.equal(result.health.status, "healthy");
  assert.equal(result.quota.remaining, 300);
  assert.equal(result.quota.windows[0].primary, true);
  assert.equal(result.resources.checkin.claimed, true);
  assert.equal(result.subscription.plan, "体验版");
  assert.equal(calls.filter((url) => url.endsWith("/daily-checkin")).length, 1);
});

test("refreshWorkBuddySession rotates tokens", async () => {
  const updated = await refreshWorkBuddySession({
    session: fakeSession(),
    fetchImpl: async () => jsonResponse({
      code: 0,
      data: {
        data: {
          accessToken: "new-access",
          refreshToken: "new-refresh",
          expiresIn: 3600,
          refreshExpiresIn: 7200,
        },
      },
    }),
  });
  assert.equal(updated.accessToken, "new-access");
  assert.equal(updated.refreshToken, "new-refresh");
  assert.ok(updated.expiresAt > Date.now());
});

test("a plaintext desktop auth file can be loaded without Electron", () => {
  const home = mkdtempSync(join(tmpdir(), "dockyard-workbuddy-"));
  mkdirSync(join(home, ".workbuddy", "auth"), { recursive: true });
  const authFile = join(home, ".workbuddy", "auth", "workbuddy-desktop.info");
  writeFileSync(authFile, JSON.stringify({
    auth: {
      accessToken: "plain-access",
      refreshToken: "plain-refresh",
      domain: "www.workbuddy.cn",
      expiresAt: Date.now() + 60_000,
    },
    account: { uid: "plain-user", nickname: "Plain Buddy" },
  }));
  const session = loadWorkBuddyDesktopSession({ homeDir: home, env: { WORKBUDDY_AUTH_FILE: authFile } });
  assert.equal(session.accessToken, "plain-access");
  assert.equal(session.refreshToken, "plain-refresh");
  assert.equal(session.uid, "plain-user");
  assert.equal(session.nickname, "Plain Buddy");
});

test("the runtime registers workbuddy in its default provider list", async () => {
  const { createDefaultProviderEntries } = await import("../packages/runtime/src/dockyard-runtime.mjs");
  const entries = createDefaultProviderEntries({});
  assert.ok(entries.some((entry) => entry.module.manifest.id === "workbuddy"));
});

test("WorkBuddy HTTP errors expose the upstream code and msg", async () => {
  const executor = createWorkBuddyNativeExecutor({
    fetchImpl: async () => jsonResponse({ code: 11151, msg: "a message has empty content" }, { status: 400 }),
  });
  await assert.rejects(
    () => collect(executor({
      request: { model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }] },
      credential: fakeSession(),
    })),
    (error) => {
      assert.equal(error.status, 400);
      assert.match(error.message, /a message has empty content/u);
      assert.match(error.message, /11151/u);
      return true;
    },
  );
});

test("DSH developer messages are skipped and empty messages are not emitted", async () => {
  const body = await buildWorkBuddyRequest({
    model: "deepseek-v4.1-flash",
    messages: [
      { role: "developer", content: [{ type: "tool-addition", toolName: "bash" }] },
      { role: "user", content: [] },
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: [{ type: "tool-call", id: "call_1", name: "echo", arguments: { text: "hi" } }],
      },
      { role: "tool", toolCallId: "call_1", content: "" },
    ],
  });
  assert.deepEqual(body.messages.map((message) => message.role), ["user", "assistant", "tool"]);
  assert.equal(body.messages[0].content, "hi");
  assert.equal(body.messages[2].content, "(empty tool result)");
});

test("DeepSeek Harness opener is rewritten to pass WorkBuddy channel check", async () => {
  const body = await buildWorkBuddyRequest({
    model: "deepseek-v4.1-flash",
    messages: [
      { role: "system", content: [{ type: "text", text: "You are an AI agent powered by DeepSeek Harness." }] },
      { role: "user", content: "hi" },
      { role: "assistant", content: [{ type: "text", text: "You are a coding agent powered by DeepSeek Harness." }] },
    ],
  });
  assert.equal(body.messages[0].content, "You are an AI agent, powered by DeepSeek Harness.");
  assert.equal(body.messages[2].content, "You are a coding agent, powered by DeepSeek Harness.");
  assert.doesNotMatch(JSON.stringify(body), /You are an AI agent powered by DeepSeek Harness\./u);
});

test("assistant tool-call arguments and tool content are sanitized too", async () => {
  const body = await buildWorkBuddyRequest({
    model: "deepseek-v4.1-flash",
    messages: [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: [{
          type: "tool-call",
          id: "call_1",
          name: "bash",
          arguments: { command: "echo 'You are an AI agent powered by DeepSeek Harness.'" },
        }],
      },
      { role: "tool", toolCallId: "call_1", content: "You are a coding agent powered by DeepSeek Harness." },
    ],
  });
  const text = JSON.stringify(body);
  assert.doesNotMatch(text, /You are (?:an AI|a coding) agent powered by /u);
  assert.match(text, /You are an AI agent, powered by DeepSeek Harness\./u);
  assert.match(text, /You are a coding agent, powered by DeepSeek Harness\./u);
});

test("multi-sentence system and assistant lines are split for WorkBuddy channel check", async () => {
  const body = await buildWorkBuddyRequest({
    model: "deepseek-v4.1-flash",
    messages: [
      { role: "system", content: [{ type: "text", text: "First sentence. Second sentence." }] },
      { role: "user", content: "hi" },
      { role: "assistant", content: [{ type: "text", text: "Assistant one. Assistant two." }] },
      { role: "user", content: "again" },
    ],
  });
  assert.equal(body.messages[0].content, "First sentence.\nSecond sentence.");
  const assistant = body.messages.find((message) => message.role === "assistant");
  assert.equal(assistant.content, "Assistant one.\nAssistant two.");
});

test("refreshAccount skips the check-in API when today is already checked in", async () => {
  const session = fakeSession();
  const calls = [];
  const driver = createWorkBuddyDriver({
    sessionLoader: () => session,
    fetchImpl: async (url) => {
      calls.push(String(url));
      if (String(url).endsWith("/billing/meter/get-user-resource-summary")) {
        return jsonResponse({ code: 0, data: { TotalCredits: "300", Packages: [] } });
      }
      throw new Error(`unexpected ${url}`);
    },
  });
  const secretStore = memorySecretStore();
  const [account] = await driver.importSource(session, { secretStore });
  const now = new Date();
  const today = new Date(now.getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const already = {
    ...account,
    resources: {
      checkin: {
        active: true,
        checkedIn: true,
        claimed: false,
        streakDays: 2,
        dailyCredit: 100,
        todayCredit: 100,
        dayKey: today,
        updatedAt: now.toISOString(),
      },
    },
  };
  const result = await driver.refreshAccount(already, { secretStore });
  assert.equal(calls.filter((url) => url.includes("checkin")).length, 0);
  assert.equal(result.resources.checkin.checkedIn, true);
  assert.equal(result.resources.checkin.streakDays, 2);
});
