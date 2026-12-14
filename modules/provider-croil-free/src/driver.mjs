import { createCredentialRef } from "../../../packages/vault/src/index.mjs";
import { ACCOUNT_HEALTH, createAccountRecord, createQuotaSnapshot } from "../../../packages/core/src/index.mjs";
import { ValidationError } from "../../../packages/core/src/errors.mjs";
import {
  BUILTIN_CROLI_FREE_MODELS,
  CROLI_FREE_FALLBACK_BASE,
  CROLI_FREE_USER_AGENT,
  createCroliFreeNativeExecutor,
  discoverCroliProxy,
  fingerprintCroliKey,
  maskCroliKey,
  normalizeCroliProxyBaseUrl,
  parseCroliFreeCatalog,
  parseCroliProxyPaste,
} from "./native-transport.mjs";

const PROVIDER_ID = "croli-free";
const ACCOUNT_ID = "croli-free-local";

export function summarizeCroliFreeCandidate(candidate) {
  return {
    providerId: PROVIDER_ID,
    candidateId: candidate?.candidateId ?? ACCOUNT_ID,
    displayName: candidate?.displayName ?? "Croli Free",
    email: candidate?.email ?? null,
    plan: candidate?.subscription?.plan ?? "Croli 免费积分池",
    quota: candidate?.quota ?? null,
  };
}

const QUOTA_DIAGNOSTIC = "积分在 Croli 账号的签到池中消耗（ds.croli.net）；本地代理读不到真余额，下方仅显示经代理透传的累计已用（OpenAI 口径），不是积分余额";
const QUOTA_DIAGNOSTIC_DOWN = "积分在 Croli 账号的签到池中消耗（ds.croli.net）；本次未取到代理用量（代理未运行或网络不通），本地代理不提供积分余额查询";
const QUOTA_DIAGNOSTIC_INVALID = "积分在 Croli 账号的签到池中消耗（ds.croli.net）；代理返回的用量数据不可用，本地代理不提供积分余额查询";
const QUOTA_WINDOW_UNIT = "美元";

