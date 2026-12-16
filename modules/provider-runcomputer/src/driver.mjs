import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCredentialRef } from "../../../packages/vault/src/index.mjs";
import {
  ACCOUNT_HEALTH,
  createAccountRecord,
  createBalanceSnapshot,
  createQuotaSnapshot,
} from "../../../packages/core/src/contracts.mjs";
import { ValidationError } from "../../../packages/core/src/errors.mjs";
import {
  assertSecureEndpointUrl,
  fetchJson,
  redactError,
  resolveContextWindowFromModel,
  resolveMaxTokensFromModel,
  stripVendorPrefix,
} from "../../../packages/providers/src/provider-utils.mjs";
import {
  DEFAULT_RUNCOMPUTER_CREDITS_ENDPOINT,
  DEFAULT_RUNCOMPUTER_ME_ENDPOINT,
  DEFAULT_RUNCOMPUTER_MODELS_ENDPOINT,
  DEFAULT_RUNCOMPUTER_PRICE_PAGE,
  createRuncomputerNativeExecutor,
  isRuncomputerNonChatModel,
  runcomputerInputModalities,
  runcomputerReasoningFor,
} from "./native-transport.mjs";

const PROVIDER_ID = "runcomputer";
const QUOTA_SOURCE = "runcomputer_credits";
const QUOTA_URL = "https://runcomputer.id/dashboard";

/**
 * Context windows are not exposed by `/v1/models`. These are the published
 * family capacities for the chat models Runcomputer serves; an unknown id
 * falls back to a conservative 128K so DSH never over-estimates capacity.
 */
const RUNCOMPUTER_CONTEXT_FALLBACKS = [
  [/^(?:deepseek-v4|deepseek-v3)/iu, 1_048_576],
  [/^(?:gpt-[5-9]|o[1-9])/iu, 1_048_576],
  [/^(?:claude-|gemini-4)/iu, 1_000_000],
  [/^gemini-3\.5/iu, 1_048_576],
  [/^(?:qwen|glm-5|kimi-k|grok-4|minimax-m|doubao-seed)/iu, 262_144],
  [/^(?:gemma-4|mistral-small|gpt-oss|nemotron)/iu, 131_072],
];

function contextFallbackFor(id) {
  for (const [pattern, value] of RUNCOMPUTER_CONTEXT_FALLBACKS) {
    if (pattern.test(String(id ?? ""))) return value;
  }
  return 131_072;
}

const RUNCOMPUTER_MAX_OUTPUT = 65_536;

function fingerprintApiKey(apiKey) {
  return createHash("sha256").update(String(apiKey)).digest("hex").slice(0, 16);
}

function maskApiKey(apiKey) {
  const value = String(apiKey ?? "");
  if (value.length <= 10) return "****";
  return `${value.slice(0, 4)}…${value.slice(-4)}`;
}

function stripYamlQuotes(value) {
  const trimmed = String(value ?? "").trim();
  if (trimmed.length >= 2 && (
    (trimmed.startsWith("\"") && trimmed.endsWith("\""))
    || (trimmed.startsWith("'") && trimmed.endsWith("'"))
  )) return trimmed.slice(1, -1);
  return trimmed;
}

/**
 * Read `RUNCOMPUTER_API_KEY` from DSH's credential file without a YAML
 * dependency. The user already had Runcomputer configured as a custom
 * `llm-pi-ai` provider whose key lives under this exact ref; reusing it means
 * the plugin account appears without the user pasting the key again.
 */
export function discoverRuncomputerKeysFromDshCredentials(rawText) {
  const entries = [];
  if (typeof rawText !== "string" || !rawText.trim()) return entries;
  let currentRef = null;
  let currentValue = null;
  const flush = () => {
    if (currentRef === "RUNCOMPUTER_API_KEY" && currentValue) {
      entries.push({ ref: currentRef, apiKey: currentValue });
    }
    currentRef = null;
    currentValue = null;
  };
  for (const line of rawText.split(/\r?\n/)) {
    const inline = line.match(/^\s{2}([A-Za-z0-9_.-]+):\s*(\S.+?)\s*$/);
    if (inline) {
      flush();
      if (inline[1] === "RUNCOMPUTER_API_KEY") {
        entries.push({ ref: inline[1], apiKey: stripYamlQuotes(inline[2]) });
      }
      continue;
    }
    const ref = line.match(/^\s{2}([A-Za-z0-9_.-]+):\s*$/);
    if (ref) {
      flush();
      currentRef = ref[1];
      continue;
    }
    if (currentRef === "RUNCOMPUTER_API_KEY") {
      const value = line.match(/^\s{4}value:\s*(.+?)\s*$/);
      if (value) currentValue = stripYamlQuotes(value[1]);
    }
  }
  flush();
  return entries.filter((entry) => entry.apiKey.length > 0);
}

