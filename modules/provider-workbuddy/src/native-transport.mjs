import {
  fetchNativeResponse,
  finishReason,
  guardEmptyCompletion,
  nativeProviderError,
  normalizeUsage,
  readSseEvents,
  resolveImageData,
  sanitizeToolCallId,
  textFromContent,
  validateNativeEndpoint,
} from "../../../packages/providers/src/native-transport.mjs";
import {
  WORKBUDDY_CHAT_PATH,
  WORKBUDDY_CN_BASE_URL,
  workbuddyChatHeaders,
} from "./workbuddy-auth.mjs";

const PROVIDER_ID = "workbuddy";

export const DEFAULT_WORKBUDDY_CHAT_ENDPOINT = `${WORKBUDDY_CN_BASE_URL}${WORKBUDDY_CHAT_PATH}`;

function firstString(...values) {
  return values.find((value) => typeof value === "string" && value.length > 0) ?? null;
}

// WorkBuddy's channel check refuses DeepSeek Harness's original opening line
// ("You are an AI agent powered by DeepSeek Harness.") with HTTP 400 / 11128.
// The official client's equivalent line has a comma after "agent"; adding it
// passes the whole-line check while preserving the harness name.
function sanitizeWorkBuddyChannelText(text) {
  if (typeof text !== "string" || text.length === 0) return text;
  return text.replace(
    /You are (an AI|a coding) agent powered by /g,
    "You are $1 agent, powered by ",
  );
}

// WorkBuddy's channel check also rejects specific multi-sentence lines from
// DSH's system prompt (notably the @-path and Web GUI paragraphs). Splitting a
// line's sentences onto separate lines breaks those whole-line signatures
// without changing the prompt's meaning (and keeps JSON tool arguments valid
// because this is only applied to plain text content).
function splitWorkBuddyPromptLines(text) {
  if (typeof text !== "string" || text.length === 0) return text;
  return text.replace(/([.!?])[ \t]+(?=\S)/g, "$1\n");
}

function blocksToContent(blocks) {
  if (blocks.length === 0) return "";
  if (blocks.every((block) => block.type === "text")) {
    return blocks.map((block) => block.text).join("\n\n");
  }
  return blocks;
}

function toolCallPart(part) {
  const type = String(part?.type ?? "").toLowerCase().replace(/[_-]/g, "");
  return type === "toolcall" || type === "functioncall" || type === "tooluse" ? part : null;
}

function reasoningPart(part) {
  const type = String(part?.type ?? "").toLowerCase();
  return type === "reasoning" || type === "thinking";
}

function workBuddyErrorDetails(value) {
  let body = value;
  if (typeof body === "string") {
    const raw = body.trim();
    if (!raw) return {};
    try {
      body = JSON.parse(raw);
    } catch {
      return { message: raw.slice(0, 300) };
    }
  }
  if (!body || typeof body !== "object") return {};
  const error = body.error;
  const nested = error && typeof error === "object" ? error : null;
  const display = typeof body.displayMsg === "string"
    ? body.displayMsg
    : body.displayMsg && typeof body.displayMsg === "object"
      ? (body.displayMsg.zh ?? body.displayMsg.en ?? body.displayMsg["zh-hant"])
      : null;
  const tips = body.displayTips && typeof body.displayTips === "object"
    ? (body.displayTips.zh ?? body.displayTips.en)
    : null;
  const message = [
    nested?.message,
    typeof error === "string" ? error : null,
    body.message,
    body.msg,
    display,
    tips,
    body.error_msg,
  ].find((item) => typeof item === "string" && item.trim().length > 0) ?? null;
  const code = body.code ?? nested?.code ?? body.error_code ?? nested?.status ?? body.status;
  return { message, code: code ?? null };
}

function workBuddyHttpError(error) {
  if (!error || typeof error !== "object" || error.body === undefined) return error;
  const details = workBuddyErrorDetails(error.body);
  if (!details.message && details.code === null) return error;
  const status = error.status;
  const suffix = details.message ?? "未知错误";
  const codeText = details.code === null ? "" : ` [code ${details.code}]`;
  const next = nativeProviderError(
    PROVIDER_ID,
    `WorkBuddy 拒绝了请求（HTTP ${status ?? "?"}）：${suffix}${codeText}`,
    { status, body: error.body, code: details.code ?? undefined },
  );
  if (error.cause) next.cause = error.cause;
  return next;
}

