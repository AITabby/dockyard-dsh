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
  parseCroliFreeCatalog,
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

    if (token && base) {
      try {
        const response = await fetchImpl(`${String(base).replace(/\/+$/u, "")}/v1/models`, {
          headers: {
            Accept: "application/json",
            "x-api-key": token,
            authorization: `Bearer ${token}`,
            "anthropic-version": "2023-06-01",
            "user-agent": userAgent,
          },
          signal: AbortSignal.timeout(20_000),
        });
        if (response.ok) {
          const body = await response.json().catch(() => null);
          const models = parseCroliFreeCatalog(body);
          if (models.length > 0) {
            cached = { models, source: "croli_free_live_catalog" };
            cachedAt = now;
            return cached;
          }
        }
      } catch {
        // Fall back to the built-in roster rather than reporting none.
      }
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
    const baseUrl = discovered?.baseUrl ?? CROLI_FREE_FALLBACK_BASE;
    if (!token) {
      return {
        source: "croli_free_local_proxy",
        candidates: [],
        diagnostics: ["未发现 Croli 本地代理的注入凭据；请先打开 Croli 并登录（其 ACP 子进程会持有代理地址与令牌），或在面板粘贴代理令牌。"],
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
        quotaSource: "croli_free_credits",
        quotaAvailable: false,
        quotaDiagnostic: "积分在 Croli 账号的签到池中消耗（ds.croli.net）；本地代理不提供余额查询",
        proxyBase: baseUrl,
      },
      health: { status: ACCOUNT_HEALTH.HEALTHY },
    });
  }

  async importSource(source, context = {}) {
    const raw = typeof source === "string" ? source : (source?.apiKey ?? source?.key ?? source?.token ?? "");
    const apiKey = String(raw ?? "").trim();
    if (!apiKey) throw new ValidationError("请输入 Croli Free 代理令牌（或先打开 Croli 登录后点自动导入）");
    const label = typeof source === "object" && typeof source?.label === "string" ? source.label.trim() : "";
    return [await this.importAccount({
      apiKey,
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
    // here so a stale base never parks the account for good.
    const discovered = await this.proxyResolver().catch(() => null);
    const baseUrl = discovered?.baseUrl ?? credential?.baseUrl ?? null;
    const token = discovered?.token ?? credential?.apiKey ?? null;
    return {
      health: {
        status: token ? ACCOUNT_HEALTH.HEALTHY : ACCOUNT_HEALTH.EXPIRED,
        lastCheckedAt: new Date().toISOString(),
      },
      quota: createQuotaSnapshot({ unit: "credits", source: "croli_free_credits" }),
      resources: {
        ...(account?.resources ?? {}),
        proxyBase: baseUrl,
      },
    };
  }

  async getQuota(account, context = {}) {
    return {
      quota: createQuotaSnapshot({ unit: "credits", source: "croli_free_credits" }),
      resources: {
        quotaSource: "croli_free_credits",
        quotaDiagnostic: "积分在 Croli 账号的签到池中消耗；接口未提供余额查询",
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