export function discoverLocalRuncomputerKeys({ homeDir = os.homedir(), env = process.env } = {}) {
  const discovered = [];
  const seen = new Set();
  const add = (apiKey, source, label) => {
    const trimmed = typeof apiKey === "string" ? apiKey.trim() : "";
    if (!trimmed) return;
    const fingerprint = fingerprintApiKey(trimmed);
    if (seen.has(fingerprint)) return;
    seen.add(fingerprint);
    discovered.push({
      apiKey: trimmed,
      fingerprint,
      maskedKey: maskApiKey(trimmed),
      source,
      label,
    });
  };
  if (typeof env?.RUNCOMPUTER_API_KEY === "string") {
    add(env.RUNCOMPUTER_API_KEY, "env:RUNCOMPUTER_API_KEY", `Env RUNCOMPUTER_API_KEY (${maskApiKey(env.RUNCOMPUTER_API_KEY)})`);
  }
  try {
    const dshHome = typeof env?.DSH_HOME === "string" && env.DSH_HOME.trim().length > 0
      ? env.DSH_HOME
      : path.join(homeDir, ".dsh");
    const credentialPath = path.join(dshHome, ".credentials.yaml");
    if (existsSync(credentialPath)) {
      const raw = readFileSync(credentialPath, "utf8");
      for (const item of discoverRuncomputerKeysFromDshCredentials(raw)) {
        add(item.apiKey, `dsh_credentials:${item.ref}`, `DSH ${item.ref} (${maskApiKey(item.apiKey)})`);
      }
    }
  } catch {
    // Discovery is best-effort; the panel can always accept a pasted key.
  }
  return discovered;
}

/**
 * The homepage renders one `price-row` per model with its display name and
 * price. `/v1/models` has ids only, so the price page is the authoritative
 * source for which models are currently free — names ending in `-free` are
 * NOT reliable (`subq-savant-1.4-free` is paid at $0.005/1M).
 */
export function parseRuncomputerPriceBoard(html) {
  const board = new Map();
  if (typeof html !== "string" || html.length === 0) return board;
  const rows = html.split('<div class="price-row').slice(1);
  for (const row of rows) {
    const id = row.match(/href="\/models\/([^"]+)"/)?.[1];
    if (!id) continue;
    const nameMatch = row.match(/<a href="\/models\/[^"]+">([^<]+)<\/a>/);
    const name = nameMatch?.[1]?.replace(/&amp;/g, "&").replace(/&#0?39;/g, "'").replace(/&quot;/g, "\"").trim() || id;
    const nums = [...row.matchAll(/<span class="num">([^<]+)<\/span>/g)].map((m) => m[1].trim());
    const allZero = nums.length > 0 && nums.every((value) => /^\$?0(?:\.0+)?$/u.test(value));
    // "Gratis" is the Indonesian/Spanish price tag for free. The row also
    // carries a `tag` pill; either marker is enough, but only the explicit
    // free marker counts — a missing price is not proof of a free model.
    const free = /Gratis/u.test(row) || (allZero && nums.length >= 2);
    board.set(id, {
      id,
      name: stripVendorPrefix(name),
      free,
      prices: nums,
    });
  }
  return board;
}

