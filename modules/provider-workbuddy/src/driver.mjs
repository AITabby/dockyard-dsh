import os from "node:os";

import { createCredentialRef } from "../../../packages/vault/src/index.mjs";
import { createAccountRecord, createQuotaSnapshot } from "../../../packages/core/src/contracts.mjs";
import { ValidationError } from "../../../packages/core/src/errors.mjs";
import {
  assertSecureEndpointUrl,
  beijingDayKey,
  beijingNextMidnight,
  dailyCheckinDecision,
  fetchJson,
  redactError,
} from "../../../packages/providers/src/provider-utils.mjs";
import { nativeProviderError } from "../../../packages/providers/src/native-transport.mjs";
import {
  WORKBUDDY_CHECKIN_PATH,
  WORKBUDDY_CHECKIN_STATUS_PATH,
  WORKBUDDY_CN_BASE_URL,
  WORKBUDDY_CN_CATALOG_URL,
  WORKBUDDY_CREDITS_PATH,
  loadWorkBuddyDesktopSession,
  normalizeWorkBuddySession,
  refreshWorkBuddySession,
  workbuddyBillingHeaders,
  workbuddyCatalogHeaders,
  workbuddyCheckinHeaders,
} from "./workbuddy-auth.mjs";
import { createWorkBuddyNativeExecutor } from "./native-transport.mjs";

const PROVIDER_ID = "workbuddy";
const QUOTA_SOURCE = "workbuddy_credits";
const QUOTA_URL = "https://www.workbuddy.cn/profile/plans-usage";
const REFRESH_WINDOW_MS = 5 * 60 * 1000;

const EFFORT_NAMES = Object.freeze({
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
});

function modelEntry({ id, name, contextWindow, maxTokens, inputModalities, reasoning, description = null }) {
  return Object.freeze({
    id,
    name,
    contextWindow,
    maxTokens,
    inputModalities,
    ...(reasoning ? { reasoning } : {}),
    ...(description ? { description } : {}),
  });
}

function reasoningEfforts(levels, defaultEffort) {
  const efforts = [];
  for (const level of levels) {
    if (!Object.hasOwn(EFFORT_NAMES, level)) continue;
    efforts.push({ id: level, name: EFFORT_NAMES[level] });
  }
  if (efforts.length === 0) return null;
  const resolvedDefault = efforts.some((effort) => effort.id === defaultEffort)
    ? defaultEffort
    : (efforts.find((effort) => effort.id === "medium")?.id ?? efforts[0].id);
  return { efforts, defaultEffort: resolvedDefault };
}

const TEXT_IMAGE = Object.freeze(["text", "image"]);

export const BUILTIN_WORKBUDDY_MODELS = Object.freeze([
  modelEntry({
    id: "deepseek-v4.1-flash",
    name: "DeepSeek-V4.1-Flash",
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    inputModalities: TEXT_IMAGE,
    reasoning: reasoningEfforts(["low", "high", "max"], "high"),
  }),
  modelEntry({
    id: "deepseek-v4-pro",
    name: "DeepSeek-V4-Pro",
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    inputModalities: TEXT_IMAGE,
    reasoning: reasoningEfforts(["high", "xhigh"], "high"),
  }),
  modelEntry({
    id: "minimax-m4",
    name: "MiniMax-M4",
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    inputModalities: TEXT_IMAGE,
    reasoning: reasoningEfforts(["low", "medium", "high", "xhigh", "max"], "high"),
  }),
  modelEntry({
    id: "glm-5.4",
    name: "GLM-5.4",
    contextWindow: 1_000_000,
    maxTokens: 32_768,
    inputModalities: TEXT_IMAGE,
    reasoning: reasoningEfforts(["low", "high", "max"], "high"),
  }),
  modelEntry({
    id: "kimi-k3.1-pro",
    name: "Kimi-K3.1-Pro",
    contextWindow: 1_000_000,
    maxTokens: 32_000,
    inputModalities: TEXT_IMAGE,
    reasoning: reasoningEfforts(["low", "high", "max"], "high"),
  }),
]);

