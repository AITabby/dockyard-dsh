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

const PROVIDER_ID = "runcomputer";

export const DEFAULT_RUNCOMPUTER_BASE_URL = "https://api.runcomputer.id/v1";
export const DEFAULT_RUNCOMPUTER_CHAT_ENDPOINT = `${DEFAULT_RUNCOMPUTER_BASE_URL}/chat/completions`;
export const DEFAULT_RUNCOMPUTER_MODELS_ENDPOINT = `${DEFAULT_RUNCOMPUTER_BASE_URL}/models`;
export const DEFAULT_RUNCOMPUTER_CREDITS_ENDPOINT = `${DEFAULT_RUNCOMPUTER_BASE_URL}/credits`;
export const DEFAULT_RUNCOMPUTER_ME_ENDPOINT = `${DEFAULT_RUNCOMPUTER_BASE_URL}/me`;
export const DEFAULT_RUNCOMPUTER_PRICE_PAGE = "https://runcomputer.id/";

/** Reasoning tiers Runcomputer accepts on `reasoning_effort` (verified live). */
const RUNCOMPUTER_REASONING = Object.freeze({
  efforts: [
    { id: "low", name: "Low" },
    { id: "medium", name: "Medium", default: true },
    { id: "high", name: "High" },
    { id: "xhigh", name: "Extra High" },
    { id: "max", name: "Max" },
  ],
  defaultEffort: "medium",
});

/**
 * The live model list carries only ids, so reasoning support follows the
 * model family. Only the DeepSeek V4 family was verified live to accept
 * `reasoning_effort` (low/medium/high/xhigh/max) on Runcomputer; declaring
 * the tier picker for an unverified family would make the default effort
 * field part of every request, and a family that rejects it would fail every
 * turn. Unknown families therefore keep the provider's own default.
 */
const RUNCOMPUTER_REASONING_FAMILY = /^deepseek-v4/iu;

export function runcomputerReasoningFor(id) {
  return RUNCOMPUTER_REASONING_FAMILY.test(String(id ?? "")) ? RUNCOMPUTER_REASONING : null;
}

/**
 * `/v1/models` does not declare modalities. Only families confirmed to accept
 * image input are advertised as multimodal; a text-only declaration makes DSH
 * strip images instead of sending a payload the upstream may reject.
 */
export function runcomputerInputModalities(id) {
  const value = String(id ?? "");
  const multimodal = /^(?:deepseek-v4|gpt-[5-9](?:[.-]|$)|claude-|gemini-|grok-4|qwen3-vl)/iu.test(value);
  return multimodal ? ["text", "image"] : ["text"];
}

/**
 * Image and video models are advertised by `/v1/models` alongside chat
 * models but cannot serve `/chat/completions`; keep them out of the picker
 * instead of letting the user select a route that is guaranteed to fail.
 */
export function isRuncomputerNonChatModel(id) {
  const value = String(id ?? "");
  return /(?:^|\/)(?:happywan|ergo)$/iu.test(value)
    || /(?:image|video|imagine)(?:[-_.]|$)/iu.test(value);
}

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