export function parseRuncomputerCatalog(data, priceBoard = new Map()) {
  const payload = (data && typeof data === "object" && "body" in data) ? data.body : data;
  const items = Array.isArray(payload?.data)
    ? payload.data
    : (Array.isArray(payload) ? payload : []);
  const models = [];
  const seen = new Set();
  for (const item of items) {
    const id = typeof item?.id === "string" ? item.id.trim() : "";
    if (!id || seen.has(id) || isRuncomputerNonChatModel(id)) continue;
    seen.add(id);
    const board = priceBoard.get(id) ?? null;
    const reasoning = runcomputerReasoningFor(id);
    const knownFree = board ? board.free === true : false;
    models.push({
      id,
      name: board?.name || item?.name || item?.display_name || id,
      contextWindow: resolveContextWindowFromModel(item, contextFallbackFor(id)),
      maxTokens: resolveMaxTokensFromModel(item, RUNCOMPUTER_MAX_OUTPUT),
      inputModalities: runcomputerInputModalities(id),
      ...(reasoning ? { reasoning } : {}),
      ...(knownFree ? { free: true } : {}),
    });
  }
  return models;
}

/**
 * Load the live model list (`/v1/models`) and the homepage price board in
 * parallel. Both are required for a good catalog: the API names the models
 * that exist right now, while the price board names them and marks the free
 * ones. Either failing still yields a usable catalog from the other.
 */
export function createRuncomputerCatalogLoader({
  modelsUrl = process.env.DOCKYARD_RUNCOMPUTER_MODELS_ENDPOINT || DEFAULT_RUNCOMPUTER_MODELS_ENDPOINT,
  pricePageUrl = process.env.DOCKYARD_RUNCOMPUTER_PRICE_PAGE || DEFAULT_RUNCOMPUTER_PRICE_PAGE,
  fetchImpl = globalThis.fetch,
  cacheTtlMs = 5 * 60 * 1000,
  timeoutMs = 20_000,
  env = process.env,
} = {}) {
  let cached = null;
  let cachedAt = 0;
  return async function runcomputerCatalogLoader({ force = false, credential = null, accounts = null, signal = null } = {}) {
    const now = Date.now();
    if (!force && cached && now - cachedAt < cacheTtlMs) return cached;

    let token = credential?.apiKey ?? credential?.access ?? env?.RUNCOMPUTER_API_KEY ?? null;
    if (!token && Array.isArray(accounts)) {
      token = accounts.find((account) => account?.auth?.apiKey)?.auth?.apiKey ?? null;
    }

    let priceBoard = new Map();
    try {
      assertSecureEndpointUrl(pricePageUrl, "Runcomputer price page");
      const response = await fetchImpl(pricePageUrl, { signal: signal ?? AbortSignal.timeout(timeoutMs) });
      if (response?.ok) priceBoard = parseRuncomputerPriceBoard(await response.text());
    } catch {
      // Without the price board the catalog still lists the live models, just
      // without free markers and friendly names.
    }

    let liveError = null;
    if (token) {
      try {
        assertSecureEndpointUrl(modelsUrl, "Runcomputer models endpoint");
        const { body } = await fetchJson(modelsUrl, {
          method: "GET",
          headers: {
            accept: "application/json",
            authorization: `Bearer ${token}`,
          },
          ...(signal ? { signal } : {}),
        }, { timeoutMs, fetchImpl });
        const models = parseRuncomputerCatalog(body, priceBoard);
        if (models.length > 0) {
          cached = {
            models,
            source: "runcomputer_live_catalog",
            fetchedAt: new Date(now).toISOString(),
            diagnostics: priceBoard.size > 0
              ? []
              : ["未能读取 Runcomputer 价格页，免费标记可能不准确"],
          };
          cachedAt = now;
          return cached;
        }
        liveError = "Runcomputer 模型目录返回了空列表";
      } catch (error) {
        liveError = redactError(error);
      }
    }

    const fromBoard = [...priceBoard.values()]
      .filter((entry) => !isRuncomputerNonChatModel(entry.id))
      .map((entry) => {
        const reasoning = runcomputerReasoningFor(entry.id);
        return {
          id: entry.id,
          name: entry.name,
          contextWindow: contextFallbackFor(entry.id),
          maxTokens: RUNCOMPUTER_MAX_OUTPUT,
          inputModalities: runcomputerInputModalities(entry.id),
          ...(reasoning ? { reasoning } : {}),
          ...(entry.free ? { free: true } : {}),
        };
      });
    const models = fromBoard.length > 0
      ? fromBoard
      : [{ id: "deepseek-v4.1-flash-1214-free", name: "DeepSeek V4.1 Flash 1214 Free", contextWindow: 1_048_576, maxTokens: RUNCOMPUTER_MAX_OUTPUT, inputModalities: runcomputerInputModalities("deepseek-v4.1-flash-1214-free"), reasoning: runcomputerReasoningFor("deepseek-v4.1-flash-1214-free"), free: true }];
    cached = {
      models,
      source: "runcomputer_price_board_catalog",
      fetchedAt: new Date(now).toISOString(),
      diagnostics: [
        token
          ? `读取 Runcomputer 实时模型目录失败，以下为价格页模型：${liveError ?? "未知错误"}`
          : "尚未配置 Runcomputer API Key，以下为价格页模型；添加账号后会读取实时目录",
      ],
    };
    cachedAt = now;
    return cached;
  };
}

