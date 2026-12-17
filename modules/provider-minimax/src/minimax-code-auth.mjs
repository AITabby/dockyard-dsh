import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { assertSecureEndpointUrl, fetchJson } from "../../../packages/providers/src/provider-utils.mjs";

// MiniMax Code (the desktop app) keeps its own OAuth login under
// ~/.minimax/auth/<buildEnv>/<region>/mcode-public/auth.json. Its `mmoat_`
// access token is what the daily check-in panel asks for — the Token Plan
// API key the MiniMax provider normally uses cannot read or claim it.
// The MiniMax Code desktop page sends its signed check-in calls to
// code.minimax.cn. agent.minimax.cn keeps a separate check-in state, so a
// claim there never shows up in the MiniMax Code app's daily check-in panel.
export const MINIMAX_CODE_SIGNIN_BASE = "https://code.minimax.cn/minimax-cloud/api/v1/signin";
export const MINIMAX_CODE_SIGN_SECRET = "I*7Cf%WZ#S&%1RlZJ&C2";
export const MINIMAX_CODE_OAUTH_CLIENT_ID = "mcode-public";
export const MINIMAX_CODE_OAUTH_SCOPE = "agent.default";
export const MINIMAX_CODE_OAUTH_AUDIENCE = "agent-backend";
export const MINIMAX_CODE_TOKEN_ENDPOINTS = Object.freeze({
  cn: "https://account.minimax.cn/oauth2/token",
  en: "https://account.minimax.io/oauth2/token",
});

function authRootFor({ homeDir, env }) {
  const override = typeof env?.MINIMAX_CODE_AUTH_DIR === "string" ? env.MINIMAX_CODE_AUTH_DIR.trim() : "";
  if (override) return override;
  return path.join(homeDir, ".minimax", "auth");
}

function sessionFromAuthFile(authFile, stateFile, region, buildEnv) {
  let payload;
  try {
    payload = JSON.parse(readFileSync(authFile, "utf8"));
  } catch {
    return null;
  }
  const records = payload?.records && typeof payload.records === "object" ? payload.records : {};
  for (const [recordKey, credential] of Object.entries(records)) {
    if (!credential || typeof credential !== "object") continue;
    if (typeof credential.accessToken !== "string" || credential.accessToken.length === 0) continue;
    let state = null;
    try {
      state = JSON.parse(readFileSync(stateFile, "utf8"));
    } catch {}
    if (state?.status && state.status !== "authenticated") continue;
    return {
      accessToken: credential.accessToken,
      refreshToken: typeof credential.refreshToken === "string" ? credential.refreshToken : null,
      tokenType: typeof credential.tokenType === "string" ? credential.tokenType : "Bearer",
      expiresAtMs: Number.isFinite(credential.expiresAtMs) ? credential.expiresAtMs : null,
      generation: credential.generation ?? state?.generation ?? null,
      loginEpoch: credential.loginEpoch ?? null,
      region,
      buildEnv,
      clientId: typeof credential.clientId === "string" ? credential.clientId : MINIMAX_CODE_OAUTH_CLIENT_ID,
      recordKey,
      accountKey: typeof recordKey === "string" && recordKey.includes("\0")
        ? recordKey.slice(recordKey.indexOf("\0") + 1)
        : null,
      authFile,
      stateFile,
      source: `minimax_code_auth:${region}`,
    };
  }
  return null;
}

/**
 * Read every readable MiniMax Code desktop login. Scans the namespaced layout
 * the app writes (buildEnv/region/clientId/auth.json); returns [] when the app
 * was never signed in.
 */
