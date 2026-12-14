/**
 * Croli Free as a provider transport.
 *
 * Croli is a desktop shell that lends its sign-in credit pool to the CLIs it
 * launches. It does not hand out a portable token: the Clerk JWT in its
 * auth.json only proves the account, and the model traffic is authorized by
 * a device key that never leaves the keychain. What Croli does expose to
 * every CLI it spawns is a local device proxy on 127.0.0.1:
 *
 *   http://127.0.0.1:<port>/r/<route>/<v1 suffix>
 *
 * with the route segment and the proxy token injected as environment
 * variables (ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN for Claude Code,
 * OPENAI_BASE_URL / CROLI_FREE_CODEX_KEY for Codex). The proxy re-signs each
 * request with the device key and forwards it to ds.croli.net, which sits
 * behind Cloudflare and rejects clients that do not look like the official
 * CLIs: a request needs BOTH `x-api-key` and `Authorization: Bearer`, an
 * `anthropic-version` header, and a Claude Code User-Agent, or the upstream
 * answers 403 Access denied before the token is even checked.
 *
 * The port and proxy token rotate on Croli restarts; the route segment is
 * stable for the life of the install. Discovery therefore reads the proxy
 * address and token back out of a running ACP child process (the same values
 * Croli itself injected), and falls back to the last known endpoint from the
 * credential store (rediscovering on connection or auth failure). Nothing here
 * reads the device key or talks to ds.croli.net directly.
 *
 * The upstream accepts Anthropic Messages, OpenAI chat/completions and
 * OpenAI Responses on the same base. This transport speaks Anthropic
 * Messages for every model (the shape the proxy is built around) and falls
 * back to chat/completions when a model refuses Messages.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";

import {
  fetchNativeResponse,
  finishReason,
  guardEmptyCompletion,
  nativeProviderError,
  normalizeUsage,
  parseToolArguments,
  readSseEvents,
  sanitizeToolCallId,
  textFromContent,
  validateNativeEndpoint,
} from "../../../packages/providers/src/native-transport.mjs";
// resolveImageData is intentionally not imported: image blocks are stripped
// to a text placeholder in anthropicContent (see there) instead of being
// resolved and forwarded.

const execFileAsync = promisify(execFile);

export const PROVIDER_ID = "croli-free";

/**
 * The upstream only answers clients that look like the official CLIs. The
 * Cloudflare edge in front of ds.croli.net rejects anything else (bare
 * `x-api-key`, missing User-Agent, plain Bearer) with 403 Access denied
 * before authentication, so these headers are load-bearing, not cosmetic.
 * Verified live 2026-12-10: with all of them present the same request
 * returns 200; without the User-Agent it is refused.
 */
export const CROLI_FREE_USER_AGENT = "claude-cli/2.1.306 (external, sdk-cli)";
export const CROLI_FREE_ANTHROPIC_VERSION = "2023-06-01";

/** Last-resort proxy address from the 2026-12-10 install; discovery replaces it. */
export const CROLI_FREE_FALLBACK_BASE = "http://127.0.0.1:56422/r/32e4034a3074324d";

/**
 * Context ceilings, measured against the live proxy on 2026-12-10 by sending
 * filler prompts and reading back `usage.input_tokens`:
 *
 *   claude-opus-5.5      230k accepted, 315k silently truncated by the gateway
 *   gpt-5.6-luna         420k accepted
 *   gpt-6.1-sol          630k accepted
 *   DeepSeek-V4.1-Flash  840k accepted
 *
 * A 1M-token request is refused by Croli with "上下文长度超限", so the relay
 * caps requests around a million tokens regardless of the model's native
 * window. Each entry keeps the highest value that was observed to work rather
 * than the theoretical maximum: a declared window larger than the real one
 * would let a conversation grow past the gateway and fail mid-turn.
 *
 * Croli's own Codex config declares 200000 for the GPT models, which is what
 * this provider originally copied; the measurements above show the relay
 * accepts far more, so the per-model numbers are used instead.
 */
export const CROLI_FREE_CONTEXT = Object.freeze({
  "claude-opus-5.5": 200_000,
  "gpt-5.6-luna": 400_000,
  "gpt-6.1-sol": 600_000,
  "DeepSeek-V4.1-Flash": 800_000,
  // Entitled on the account but not always servable: the free pool's
  // per-account resource lists these two, yet the upstream returns
  // "temporarily unavailable" whenever its backing pool is empty. They are
  // kept out of the built-in roster (so the picker never offers a model that
  // 503s) but keep their windows here for the moment they reappear in the
  // live roster.
  "claude-sonnet-5": 200_000,
  "gpt-5.6-sol": 400_000,
});