function cloneModel(model) {
  return {
    id: model.id,
    name: model.name,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    inputModalities: [...model.inputModalities],
    ...(model.reasoning
      ? { reasoning: { efforts: model.reasoning.efforts.map((effort) => ({ ...effort })), defaultEffort: model.reasoning.defaultEffort } }
      : {}),
    ...(model.description ? { description: model.description } : {}),
  };
}

function unwrapData(body) {
  return body?.data?.data ?? body?.data ?? body;
}

function modelReasoning(item) {
  if (item?.supportsReasoning === false) return null;
  const supported = Array.isArray(item?.reasoning?.supportedEfforts)
    ? item.reasoning.supportedEfforts
    : [];
  return reasoningEfforts(supported, item?.reasoning?.defaultEffort);
}

export function parseWorkBuddyCatalog(body) {
  if (!body || typeof body !== "object") return null;
  if (body.code !== undefined && body.code !== 0) return null;
  const data = unwrapData(body);
  if (!data || typeof data !== "object") return null;
  const agents = Array.isArray(data.agents) ? data.agents : [];
  const rawModels = Array.isArray(data.models) ? data.models : [];
  const cli = agents.find((agent) => agent && typeof agent === "object" && agent.name === "cli");
  const allowedIds = Array.isArray(cli?.models) ? cli.models : [];
  if (allowedIds.length === 0) return null;
  const byId = new Map();
  for (const item of rawModels) {
    if (!item || typeof item !== "object" || item.disabled === true) continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id) continue;
    const contextWindow = Number(item.maxInputTokens);
    const maxTokens = Number(item.maxOutputTokens);
    if (!Number.isInteger(contextWindow) || contextWindow <= 0) continue;
    if (!Number.isInteger(maxTokens) || maxTokens <= 0) continue;
    byId.set(id, item);
  }
  const models = [];
  const seen = new Set();
  for (const id of allowedIds) {
    if (typeof id !== "string" || seen.has(id)) continue;
    const item = byId.get(id);
    if (!item) continue;
    seen.add(id);
    models.push({
      id,
      name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : id,
      contextWindow: Number(item.maxInputTokens),
      maxTokens: Number(item.maxOutputTokens),
      inputModalities: [
        "text",
        ...(item.supportsImages === true && item.disabledMultimodal !== true ? ["image"] : []),
      ],
      ...(modelReasoning(item) ? { reasoning: modelReasoning(item) } : {}),
      ...(typeof item.descriptionZh === "string" && item.descriptionZh.trim()
        ? { description: item.descriptionZh.trim() }
        : typeof item.descriptionEn === "string" && item.descriptionEn.trim()
          ? { description: item.descriptionEn.trim() }
          : {}),
    });
  }
  return models.length > 0 ? { models, source: "workbuddy_live_catalog" } : null;
}

export function createWorkBuddyCatalogLoader({
  catalogUrl = process.env.DOCKYARD_WORKBUDDY_CATALOG_ENDPOINT || WORKBUDDY_CN_CATALOG_URL,
  fetchImpl = globalThis.fetch,
  cacheTtlMs = 5 * 60 * 1000,
  timeoutMs = 20_000,
} = {}) {
  const cache = new Map();
  return async function workbuddyCatalogLoader({ force = false, credential = null, signal = null } = {}) {
    const session = credential?.session && typeof credential.session === "object" ? credential.session : credential;
    const cacheKey = session?.uid ? `${session.uid}|${session.domain ?? ""}` : "anonymous";
    const now = Date.now();
    const cached = cache.get(cacheKey);
    if (!force && cached && now - cached.at < cacheTtlMs) return cached.value;

    let liveError = null;
    if (session?.accessToken) {
      try {
        assertSecureEndpointUrl(catalogUrl, "WorkBuddy catalog endpoint");
        const { body } = await fetchJson(catalogUrl, {
          method: "GET",
          headers: workbuddyCatalogHeaders(session),
          ...(signal ? { signal } : {}),
        }, { timeoutMs, fetchImpl });
        const parsed = parseWorkBuddyCatalog(body);
        if (parsed) {
          const value = { ...parsed, fetchedAt: new Date(now).toISOString() };
          cache.set(cacheKey, { at: now, value });
          return value;
        }
        liveError = "WorkBuddy 模型目录返回了空列表";
      } catch (error) {
        liveError = redactError(error);
      }
    }

    const value = {
      models: BUILTIN_WORKBUDDY_MODELS.map(cloneModel),
      source: "workbuddy_builtin_catalog",
      diagnostics: [
        session?.accessToken
          ? `读取 WorkBuddy 实时模型目录失败，以下为常见模型：${liveError ?? "未知错误"}`
          : "尚未连接 WorkBuddy 账号，以下为常见模型；添加账号后会读取实时目录",
      ],
    };
    cache.set(cacheKey, { at: now, value });
    return value;
  };
}