export function summarizeRuncomputerCandidate(candidate) {
  return {
    providerId: PROVIDER_ID,
    candidateId: candidate?.candidateId ?? "runcomputer-default",
    displayName: candidate?.displayName ?? "Runcomputer",
    email: candidate?.email ?? null,
    plan: candidate?.subscription?.plan ?? "Runcomputer 按量余额",
    quota: candidate?.quota ?? null,
  };
}

async function readSecret(secretStore, ref) {
  if (!secretStore || !ref) return null;
  try {
    if (typeof secretStore.read === "function") return await secretStore.read(ref);
    if (typeof secretStore.get === "function") return await secretStore.get(ref);
  } catch {
    // A missing secret is surfaced as an empty account rather than a crash.
  }
  return null;
}

/**
 * Runcomputer bills pay-as-you-go from a prepaid IDR balance. `/v1/credits`
 * reports the remaining money; it is not a quota window, so it travels as a
 * balance snapshot and the quota stays empty.
 */
async function fetchRuncomputerBalance({ apiKey, creditsUrl, meUrl, fetchImpl, timeoutMs, now = new Date() }) {
  const result = {
    balance: null,
    quota: createQuotaSnapshot({}),
    resources: {
      quotaSource: QUOTA_SOURCE,
      quotaAvailable: false,
      quotaDiagnostic: "余额在 Runcomputer 控制台查看",
      quotaUrl: QUOTA_URL,
    },
  };
  if (!apiKey) return result;
  try {
    // `/v1/me` reports the real wallet split into `balance_rp` +
    // `balance_bonus_rp`. Prefer it and fall back to `/v1/credits`
    // (`{ total_credits, total_usage }`) only when the wallet is unavailable,
    // so a normal refresh costs one lightweight GET.
    let amount = null;
    let currency = "IDR";
    try {
      assertSecureEndpointUrl(meUrl, "Runcomputer profile endpoint");
      const { body: meBody } = await fetchJson(meUrl, {
        method: "GET",
        headers: { accept: "application/json", authorization: `Bearer ${apiKey}` },
      }, { timeoutMs, fetchImpl });
      const meData = meBody?.data ?? meBody ?? null;
      if (meData && typeof meData === "object") {
        const base = Number(meData.balance_rp);
        const bonus = Number(meData.balance_bonus_rp);
        if (Number.isFinite(base) || Number.isFinite(bonus)) {
          const wallet = (Number.isFinite(base) ? base : 0) + (Number.isFinite(bonus) ? bonus : 0);
          if (Number.isFinite(wallet)) {
            amount = wallet;
            if (typeof meData.currency === "string" && meData.currency.length > 0) currency = meData.currency;
          }
        }
      }
    } catch {
      // Fall through to /v1/credits below.
    }
    if (amount === null) {
      assertSecureEndpointUrl(creditsUrl, "Runcomputer credits endpoint");
      const { body } = await fetchJson(creditsUrl, {
        method: "GET",
        headers: {
          accept: "application/json",
          authorization: `Bearer ${apiKey}`,
        },
      }, { timeoutMs, fetchImpl });
      const data = body?.data ?? body ?? {};
      if (typeof data.currency === "string" && data.currency.length > 0) currency = data.currency;
      const amountRaw = Number(data.remaining ?? data.total_credits ?? data.balance ?? NaN);
      amount = Number.isFinite(amountRaw) ? amountRaw : null;
    }
    if (amount !== null) {
      return {
        balance: createBalanceSnapshot({ amount, unit: currency, source: QUOTA_SOURCE, updatedAt: now.toISOString() }),
        quota: createQuotaSnapshot({}),
        resources: {
          quotaSource: QUOTA_SOURCE,
          quotaAvailable: true,
          quotaDiagnostic: `按量余额（${currency}）`,
          quotaUrl: QUOTA_URL,
        },
      };
    }
  } catch (error) {
    return {
      balance: null,
      quota: createQuotaSnapshot({}),
      resources: {
        quotaSource: QUOTA_SOURCE,
        quotaAvailable: false,
        quotaDiagnostic: `读取 Runcomputer 余额失败：${redactError(error)}`,
        quotaUrl: QUOTA_URL,
      },
    };
  }
  return result;
}