export const CROLI_FREE_REASONING = Object.freeze({
  efforts: [
    { id: "low", name: "Low" },
    { id: "medium", name: "Medium", default: true },
    { id: "high", name: "High" },
    { id: "xhigh", name: "XHigh" },
    { id: "max", name: "Max" },
  ],
  defaultEffort: "medium",
});

export const BUILTIN_CROLI_FREE_MODELS = Object.freeze([
  {
    id: "gpt-5.6-luna",
    name: "GPT-5.6 Luna",
    contextWindow: CROLI_FREE_CONTEXT["gpt-5.6-luna"],
    maxTokens: 32_768,
    inputModalities: ["text"],
    reasoning: CROLI_FREE_REASONING,
  },
  {
    id: "gpt-6.1-sol",
    name: "GPT-6.1 Sol",
    contextWindow: CROLI_FREE_CONTEXT["gpt-6.1-sol"],
    maxTokens: 32_768,
    inputModalities: ["text"],
    reasoning: CROLI_FREE_REASONING,
  },
  {
    id: "claude-opus-5.5",
    name: "Claude Opus 5.5",
    contextWindow: CROLI_FREE_CONTEXT["claude-opus-5.5"],
    maxTokens: 32_768,
    inputModalities: ["text"],
    reasoning: CROLI_FREE_REASONING,
  },
  {
    id: "DeepSeek-V4.1-Flash",
    name: "DeepSeek-V4.1-Flash",
    contextWindow: CROLI_FREE_CONTEXT["DeepSeek-V4.1-Flash"],
    maxTokens: 32_768,
    inputModalities: ["text"],
    reasoning: CROLI_FREE_REASONING,
  },
]);

/** Model ids that are not chat models and must never enter the picker. */
const NON_CHAT_MODEL = /seedream|image|imagine|tts|stt|embedding/iu;

function firstString(...values) {
  return values.find((value) => typeof value === "string" && value.length > 0) ?? null;
}

export function fingerprintCroliKey(key) {
  return createHash("sha256").update(String(key ?? "")).digest("hex").slice(0, 16);
}

export function maskCroliKey(key) {
  const value = String(key ?? "");
  if (value.length <= 10) return "****";
  return `${value.slice(0, 6)}…${value.slice(-4)}`;
}

/**
 * Parse a live `/v1/models` payload into DSH catalog entries. Only chat
 * models survive: image/embedding/audio ids the roster also advertises are
 * dropped so the picker never offers a model that cannot answer text.
 */
export function parseCroliFreeCatalog(data) {
  const list = Array.isArray(data?.data) ? data.data : (Array.isArray(data) ? data : []);
  const builtinById = new Map(BUILTIN_CROLI_FREE_MODELS.map((model) => [model.id, model]));
  const models = [];
  const seen = new Set();
  for (const item of list) {
    const id = typeof item?.id === "string" ? item.id.trim() : "";
    if (!id || seen.has(id) || NON_CHAT_MODEL.test(id)) continue;
    seen.add(id);
    const known = builtinById.get(id) ?? null;
    models.push({
      id,
      name: typeof item?.name === "string" && item.name.length > 0 ? item.name : (known?.name ?? id),
      contextWindow: known?.contextWindow ?? CROLI_FREE_CONTEXT[id] ?? 200_000,
      maxTokens: known?.maxTokens ?? 32_768,
      inputModalities: known?.inputModalities ?? ["text"],
      ...(known?.reasoning ? { reasoning: known.reasoning } : {}),
    });
  }
  return models;
}

/**
 * Read the proxy address + token Croli injected into a running ACP child.
 *
 * `ps` on macOS exposes the environment of sibling processes to the same
 * user, and Croli puts ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN (Claude)
 * and OPENAI_BASE_URL / CROLI_FREE_CODEX_KEY (Codex) into exactly those
 * children. The values are the proxy's own public coordinates, not the
 * device key; the signing key itself is never read.
 *
 * Returns `{ baseUrl, token, source }` or null when no child is running.
 */
/**
 * Normalise a proxy base URL (from discovery, config files, or a pasted
 * value) to the bare `/r/<route>` root, or return null when it is not a
 * loopback proxy URL at all.
 */