export async function buildRuncomputerMessages(request, attachments) {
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

function buildRuncomputerTools(tools) {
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

function effortForRequest(request = {}) {
  const raw = request.reasoningEffort ?? request.reasoning_effort ?? request.reasoning?.effort;
  if (typeof raw !== "string" || raw.length === 0) return null;
  const lower = raw.trim().toLowerCase();
  if (!RUNCOMPUTER_REASONING.efforts.some((effort) => effort.id === lower)) return null;
  if (request.thinking === false) return null;
  return lower;
}

export function runcomputerThinkingDisabled(request = {}) {
  const raw = request.reasoningEffort ?? request.reasoning_effort ?? request.reasoning?.effort;
  const lower = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return request.thinking === false
    || lower === "off"
    || lower === "none"
    || lower === "disabled";
}

export async function buildRuncomputerRequest(request = {}, context = {}) {
  const body = {
    model: request.model,
    messages: await buildRuncomputerMessages(request, context.attachments),
    stream: true,
    stream_options: { include_usage: true },
  };
  if (request.temperature !== undefined) body.temperature = request.temperature;
  const maxTokens = request.maxTokens ?? request.modelContext?.maxTokens;
  if (Number.isInteger(maxTokens) && maxTokens > 0) body.max_tokens = maxTokens;
  const tools = buildRuncomputerTools(request.tools);
  if (tools) body.tools = tools;
  const effort = effortForRequest(request);
  // Only the verified DeepSeek V4 family gets reasoning controls. Sending
  // `reasoning_effort` to another model family risks a rejected turn, so an
  // explicit effort is ignored there.
  if (runcomputerReasoningFor(request.model)) {
    if (effort) body.reasoning_effort = effort;
    // DeepSeek V4.1 reasons by default; an explicit off must send
    // `enable_thinking: false`, not the unsupported `reasoning_effort: "none"`
    // (Runcomputer answers that with 503).
    if (runcomputerThinkingDisabled(request)) body.enable_thinking = false;
  }
  return body;
}

async function* streamRuncomputerResponse(response, meta = {}) {
  let text = "";
  let textIndex = 0;
  let textOpen = true;
  let nextIndex = 1;
  let usage = null;
  let stop = "stop";
  let reasoning = null;
  const tools = new Map();
  let terminated = false;
  yield { type: "block-start", index: textIndex, blockType: "text" };

  for await (const event of readSseEvents(response)) {
    if (event?.done) {
      terminated = true;
      continue;
    }
    const payload = event.data;
    if (!payload || typeof payload !== "object") continue;
    if (payload.error) {
      throw nativeProviderError(PROVIDER_ID, payload.error.message ?? "Runcomputer returned an error", {
        status: payload.error.code ?? payload.error.status,
        body: payload.error,
      });
    }
    usage = normalizeUsage(payload.usage) ?? usage;
    const choice = payload.choices?.[0];
    if (!choice) continue;
    meta.sawChoice = true;
    stop = choice.finish_reason ?? stop;
    if (typeof choice.finish_reason === "string" && choice.finish_reason.trim()) terminated = true;
    const delta = choice.delta ?? {};
    const content = typeof delta.content === "string" ? delta.content : textFromContent(delta.content);
    if (content) {
      if (reasoning) {
        yield { type: "block-end", index: reasoning.index, block: { type: "reasoning", text: reasoning.text } };
        reasoning = null;
      }
      if (!textOpen) {
        textIndex = nextIndex++;
        text = "";
        textOpen = true;
        yield { type: "block-start", index: textIndex, blockType: "text" };
      }
      text += content;
      yield { type: "text-delta", index: textIndex, text: content };
    }
    const reasoningDelta = delta.reasoning_content ?? delta.reasoningContent;
    if (reasoningDelta) {
      if (textOpen) {
        yield { type: "block-end", index: textIndex, block: { type: "text", text } };
        textOpen = false;
      }
      if (!reasoning) {
        reasoning = { index: nextIndex++, text: "" };
        yield { type: "block-start", index: reasoning.index, blockType: "reasoning" };
      }
      const value = String(reasoningDelta);
      reasoning.text += value;
      yield { type: "reasoning-delta", index: reasoning.index, text: value };
    }
    for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
      const key = Number(call.index ?? tools.size);
      if (!tools.has(key)) {
        if (reasoning) {
          yield { type: "block-end", index: reasoning.index, block: { type: "reasoning", text: reasoning.text } };
          reasoning = null;
        }
        if (textOpen) {
          yield { type: "block-end", index: textIndex, block: { type: "text", text } };
          textOpen = false;
        }
        const state = {
          index: nextIndex++,
          id: firstString(call.id, `tool-${key}`),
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
      state.arguments += argumentDelta;
      if (argumentDelta) {
        yield { type: "tool-call-delta", index: state.index, id: state.id, name: state.name, argumentsDelta: argumentDelta };
      }
    }
  }
  if (!terminated) {
    throw nativeProviderError(
      PROVIDER_ID,
      "Runcomputer 流在没有 finish_reason 或 [DONE] 的情况下结束，响应可能被截断",
      { code: "RUNCOMPUTER_TRUNCATED_STREAM" },
    );
  }
  if (reasoning) yield { type: "block-end", index: reasoning.index, block: { type: "reasoning", text: reasoning.text } };
  if (textOpen) yield { type: "block-end", index: textIndex, block: { type: "text", text } };
  for (const state of tools.values()) {
    yield { type: "block-end", index: state.index, block: { type: "tool-call", id: state.id, name: state.name, arguments: state.arguments || "{}" } };
  }
  if (usage) yield { type: "usage", usage };
  yield { type: "finish", reason: tools.size > 0 ? { kind: "tool-calls" } : finishReason(stop) };
}

export function createRuncomputerNativeExecutor({
  endpoint = process.env.DOCKYARD_RUNCOMPUTER_ENDPOINT || DEFAULT_RUNCOMPUTER_CHAT_ENDPOINT,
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
    // (as MiniMax and Command Code do). Accept both spellings so DSH's durable
    // image references and cancellation reach the request instead of being
    // dropped and failing with "image attachment could not be resolved".
    attachments = null,
    signal = null,
  } = {}) => {
    const token = firstString(credential?.apiKey, credential?.access, env.RUNCOMPUTER_API_KEY);
    if (!token) {
      const error = nativeProviderError(PROVIDER_ID, "Runcomputer API Key 未配置，请在面板中粘贴 Key");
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
    const body = await buildRuncomputerRequest(request, requestContext);
    const response = await fetchNativeResponse(safeEndpoint, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "text/event-stream",
      },
      body: JSON.stringify(body),
      ...(resolvedSignal ? { signal: resolvedSignal } : {}),
    }, {
      providerId: PROVIDER_ID,
      timeoutMs,
      fetchImpl,
    });
    const contentType = response.headers?.get?.("content-type") ?? "";
    if (contentType.includes("application/json") && !contentType.includes("text/event-stream")) {
      const raw = await response.text().catch(() => "");
      let detail = raw;
      try { detail = JSON.parse(raw); } catch {}
      throw nativeProviderError(PROVIDER_ID, `Runcomputer 拒绝了请求（${response.status}）：${detail?.error?.message ?? String(detail).slice(0, 200)}`, {
        status: response.status,
        body: detail,
      });
    }
    const meta = {};
    return streamRuncomputerResponse(response, meta);
  };
  executor.nativeTransport = "runcomputer-openai-completions";
  return guardEmptyCompletion(executor, { providerId: PROVIDER_ID });
}

export const runcomputerNativeTransportConstants = Object.freeze({
  providerId: PROVIDER_ID,
  endpoint: DEFAULT_RUNCOMPUTER_CHAT_ENDPOINT,
  modelsEndpoint: DEFAULT_RUNCOMPUTER_MODELS_ENDPOINT,
  creditsEndpoint: DEFAULT_RUNCOMPUTER_CREDITS_ENDPOINT,
});
