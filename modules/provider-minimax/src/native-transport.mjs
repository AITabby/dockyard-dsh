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

const PROVIDER_ID = "minimax";

export const DEFAULT_MINIMAX_CHAT_ENDPOINT = "https://api.minimaxi.com/v1/chat/completions";
export const DEFAULT_MINIMAX_MODELS_ENDPOINT = "https://api.minimaxi.com/v1/models";
export const DEFAULT_MINIMAX_QUOTA_ENDPOINT = "https://api.minimaxi.com/v1/token_plan/remains";

const MINIMAX_REASONING_EFFORTS = new Set(["minimal", "low", "medium", "high", "xhigh", "max"]);

function firstString(...values) {
  return values.find((value) => typeof value === "string" && value.length > 0) ?? null;
}

function toolCallPart(part) {
  const type = String(part?.type ?? "").toLowerCase().replace(/[_-]/g, "");
  return type === "toolcall" || type === "functioncall" || type === "tooluse" ? part : null;
}

async function openAiContent(content, attachments) {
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
      blocks.push({ type: "image_url", image_url: { url: `data:${image.mediaType};base64,${image.data}` } });
      continue;
    }
    if (part.type === "tool-result" || part.type === "tool_result") {
      blocks.push({
        type: "text",
        text: `[Tool Result ${part.toolCallId ?? part.id ?? ""}]\n${textFromContent(part.content ?? part.output ?? part.result ?? part.text)}`,
      });
      continue;
    }
    if (toolCallPart(part)) continue;
    const text = textFromContent(part);
    if (text) blocks.push({ type: "text", text });
  }
  return blocks;
}

export async function buildMinimaxMessages(request, attachments) {
  const result = [];
  if (typeof request.system === "string" && request.system.length > 0) {
    result.push({ role: "system", content: request.system });
  }
  for (const message of Array.isArray(request.messages) ? request.messages : []) {
    const role = message?.role === "assistant" ? "assistant" : message?.role === "tool" ? "tool" : "user";
    if (role === "tool") {
      result.push({
        role: "tool",
        tool_call_id: sanitizeToolCallId(firstString(message.toolCallId, message.tool_call_id, message.id, "tool-result")),
        content: textFromContent(message.content ?? message.text ?? message.output ?? message.result),
      });
      continue;
    }
    const content = await openAiContent(message?.content ?? message?.text, attachments);
    const calls = (Array.isArray(message?.content) ? message.content : [message?.content])
      .map(toolCallPart)
      .filter(Boolean)
      .map((call, index) => ({
        id: sanitizeToolCallId(firstString(call.id, call.toolCallId, call.tool_call_id, `tool-${index}`)),
        type: "function",
        function: {
          name: firstString(call.name, call.function?.name, "tool"),
          arguments: typeof (call.arguments ?? call.function?.arguments) === "string"
            ? (call.arguments ?? call.function.arguments)
            : JSON.stringify(call.arguments ?? call.input ?? call.function?.arguments ?? {}),
        },
      }));
    const value = {
      role,
      content: content.length === 0 ? "" : content.length === 1 && content[0].type === "text" ? content[0].text : content,
    };
    if (role === "assistant" && calls.length > 0) value.tool_calls = calls;
    result.push(value);
  }
  if (!result.some((message) => message.role === "user")) result.push({ role: "user", content: "Continue the conversation." });
  return result;
}