export function parseWorkBuddyCredits(body) {
  if (!body || typeof body !== "object") return null;
  if (body.code !== undefined && body.code !== 0) return null;
  const data = unwrapData(body);
  if (!data || typeof data !== "object") return null;
  const packages = Array.isArray(data.Packages) ? data.Packages : [];
  let capacityTotal = 0;
  let capacityRemaining = 0;
  for (const item of packages) {
    const total = Number(item?.CycleTotalCapacity);
    const remain = Number(item?.CycleRemainCapacity);
    if (Number.isFinite(total) && total > 0) capacityTotal += total;
    if (Number.isFinite(remain)) capacityRemaining += remain;
  }
  const rawRemaining = Number(data.TotalCredits);
  const remaining = Number.isFinite(rawRemaining) ? rawRemaining : capacityRemaining;
  const total = capacityTotal > 0 ? Math.max(capacityTotal, remaining) : null;
  const plan = typeof data.SubscriptionPackageName === "string" && data.SubscriptionPackageName.trim()
    ? data.SubscriptionPackageName.trim()
    : "WorkBuddy";
  return {
    remaining,
    total,
    plan,
    isPaid: data.IsPaidUser === true,
    packages,
    groups: Array.isArray(data.CreditGroups) ? data.CreditGroups : [],
  };
}

function quotaResources(diagnostic = null, checkin = null) {
  return {
    quotaSource: QUOTA_SOURCE,
    quotaUrl: QUOTA_URL,
    ...(diagnostic ? { quotaDiagnostic: diagnostic } : {}),
    ...(checkin ? { checkin } : {}),
  };
}

export function workBuddyQuotaSnapshot(credits, now = new Date()) {
  const updatedAt = now.toISOString();
  const remaining = Number.isFinite(credits.remaining) ? credits.remaining : null;
  const limit = Number.isFinite(credits.total) && credits.total > 0 ? credits.total : null;
  const windows = remaining === null
    ? []
    : [{
      id: "workbuddy:credits",
      name: "WorkBuddy 积分",
      primary: true,
      remaining,
      limit,
      unit: "credits",
      resetAt: null,
      updatedAt,
      source: QUOTA_SOURCE,
    }];
  return createQuotaSnapshot({
    ...(remaining === null ? {} : { remaining }),
    ...(limit === null ? {} : { limit }),
    unit: "credits",
    windows,
    updatedAt,
    source: QUOTA_SOURCE,
  });
}

export async function claimWorkBuddyDailyCheckin({
  session,
  endpoint = WORKBUDDY_CN_BASE_URL,
  fetchImpl = fetch,
  timeoutMs = 20_000,
} = {}) {
  if (!session?.accessToken) throw new Error("WorkBuddy 登录态缺少 accessToken");
  assertSecureEndpointUrl(endpoint, "WorkBuddy endpoint");
  const base = String(endpoint).replace(/\/+$/, "");
  const call = async (path) => {
    const { body } = await fetchJson(`${base}${path}`, {
      method: "POST",
      headers: workbuddyCheckinHeaders(session),
      body: "{}",
    }, { timeoutMs, fetchImpl });
    return body;
  };
  const status = await call(WORKBUDDY_CHECKIN_STATUS_PATH);
  if (status?.code !== undefined && status.code !== 0) {
    return { active: false, checkedIn: false, claimed: false, error: status?.msg ?? `code ${status.code}` };
  }
  const data = unwrapData(status) ?? {};
  const active = data.active === true;
  const checkedIn = data.today_checked_in === true;
  const summary = {
    active,
    checkedIn,
    claimed: false,
    streakDays: Number(data.streak_days) || 0,
    dailyCredit: Number(data.daily_credit) || 0,
    todayCredit: Number(data.today_credit) || 0,
    totalCredits: Number(data.total_credits) || null,
  };
  if (!active || checkedIn) return summary;
  const claim = await call(WORKBUDDY_CHECKIN_PATH);
  const code = Number(claim?.code);
  if (code === 0) {
    const claimedData = unwrapData(claim) ?? {};
    return {
      ...summary,
      checkedIn: true,
      claimed: true,
      streakDays: Number(claimedData.streak_days ?? data.streak_days) || summary.streakDays,
      todayCredit: Number(claimedData.today_credit ?? claimedData.credit ?? data.today_credit) || summary.todayCredit,
    };
  }
  if (code === 10001) return { ...summary, checkedIn: true, already: true };
  return { ...summary, error: claim?.msg ?? `code ${code}` };
}

