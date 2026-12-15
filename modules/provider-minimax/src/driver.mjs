import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createCredentialRef } from "../../../packages/vault/src/index.mjs";
import { createAccountRecord, createQuotaSnapshot } from "../../../packages/core/src/contracts.mjs";
import { ValidationError } from "../../../packages/core/src/errors.mjs";
import {
  assertSecureEndpointUrl,
  beijingDayKey,
  dailyCheckinDecision,
  fetchJson,
  redactError,
  resolveContextWindowFromModel,
  resolveMaxTokensFromModel,
  selectPrimaryQuotaWindow,
} from "../../../packages/providers/src/provider-utils.mjs";
import { nativeProviderError } from "../../../packages/providers/src/native-transport.mjs";
import {
  DEFAULT_MINIMAX_CHAT_ENDPOINT,
  DEFAULT_MINIMAX_MODELS_ENDPOINT,
  DEFAULT_MINIMAX_QUOTA_ENDPOINT,
  createMinimaxNativeExecutor,
} from "./native-transport.mjs";
import {
  claimMinimaxCodeDailyCheckin,
  loadMinimaxCodeSessions,
  persistMinimaxCodeSession,
  refreshMinimaxCodeSession,
} from "./minimax-code-auth.mjs";

const PROVIDER_ID = "minimax";
const TOKEN_PLAN_DOCS_URL = "https://platform.minimaxi.com/docs/token-plan/faq";
const QUOTA_SOURCE = "minimax_token_plan";

export const MINIMAX_REASONING = Object.freeze({
  efforts: Object.freeze([
    Object.freeze({ id: "low", name: "Low" }),
    Object.freeze({ id: "medium", name: "Medium", default: true }),
    Object.freeze({ id: "high", name: "High" }),
    Object.freeze({ id: "xhigh", name: "Extra High" }),
    Object.freeze({ id: "max", name: "Max" }),
  ]),
  defaultEffort: "medium",
});

const TEXT_IMAGE = Object.freeze(["text", "image"]);
const TEXT_ONLY = Object.freeze(["text"]);

function model(id, name, contextWindow, maxTokens, inputModalities, reasoning = null) {
  return Object.freeze({
    id,
    name,
    contextWindow,
    maxTokens,
    inputModalities,
    ...(reasoning ? { reasoning } : {}),
  });
}

/**
 * MiniMax Code publishes these models and their limits in the local catalog it
 * syncs. `/v1/models` only carries ids, so keep the size/modality/thinking
 * facts here as the fallback for rows the API returns without metadata.
 */
export const BUILTIN_MINIMAX_MODELS = Object.freeze([
  model("MiniMax-M4", "MiniMax-M4", 1_000_000, 128_000, TEXT_IMAGE, MINIMAX_REASONING),
  model("DeepSeek-Flash", "DeepSeek-Flash-1214", 1_000_000, 128_000, TEXT_IMAGE, MINIMAX_REASONING),
  model("MiniMax-M3.1-Flash", "MiniMax-M3.1-Flash", 1_000_000, 128_000, TEXT_IMAGE, MINIMAX_REASONING),
  model("MiniMax-M3", "MiniMax-M3", 1_000_000, 128_000, TEXT_IMAGE, MINIMAX_REASONING),
]);

const LEGACY_MINIMAX_MODELS = Object.freeze([
  model("MiniMax-M2.7", "MiniMax-M2.7", 204_800, 131_072, TEXT_ONLY),
  model("MiniMax-M2.7-highspeed", "MiniMax-M2.7-highspeed", 204_800, 131_072, TEXT_ONLY),
  model("MiniMax-M2.5", "MiniMax-M2.5", 204_800, 131_072, TEXT_ONLY),
  model("MiniMax-M2.5-highspeed", "MiniMax-M2.5-highspeed", 204_800, 131_072, TEXT_ONLY),
  model("MiniMax-M2.1", "MiniMax-M2.1", 204_800, 131_072, TEXT_ONLY),
  model("MiniMax-M2.1-highspeed", "MiniMax-M2.1-highspeed", 204_800, 131_072, TEXT_ONLY),
  model("MiniMax-M2", "MiniMax-M2", 204_800, 131_072, TEXT_ONLY),
]);