export class RuncomputerDriver {
  constructor({
    endpoint = process.env.DOCKYARD_RUNCOMPUTER_ENDPOINT || undefined,
    modelsUrl = process.env.DOCKYARD_RUNCOMPUTER_MODELS_ENDPOINT || DEFAULT_RUNCOMPUTER_MODELS_ENDPOINT,
    creditsUrl = process.env.DOCKYARD_RUNCOMPUTER_CREDITS_ENDPOINT || DEFAULT_RUNCOMPUTER_CREDITS_ENDPOINT,
    meUrl = process.env.DOCKYARD_RUNCOMPUTER_ME_ENDPOINT || DEFAULT_RUNCOMPUTER_ME_ENDPOINT,
    pricePageUrl = process.env.DOCKYARD_RUNCOMPUTER_PRICE_PAGE || DEFAULT_RUNCOMPUTER_PRICE_PAGE,
    catalogLoader = null,
    requestExecutor = null,
    fetchImpl = globalThis.fetch,
    env = process.env,
    homeDir = os.homedir(),
    timeoutMs = 20_000,
    quotaTimeoutMs = 20_000,
  } = {}) {
    this.endpoint = endpoint;
    this.modelsUrl = modelsUrl;
    this.creditsUrl = creditsUrl;
    this.meUrl = meUrl;
    this.pricePageUrl = pricePageUrl;
    this.fetchImpl = fetchImpl;
    this.env = env;
    this.homeDir = homeDir;
    this.timeoutMs = timeoutMs;
    this.quotaTimeoutMs = quotaTimeoutMs;
    this.catalogLoader = catalogLoader ?? createRuncomputerCatalogLoader({
      modelsUrl,
      pricePageUrl,
      fetchImpl,
      env,
    });
    this.requestExecutor = requestExecutor ?? createRuncomputerNativeExecutor({
      ...(endpoint ? { endpoint } : {}),
      fetchImpl,
      env,
    });
  }

  async discover() {
    const keys = discoverLocalRuncomputerKeys({ homeDir: this.homeDir, env: this.env });
    const candidates = keys.map((entry) => ({
      providerId: PROVIDER_ID,
      candidateId: `runcomputer:${entry.fingerprint}`,
      accountId: `runcomputer-${entry.fingerprint}`,
      displayName: entry.label,
      email: null,
      apiKey: entry.apiKey,
      source: entry.source,
      subscription: { plan: "Runcomputer 按量余额", status: "active" },
      resources: {
        quotaSource: QUOTA_SOURCE,
        quotaUrl: QUOTA_URL,
      },
    }));
    return {
      source: "runcomputer_local_credentials",
      candidates,
      diagnostics: candidates.length > 0
        ? []
        : ["未发现 RUNCOMPUTER_API_KEY；可在面板粘贴 Runcomputer API Key（rc_…）。"],
    };
  }