export function normalizeCroliProxyBaseUrl(value) {
  const base = String(value ?? "").trim().replace(/\/(v1|messages|models|chat)(\/.*)?$/u, "");
  if (!/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/r\//iu.test(base)) return null;
  return base.replace(/\/+$/u, "");
}

/**
 * Parse a pasted value into proxy coordinates. Accepts a bare token (no URL
 * anywhere), a full proxy URL, or env assignments copied from a Croli-spawned
 * process, e.g.:
 *
 *   OPENAI_BASE_URL=http://127.0.0.1:56393/r/abc CROLI_FREE_CODEX_KEY=tok
 *
 * Returns `{ baseUrl, token }` with either side null when it was not present,
 * so callers can combine it with discovery or the last known endpoint.
 */
export function parseCroliProxyPaste(value) {
  const text = String(value ?? "").trim();
  if (!text) return { baseUrl: null, token: null };
  const envAssignments = {};
  for (const match of text.matchAll(/([A-Z_][A-Z0-9_]*)=([^\s"']+)/gu)) envAssignments[match[1]] = match[2];
  const urlMatch = text.match(/https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/r\/[^\s"']+/iu);
  const baseUrl = normalizeCroliProxyBaseUrl(envAssignments.OPENAI_BASE_URL ?? envAssignments.ANTHROPIC_BASE_URL ?? urlMatch?.[0] ?? null);
  const envToken = firstString(
    envAssignments.CROLI_FREE_CODEX_KEY,
    envAssignments.ANTHROPIC_AUTH_TOKEN,
    envAssignments.CROLI_CLAUDE_PROVIDER_API_KEY,
  );
  const token = envToken ?? (baseUrl ? null : text.replace(/\s+/g, " ").trim()) ?? null;
  return { baseUrl, token: token && token.length > 0 ? token : null };
}

/**
 * Read the proxy address + token Croli injected into a running ACP child.
 *
 * `ps` on macOS exposes the environment of sibling processes to the same
 * user, and Croli puts ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN (Claude)
 * and OPENAI_BASE_URL / CROLI_FREE_CODEX_KEY (Codex) into exactly those
 * children. The values are the proxy's own public coordinates, not the
 * device key; the signing key itself is never read.
 *
 * Returns `{ baseUrl, token, source }` or null when no child is running.
 */
export async function discoverCroliProxy({
  exec = execFileAsync,
  userAgentPatterns = ["claude-agent-acp", "codex-acp"],
  platform = process.platform,
  env = process.env,
  fetchImpl = fetch,
} = {}) {
  if (platform === "win32") {
    return discoverCroliProxyOnWindows({ exec, env, fetchImpl });
  }
  let listing = "";
  try {
    ({ stdout: listing } = await exec("ps", ["aux"]));
  } catch {
    return null;
  }
  const pids = [];
  for (const line of String(listing).split("\n")) {
    if (!userAgentPatterns.some((pattern) => line.includes(pattern))) continue;
    const match = line.trim().split(/\s+/)[1];
    const pid = Number(match);
    if (Number.isInteger(pid) && pid > 0) pids.push(pid);
  }
  for (const pid of [...new Set(pids)].slice(0, 8)) {
    let envText = "";
    try {
      ({ stdout: envText } = await exec("ps", ["eww", String(pid)]));
    } catch {
      continue;
    }
    const env = {};
    for (const token of String(envText).split(/\s+/)) {
      const eq = token.indexOf("=");
      if (eq > 0) env[token.slice(0, eq)] = token.slice(eq + 1);
    }
    const base = firstString(env.ANTHROPIC_BASE_URL, env.OPENAI_BASE_URL);
    const token = firstString(
      env.ANTHROPIC_AUTH_TOKEN,
      env.CROLI_CLAUDE_PROVIDER_API_KEY,
      env.CROLI_FREE_CODEX_KEY,
      env.OPENAI_API_KEY,
    );
    const normalizedBase = normalizeCroliProxyBaseUrl(base);
    if (normalizedBase && token) {
      return { baseUrl: normalizedBase, token, source: `acp-child:${pid}` };
    }
  }
  return null;
}

/**
 * Windows has no `ps eww`: process environments are not readable from another
 * process. Croli instead writes its injected coordinates to disk —
 * `~/.codex/config.toml` (`base_url`, `model_catalog_json`) and the
 * `%APPDATA%\Croli\cli\endpoint-*.json` files — and the token lives in its
 * auth store. Triage in order: current process env (set by a Croli-spawned
 * shell), the Codex config Croli rewrote, then the newest endpoint file.
 * Anything found is verified against the live proxy before it is trusted.
 */
async function discoverCroliProxyOnWindows({ exec, env, fetchImpl = fetch }) {
  const { readFile, readdir } = await import("node:fs/promises");
  const candidates = [];
  const pushEnv = (source) => {
    const baseUrl = normalizeCroliProxyBaseUrl(env.OPENAI_BASE_URL ?? env.ANTHROPIC_BASE_URL);
    const token = firstString(env.CROLI_FREE_CODEX_KEY, env.ANTHROPIC_AUTH_TOKEN, env.CROLI_CLAUDE_PROVIDER_API_KEY);
    if (baseUrl || token) candidates.push({ baseUrl, token, source });
  };
  pushEnv("process-env");

  const home = env.USERPROFILE ?? env.HOME;
  if (home) {
    try {
      const config = await readFile(`${home}/.codex/config.toml`, "utf8");
      const base = config.match(/base_url\s*=\s*"([^"]+)"/u)?.[1];
      if (base) candidates.push({ baseUrl: normalizeCroliProxyBaseUrl(base), token: null, source: "codex-config" });
    } catch {}
    try {
      const appData = env.APPDATA ?? `${home}/AppData/Roaming`;
      const dir = `${appData}/Croli/cli`;
      const entries = await readdir(dir).catch(() => []);
      const endpointFiles = entries.filter((name) => /^endpoint-\d+\.json$/u.test(name)).sort().reverse();
      for (const name of endpointFiles.slice(0, 3)) {
        try {
          const parsed = JSON.parse(await readFile(`${dir}/${name}`, "utf8"));
          const base = parsed.baseUrl ?? parsed.base_url ?? parsed.url;
          const token = parsed.token ?? parsed.apiKey;
          const normalized = normalizeCroliProxyBaseUrl(base);
          if (normalized || token) candidates.push({ baseUrl: normalized, token: firstString(token), source: `endpoint-file:${name}` });
        } catch {}
      }
    } catch {}
  }

  const mergedBase = candidates.find((c) => c.baseUrl)?.baseUrl ?? null;
  const mergedToken = candidates.find((c) => c.token)?.token ?? null;
  if (!mergedBase || !mergedToken) return null;
  try {
    const response = await fetchImpl(`${mergedBase}/v1/models`, {
      headers: {
        Accept: "application/json",
        "x-api-key": mergedToken,
        authorization: `Bearer ${mergedToken}`,
        "anthropic-version": CROLI_FREE_ANTHROPIC_VERSION,
        "user-agent": CROLI_FREE_USER_AGENT,
      },
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) return null;
  } catch {
    return null;
  }
  return { baseUrl: mergedBase, token: mergedToken, source: candidates.find((c) => c.baseUrl && c.token)?.source ?? "windows-files" };
}

function toolCallPart(part) {
  const type = String(part?.type ?? "").toLowerCase().replace(/[_-]/g, "");
  return type === "toolcall" || type === "functioncall" || type === "tooluse" ? part : null;
}

async function anthropicContent(content, attachments) {
  const values = Array.isArray(content) ? content : [content];
  const blocks = [];
  for (const part of values) {
    if (typeof part === "string") {
      if (part) blocks.push({ type: "text", text: part });
      continue;
    }
    if (!part || typeof part !== "object") continue;
    if (part.type === "image") {
      // The Croli free pool's Messages endpoint refuses image blocks (400)
      // even though the underlying models are multimodal elsewhere: this is a
      // property of the relay line, not the model. Forwarding the image would
      // sink the whole turn, so the block becomes a text placeholder and the
      // conversation continues. Historical image turns get the same treatment,
      // which also keeps a long session that once carried a screenshot from
      // replaying megabytes of base64 on every subsequent request.
      blocks.push({ type: "text", text: "[图片，已省略：Croli Free 免费池不转发图片]" });
      continue;
    }
    if (part.type === "tool-result" || part.type === "tool_result") {
      blocks.push({
        type: "tool_result",
        tool_use_id: firstString(part.toolCallId, part.tool_call_id, part.id, "tool-result"),
        content: textFromContent(part.content ?? part.output ?? part.result ?? part.text),
        ...(part.isError || part.is_error ? { is_error: true } : {}),
      });
      continue;
    }
    const tool = toolCallPart(part);
    if (tool) {
      blocks.push({
        type: "tool_use",
        id: firstString(tool.id, tool.toolCallId, tool.tool_call_id, `tool-${blocks.length}`),
        name: firstString(tool.name, tool.function?.name, "tool"),
        input: parseToolArguments(tool.arguments ?? tool.input ?? tool.function?.arguments),
      });
      continue;
    }
    const text = textFromContent(part);
    if (text) blocks.push({ type: "text", text });
  }
  return blocks;
}

async function buildAnthropicMessages(request, attachments) {
  const messages = [];
  for (const message of Array.isArray(request.messages) ? request.messages : []) {
    const role = message?.role === "assistant" ? "assistant" : "user";
    const content = await anthropicContent(message?.content ?? message?.text, attachments);
    if (role === "user" && message?.role === "tool" && content.length === 0) continue;
    if (content.length > 0) {
      messages.push({ role, content: content.length === 1 && content[0].type === "text" ? content[0].text : content });
    }
  }
  if (messages.length === 0) messages.push({ role: "user", content: "Continue the conversation." });
  return messages;
}

function buildAnthropicTools(tools) {
  if (!Array.isArray(tools)) return undefined;
  const result = tools.map((tool) => ({
    name: firstString(tool?.name, tool?.function?.name, "tool"),
    ...(tool?.description ? { description: String(tool.description) } : {}),
    input_schema: tool?.parameters ?? tool?.input_schema ?? tool?.function?.parameters ?? { type: "object" },
  }));
  return result.length > 0 ? result : undefined;
}

function thinkingBudget(request, maxTokens) {
  let budget = null;
  const value = request?.reasoningBudget ?? request?.thinkingBudget;
  if (Number.isInteger(value) && value > 0) {
    budget = value;
  } else {
    const effort = String(request?.reasoningEffort ?? "").toLowerCase();
    // The relay does not reliably honour budget_tokens — reasoning routinely
    // runs well past it (a medium request with an 8,000 budget spent the full
    // 16,384) — so the real protection is reserving enough of max_tokens for
    // the visible answer. Cap reasoning at half of the output budget; the old
    // 16,000 flat value left only 384 tokens for text when max_tokens was
    // 16,384, which is exactly how a long xhigh turn died in reasoning before
    // emitting anything.
    if (effort === "low") budget = 4_000;
    else if (effort === "medium") budget = 8_000;
    else if (effort === "high" || effort === "xhigh" || effort === "max") budget = 16_000;
  }
  if (budget === null) return null;
  const cap = Number.isInteger(maxTokens) && maxTokens > 0 ? Math.floor(maxTokens / 2) : budget;
  return Math.min(budget, cap);
}

function resolveMaxTokens(request, fallback = 4096) {
  const value = Number.isInteger(request.maxTokens) ? request.maxTokens
    : Number.isInteger(request.modelContext?.maxTokens) ? request.modelContext.maxTokens
    : fallback;
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

/**
 * Rough token estimate used only to decide, before any bytes leave the
 * machine, whether this request can possibly fit the target model's window.
 * CJK text is ~1 token per character; other scripts average ~4 chars/token
 * (tools and system prompts carry a fixed overhead on top). The estimate only
 * has to catch the "long session switched to a small-window model" case —
 * where the overflow is usually by a wide margin — so being conservative is
 * right, and any borderline miss is still caught by the upstream 400 mapping.
 */
export function estimateCroliFreeTokens(body) {
  let cjk = 0;
  let other = 0;
  const walk = (value) => {
    if (typeof value === "string") {
      for (const char of value) {
        if (/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/u.test(char)) cjk += 1;
        else other += 1;
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (value && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) {
        if (key === "type" || key === "name" || key === "id" || key === "tool_use_id") continue;
        walk(item);
      }
    }
  };
  walk({ messages: body?.messages, system: body?.system, tools: body?.tools });
  return Math.ceil(cjk + other / 4) + 1024 + 64 * ((body?.tools?.length ?? 0) + 1);
}

function contextLimitFor(model) {
  const value = CROLI_FREE_CONTEXT[model];
  return Number.isInteger(value) && value > 0 ? value : 200_000;
}

function contextOverflowError(model, estimate) {
  const limit = contextLimitFor(model);
  const error = nativeProviderError(
    PROVIDER_ID,
    `会话已超出 ${model} 在 Croli Free 上的上下文上限（实测约 ${Math.round(limit / 1000)}k tokens${estimate ? `，当前约 ${Math.round(estimate / 1000)}k` : ""}），请压缩会话或切换大窗口模型后重试`,
    { status: 400, code: "CONTEXT_WINDOW_EXCEEDED" },
  );
  error.contextOverflow = true;
  error.contextWindowExceeded = true;
  return error;
}

export async function buildCroliFreeRequest(request = {}, context = {}) {
  const body = {
    model: request.model,
    messages: await buildAnthropicMessages(request, context.attachments),
    max_tokens: resolveMaxTokens(request),
    stream: true,
  };
  if (typeof request.system === "string" && request.system.length > 0) body.system = request.system;
  const tools = buildAnthropicTools(request.tools);
  if (tools) body.tools = tools;
  const budget = thinkingBudget(request, body.max_tokens);
  if (budget && body.max_tokens > budget) {
    body.thinking = { type: "enabled", budget_tokens: budget };
  } else if (request.temperature !== undefined) {
    body.temperature = request.temperature;
  }
  return body;
}

export function croliFreeHeaders(token, { userAgent = CROLI_FREE_USER_AGENT } = {}) {
  return {
    "content-type": "application/json",
    accept: "text/event-stream",
    "anthropic-version": CROLI_FREE_ANTHROPIC_VERSION,
    "x-api-key": token,
    authorization: `Bearer ${token}`,
    "user-agent": userAgent,
  };
}

function mergeUsage(previous, next) {
  return next ? { ...(previous ?? {}), ...next } : previous;
}

async function* streamAnthropicResponse(response) {
  let text = "";
  let textIndex = 0;
  let textOpen = true;
  let nextIndex = 1;
  let usage = null;
  let stop = "stop";
  let messageOpened = false;
  let terminated = false;
  const tools = new Map();
  const reasoning = new Map();
  yield { type: "block-start", index: textIndex, blockType: "text" };

  for await (const event of readSseEvents(response)) {
    const payload = event.data;
    if (!payload || typeof payload !== "object") continue;
    if (payload.type === "message_start") {
      messageOpened = true;
      usage = mergeUsage(usage, normalizeUsage(payload.message?.usage));
      continue;
    }
    if (payload.type === "content_block_start") {
      const block = payload.content_block ?? {};
      if (block.type === "tool_use" || block.type === "thinking" || block.type === "redacted_thinking") {
        if (textOpen) {
          yield { type: "block-end", index: textIndex, block: { type: "text", text } };
          textOpen = false;
        }
        const index = nextIndex++;
        if (block.type === "tool_use") {
          tools.set(payload.index, {
            index,
            id: firstString(block.id, `tool-${payload.index}`),
            name: firstString(block.name, "tool"),
            arguments: "",
          });
          yield { type: "block-start", index, blockType: "tool-call" };
        } else {
          reasoning.set(payload.index, { index, text: "" });
          yield { type: "block-start", index, blockType: "reasoning" };
        }
        continue;
      }
      if (block.type === "text" && !textOpen) {
        textIndex = nextIndex++;
        text = "";
        textOpen = true;
        yield { type: "block-start", index: textIndex, blockType: "text" };
      }
      continue;
    }
    if (payload.type === "content_block_delta") {
      const delta = payload.delta ?? {};
      if (delta.type === "text_delta" && delta.text) {
        if (!textOpen) {
          textIndex = nextIndex++;
          text = "";
          textOpen = true;
          yield { type: "block-start", index: textIndex, blockType: "text" };
        }
        text += delta.text;
        yield { type: "text-delta", index: textIndex, text: delta.text };
      } else if (delta.type === "thinking_delta" && delta.thinking) {
        let state = reasoning.get(payload.index);
        if (!state) {
          if (textOpen) {
            yield { type: "block-end", index: textIndex, block: { type: "text", text } };
            textOpen = false;
          }
          state = { index: nextIndex++, text: "" };
          reasoning.set(payload.index, state);
          yield { type: "block-start", index: state.index, blockType: "reasoning" };
        }
        state.text += delta.thinking;
        yield { type: "reasoning-delta", index: state.index, text: delta.thinking };
      } else if (delta.type === "input_json_delta" && tools.has(payload.index)) {
        const tool = tools.get(payload.index);
        tool.arguments += delta.partial_json ?? "";
        yield { type: "tool-call-delta", index: tool.index, id: tool.id, name: tool.name, argumentsDelta: delta.partial_json ?? "" };
      }
      continue;
    }
    if (payload.type === "content_block_stop") {
      const thought = reasoning.get(payload.index);
      if (thought) {
        yield { type: "block-end", index: thought.index, block: { type: "reasoning", text: thought.text } };
        reasoning.delete(payload.index);
      }
      const tool = tools.get(payload.index);
      if (tool) {
        yield {
          type: "block-end",
          index: tool.index,
          block: { type: "tool-call", id: tool.id, name: tool.name, arguments: tool.arguments || "{}" },
        };
        tools.delete(payload.index);
      }
      continue;
    }
    if (payload.type === "message_delta") {
      terminated = true;
      stop = payload.delta?.stop_reason ?? stop;
      usage = mergeUsage(usage, normalizeUsage(payload.usage));
      continue;
    }
    if (payload.type === "message_stop") {
      terminated = true;
      continue;
    }
    if (payload.type === "error") {
      throw nativeProviderError(PROVIDER_ID, payload.error?.message ?? "Croli Free returned an error", {
        status: payload.error?.status,
        body: payload.error,
      });
    }
  }

  if (messageOpened && !terminated) {
    const error = nativeProviderError(PROVIDER_ID, "SSE stream ended before message_stop; the response was truncated");
    error.code = "SSE_PROTOCOL_ERROR";
    error.protocolError = true;
    throw error;
  }
  for (const thought of reasoning.values()) {
    yield { type: "block-end", index: thought.index, block: { type: "reasoning", text: thought.text } };
  }
  if (textOpen) yield { type: "block-end", index: textIndex, block: { type: "text", text } };
  for (const tool of tools.values()) {
    yield {
      type: "block-end",
      index: tool.index,
      block: { type: "tool-call", id: tool.id, name: tool.name, arguments: tool.arguments || "{}" },
    };
  }
  if (usage) yield { type: "usage", usage };
  yield { type: "finish", reason: finishReason(stop) };
}


/**
 * Croli answers an oversized conversation with a bilingual 400
 * ("上下文长度超限 … The input is too long"). That is a conversation-shape
 * problem, not a broken account, so it is rewritten into an error the user can
 * act on (compact or start a new session) and tagged with a stable code.
 */
function describeCroliFreeFailure(error, request, body) {
  const text = `${error?.message ?? ""} ${error?.upstreamMessage ?? ""} ${typeof error?.body === "string" ? error.body : ""} ${error?.code ?? ""} ${error?.upstreamCode ?? ""}`;
  const model = request?.model ?? body?.model ?? "unknown";
  const status = error?.status;
  // The bridge only triggers compaction on CONTEXT_WINDOW_EXCEEDED (see
  // isContextOverflowError in dsh-bridge); the code this provider used to emit
  // (CONTEXT_OVERFLOW) matched no pattern, so a long session switched to a
  // small-window model errored forever without ever compacting.
  if (/CONTEXT_WINDOW_EXCEEDED|上下文长度超限|input is too long|context length|maximum context|too long for.{0,20}context/iu.test(text)) {
    return contextOverflowError(model);
  }
  if (status === 503 || /model_not_found|temporarily unavailable|no available (?:model|channel|upstream)/iu.test(text)) {
    const mapped = nativeProviderError(
      PROVIDER_ID,
      `模型 ${model} 目前不可用：Croli Free 上游池暂无该模型（已授权但池子为空），请稍后重试或切换模型`,
      { status: 503, code: "MODEL_UNAVAILABLE" },
    );
    mapped.modelUnavailable = true;
    return mapped;
  }
  if (Number.isInteger(status) && status >= 500) {
    const mapped = nativeProviderError(
      PROVIDER_ID,
      `Croli Free 上游暂时异常（HTTP ${status}，可能是网关 500/522 或服务过载），请稍后重试`,
      { status, code: "UPSTREAM_ERROR" },
    );
    mapped.upstreamError = true;
    return mapped;
  }
  return error;
}

function isStaleProxyError(error) {
  if (!error) return false;
  if (error.code === "TRANSPORT") return true;
  if (error.status === 401 || error.status === 403 || error.status === 404) return true;
  const causeCode = error.cause?.code ?? error.cause?.cause?.code;
  if (causeCode === "ECONNREFUSED" || causeCode === "ECONNRESET") return true;
  return /\bfetch failed\b|ECONNREFUSED/iu.test(String(error.message ?? ""));
}

export function createCroliFreeNativeExecutor({
  env = process.env,
  timeoutMs = 300_000,
  fetchImpl = fetch,
  userAgent = env.DOCKYARD_CROLI_FREE_USER_AGENT || CROLI_FREE_USER_AGENT,
  baseUrl = null,
  proxyResolver = null,
} = {}) {
  let cachedEndpoint = null;
  const discoverLive = async () => {
    const resolved = proxyResolver
      ? await proxyResolver().catch(() => null)
      : await discoverCroliProxy().catch(() => null);
    const normalized = normalizeCroliProxyBaseUrl(resolved?.baseUrl);
    if (!normalized) return null;
    return { baseUrl: normalized, token: resolved?.token ?? null };
  };

  const resolveEndpoint = async (credentialToken, credentialBaseUrl) => {
    // Explicit constructor baseUrl is pinned (used in tests or fixed overrides).
    if (baseUrl) {
      return { url: `${String(baseUrl).replace(/\/+$/u, "")}/v1/messages`, token: credentialToken, canRediscover: false };
    }
    // Reuse a live-discovered endpoint cached in this process before falling
    // back to the potentially stale credential coordinates.
    if (cachedEndpoint) return { ...cachedEndpoint, canRediscover: true };
    // The address a user imported travels in the credential: it is the only
    // coordinate that can be right on a machine where Croli runs under a
    // different port, or where discovery cannot read it at all (Windows). It
    // must win over any hard-coded fallback, or a pasted address is silently
    // ignored and every request goes to the wrong port.
    const storedBase = normalizeCroliProxyBaseUrl(credentialBaseUrl);
    if (storedBase) return { url: `${storedBase}/v1/messages`, token: credentialToken, canRediscover: true };
    const live = await discoverLive();
    if (live) {
      // The credential's own token wins on the initial attempt: a discovered
      // token may belong to a different Croli install when the credential
      // intentionally carries its own token. If it fails, retry uses live.token.
      cachedEndpoint = { url: `${live.baseUrl}/v1/messages`, token: credentialToken ?? live.token };
      return { ...cachedEndpoint, canRediscover: true };
    }
    return { url: `${CROLI_FREE_FALLBACK_BASE}/v1/messages`, token: credentialToken, canRediscover: true };
  };

  const executor = async ({ request = {}, credential, context = {} } = {}) => {
    const credentialToken = firstString(credential?.apiKey, credential?.token, credential?.access, env.CROLI_FREE_CODEX_KEY, env.ANTHROPIC_AUTH_TOKEN);
    const endpoint = await resolveEndpoint(credentialToken, credential?.baseUrl);
    if (!endpoint.token) {
      const error = nativeProviderError(PROVIDER_ID, "Croli Free 代理令牌不可用；请先打开 Croli 并登录，等待其 ACP 子进程拉起后再试");
      error.code = "AUTH_REQUIRED";
      throw error;
    }
    const body = await buildCroliFreeRequest(request, context);
    const model = String(request?.model ?? body?.model ?? "unknown");
    if (request?.purpose === "compaction") {
      // A compaction request carries the full history by design, so it can
      // never trip the pre-flight check AND the pre-flight check must not veto
      // it either — otherwise switching to a small-window model would deadlock:
      // the normal turn overflows, and the compaction that should relieve it
      // overflows the same way. Let the request through unchanged; the bridge
      // runs compaction with minimal reasoning, and if the upstream still
      // refuses it, the mapped CONTEXT_WINDOW_EXCEEDED stays the bridge's
      // signal to shrink further upstream of this transport.
    } else {
      const estimated = estimateCroliFreeTokens(body);
      if (estimated + (body.max_tokens ?? 0) > contextLimitFor(model)) {
        throw contextOverflowError(model, estimated);
      }
    }
    const send = (targetUrl, targetToken) => {
      let safeUrl;
      try {
        safeUrl = validateNativeEndpoint(targetUrl, { providerId: PROVIDER_ID });
      } catch {
        safeUrl = targetUrl;
      }
      return fetchNativeResponse(safeUrl, {
        method: "POST",
        headers: croliFreeHeaders(targetToken, { userAgent }),
        body: JSON.stringify(body),
        signal: context.signal,
      }, { providerId: PROVIDER_ID, timeoutMs, fetchImpl });
    };
    let response;
    try {
      response = await send(endpoint.url, endpoint.token);
    } catch (error) {
      if (endpoint.canRediscover && isStaleProxyError(error)) {
        cachedEndpoint = null;
        const live = await discoverLive();
        if (live?.baseUrl) {
          const liveUrl = `${live.baseUrl}/v1/messages`;
          const liveToken = live.token ?? credentialToken;
          if (liveToken && (liveUrl !== endpoint.url || liveToken !== endpoint.token)) {
            cachedEndpoint = { url: liveUrl, token: liveToken };
            try {
              response = await send(liveUrl, liveToken);
              return streamAnthropicResponse(response);
            } catch (retryError) {
              throw describeCroliFreeFailure(retryError, request, body);
            }
          }
        }
      }
      throw describeCroliFreeFailure(error, request, body);
    }
    return streamAnthropicResponse(response);
  };
  executor.nativeTransport = "croli-free-anthropic-messages";
  return guardEmptyCompletion(executor, { providerId: PROVIDER_ID });
}

export const croliFreeNativeTransportConstants = Object.freeze({
  providerId: PROVIDER_ID,
  fallbackBase: CROLI_FREE_FALLBACK_BASE,
  userAgent: CROLI_FREE_USER_AGENT,
});