const MINIMAX_MODEL_REGISTRY = new Map(
  [...BUILTIN_MINIMAX_MODELS, ...LEGACY_MINIMAX_MODELS].map((entry) => [entry.id, entry]),
);

function cloneModel(entry) {
  return {
    id: entry.id,
    name: entry.name,
    contextWindow: entry.contextWindow,
    maxTokens: entry.maxTokens,
    inputModalities: [...entry.inputModalities],
    ...(entry.reasoning ? { reasoning: MINIMAX_REASONING } : {}),
  };
}

function reasoningFamilyFor(id) {
  return /^(?:MiniMax-M[34](?:[.-]|$)|DeepSeek-)/i.test(String(id ?? "")) ? MINIMAX_REASONING : null;
}

function fingerprintApiKey(apiKey) {
  return createHash("sha256").update(String(apiKey)).digest("hex").slice(0, 16);
}

function maskApiKey(apiKey) {
  const value = String(apiKey ?? "");
  if (value.length <= 10) return "****";
  return `${value.slice(0, 6)}…${value.slice(-4)}`;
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
 * Read `MINIMAX_CN_API_KEY` from DSH's credential file without a YAML
 * dependency. The file stores refs as either `REF: value` or a small block
 * with a `value:` child; both forms are accepted, and only this provider's ref
 * is returned.
 */
export function discoverMinimaxKeysFromDshCredentials(rawText) {
  const entries = [];
  if (typeof rawText !== "string" || !rawText.trim()) return entries;
  let currentRef = null;
  let currentValue = null;
  const flush = () => {
    if (currentRef === "MINIMAX_CN_API_KEY" && currentValue) {
      entries.push({ ref: currentRef, apiKey: currentValue });
    }
    currentRef = null;
    currentValue = null;
  };
  for (const line of rawText.split(/\r?\n/)) {
    const inline = line.match(/^\s{2}([A-Za-z0-9_.-]+):\s*(\S.+?)\s*$/);
    if (inline) {
      flush();
      if (inline[1] === "MINIMAX_CN_API_KEY") {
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
    if (currentRef === "MINIMAX_CN_API_KEY") {
      const value = line.match(/^\s{4}value:\s*(.+?)\s*$/);
      if (value) currentValue = stripYamlQuotes(value[1]);
    }
  }
  flush();
  return entries.filter((entry) => entry.apiKey.length > 0);
}

export function discoverLocalMinimaxKeys({ homeDir = os.homedir(), env = process.env } = {}) {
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
      label: label || `MiniMax Key (${maskApiKey(trimmed)})`,
    });
  };

  if (typeof env?.MINIMAX_CN_API_KEY === "string") {
    add(env.MINIMAX_CN_API_KEY, "env:MINIMAX_CN_API_KEY", `Env MINIMAX_CN_API_KEY (${maskApiKey(env.MINIMAX_CN_API_KEY)})`);
  }

  try {
    const dshHome = typeof env?.DSH_HOME === "string" && env.DSH_HOME.trim().length > 0
      ? env.DSH_HOME
      : path.join(homeDir, ".dsh");
    const credentialPath = path.join(dshHome, ".credentials.yaml");
    if (existsSync(credentialPath)) {
      const raw = readFileSync(credentialPath, "utf8");
      for (const item of discoverMinimaxKeysFromDshCredentials(raw)) {
        add(item.apiKey, `dsh_credentials:${item.ref}`, `DSH ${item.ref} (${maskApiKey(item.apiKey)})`);
      }
    }
  } catch {
    // Discovery is best-effort; the panel can always accept a pasted key.
  }
  return discovered;
}

export function parseMinimaxCatalog(data) {
  const list = Array.isArray(data?.data) ? data.data : (Array.isArray(data) ? data : []);
  const models = [];
  const seen = new Set();
  for (const item of list) {
    const id = typeof item?.id === "string" ? item.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const known = MINIMAX_MODEL_REGISTRY.get(id) ?? null;
    const reasoning = known?.reasoning ?? reasoningFamilyFor(id);
    models.push({
      id,
      name: typeof known?.name === "string" && known.name.length > 0
        ? known.name
        : (typeof item?.display_name === "string" && item.display_name.length > 0
          ? item.display_name
          : (typeof item?.name === "string" && item.name.length > 0 ? item.name : id)),
      contextWindow: resolveContextWindowFromModel(item, known?.contextWindow ?? 128_000),
      maxTokens: resolveMaxTokensFromModel(item, known?.maxTokens ?? 32_768),
      inputModalities: [...(known?.inputModalities ?? ["text"])],
      ...(reasoning ? { reasoning: MINIMAX_REASONING } : {}),
    });
  }
  return models.length > 0 ? { models, source: "minimax_live_catalog" } : null;
}