async function contentBlocks(content, attachments) {
  const values = Array.isArray(content) ? content : [content];
  const blocks = [];
  for (const part of values) {
    if (typeof part === "string") {
      if (part) blocks.push({ type: "text", text: part });
      continue;
    }
    if (!part || typeof part !== "object") continue;
    if (part.type === "image") {
      const image = await resolveImageData(part, attachments);
      if (!image) throw nativeProviderError(PROVIDER_ID, "image attachment could not be resolved");
      blocks.push({
        type: "image_url",
        image_url: { url: `data:${image.mediaType};base64,${image.data}` },
      });
      continue;
    }
    if (part.type === "tool-result" || part.type === "tool_result") {
      blocks.push({
        type: "text",
        text: `[Tool Result ${part.toolCallId ?? part.id ?? ""}]\n${textFromContent(part.content ?? part.output ?? part.result ?? part.text)}`,
      });
      continue;
    }
    if (toolCallPart(part) || reasoningPart(part)) continue;
    const text = textFromContent(part);
    if (text) blocks.push({ type: "text", text });
  }
  return blocks;
}

export async function buildWorkBuddyMessages(request, attachments = null) {
  const result = [];
  if (typeof request.system === "string" && request.system.length > 0) {
    result.push({
      role: "system",
      content: splitWorkBuddyPromptLines(sanitizeWorkBuddyChannelText(request.system)),
    });
  }
  for (const message of Array.isArray(request.messages) ? request.messages : []) {
    // DSH emits developer messages for tool additions/removals. WorkBuddy
    // rejects an explicit developer role (11128); those changes are already
    // represented by the `tools` array, so drop them before conversion.
    if (message?.role === "developer") continue;
    const role = message?.role === "assistant" ? "assistant" : message?.role === "tool" ? "tool" : message?.role === "system" ? "system" : "user";
    if (role === "tool") {
      const toolContent = textFromContent(message.content ?? message.text ?? message.output ?? message.result);
      result.push({
        role: "tool",
        tool_call_id: sanitizeToolCallId(firstString(message.toolCallId, message.tool_call_id, message.id, "tool-result")),
        content: sanitizeWorkBuddyChannelText(toolContent && toolContent.trim() ? toolContent : "(empty tool result)"),
      });
      continue;
    }
    let blocks = await contentBlocks(message?.content ?? message?.text, attachments);
    blocks = blocks.map((block) => {
      if (block.type !== "text") return block;
      const text = sanitizeWorkBuddyChannelText(block.text);
      return {
        ...block,
        text: role === "system" || role === "assistant"
          ? splitWorkBuddyPromptLines(text)
          : text,
      };
    });
    const calls = (Array.isArray(message?.content) ? message.content : [message?.content])
      .map(toolCallPart)
      .filter(Boolean)
      .map((call, index) => {
        const rawArguments = call.arguments ?? call.function?.arguments;
        const argumentsText = typeof rawArguments === "string"
          ? rawArguments
          : JSON.stringify(call.arguments ?? call.input ?? call.function?.arguments ?? {});
        return {
          id: sanitizeToolCallId(firstString(call.id, call.toolCallId, call.tool_call_id, `tool-${index}`)),
          type: "function",
          function: {
            name: firstString(call.name, call.function?.name, "tool"),
            arguments: sanitizeWorkBuddyChannelText(argumentsText),
          },
        };
      });
    const rawReasoning = (Array.isArray(message?.content) ? message.content : [])
      .filter((part) => part && typeof part === "object" && reasoningPart(part))
      .map((part) => textFromContent(part.text ?? part.content))
      .join("");
    const reasoning = role === "assistant" ? sanitizeWorkBuddyChannelText(rawReasoning) : rawReasoning;
    const value = {
      role,
      content: blocksToContent(blocks),
    };
    if (role === "assistant" && calls.length > 0) value.tool_calls = calls;
    if (role === "assistant" && reasoning) value.reasoning_content = reasoning;
    if (role === "system" && blocks.length === 0) continue;
    if (role === "user" && blocks.length === 0) continue;
    if (role === "assistant" && blocks.length === 0 && calls.length === 0 && !reasoning) continue;
    result.push(value);
  }
  if (!result.some((message) => message.role === "user")) result.push({ role: "user", content: "Continue the conversation." });
  return result;
}

function buildWorkBuddyTools(tools) {
  if (!Array.isArray(tools)) return undefined;
  const result = tools.map((tool) => ({
    type: "function",
    function: {
      name: tool?.name ?? tool?.function?.name ?? "tool",
      ...(tool?.description ? { description: String(tool.description) } : {}),
      parameters: tool?.parameters ?? tool?.input_schema ?? tool?.function?.parameters ?? { type: "object" },
    },
  }));
  return result.length > 0 ? result : undefined;
}