export function loadMinimaxCodeSessions({ homeDir = os.homedir(), env = process.env } = {}) {
  const authRoot = authRootFor({ homeDir, env });
  const sessions = [];
  const seen = new Set();
  const visit = (authFile, stateFile, region, buildEnv) => {
    if (seen.has(authFile)) return;
    seen.add(authFile);
    if (!existsSync(authFile)) return;
    const session = sessionFromAuthFile(authFile, stateFile, region, buildEnv);
    if (session) sessions.push(session);
  };

  const explicitFile = typeof env?.MINIMAX_CODE_AUTH_FILE === "string" ? env.MINIMAX_CODE_AUTH_FILE.trim() : "";
  if (explicitFile) {
    visit(explicitFile, explicitFile.replace(/auth\.json$/u, "auth-state.json"), "cn", "prod");
    return sessions;
  }

  let buildEnvs = [];
  try {
    buildEnvs = readdirSync(authRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return sessions;
  }
  for (const buildEnv of buildEnvs) {
    let regions = [];
    try {
      regions = readdirSync(path.join(authRoot, buildEnv), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    } catch { continue; }
    for (const region of regions) {
      let clients = [];
      try {
        clients = readdirSync(path.join(authRoot, buildEnv, region), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
      } catch { continue; }
      for (const clientId of clients) {
        if (clientId !== MINIMAX_CODE_OAUTH_CLIENT_ID) continue;
        const dir = path.join(authRoot, buildEnv, region, clientId);
        visit(path.join(dir, "auth.json"), path.join(dir, "auth-state.json"), region, buildEnv);
      }
    }
  }
  return sessions;
}

function tokenEndpointFor(session, env) {
  const override = typeof env?.DOCKYARD_MINIMAX_CODE_TOKEN_ENDPOINT === "string"
    ? env.DOCKYARD_MINIMAX_CODE_TOKEN_ENDPOINT.trim()
    : "";
  if (override) return override;
  return MINIMAX_CODE_TOKEN_ENDPOINTS[session?.region] ?? null;
}

/**
 * Refresh MiniMax Code's OAuth access token using the rotating refresh token
 * the desktop app stores. The app's token endpoint is a plain OAuth form
 * endpoint; the response carries a new access_token and (usually) a new
 * refresh_token. On success we persist the new credential back to auth.json
 * and bump auth-state.json's generation, mirroring what the app does.
 */
export async function refreshMinimaxCodeSession({
  session,
  fetchImpl = fetch,
  timeoutMs = 20_000,
  now = new Date(),
  env = process.env,
} = {}) {
  if (!session?.refreshToken) throw new Error("MiniMax Code 登录态缺少 refreshToken，请打开 MiniMax Code 重新登录");
  const endpoint = tokenEndpointFor(session, env);
  if (!endpoint) throw new Error("没有可用的 MiniMax Code OAuth 刷新端点");
  assertSecureEndpointUrl(endpoint, "MiniMax Code OAuth endpoint");
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: session.refreshToken,
    client_id: session.clientId || MINIMAX_CODE_OAUTH_CLIENT_ID,
    scope: MINIMAX_CODE_OAUTH_SCOPE,
    audience: MINIMAX_CODE_OAUTH_AUDIENCE,
  });
  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: body.toString(),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let payload = null;
  try { payload = JSON.parse(text); } catch {}
  if (!response.ok) {
    const code = payload?.error ?? `HTTP ${response.status}`;
    const error = new Error(`刷新 MiniMax Code 登录态失败：${payload?.error_description ?? code}`);
    error.status = response.status;
    error.code = code;
    if (code === "invalid_grant") error.authExpired = true;
    throw error;
  }
  const accessToken = typeof payload?.access_token === "string" ? payload.access_token : "";
  const tokenType = typeof payload?.token_type === "string" ? payload.token_type : "Bearer";
  const expiresIn = Number(payload?.expires_in);
  if (!accessToken || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw new Error("MiniMax Code OAuth 刷新返回无效结果");
  }
  const nowMs = (now instanceof Date ? now : new Date(now)).getTime();
  const updated = {
    ...session,
    accessToken,
    refreshToken: typeof payload?.refresh_token === "string" && payload.refresh_token.length > 0
      ? payload.refresh_token
      : session.refreshToken,
    tokenType,
    expiresAtMs: nowMs + expiresIn * 1000,
    generation: Number.isFinite(Number(session.generation)) ? Number(session.generation) + 1 : null,
  };
  return updated;
}

/**
 * Persist the refreshed credential back into the MiniMax Code auth files so
 * the desktop app and this provider stay on the same rotated token. Only
 * writes when the on-disk generation still matches what we read, so a
 * concurrent app-side refresh is never clobbered.
 */
export function persistMinimaxCodeSession(session, updated) {
  if (!session?.authFile || !session?.recordKey) return false;
  let payload;
  try { payload = JSON.parse(readFileSync(session.authFile, "utf8")); } catch { return false; }
  const credential = payload?.records?.[session.recordKey];
  if (!credential || credential.generation !== session.generation) return false;
  const nextGeneration = Number.isFinite(Number(credential.generation))
    ? Number(credential.generation) + 1
    : (updated.generation ?? 1);
  payload.records[session.recordKey] = {
    ...credential,
    accessToken: updated.accessToken,
    refreshToken: updated.refreshToken,
    tokenType: updated.tokenType || credential.tokenType || "Bearer",
    expiresAtMs: updated.expiresAtMs,
    generation: nextGeneration,
  };
  writeFileSync(session.authFile, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  if (session.stateFile && existsSync(session.stateFile)) {
    try {
      const state = JSON.parse(readFileSync(session.stateFile, "utf8"));
      if (state && state.status === "authenticated") {
        state.generation = nextGeneration;
        state.expiresAtMs = updated.expiresAtMs;
        writeFileSync(session.stateFile, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
      }
    } catch {}
  }
  return true;
}

/**
 * MiniMax Code's web page signs its check-in calls: x-signature is
 * md5(seconds + secret + body), where the body is "" for GET and "{}" for
 * the claim POST. The server does not always enforce it, but the client sends
 * it and we match the client.
 */
export function minimaxCodeSigninHeaders(session, { nowSeconds = Math.floor(Date.now() / 1000), body = "" } = {}) {
  const timestamp = String(nowSeconds);
  const signature = createHash("md5").update(`${timestamp}${MINIMAX_CODE_SIGN_SECRET}${body}`).digest("hex");
  return {
    Accept: "application/json",
    "Content-Type": "application/json",
    Authorization: `Bearer ${session.accessToken}`,
    "x-timestamp": timestamp,
    "x-signature": signature,
  };
}

/**
 * Check today's MiniMax Code check-in panel and claim it when claimable.
 * Mirrors the panel's status field: 1 upcoming, 2 claimable, 3 claimed,
 * 4 disabled. Never claims when today is already claimed.
 */
export async function claimMinimaxCodeDailyCheckin({
  session,
  fetchImpl = fetch,
  timeoutMs = 15_000,
  now = new Date(),
  signinBase = process.env.DOCKYARD_MINIMAX_CODE_SIGNIN_BASE || MINIMAX_CODE_SIGNIN_BASE,
} = {}) {
  if (!session?.accessToken) throw new Error("MiniMax Code 登录态缺少 accessToken");
  assertSecureEndpointUrl(signinBase, "MiniMax Code signin endpoint");
  const monthNow = now instanceof Date ? now : new Date(now);
  if (session.expiresAtMs && session.expiresAtMs <= monthNow.getTime() + 30_000) {
    const expired = new Error("MiniMax Code 登录态已过期，请打开 MiniMax Code 重新登录");
    expired.authExpired = true;
    throw expired;
  }
  const base = String(signinBase).replace(/\/+$/u, "");
  const call = async (method, pathName, bodyText) => {
    const headers = minimaxCodeSigninHeaders(session, {
      nowSeconds: Math.floor(monthNow.getTime() / 1000),
      body: bodyText,
    });
    const { body } = await fetchJson(
      `${base}${pathName}?timezone_id=Asia%2FShanghai`,
      { method, headers, ...(bodyText ? { body: bodyText } : {}) },
      { timeoutMs, fetchImpl },
    );
    const statusCode = Number(body?.base_resp?.status_code ?? 0);
    if (Number.isFinite(statusCode) && statusCode !== 0) {
      const error = new Error(`MiniMax Code 签到接口返回错误：${body?.base_resp?.status_msg ?? statusCode}`);
      error.code = statusCode;
      throw error;
    }
    return body?.data ?? null;
  };

  const statusData = await call("GET", "/status", "");
  const days = Array.isArray(statusData?.days) ? statusData.days : [];
  const today = days.find((day) => day?.is_today === true) ?? null;
  if (!today) {
    return { active: false, checkedIn: false, claimed: false, error: "MiniMax Code 未返回今日签到状态" };
  }
  const todayStatus = Number(today.status);
  const dayNo = Number(today.day_no) || 0;
  const points = Number(today.points) || 0;
  if (todayStatus === 3) {
    return { active: true, checkedIn: true, claimed: false, streakDays: dayNo, dailyCredit: points, todayCredit: points };
  }
  if (todayStatus === 4) {
    return { active: false, checkedIn: false, claimed: false, streakDays: dayNo, dailyCredit: points, todayCredit: 0 };
  }
  if (todayStatus !== 2) {
    return { active: true, checkedIn: false, claimed: false, streakDays: dayNo, dailyCredit: points, todayCredit: 0 };
  }
  const claimData = await call("POST", "/claim", "{}");
  const claimResult = Number(claimData?.claim_result);
  if (claimResult === 1 || claimResult === 2) {
    return {
      active: true,
      checkedIn: true,
      claimed: claimResult === 1,
      streakDays: Number(claimData?.day_no) || dayNo,
      dailyCredit: points,
      todayCredit: Number(claimData?.points) || points,
    };
  }
  return {
    active: true,
    checkedIn: false,
    claimed: false,
    streakDays: dayNo,
    dailyCredit: points,
    todayCredit: 0,
    error: `MiniMax Code 签到返回 claim_result ${Number.isFinite(claimResult) ? claimResult : "unknown"}`,
  };
}