  async importAccount(candidate, context = {}) {
    const apiKey = String(candidate?.apiKey ?? "").trim();
    if (!apiKey) throw new ValidationError("请输入 Runcomputer API Key");
    const fingerprint = fingerprintApiKey(apiKey);
    const accountId = candidate?.accountId || `runcomputer-${fingerprint}`;
    const ref = createCredentialRef(PROVIDER_ID, accountId);
    if (context.secretStore) {
      await context.secretStore.write(ref, {
        type: "runcomputer_api_key",
        providerId: PROVIDER_ID,
        apiKey,
        displayName: candidate?.displayName || "Runcomputer",
      }).catch(() => {});
    }
    return createAccountRecord({
      accountId,
      providerId: PROVIDER_ID,
      displayName: candidate?.displayName || `Runcomputer Key (${maskApiKey(apiKey)})`,
      email: candidate?.email ?? null,
      auth: { kind: "runcomputer_api_key", credentialRef: ref },
      subscription: {
        plan: candidate?.subscription?.plan ?? "Runcomputer 按量余额",
        status: "active",
        expiresAt: null,
      },
      resources: {
        quotaSource: QUOTA_SOURCE,
        quotaUrl: QUOTA_URL,
        ...(candidate?.resources ?? {}),
      },
      health: { status: "healthy" },
    });
  }

  async importSource(source, context = {}) {
    const raw = typeof source === "string" ? source : (source?.apiKey ?? source?.key ?? source?.token ?? "");
    const apiKey = String(raw ?? "").trim();
    if (!apiKey) throw new ValidationError("请输入 Runcomputer API Key");
    const label = typeof source === "object" && typeof source?.label === "string" ? source.label.trim() : "";
    return [await this.importAccount({
      apiKey,
      source: "manual_api_key",
      displayName: label || `Runcomputer Key (${maskApiKey(apiKey)})`,
    }, context)];
  }

  async #apiKeyFor(account, context = {}) {
    const secret = await readSecret(context.secretStore, account?.auth?.credentialRef);
    if (secret?.apiKey) return secret.apiKey;
    const discovered = discoverLocalRuncomputerKeys({ homeDir: this.homeDir, env: this.env });
    return discovered[0]?.apiKey ?? null;
  }

  async refreshAccount(account, context = {}) {
    const apiKey = await this.#apiKeyFor(account, context);
    const now = context.now instanceof Date ? context.now : new Date();
    if (!apiKey) {
      return {
        health: {
          status: ACCOUNT_HEALTH.EXPIRED,
          lastCheckedAt: now.toISOString(),
          lastError: "Runcomputer API Key 未配置，请在面板粘贴 Key",
        },
      };
    }
    const snapshot = await fetchRuncomputerBalance({
      apiKey,
      creditsUrl: this.creditsUrl,
      meUrl: this.meUrl,
      fetchImpl: this.fetchImpl,
      timeoutMs: Math.min(this.quotaTimeoutMs, this.timeoutMs),
      now,
    });
    return {
      health: {
        status: ACCOUNT_HEALTH.HEALTHY,
        lastCheckedAt: now.toISOString(),
        lastError: null,
      },
      quota: snapshot.quota,
      ...(snapshot.balance ? { balance: snapshot.balance } : {}),
      resources: snapshot.resources,
    };
  }

  async getQuota(account, context = {}) {
    return this.refreshAccount(account, context);
  }

  async getCatalog(context = {}) {
    let credential = null;
    if (context?.secretStore && context?.accounts?.[0]?.auth?.credentialRef) {
      credential = await readSecret(context.secretStore, context.accounts[0].auth.credentialRef);
    }
    if (!credential) {
      const discovered = discoverLocalRuncomputerKeys({ homeDir: this.homeDir, env: this.env });
      if (discovered[0]) credential = { apiKey: discovered[0].apiKey };
    }
    return this.catalogLoader({
      force: Boolean(context?.force),
      credential,
      accounts: context?.accounts ?? null,
      signal: context?.signal ?? null,
    });
  }

  async invoke(request, invocation, context = {}) {
    return this.stream(request, invocation, context);
  }

  async stream(request, invocation, context = {}) {
    let credential = null;
    if (context.secretStore && invocation?.account?.auth?.credentialRef) {
      credential = await readSecret(context.secretStore, invocation.account.auth.credentialRef);
    }
    if (!credential) {
      const discovered = discoverLocalRuncomputerKeys({ homeDir: this.homeDir, env: this.env });
      if (discovered[0]) credential = { apiKey: discovered[0].apiKey };
    }
    return this.requestExecutor({
      request,
      account: invocation?.account ?? null,
      credential,
      signal: context.signal ?? null,
      attachments: context.attachments ?? invocation?.attachments ?? null,
    });
  }
}

export function createRuncomputerDriver(options = {}) {
  return new RuncomputerDriver(options);
}