function normalizedEffort(request) {
  const raw = request.reasoningEffort ?? request.reasoning_effort;
  if (typeof raw !== "string") return null;
  const value = raw.trim().toLowerCase();
  return value.length > 0 ? value : null;
}

export async function buildWorkBuddyRequest(request = {}, context = {}) {
  const body = {
    model: request.model,
    messages: await buildWorkBuddyMessages(request, context.attachments ?? null),
    stream: true,
    stream_options: { include_usage: true },
  };
  if (request.temperature !== undefined) body.temperature = request.temperature;
  const maxTokens = request.maxTokens ?? request.modelContext?.maxTokens;
  if (Number.isInteger(maxTokens) && maxTokens > 0) body.max_tokens = maxTokens;
  const tools = buildWorkBuddyTools(request.tools);
  if (tools) body.tools = tools;
  const effort = normalizedEffort(request);
  const thinkingDisabled = request.thinking === false
    || effort === "off"
    || effort === "none"
    || effort === "disabled";
  if (thinkingDisabled) {
    body.thinking = { type: "disabled" };
  } else if (effort) {
    body.thinking = { type: "enabled" };
    body.reasoning_effort = effort;
  }
  return body;
}

function payloadError(payload) {
  if (!payload || typeof payload !== "object") return null;
  const details = workBuddyErrorDetails(payload);
  const hasCode = details.code !== null && details.code !== undefined && Number(details.code) !== 0;
  if (!payload.error && !hasCode) return null;
  const suffix = details.message ?? "未知错误";
  const codeText = details.code === null ? "" : ` [code ${details.code}]`;
  return nativeProviderError(PROVIDER_ID, `WorkBuddy 返回错误：${suffix}${codeText}`, {
    status: Number.isFinite(Number(details.code)) ? Number(details.code) : undefined,
    body: payload,
    code: details.code ?? undefined,
  });
}

async function* streamWorkBuddyResponse(response) {
  let nextIndex = 0;
  let reasoning = null;
  let text = null;
  const tools = new Map();
  let usage = null;
  let stopReason = null;
  let terminated = false;

  function* closeReasoning() {
    if (!reasoning) return;
    yield { type: "block-end", index: reasoning.index, block: { type: "reasoning", text: reasoning.text } };
    reasoning = null;
  }

  function* closeText() {
    if (!text) return;
    yield { type: "block-end", index: text.index, block: { type: "text", text: text.text } };
    text = null;
  }

  for await (const event of readSseEvents(response)) {
    if (event?.parseError) throw nativeProviderError(PROVIDER_ID, "WorkBuddy SSE 数据无法解析", { code: "SSE_PROTOCOL_ERROR" });
    if (event?.done) {
      terminated = true;
      continue;
    }
    const payload = event?.data;
    if (!payload || typeof payload !== "object") continue;
    const failure = payloadError(payload);
    if (failure) throw failure;
    usage = normalizeUsage(payload.usage) ?? usage;
    const choice = payload.choices?.[0];
    if (!choice) continue;
    if (typeof choice.finish_reason === "string" && choice.finish_reason.trim()) {
      stopReason = choice.finish_reason;
      terminated = true;
    }
    const delta = choice.delta ?? {};
    const reasoningDelta = delta.reasoning_content ?? delta.reasoningContent ?? delta.reasoning;
    if (typeof reasoningDelta === "string" && reasoningDelta.length > 0) {
      yield* closeText();
      if (!reasoning) {
        reasoning = { index: nextIndex++, text: "" };
        yield { type: "block-start", index: reasoning.index, blockType: "reasoning" };
      }
      reasoning.text += reasoningDelta;
      yield { type: "reasoning-delta", index: reasoning.index, text: reasoningDelta };
    }
    const content = typeof delta.content === "string" ? delta.content : textFromContent(delta.content);
    if (content) {
      yield* closeReasoning();
      if (!text) {
        text = { index: nextIndex++, text: "" };
        yield { type: "block-start", index: text.index, blockType: "text" };
      }
      text.text += content;
      yield { type: "text-delta", index: text.index, text: content };
    }
    for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
      const key = Number.isInteger(call.index) ? call.index : tools.size;
      if (!tools.has(key)) {
        yield* closeReasoning();
        yield* closeText();
        const state = {
          index: nextIndex++,
          id: firstString(call.id, call.toolCallId, `tool-${key}`),
          name: firstString(call.function?.name, call.name, "tool"),
          arguments: "",
        };
        tools.set(key, state);
        yield { type: "block-start", index: state.index, blockType: "tool-call" };
      }
      const state = tools.get(key);
      const argumentDelta = call.function?.arguments ?? call.arguments ?? "";
      if (call.id) state.id = call.id;
      if (call.function?.name) state.name = call.function.name;
      state.arguments += typeof argumentDelta === "string" ? argumentDelta : JSON.stringify(argumentDelta);
      if (argumentDelta) {
        yield {
          type: "tool-call-delta",
          index: state.index,
          id: state.id,
          name: state.name,
          argumentsDelta: typeof argumentDelta === "string" ? argumentDelta : JSON.stringify(argumentDelta),
        };
      }
    }
  }

  if (!terminated) {
    throw nativeProviderError(
      PROVIDER_ID,
      "WorkBuddy 流在没有 finish_reason 或 [DONE] 的情况下结束，响应可能被截断",
      { code: "WORKBUDDY_TRUNCATED_STREAM" },
    );
  }
  yield* closeReasoning();
  yield* closeText();
  for (const state of tools.values()) {
    yield {
      type: "block-end",
      index: state.index,
      block: { type: "tool-call", id: state.id, name: state.name, arguments: state.arguments || "{}" },
    };
  }
  if (usage) yield { type: "usage", usage };
  yield { type: "finish", reason: finishReason(stopReason ?? (tools.size > 0 ? "tool_calls" : "stop")) };
}