function numberOrNull(value) {
  const numeric = typeof value === "number" ? value : Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

/**
 * Read the account's cumulative usage from the OpenAI-compatible billing
 * endpoints the Croli relay passes through. NewAPI returns a placeholder
 * hard limit (100,000,000 USD) on the subscription endpoint, so it is not
 * used as a real cap: only the actually-accrued total_usage is shown, as a
 * "used so far" window rather than a remaining balance.
 */
export async function fetchCroliFreeUsage({ fetchImpl: fetchFn = fetch, userAgent = CROLI_FREE_USER_AGENT, baseUrl, token } = {}) {
  if (!baseUrl || !token) return { totalUsageUsd: null, reason: "missing-credentials" };
  const base = String(baseUrl).replace(/\/+$/u, "");
  const headers = {
    Accept: "application/json",
    "x-api-key": token,
    authorization: `Bearer ${token}`,
    "anthropic-version": "2023-06-01",
    "user-agent": userAgent,
  };
  try {
    const [subscription, usage] = await Promise.all([
      fetchFn(`${base}/v1/dashboard/billing/subscription`, {
        headers,
        signal: AbortSignal.timeout(15_000),
      }).then(async (response) => ({ ok: response.ok, body: await response.json().catch(() => null) }))
        .catch(() => ({ ok: false, body: null })),
      fetchFn(`${base}/v1/dashboard/billing/usage`, {
        headers,
        signal: AbortSignal.timeout(15_000),
      }).then(async (response) => ({ ok: response.ok, body: await response.json().catch(() => null) }))
        .catch(() => ({ ok: false, body: null })),
    ]);
    const totalUsage = numberOrNull(usage?.body?.total_usage);
    if (!usage.ok || totalUsage === null || totalUsage < 0) {
      return { totalUsageUsd: null, reason: usage.ok ? "invalid" : "down" };
    }
    return { totalUsageUsd: totalUsage / 100, reason: null, subscriptionOk: subscription.ok };
  } catch {
    return { totalUsageUsd: null, reason: "down" };
  }
}

function quotaResultFromUsage(usage, { updatedAt } = {}) {
  const now = updatedAt ?? new Date().toISOString();
  if (usage?.totalUsageUsd !== null && usage?.totalUsageUsd !== undefined) {
    return {
      quota: createQuotaSnapshot({
        unit: QUOTA_WINDOW_UNIT,
        source: "croli_free_billing_usage",
        windows: [{
          id: "croli-used",
          name: "已用",
          remaining: usage.totalUsageUsd,
          limit: null,
          unit: QUOTA_WINDOW_UNIT,
          updatedAt: now,
          source: "croli_free_billing_usage",
        }],
      }),
      resources: {
        quotaSource: "croli_free_billing_usage",
        quotaUsedUsd: usage.totalUsageUsd,
        quotaDiagnostic: QUOTA_DIAGNOSTIC,
      },
    };
  }
  return {
    quota: createQuotaSnapshot({ unit: "credits", source: "croli_free_credits" }),
    resources: {
      quotaSource: "croli_free_credits",
      quotaDiagnostic: usage?.reason === "down" || usage?.reason === "missing-credentials" ? QUOTA_DIAGNOSTIC_DOWN : QUOTA_DIAGNOSTIC_INVALID,
    },
  };
}

export function createCroliFreeCatalogLoader({
  fetchImpl = fetch,
  userAgent = CROLI_FREE_USER_AGENT,
  cacheTtlMs = 300_000,
  proxyResolver = null,
} = {}) {
  let cached = null;
  let cachedAt = 0;
  return async function croliFreeCatalogLoader({ force = false, credential = null, accounts = null } = {}) {
    const now = Date.now();
    if (!force && cached && now - cachedAt < cacheTtlMs) return cached;

    let token = credential?.apiKey ?? credential?.token ?? null;
    let base = credential?.baseUrl ?? null;
    if (!token || !base) {
      const discovered = await (proxyResolver ?? discoverCroliProxy)().catch(() => null);
      if (discovered) {
        token = token ?? discovered.token;
        base = base ?? discovered.baseUrl;
      }
      if (Array.isArray(accounts) && accounts[0]?.auth?.apiKey) token = token ?? accounts[0].auth.apiKey;
    }

    const fetchModels = async (targetBase, targetToken) => {
      if (!targetBase || !targetToken) return null;
      try {
        const response = await fetchImpl(`${String(targetBase).replace(/\/+$/u, "")}/v1/models`, {
          headers: {
            Accept: "application/json",
            "x-api-key": targetToken,
            authorization: `Bearer ${targetToken}`,
            "anthropic-version": "2023-06-01",
            "user-agent": userAgent,
          },
          signal: AbortSignal.timeout(20_000),
        });
        if (!response.ok) return null;
        const body = await response.json().catch(() => null);
        const models = parseCroliFreeCatalog(body);
        return models.length > 0 ? models : null;
      } catch {
        // Fall back to discovery or the built-in roster rather than reporting none.
        return null;
      }
    };

    let models = await fetchModels(base, token);
    if (!models) {
      const discovered = await (proxyResolver ?? discoverCroliProxy)().catch(() => null);
      if (discovered?.baseUrl) {
        const liveToken = discovered.token ?? token;
        if (discovered.baseUrl !== base || liveToken !== token) {
          models = await fetchModels(discovered.baseUrl, liveToken);
        }
      }
    }
    if (models) {
      cached = { models, source: "croli_free_live_catalog" };
      cachedAt = now;
      return cached;
    }

    cached = {
      models: BUILTIN_CROLI_FREE_MODELS.map((model) => ({ ...model })),
      source: "croli_free_builtin_catalog",
    };
    if (!token) cached.diagnostics = ["未发现 Croli 本地代理（需要 Croli 进程在跑且已登录），以下为内置模型表；启动 Croli 后可读取实时目录"];
    cachedAt = now;
    return cached;
  };
}

export class CroliFreeDriver {
  constructor({
    catalogLoader = null,
    requestExecutor = null,
    fetchImpl = fetch,
    env = process.env,
    proxyResolver = null,
  } = {}) {
    this.fetchImpl = fetchImpl;
    this.env = env;
    this.proxyResolver = proxyResolver ?? discoverCroliProxy;
    this.catalogLoader = catalogLoader ?? createCroliFreeCatalogLoader({ fetchImpl, proxyResolver: this.proxyResolver });
    this.requestExecutor = requestExecutor ?? createCroliFreeNativeExecutor({ fetchImpl, env, proxyResolver: this.proxyResolver });
  }

  async discover() {
    const discovered = await this.proxyResolver().catch(() => null);
    const envToken = this.env.CROLI_FREE_CODEX_KEY ?? this.env.ANTHROPIC_AUTH_TOKEN ?? null;
    const token = discovered?.token ?? envToken;
    const baseUrl = discovered?.baseUrl
      ?? normalizeCroliProxyBaseUrl(this.env.OPENAI_BASE_URL ?? this.env.ANTHROPIC_BASE_URL)
      ?? (process.platform === "darwin" ? CROLI_FREE_FALLBACK_BASE : null);
    if (!token || !baseUrl) {
      return {
        source: "croli_free_local_proxy",
        candidates: [],
        diagnostics: ["未发现 Croli 本地代理的注入凭据；请先打开 Croli 并登录（其 ACP 子进程会持有代理地址与令牌），或在下方粘贴 Croli 注入的环境变量整行 / 完整代理 URL / 代理令牌（含代理地址时才能在另一台机器上直接使用）。"],
      };
    }
    return {
      source: "croli_free_local_proxy",
      candidates: [{
        candidateId: `croli-free:${ACCOUNT_ID}`,
        accountId: ACCOUNT_ID,
        providerId: PROVIDER_ID,
        displayName: "Croli Free（本机代理）",
        apiKey: token,
        baseUrl,
        subscription: { plan: "Croli 免费积分池", status: "active" },
      }],
    };
  }

  async importAccount(candidate, context = {}) {
    const apiKey = String(candidate?.apiKey ?? candidate?.token ?? "").trim();
    const baseUrl = candidate?.baseUrl ?? CROLI_FREE_FALLBACK_BASE;
    const accountId = candidate?.accountId || ACCOUNT_ID;
    if (!apiKey) throw new ValidationError("Croli Free 代理令牌不可用；请先打开 Croli 并登录");
    const ref = createCredentialRef(PROVIDER_ID, accountId);
    if (context.secretStore) {
      await context.secretStore.write(ref, {
        type: "croli_free_proxy",
        providerId: PROVIDER_ID,
        apiKey,
        baseUrl,
        displayName: candidate?.displayName || "Croli Free",
      }).catch(() => {});
    }
    return createAccountRecord({
      accountId,
      providerId: PROVIDER_ID,
      displayName: candidate?.displayName || "Croli Free（本机代理）",
      email: candidate?.email ?? maskCroliKey(apiKey),
      auth: { kind: "api_key", credentialRef: ref },
      subscription: { plan: "Croli 免费积分池", status: "active", expiresAt: null },
      resources: {
        quotaSource: "croli_free_billing_usage",
        quotaDiagnostic: QUOTA_DIAGNOSTIC,
        proxyBase: baseUrl,
      },
      health: { status: ACCOUNT_HEALTH.HEALTHY },
    });
  }

  async importSource(source, context = {}) {
    const raw = typeof source === "string" ? source : (source?.apiKey ?? source?.key ?? source?.token ?? "");
    const explicitBase = typeof source === "object"
      ? normalizeCroliProxyBaseUrl(source?.baseUrl ?? source?.base_url ?? source?.proxyBase)
      : null;
    const pasted = parseCroliProxyPaste(String(raw ?? ""));
    const apiKey = String(pasted.token ?? raw ?? "").trim();
    if (!apiKey) throw new ValidationError("请输入 Croli Free 代理令牌（或粘贴 Croli 注入的环境变量整行 / 完整代理 URL）");
    const label = typeof source === "object" && typeof source?.label === "string" ? source.label.trim() : "";
    const baseUrl = explicitBase ?? pasted.baseUrl;
    return [await this.importAccount({
      apiKey,
      ...(baseUrl ? { baseUrl } : {}),
      accountId: `croli-free-${fingerprintCroliKey(apiKey)}`,
      source: "manual_proxy_token",
      displayName: label || `Croli Free (${maskCroliKey(apiKey)})`,
    }, context)];
  }

  async getActiveSession(context = {}) {
    const discovered = await this.discover(context);
    if (!discovered.candidates?.length) return null;
    const accounts = [];
    for (const candidate of discovered.candidates) {
      accounts.push(await this.importAccount(candidate, context));
    }
    return {
      status: "completed",
      providerId: PROVIDER_ID,
      instructions: "已自动导入本机 Croli Free 代理凭据。",
      accounts,
    };
  }

  async refreshAccount(account, context = {}) {
    let credential = null;
    if (context.secretStore && account?.auth?.credentialRef) {
      try {
        credential = await context.secretStore.read(account.auth.credentialRef);
      } catch {}
    }
    // The proxy coordinates rotate with each Croli launch; rediscover them
    // here so a stale base never parks the account for good, and persist the
    // rotated coordinates for auto-discovered local accounts so requests
    // don't hit the dead port first.
    const discovered = await this.proxyResolver().catch(() => null);
    if (
      discovered?.baseUrl
      && discovered?.token
      && context.secretStore
      && account?.auth?.credentialRef
      && credential?.source !== "manual_proxy_token"
      && (credential?.baseUrl !== discovered.baseUrl || credential?.apiKey !== discovered.token)
    ) {
      await context.secretStore.write(account.auth.credentialRef, {
        ...(credential ?? {}),
        type: "croli_free_proxy",
        providerId: PROVIDER_ID,
        apiKey: discovered.token,
        baseUrl: discovered.baseUrl,
        displayName: credential?.displayName || account?.displayName || "Croli Free",
      }).catch(() => {});
    }
    const baseUrl = discovered?.baseUrl ?? credential?.baseUrl ?? null;
    const token = discovered?.token ?? credential?.apiKey ?? null;
    const usage = await fetchCroliFreeUsage({ fetchImpl: this.fetchImpl, baseUrl, token });
    const quotaResult = quotaResultFromUsage(usage);
    return {
      health: {
        status: token ? ACCOUNT_HEALTH.HEALTHY : ACCOUNT_HEALTH.EXPIRED,
        lastCheckedAt: new Date().toISOString(),
      },
      quota: quotaResult.quota,
      resources: {
        ...(account?.resources ?? {}),
        ...(baseUrl ? { proxyBase: baseUrl } : {}),
        quotaSource: quotaResult.resources.quotaSource,
        quotaDiagnostic: quotaResult.resources.quotaDiagnostic,
        ...(quotaResult.resources.quotaUsedUsd !== undefined ? { quotaUsedUsd: quotaResult.resources.quotaUsedUsd } : {}),
      },
    };
  }

  async getQuota(account, context = {}) {
    let credential = null;
    if (context.secretStore && account?.auth?.credentialRef) {
      try {
        credential = await context.secretStore.read(account.auth.credentialRef);
      } catch {}
    }
    const discovered = await this.proxyResolver().catch(() => null);
    const baseUrl = discovered?.baseUrl ?? credential?.baseUrl ?? account?.resources?.proxyBase ?? null;
    const token = discovered?.token ?? credential?.apiKey ?? null;
    const usage = await fetchCroliFreeUsage({ fetchImpl: this.fetchImpl, baseUrl, token });
    const quotaResult = quotaResultFromUsage(usage);
    return {
      quota: quotaResult.quota,
      resources: {
        quotaSource: quotaResult.resources.quotaSource,
        quotaDiagnostic: quotaResult.resources.quotaDiagnostic,
        ...(quotaResult.resources.quotaUsedUsd !== undefined ? { quotaUsedUsd: quotaResult.resources.quotaUsedUsd } : {}),
        ...(baseUrl ? { proxyBase: baseUrl } : {}),
      },
    };
  }

  async getCatalog(context = {}) {
    let credential = null;
    const first = context.accounts?.[0];
    if (context.secretStore && first?.auth?.credentialRef) {
      try {
        credential = await context.secretStore.read(first.auth.credentialRef);
      } catch {}
    }
    return this.catalogLoader({
      force: Boolean(context?.force),
      credential,
      accounts: context?.accounts ?? null,
    });
  }

  async invoke(request, invocation, context = {}) {
    return this.stream(request, invocation, context);
  }

  async stream(request, invocation, context = {}) {
    let credential = null;
    if (context.secretStore && invocation?.account?.auth?.credentialRef) {
      try {
        credential = await context.secretStore.read(invocation.account.auth.credentialRef);
      } catch {}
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

export function createCroliFreeDriver(options = {}) {
  return new CroliFreeDriver(options);
}

export { parseCroliFreeCatalog };