export class WorkBuddyDriver {
  #refreshPromises = new Map();

  constructor({
    fetchImpl = globalThis.fetch,
    env = process.env,
    homeDir = os.homedir(),
    electronPath,
    sessionLoader = null,
    catalogLoader = null,
    requestExecutor = null,
    endpoint = env?.DOCKYARD_WORKBUDDY_ENDPOINT || WORKBUDDY_CN_BASE_URL,
    catalogUrl = env?.DOCKYARD_WORKBUDDY_CATALOG_ENDPOINT || WORKBUDDY_CN_CATALOG_URL,
    chatEndpoint = env?.DOCKYARD_WORKBUDDY_CHAT_ENDPOINT || `${String(endpoint).replace(/\/+$/, "")}/v2/chat/completions`,
    timeoutMs = 30_000,
    catalogCacheTtlMs = 5 * 60 * 1000,
  } = {}) {
    this.fetchImpl = fetchImpl;
    this.env = env;
    this.homeDir = homeDir;
    this.electronPath = electronPath;
    this.endpoint = endpoint;
    this.catalogUrl = catalogUrl;
    this.timeoutMs = timeoutMs;
    this.sessionLoader = sessionLoader ?? (() => loadWorkBuddyDesktopSession({
      homeDir,
      env,
      electronPath,
    }));
    this.catalogLoader = catalogLoader ?? createWorkBuddyCatalogLoader({
      catalogUrl,
      fetchImpl,
      cacheTtlMs: catalogCacheTtlMs,
      timeoutMs: 20_000,
    });
    this.requestExecutor = requestExecutor ?? createWorkBuddyNativeExecutor({
      endpoint: chatEndpoint,
      fetchImpl,
    });
  }