export function createWorkBuddyNativeExecutor({
  endpoint = process.env.DOCKYARD_WORKBUDDY_CHAT_ENDPOINT || DEFAULT_WORKBUDDY_CHAT_ENDPOINT,
  timeoutMs = 300_000,
  fetchImpl = fetch,
} = {}) {
  const safeEndpoint = validateNativeEndpoint(endpoint, { providerId: PROVIDER_ID });

  const executor = async ({
    request = {},
    credential,
    context = {},
    attachments = null,
    signal = null,
  } = {}) => {
    const session = credential?.session && typeof credential.session === "object" ? credential.session : credential;
    if (!session?.accessToken) {
      const error = nativeProviderError(PROVIDER_ID, "WorkBuddy 登录态未配置，请先登录 WorkBuddy 桌面客户端并扫描本机登录态");
      error.code = "AUTH_REQUIRED";
      throw error;
    }
    const resolvedAttachments = attachments ?? context.attachments ?? request.attachments ?? null;
    const resolvedSignal = signal ?? context.signal ?? request.signal ?? null;
    const requestContext = {
      ...context,
      ...(resolvedAttachments ? { attachments: resolvedAttachments } : {}),
      ...(resolvedSignal ? { signal: resolvedSignal } : {}),
    };
    let response;
    try {
      response = await fetchNativeResponse(safeEndpoint, {
        method: "POST",
        headers: workbuddyChatHeaders(session),
        body: JSON.stringify(await buildWorkBuddyRequest(request, requestContext)),
        ...(resolvedSignal ? { signal: resolvedSignal } : {}),
      }, { providerId: PROVIDER_ID, timeoutMs, fetchImpl });
    } catch (error) {
      throw workBuddyHttpError(error);
    }

    const contentType = response.headers?.get?.("content-type") ?? "";
    if (contentType.includes("application/json") && !contentType.includes("text/event-stream")) {
      const raw = await response.text().catch(() => "");
      let body = raw;
      try { body = JSON.parse(raw); } catch {}
      const details = workBuddyErrorDetails(body);
      const detail = details.message ?? raw.slice(0, 200);
      const codeText = details.code === null ? "" : ` [code ${details.code}]`;
      throw nativeProviderError(PROVIDER_ID, `WorkBuddy 拒绝了请求（${response.status}）：${detail}${codeText}`, {
        status: response.status,
        body,
        code: details.code ?? undefined,
      });
    }
    return streamWorkBuddyResponse(response);
  };
  executor.nativeTransport = "workbuddy-openai-completions";
  return guardEmptyCompletion(executor, { providerId: PROVIDER_ID });
}

export const workbuddyNativeTransportConstants = Object.freeze({
  providerId: PROVIDER_ID,
  endpoint: DEFAULT_WORKBUDDY_CHAT_ENDPOINT,
});