export function createMinimaxCatalogLoader({
  modelsUrl = process.env.DOCKYARD_MINIMAX_MODELS_ENDPOINT || DEFAULT_MINIMAX_MODELS_ENDPOINT,
  fetchImpl = globalThis.fetch,
  cacheTtlMs = 300_000,
  timeoutMs = 20_000,
  env = process.env,
} = {}) {
  let cached = null;
  let cachedAt = 0;
  return async function minimaxCatalogLoader({ force = false, credential = null, accounts = null, signal = null } = {}) {
    const now = Date.now();
    if (!force && cached && now - cachedAt < cacheTtlMs) return cached;

    let token = credential?.apiKey ?? credential?.access ?? env?.MINIMAX_CN_API_KEY ?? null;
    if (!token && Array.isArray(accounts)) {
      token = accounts.find((account) => account?.auth?.apiKey)?.auth?.apiKey ?? null;
    }
    let liveError = null;
    if (token) {
      try {
        assertSecureEndpointUrl(modelsUrl, "MiniMax models endpoint");
        const { body } = await fetchJson(modelsUrl, {
          method: "GET",
          headers: {
            accept: "application/json",
            authorization: `Bearer ${token}`,
          },
          ...(signal ? { signal } : {}),
        }, { timeoutMs, fetchImpl });
        const parsed = parseMinimaxCatalog(body);
        if (parsed) {
          cached = parsed;
          cachedAt = now;
          return cached;
        }
        liveError = "MiniMax 模型目录返回了空的模型列表";
      } catch (error) {
        liveError = redactError(error);
      }
    }

    cached = {
      models: BUILTIN_MINIMAX_MODELS.map(cloneModel),
      source: "minimax_builtin_catalog",
      diagnostics: [
        token
          ? `实时模型目录读取失败，以下为默认模型：${liveError ?? "未知错误"}`
          : "尚未配置 MiniMax API Key，以下为默认模型；添加账号后可读取实时目录",
      ],
    };
    cachedAt = now;
    return cached;
  };
}

function finiteNumber(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || value.trim() === "") return null;
  const parsed = Number(value.replace(/%$/, ""));
  return Number.isFinite(parsed) ? parsed : null;
}