  async #credentialOf(account, context = {}) {
    const ref = account?.auth?.credentialRef ?? account?.credentialRef;
    if (!ref || !context.secretStore) return null;
    const stored = await context.secretStore.read(ref).catch(() => null);
    if (!stored) return null;
    try {
      return normalizeWorkBuddySession(stored);
    } catch {
      return null;
    }
  }

  async #writeCredential(ref, session, context = {}) {
    if (!ref || !context.secretStore) return;
    await context.secretStore.write(ref, session).catch(() => {});
  }

  #authExpired(message) {
    const error = new Error(message);
    error.authExpired = true;
    return error;
  }

  async #ensureFreshCredential(account, credential, context = {}, { force = false } = {}) {
    if (!credential?.accessToken) throw this.#authExpired("WorkBuddy 登录态缺失，请重新登录 WorkBuddy 客户端");
    const expiresAt = Number(credential.expiresAt) || 0;
    const expired = expiresAt > 0 && Date.now() >= expiresAt;
    const needsRefresh = force || !credential.accessToken || (expiresAt > 0 && Date.now() >= expiresAt - REFRESH_WINDOW_MS);
    if (!needsRefresh) return credential;
    if (!credential.refreshToken) {
      if (expired) throw this.#authExpired("WorkBuddy 登录已过期，请重新登录 WorkBuddy 客户端");
      return credential;
    }

    const ref = account?.auth?.credentialRef ?? account?.credentialRef;
    const key = ref || credential.uid;
    if (this.#refreshPromises.has(key)) return this.#refreshPromises.get(key);

    const promise = (async () => {
      assertSecureEndpointUrl(this.endpoint, "WorkBuddy endpoint");
      try {
        const updated = await refreshWorkBuddySession({
          session: credential,
          endpoint: this.endpoint,
          fetchImpl: this.fetchImpl,
          timeoutMs: this.timeoutMs,
        });
        await this.#writeCredential(ref, updated, context);
        return updated;
      } catch (error) {
        let desktopSession = null;
        try {
          desktopSession = normalizeWorkBuddySession(this.sessionLoader());
        } catch {
          desktopSession = null;
        }
        if (desktopSession && desktopSession.uid === credential.uid) {
          await this.#writeCredential(ref, desktopSession, context);
          return desktopSession;
        }
        if (!expired) return credential;
        const authError = this.#authExpired(error?.message ?? "WorkBuddy 登录已过期，请重新登录 WorkBuddy 客户端");
        authError.cause = error;
        throw authError;
      }
    })().finally(() => {
      this.#refreshPromises.delete(key);
    });
    this.#refreshPromises.set(key, promise);
    return promise;
  }

  async #quotaForSession(session, context = {}) {
    assertSecureEndpointUrl(this.endpoint, "WorkBuddy endpoint");
    const now = new Date();
    try {
      const { body } = await fetchJson(`${String(this.endpoint).replace(/\/+$/, "")}${WORKBUDDY_CREDITS_PATH}`, {
        method: "POST",
        headers: workbuddyBillingHeaders(session),
        body: "{}",
        ...(context.signal ? { signal: context.signal } : {}),
      }, { timeoutMs: this.timeoutMs, fetchImpl: this.fetchImpl });
      const credits = parseWorkBuddyCredits(body);
      if (!credits) {
        return {
          quota: createQuotaSnapshot({ unit: "credits", source: QUOTA_SOURCE, updatedAt: now }),
          resources: quotaResources("WorkBuddy 额度接口未返回可用数据"),
        };
      }
      return {
        quota: workBuddyQuotaSnapshot(credits, now),
        resources: quotaResources(null),
        subscription: {
          plan: credits.plan,
          status: "active",
          expiresAt: null,
        },
        credits,
      };
    } catch (error) {
      if (error?.status === 401 || error?.status === 403) {
        throw nativeProviderError(PROVIDER_ID, "WorkBuddy 拒绝了额度请求（登录可能已过期）", {
          status: error.status,
          body: error,
        });
      }
      return {
        quota: createQuotaSnapshot({ unit: "credits", source: QUOTA_SOURCE, updatedAt: now }),
        resources: quotaResources(`读取 WorkBuddy 额度失败：${redactError(error)}`),
      };
    }
  }

  async discover() {
    try {
      const session = normalizeWorkBuddySession(this.sessionLoader());
      return {
        source: "workbuddy_desktop_session",
        candidates: [{
          providerId: PROVIDER_ID,
          candidateId: `workbuddy:${session.uid}`,
          accountId: `workbuddy-${session.uid}`,
          displayName: session.nickname || `WorkBuddy (${session.uid.slice(0, 8)})`,
          email: session.email ?? null,
          session,
          source: "workbuddy_desktop_session",
          subscription: { plan: "WorkBuddy", status: "active" },
          resources: { quotaSource: QUOTA_SOURCE, quotaUrl: QUOTA_URL },
        }],
        diagnostics: [],
      };
    } catch (error) {
      return {
        source: "workbuddy_desktop_session",
        candidates: [],
        diagnostics: [error?.message ?? "未找到 WorkBuddy 登录态"],
      };
    }
  }

  async importAccount(candidate, context = {}) {
    const session = normalizeWorkBuddySession(candidate?.session ?? candidate);
    const accountId = candidate?.accountId || `workbuddy-${session.uid}`;
    const ref = createCredentialRef(PROVIDER_ID, accountId);
    if (context.secretStore) await context.secretStore.write(ref, session).catch(() => {});
    return createAccountRecord({
      accountId,
      providerId: PROVIDER_ID,
      displayName: candidate?.displayName || session.nickname || `WorkBuddy (${session.uid.slice(0, 8)})`,
      email: candidate?.email ?? session.email ?? null,
      auth: { kind: "desktop_session", credentialRef: ref },
      subscription: {
        plan: candidate?.subscription?.plan ?? "WorkBuddy",
        status: "active",
        expiresAt: null,
      },
      refresh: {
        accessTokenExpiresAt: session.expiresAt ? new Date(session.expiresAt).toISOString() : null,
        lastRefreshedAt: session.updatedAt ?? new Date().toISOString(),
        refreshable: Boolean(session.refreshToken),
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
    let value = source;
    if (typeof source === "string") {
      try {
        value = JSON.parse(source);
      } catch {
        throw new ValidationError("请先登录 WorkBuddy 桌面客户端，然后扫描本机登录态");
      }
    }
    const session = normalizeWorkBuddySession(value?.session ?? value);
    return [await this.importAccount({
      accountId: value?.accountId || `workbuddy-${session.uid}`,
      displayName: value?.displayName || session.nickname || `WorkBuddy (${session.uid.slice(0, 8)})`,
      email: value?.email ?? session.email ?? null,
      session,
      subscription: { plan: "WorkBuddy", status: "active" },
    }, context)];
  }

  async authorizationInstructions() {
    return "请先在 WorkBuddy 桌面客户端登录，然后回到这里点「扫描本机」，再添加候选账号。";
  }

  async refreshAccount(account, context = {}) {
    let credential = await this.#credentialOf(account, context);
    if (!credential) {
      return {
        health: {
          status: "expired",
          lastCheckedAt: new Date().toISOString(),
          lastError: "WorkBuddy 登录态缺失，请重新登录 WorkBuddy 客户端",
        },
      };
    }
    credential = await this.#ensureFreshCredential(account, credential, context);

    // Check-in resets at 00:00 Beijing time. The periodic refresh runs every
    // 5 minutes, but once today's check-in is done there is no reason to keep
    // asking — only the first refresh after the Beijing date changes checks
    // and claims again (a failed/inactive attempt retries after a cooldown).
    const now = new Date();
    const dayKey = beijingDayKey(now);
    const previousCheckin = account?.resources?.checkin ?? null;
    let checkin = null;
    if (dailyCheckinDecision(previousCheckin, now).action === "check") {
      try {
        checkin = await claimWorkBuddyDailyCheckin({
          session: credential,
          endpoint: this.endpoint,
          fetchImpl: this.fetchImpl,
          timeoutMs: Math.min(this.timeoutMs, 20_000),
        });
      } catch (error) {
        if (error?.status === 401 || error?.status === 403) {
          try {
            credential = await this.#ensureFreshCredential(account, credential, context, { force: true });
            checkin = await claimWorkBuddyDailyCheckin({
              session: credential,
              endpoint: this.endpoint,
              fetchImpl: this.fetchImpl,
              timeoutMs: Math.min(this.timeoutMs, 20_000),
            });
          } catch {
            checkin = null;
          }
        }
      }
      if (checkin) {
        const nextCheck = beijingNextMidnight(now);
        checkin = {
          active: checkin.active === true,
          checkedIn: checkin.checkedIn === true,
          claimed: checkin.claimed === true,
          streakDays: checkin.streakDays ?? null,
          dailyCredit: checkin.dailyCredit ?? null,
          todayCredit: checkin.todayCredit ?? null,
          dayKey,
          updatedAt: now.toISOString(),
        };
        if (!checkin.checkedIn) {
          // Not claimed today (inactive or claimable-but-refused): try again
          // after a cooldown instead of on every 5-minute refresh.
          const retryAt = new Date(now.getTime() + 30 * 60 * 1000);
          checkin.nextCheckAt = (nextCheck && retryAt.getTime() > nextCheck.getTime() ? nextCheck : retryAt).toISOString();
        }
      } else {
        // A failed attempt still records the day so the next refresh waits
        // out the retry cooldown instead of hitting the endpoint every 5 min.
        checkin = {
          active: false,
          checkedIn: false,
          claimed: false,
          dayKey,
          nextCheckAt: new Date(now.getTime() + 30 * 60 * 1000).toISOString(),
          updatedAt: now.toISOString(),
          error: "签到查询失败，稍后重试",
        };
      }
    }

    let result;
    try {
      result = await this.#quotaForSession(credential, context);
    } catch (error) {
      if (error?.authExpired || error?.status === 401 || error?.status === 403) {
        credential = await this.#ensureFreshCredential(account, credential, context, { force: true });
        result = await this.#quotaForSession(credential, context);
      } else {
        throw error;
      }
    }
    const resources = {
      ...(result.resources ?? {}),
      ...(checkin ? { checkin } : {}),
      ...(!checkin && previousCheckin ? { checkin: previousCheckin } : {}),
    };
    return {
      health: { status: "healthy", lastCheckedAt: new Date().toISOString() },
      quota: result.quota,
      resources,
      ...(result.subscription ? { subscription: result.subscription } : {}),
      refresh: {
        accessTokenExpiresAt: credential.expiresAt ? new Date(credential.expiresAt).toISOString() : null,
        lastRefreshedAt: credential.updatedAt ?? new Date().toISOString(),
        refreshable: Boolean(credential.refreshToken),
      },
    };
  }

  async getQuota(account, context = {}) {
    let credential = await this.#credentialOf(account, context);
    if (!credential) {
      return {
        quota: createQuotaSnapshot({ unit: "credits", source: QUOTA_SOURCE }),
        resources: quotaResources("WorkBuddy 登录态缺失，请重新登录 WorkBuddy 客户端"),
      };
    }
    credential = await this.#ensureFreshCredential(account, credential, context);
    try {
      return await this.#quotaForSession(credential, context);
    } catch (error) {
      if (error?.authExpired || error?.status === 401 || error?.status === 403) {
        credential = await this.#ensureFreshCredential(account, credential, context, { force: true });
        return await this.#quotaForSession(credential, context);
      }
      throw error;
    }
  }

  async getCatalog(context = {}) {
    const accounts = Array.isArray(context.accounts) ? context.accounts : [];
    const account = accounts.find((item) => item?.accountId === context.accountId) ?? accounts[0] ?? null;
    let credential = account ? await this.#credentialOf(account, context) : null;
    if (credential) {
      try {
        credential = await this.#ensureFreshCredential(account, credential, context);
      } catch {
        credential = null;
      }
    }
    return this.catalogLoader({
      force: Boolean(context.force),
      credential,
      signal: context.signal ?? null,
    });
  }

  async invoke(request, invocation, context = {}) {
    return this.stream(request, invocation, context);
  }

  async *stream(request, invocation, context = {}) {
    const account = invocation?.account ?? null;
    let credential = await this.#credentialOf(account, context);
    if (!credential) throw this.#authExpired("WorkBuddy 登录态缺失，请重新登录 WorkBuddy 客户端");
    credential = await this.#ensureFreshCredential(account, credential, context);
    const run = async function* runWith(session) {
      const stream = await this.requestExecutor({
        request,
        account,
        credential: session,
        signal: context.signal ?? null,
        attachments: context.attachments ?? invocation?.attachments ?? null,
      });
      yield* stream;
    }.bind(this);
    let emitted = false;
    try {
      for await (const event of run(credential)) {
        emitted = true;
        yield event;
      }
    } catch (error) {
      if (emitted || !(error?.authExpired || error?.status === 401 || error?.status === 403)) throw error;
      credential = await this.#ensureFreshCredential(account, credential, context, { force: true });
      for await (const event of run(credential)) yield event;
    }
  }
}

export function summarizeWorkBuddyCandidate(candidate) {
  return {
    providerId: PROVIDER_ID,
    candidateId: candidate?.candidateId ?? "workbuddy",
    accountId: candidate?.accountId ?? null,
    displayName: candidate?.displayName ?? "WorkBuddy",
    email: candidate?.email ?? null,
    plan: candidate?.subscription?.plan ?? "WorkBuddy",
    quota: candidate?.quota ?? null,
  };
}

export function createWorkBuddyDriver(options = {}) {
  return new WorkBuddyDriver(options);
}