function buildMinimaxTools(tools) {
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

/**
 * The MiniMax OpenAI-compatible endpoint accepts `reasoning_effort` for the
 * current M3/M4 and DeepSeek-Flash models. For compaction DSH sets
 * `thinking: false`; MiniMax answers that shape with `thinking.type=disabled`
 * instead of burning reasoning tokens on a summarization pass.
 */
export async function buildMinimaxRequest(request = {}, context = {}) {
  const body = {
    model: request.model,
    messages: await buildMinimaxMessages(request, context.attachments),
    stream: true,
    stream_options: { include_usage: true },
  };
  if (request.temperature !== undefined) body.temperature = request.temperature;
  const maxTokens = request.maxTokens ?? request.modelContext?.maxTokens;
  if (Number.isInteger(maxTokens) && maxTokens > 0) body.max_tokens = maxTokens;
  const tools = buildMinimaxTools(request.tools);
  if (tools) body.tools = tools;

  const effort = typeof request.reasoningEffort === "string"
    ? request.reasoningEffort.trim().toLowerCase()
    : typeof request.reasoning_effort === "string"
      ? request.reasoning_effort.trim().toLowerCase()
      : "";
  const thinkingDisabled = request.thinking === false
    || effort === "off"
    || effort === "none"
    || effort === "disabled";
  if (thinkingDisabled) {
    body.thinking = { type: "disabled" };
  } else if (MINIMAX_REASONING_EFFORTS.has(effort)) {
    body.reasoning_effort = effort;
  }
  return body;
}

function baseResponseError(payload) {
  const status = Number(payload?.base_resp?.status_code ?? 0);
  if (!Number.isFinite(status) || status === 0) return null;
  return nativeProviderError(PROVIDER_ID, payload.base_resp.status_msg ?? "MiniMax returned an error", {
    code: payload.base_resp.status_code,
    body: payload,
  });
}

/**
 * Parse the SSE stream from MiniMax's OpenAI-compatible endpoint. Reasoning is
 * emitted before visible text, tool calls can start before or after text, and
 * the final usage chunk has an empty `choices` array — all three are handled
 * without declaring a block until the first delta that belongs to it.
 */
async function* streamMinimaxResponse(response) {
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
    if (event?.parseError) throw nativeProviderError(PROVIDER_ID, "MiniMax SSE 数据无法解析", { code: "SSE_PROTOCOL_ERROR" });
    if (event?.done) {
      terminated = true;
      continue;
    }
    const payload = event?.data;
    if (!payload || typeof payload !== "object") continue;
    if (payload.error) {
      throw nativeProviderError(PROVIDER_ID, payload.error.message ?? "MiniMax returned an error", {
        status: payload.error.code ?? payload.error.status,
        body: payload.error,
      });
    }
    const baseError = baseResponseError(payload);
    if (baseError) throw baseError;

    usage = normalizeUsage(payload.usage) ?? usage;
    const choice = payload.choices?.[0];
    if (!choice) continue;
    if (typeof choice.finish_reason === "string" && choice.finish_reason.trim()) {
      stopReason = choice.finish_reason;
      terminated = true;
    }
    const delta = choice.delta ?? {};

    const reasoningDelta = delta.reasoning_content ?? delta.reasoningContent;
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
      "MiniMax 流在没有 finish_reason 或 [DONE] 的情况下结束，响应可能被截断",
      { code: "MINIMAX_TRUNCATED_STREAM" },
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

export function createMinimaxNativeExecutor({
  endpoint = process.env.DOCKYARD_MINIMAX_ENDPOINT || DEFAULT_MINIMAX_CHAT_ENDPOINT,
  env = process.env,
  timeoutMs = 300_000,
  fetchImpl = fetch,
} = {}) {
  const safeEndpoint = validateNativeEndpoint(endpoint, { providerId: PROVIDER_ID });

  const executor = async ({
    request = {},
    credential,
    context = {},
    // The route passes attachments and signal at the envelope's top level
    // (providers such as Command Code do the same). Accept both spellings so
    // DSH's durable image references and cancellation reach the request.
    attachments = null,
    signal = null,
  } = {}) => {
    const token = firstString(credential?.apiKey, credential?.access, env.MINIMAX_CN_API_KEY);
    if (!token) {
      const error = nativeProviderError(PROVIDER_ID, "MiniMax API Key 未配置，请在 Dockyard 的 MiniMax 面板粘贴订阅 Key（sk-cp- 开头）");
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

    const response = await fetchNativeResponse(safeEndpoint, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "text/event-stream",
      },
      body: JSON.stringify(await buildMinimaxRequest(request, requestContext)),
      ...(resolvedSignal ? { signal: resolvedSignal } : {}),
    }, { providerId: PROVIDER_ID, timeoutMs, fetchImpl });

    // MiniMax normally reports errors with a non-2xx status, but an
    // OpenAI-style JSON error with HTTP 200 would otherwise look like an empty
    // SSE stream. Check the content type before handing the body to the parser.
    const contentType = response.headers?.get?.("content-type") ?? "";
    if (contentType.includes("application/json") && !contentType.includes("text/event-stream")) {
      const raw = await response.text().catch(() => "");
      let body = raw;
      try { body = JSON.parse(raw); } catch {}
      const detail = body?.error?.message ?? body?.base_resp?.status_msg ?? raw.slice(0, 200);
      throw nativeProviderError(PROVIDER_ID, `MiniMax 拒绝了请求（${response.status}）：${detail}`, {
        status: response.status,
        body,
      });
    }
    return streamMinimaxResponse(response);
  };
  executor.nativeTransport = "minimax-openai-completions";
  return guardEmptyCompletion(executor, { providerId: PROVIDER_ID });
}

export const minimaxNativeTransportConstants = Object.freeze({
  providerId: PROVIDER_ID,
  endpoint: DEFAULT_MINIMAX_CHAT_ENDPOINT,
  modelsEndpoint: DEFAULT_MINIMAX_MODELS_ENDPOINT,
  quotaEndpoint: DEFAULT_MINIMAX_QUOTA_ENDPOINT,
});