function isoFromEpoch(value) {
  const numeric = finiteNumber(value);
  if (numeric === null || numeric <= 0) return null;
  const date = new Date(numeric < 10_000_000_000 ? numeric * 1000 : numeric);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * The token-plan usage endpoint reports 5-hour and weekly windows as remaining
 * percentages. A status of 3 means "no limit" (Scale has no 5-hour limit), so
 * that window is omitted instead of being drawn as 100% used or unused.
 */
export function minimaxQuotaWindows(data, { now = new Date() } = {}) {
  const entries = Array.isArray(data?.model_remains) ? data.model_remains : [];
  const general = entries.find((entry) => entry?.model_name === "general") ?? entries[0];
  if (!general || typeof general !== "object") return [];
  const windows = [];

  const pushWindow = ({ id, name, remainingPercent, usedPercent, status, resetAt, primary = false }) => {
    const statusNumber = finiteNumber(status);
    if (statusNumber === 3) return;
    let remaining = finiteNumber(remainingPercent);
    if (remaining === null) {
      const used = finiteNumber(usedPercent);
      if (used !== null) remaining = 100 - used;
    }
    if (remaining === null && statusNumber === 2) remaining = 0;
    if (remaining === null) return;
    windows.push({
      id,
      name,
      ...(primary ? { primary: true } : {}),
      remaining: Math.max(0, Math.min(100, remaining)),
      limit: 100,
      unit: "percent",
      resetAt: isoFromEpoch(resetAt),
      updatedAt: now.toISOString(),
      source: QUOTA_SOURCE,
    });
  };

  pushWindow({
    id: "minimax:5h",
    name: "5 小时窗口额度",
    remainingPercent: general.current_interval_remaining_percent,
    usedPercent: general.current_interval_used_percent,
    status: general.current_interval_status,
    resetAt: general.end_time,
  });
  pushWindow({
    id: "minimax:weekly",
    name: "周度额度",
    remainingPercent: general.current_weekly_remaining_percent,
    usedPercent: general.current_weekly_used_percent,
    status: general.current_weekly_status,
    resetAt: general.weekly_end_time,
    // Weekly is the common gate: Scale has no 5-hour limit, and on the lower
    // tiers the flagship M4/DeepSeek models consume only weekly quota.
    primary: true,
  });
  return windows;
}

function quotaBaseError(data) {
  const status = finiteNumber(data?.base_resp?.status_code);
  if (status === null || status === 0) return null;
  return String(data?.base_resp?.status_msg || `MiniMax quota API returned ${status}`);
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

export class MinimaxDriver {
  constructor({
    catalogLoader = null,
    requestExecutor = null,
    fetchImpl = globalThis.fetch,
    env = process.env,
    homeDir = os.homedir(),
    endpoint = env?.DOCKYARD_MINIMAX_ENDPOINT || DEFAULT_MINIMAX_CHAT_ENDPOINT,
    modelsUrl = env?.DOCKYARD_MINIMAX_MODELS_ENDPOINT || DEFAULT_MINIMAX_MODELS_ENDPOINT,
    quotaUrl = env?.DOCKYARD_MINIMAX_QUOTA_ENDPOINT || DEFAULT_MINIMAX_QUOTA_ENDPOINT,
    quotaTimeoutMs = 20_000,
    minimaxCodeSessionsLoader = null,
  } = {}) {
    this.fetchImpl = fetchImpl;
    this.env = env;
    this.homeDir = homeDir;
    this.quotaUrl = quotaUrl;
    this.quotaTimeoutMs = quotaTimeoutMs;
    this.catalogLoader = catalogLoader ?? createMinimaxCatalogLoader({
      modelsUrl,
      fetchImpl,
      env,
    });
    this.requestExecutor = requestExecutor ?? createMinimaxNativeExecutor({ fetchImpl, env, endpoint });
    this.minimaxCodeSessionsLoader = minimaxCodeSessionsLoader
      ?? (() => loadMinimaxCodeSessions({ homeDir, env }));
  }

  async #secretFor(account, context = {}) {
    return readSecret(context.secretStore, account?.auth?.credentialRef);
  }

  async discover() {
    const keys = discoverLocalMinimaxKeys({ homeDir: this.homeDir, env: this.env });
    const candidates = keys.map((entry) => ({
      providerId: PROVIDER_ID,
      candidateId: `minimax:${entry.fingerprint}`,
      accountId: `minimax-${entry.fingerprint}`,
      displayName: entry.label,
      email: null,
      apiKey: entry.apiKey,
      source: entry.source,
      subscription: { plan: "MiniMax 订阅套餐", status: "active" },
      resources: { quotaSource: QUOTA_SOURCE, quotaUrl: TOKEN_PLAN_DOCS_URL },
    }));
    return {
      source: "minimax_local_credentials",
      candidates,
      diagnostics: candidates.length > 0
        ? []
        : ["未发现 MINIMAX_CN_API_KEY；可在面板粘贴 MiniMax 订阅 Key（sk-cp-…）。"],
    };
  }

  async importAccount(candidate, context = {}) {
    const apiKey = String(candidate?.apiKey ?? "").trim();
    if (!apiKey) throw new ValidationError("请输入 MiniMax API Key");
    const fingerprint = fingerprintApiKey(apiKey);
    const accountId = candidate?.accountId || `minimax-${fingerprint}`;
    const ref = createCredentialRef(PROVIDER_ID, accountId);
    if (context.secretStore) {
      await context.secretStore.write(ref, {
        type: "minimax_api_key",
        providerId: PROVIDER_ID,
        apiKey,
        displayName: candidate?.displayName || "MiniMax",
      }).catch(() => {});
    }
    return createAccountRecord({
      accountId,
      providerId: PROVIDER_ID,
      displayName: candidate?.displayName || `MiniMax Key (${maskApiKey(apiKey)})`,
      email: candidate?.email ?? null,
      auth: { kind: "api_key", credentialRef: ref },
      subscription: {
        plan: candidate?.subscription?.plan ?? "MiniMax 订阅套餐",
        status: candidate?.subscription?.status ?? "active",
        expiresAt: null,
      },
      resources: {
        quotaSource: QUOTA_SOURCE,
        quotaUrl: TOKEN_PLAN_DOCS_URL,
        ...(candidate?.resources ?? {}),
      },
      health: { status: "healthy" },
    });
  }

  async importSource(source, context = {}) {
    const raw = typeof source === "string" ? source : (source?.apiKey ?? source?.key ?? source?.token ?? "");
    const apiKey = String(raw ?? "").trim();
    if (!apiKey) throw new ValidationError("请输入 MiniMax API Key");
    const label = typeof source === "object" && typeof source?.label === "string" ? source.label.trim() : "";
    return [await this.importAccount({
      apiKey,
      source: "manual_api_key",
      displayName: label || `MiniMax Key (${maskApiKey(apiKey)})`,
    }, context)];
  }

  async refreshAccount(account, context = {}) {
    const secret = await this.#secretFor(account, context);
    const now = context.now instanceof Date ? context.now : new Date();
    // MiniMax Code's daily check-in (a week of daily credits, more on days 4
    // and 7) belongs to the desktop app's own OAuth login, not to the Token
    // Plan API key this provider uses. It resets at 00:00 Beijing time, so the
    // 5-minute quota refresh only checks on the first refresh after the date
    // changes — once today is claimed, nothing else is sent that day.
    const dayKey = beijingDayKey(now);
    const previousCheckin = account?.resources?.checkin ?? null;
    let checkin = null;
    if (this.minimaxCodeSessionsLoader && dailyCheckinDecision(previousCheckin, now).action === "check") {
      try {
        const sessions = this.minimaxCodeSessionsLoader() ?? [];
        let session = sessions.find((item) => item?.region === "cn") ?? sessions[0] ?? null;
        if (session) {
          // The access token is short-lived (about 4 h); without a refresh the
          // check-in would stop working the next day. Refresh ahead of expiry
          // with the same rotating refresh token the desktop app stores.
          if (session.expiresAtMs && session.expiresAtMs <= now.getTime() + 5 * 60 * 1000) {
            try {
              const refreshed = await refreshMinimaxCodeSession({
                session,
                fetchImpl: this.fetchImpl,
                timeoutMs: Math.min(this.quotaTimeoutMs, 20_000),
                now,
                env: this.env,
              });
              persistMinimaxCodeSession(session, refreshed);
              session = { ...session, ...refreshed };
            } catch (error) {
              if (error?.authExpired) {
                const nextCheckAt = new Date(now.getTime() + 30 * 60 * 1000).toISOString();
                checkin = {
                  active: false,
                  checkedIn: false,
                  claimed: false,
                  dayKey,
                  nextCheckAt,
                  updatedAt: now.toISOString(),
                  error: redactError(error),
                };
                session = null;
              }
              // Any other refresh failure: still try the check-in with the
              // existing token if it hasn't expired yet.
            }
          }
        }
        if (session) {
          const status = await claimMinimaxCodeDailyCheckin({
            session,
            fetchImpl: this.fetchImpl,
            timeoutMs: Math.min(this.quotaTimeoutMs, 15_000),
            now,
          });
          checkin = { ...status, dayKey, updatedAt: now.toISOString() };
          if (!checkin.checkedIn) {
            checkin.nextCheckAt = new Date(now.getTime() + 30 * 60 * 1000).toISOString();
          }
        } else if (!checkin) {
          checkin = {
            active: false,
            checkedIn: false,
            claimed: false,
            dayKey,
            nextCheckAt: new Date(now.getTime() + 30 * 60 * 1000).toISOString(),
            updatedAt: now.toISOString(),
            error: "未找到 MiniMax Code 登录态，请先打开 MiniMax Code 登录",
          };
        }
      } catch (error) {
        checkin = {
          active: false,
          checkedIn: false,
          claimed: false,
          dayKey,
          nextCheckAt: new Date(now.getTime() + 30 * 60 * 1000).toISOString(),
          updatedAt: now.toISOString(),
          error: redactError(error),
        };
      }
    }
    return {
      health: {
        status: secret?.apiKey ? "healthy" : "expired",
        lastCheckedAt: now.toISOString(),
      },
      ...(checkin || previousCheckin
        ? { resources: { checkin: checkin ?? previousCheckin } }
        : {}),
    };
  }

  async getQuota(account, context = {}) {
    const now = context.now instanceof Date ? context.now : new Date();
    const secret = await this.#secretFor(account, context);
    const apiKey = secret?.apiKey ?? null;
    if (!apiKey) {
      return {
        quota: createQuotaSnapshot({ source: QUOTA_SOURCE, updatedAt: now }),
        resources: {
          quotaSource: QUOTA_SOURCE,
          quotaUrl: TOKEN_PLAN_DOCS_URL,
          quotaDiagnostic: "还没有配置 MiniMax API Key",
        },
      };
    }

    const empty = (diagnostic) => ({
      quota: createQuotaSnapshot({ source: QUOTA_SOURCE, updatedAt: now }),
      resources: {
        quotaSource: QUOTA_SOURCE,
        quotaUrl: TOKEN_PLAN_DOCS_URL,
        ...(diagnostic ? { quotaDiagnostic: diagnostic } : {}),
      },
    });

    try {
      assertSecureEndpointUrl(this.quotaUrl, "MiniMax quota endpoint");
      const { body } = await fetchJson(this.quotaUrl, {
        method: "GET",
        headers: {
          accept: "application/json",
          authorization: `Bearer ${apiKey}`,
        },
        ...(context.signal ? { signal: context.signal } : {}),
      }, {
        timeoutMs: this.quotaTimeoutMs,
        fetchImpl: this.fetchImpl,
      });
      const baseError = quotaBaseError(body);
      if (baseError) return empty(`MiniMax 额度接口返回错误：${baseError}`);
      const windows = minimaxQuotaWindows(body, { now });
      if (windows.length === 0) {
        return empty("MiniMax 未返回 5 小时或周度套餐窗口；如果这是按量计费 API Key，则没有订阅额度");
      }
      const primary = windows.find((window) => window.primary === true) ?? selectPrimaryQuotaWindow(windows);
      return {
        quota: createQuotaSnapshot({
          remaining: primary.remaining,
          limit: primary.limit,
          unit: primary.unit,
          resetAt: primary.resetAt,
          windows,
          updatedAt: now,
          source: QUOTA_SOURCE,
        }),
        resources: {
          quotaSource: QUOTA_SOURCE,
          quotaUrl: TOKEN_PLAN_DOCS_URL,
        },
      };
    } catch (error) {
      if (error?.status === 401 || error?.status === 403 || error?.authExpired || error?.authForbidden) {
        throw nativeProviderError(PROVIDER_ID, `MiniMax 拒绝了额度请求（${error.status ?? "认证失败"}）`, {
          status: error.status,
          body: error,
        });
      }
      return empty(`读取 MiniMax 额度失败：${redactError(error)}`);
    }
  }

  async getCatalog(context = {}) {
    const accounts = Array.isArray(context.accounts) ? context.accounts : [];
    const account = accounts.find((item) => item?.accountId === context.accountId) ?? accounts[0] ?? null;
    const credential = account ? await this.#secretFor(account, context) : null;
    return this.catalogLoader({
      force: Boolean(context?.force),
      credential,
      accounts,
      signal: context?.signal ?? null,
    });
  }

  async invoke(request, invocation, context = {}) {
    return this.stream(request, invocation, context);
  }

  async stream(request, invocation, context = {}) {
    const credential = await this.#secretFor(invocation?.account ?? null, context);
    return this.requestExecutor({
      request,
      account: invocation?.account ?? null,
      credential,
      signal: context.signal ?? null,
      attachments: context.attachments ?? invocation?.attachments ?? null,
    });
  }
}

export function summarizeMinimaxCandidate(candidate) {
  return {
    providerId: PROVIDER_ID,
    candidateId: candidate?.candidateId ?? "minimax",
    accountId: candidate?.accountId ?? null,
    displayName: candidate?.displayName ?? "MiniMax",
    email: candidate?.email ?? null,
    plan: candidate?.subscription?.plan ?? "MiniMax 订阅套餐",
    quota: candidate?.quota ?? null,
  };
}

export function createMinimaxDriver(options = {}) {
  return new MinimaxDriver(options);
}
