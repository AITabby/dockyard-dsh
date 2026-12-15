import { execFileSync } from "node:child_process";
import { createDecipheriv, createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { fetchJson } from "../../../packages/providers/src/provider-utils.mjs";

export const WORKBUDDY_CN_BASE_URL = "https://www.workbuddy.cn";
export const WORKBUDDY_CN_CATALOG_URL = "https://www.codebuddy.cn/console/enterprises/personal/models";
export const WORKBUDDY_CHAT_PATH = "/v2/chat/completions";
export const WORKBUDDY_REFRESH_PATH = "/v2/plugin/auth/token/refresh";
export const WORKBUDDY_CHECKIN_STATUS_PATH = "/v2/billing/meter/checkin-activity-status";
export const WORKBUDDY_CHECKIN_PATH = "/v2/billing/meter/daily-checkin";
export const WORKBUDDY_CREDITS_PATH = "/billing/meter/get-user-resource-summary";

const CHAT_UA_VERSION = "5.13.1";
const CLI_UA_VERSION = "2.185.0";
export const WORKBUDDY_BROWSER_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36";
export const WORKBUDDY_CHAT_UA = `WorkBuddy/${CHAT_UA_VERSION} WorkBuddy/${CHAT_UA_VERSION} CLI/${CLI_UA_VERSION}`;
export const WORKBUDDY_CATALOG_UA = "CLI/2.63.2 CodeBuddy/2.63.2";

const DESCRIPTOR_SCRIPT = `try {
  const binding = process._linkedBinding("electron_browser_workbuddy_storage");
  process.stdout.write(JSON.stringify({ ok: true, value: binding.loggerGet() }));
} catch (error) {
  process.stdout.write(JSON.stringify({ ok: false, error: String(error) }));
}`;

let cachedKeyDescriptor = null;

function encodeUint32(value) {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(value >>> 0, 0);
  return buffer;
}

function encodeLengthPrefixed(value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value), "utf8");
  return Buffer.concat([encodeUint32(bytes.length), bytes]);
}

function fieldAad(keyId, suite) {
  return Buffer.concat([
    Buffer.from("WB-AAD\0", "ascii"),
    Buffer.from([1]),
    encodeLengthPrefixed("WBEV1"),
    encodeLengthPrefixed("sym-v1"),
    encodeUint32(suite),
    encodeLengthPrefixed(keyId),
    Buffer.from([2]),
    Buffer.from([0]),
    Buffer.from([0]),
  ]);
}

function stripWrapping(value) {
  return typeof value === "string" ? value.trim() : "";
}

function decodeJwtClaims(token) {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function parseTimestamp(value, fallback = null) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 10_000_000_000 ? value * 1000 : value;
  }
  if (typeof value === "string" && value.trim()) {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric < 10_000_000_000 ? numeric * 1000 : numeric;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function regionForDomain(domain) {
  const value = String(domain ?? "").toLowerCase();
  if (value === "www.workbuddy.cn" || value.endsWith(".workbuddy.cn") || value === "www.codebuddy.cn" || value.endsWith(".codebuddy.cn")) {
    return "cn";
  }
  if (value === "www.workbuddy.ai" || value.endsWith(".workbuddy.ai") || value === "www.codebuddy.ai" || value.endsWith(".codebuddy.ai")) {
    return "global";
  }
  return null;
}

export function resolveWorkBuddyElectronExecutable({
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
} = {}) {
  const override = stripWrapping(env?.WORKBUDDY_APP_PATH);
  if (override && existsSync(override)) return override;

  if (platform === "darwin") {
    for (const root of ["/Applications", path.join(homeDir, "Applications")]) {
      const candidate = path.join(root, "WorkBuddy.app", "Contents", "MacOS", "Electron");
      if (existsSync(candidate)) return candidate;
    }
    return null;
  }

  if (platform === "win32") {
    const local = env?.LOCALAPPDATA;
    const programFiles = env?.ProgramFiles;
    const programFilesX86 = env?.ProgramFilesX86;
    const candidates = [
      local ? path.join(local, "Programs", "WorkBuddy", "WorkBuddy.exe") : null,
      local ? path.join(local, "WorkBuddy", "WorkBuddy.exe") : null,
      programFiles ? path.join(programFiles, "WorkBuddy", "WorkBuddy.exe") : null,
      programFilesX86 ? path.join(programFilesX86, "WorkBuddy", "WorkBuddy.exe") : null,
    ].filter(Boolean);
    return candidates.find((candidate) => existsSync(candidate)) ?? null;
  }

  return null;
}

export function clearWorkBuddyKeyDescriptorCache() {
  cachedKeyDescriptor = null;
}

export function loadWorkBuddyKeyDescriptor({
  electronPath = resolveWorkBuddyElectronExecutable(),
  execFileImpl = execFileSync,
} = {}) {
  if (cachedKeyDescriptor) return cachedKeyDescriptor;
  if (!electronPath) {
    throw new Error("找不到 WorkBuddy 桌面客户端；请先安装并登录 WorkBuddy 后再扫描本机登录态");
  }
  let stdout;
  try {
    stdout = execFileImpl(electronPath, ["-e", DESCRIPTOR_SCRIPT], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      encoding: "utf8",
      timeout: 20_000,
      maxBuffer: 2 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch (error) {
    throw new Error(`读取 WorkBuddy 凭据保护密钥失败：${error?.message ?? error}`);
  }
  let result;
  try {
    result = JSON.parse(String(stdout).trim());
  } catch {
    throw new Error("WorkBuddy 凭据保护密钥返回格式无效");
  }
  if (!result?.ok || typeof result.value !== "string") {
    throw new Error(`读取 WorkBuddy 凭据保护密钥失败：${result?.error ?? "unknown"}`);
  }
  cachedKeyDescriptor = JSON.parse(result.value);
  return cachedKeyDescriptor;
}

export function findWorkBuddyAuthFile({ homeDir = os.homedir(), env = process.env } = {}) {
  const candidates = [];
  const override = stripWrapping(env?.WORKBUDDY_AUTH_FILE);
  if (override) candidates.push(override);
  const configDir = stripWrapping(env?.WORKBUDDY_CONFIG_DIR) || path.join(homeDir, ".workbuddy");
  candidates.push(
    path.join(configDir, "auth", "workbuddy-desktop.info"),
    path.join(homeDir, ".workbuddy", "auth", "workbuddy-desktop.info"),
  );
  if (process.platform === "darwin") {
    candidates.push(path.join(homeDir, "Library", "Application Support", "CodeBuddyExtension", "Data", "Public", "auth", "workbuddy-desktop.info"));
  } else if (process.platform === "win32") {
    const appData = stripWrapping(env?.APPDATA);
    if (appData) candidates.push(path.join(appData, "CodeBuddyExtension", "Data", "Public", "auth", "workbuddy-desktop.info"));
  }
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

function envelopeKeyId(wrapper) {
  try {
    const envelope = JSON.parse(Buffer.from(wrapper.envelope, "base64").toString("utf8"));
    return typeof envelope?.keyId === "string" ? envelope.keyId : null;
  } catch {
    return null;
  }
}

export function decryptWorkBuddyField(wrapper, key, keyId) {
  if (!wrapper || typeof wrapper !== "object" || wrapper.$wbEncrypted !== 1) {
    throw new Error("WorkBuddy 加密字段格式无效");
  }
  const envelope = JSON.parse(Buffer.from(wrapper.envelope, "base64").toString("utf8"));
  if (envelope.suite !== 1 || envelope.keyId !== keyId) {
    throw new Error(`WorkBuddy 加密字段的 keyId 不匹配：${envelope.keyId ?? "unknown"}`);
  }
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.nonce, "base64"));
  decipher.setAAD(fieldAad(keyId, envelope.suite));
  decipher.setAuthTag(Buffer.from(envelope.authTag, "base64"));
  const ciphertext = envelope.ciphertext ? Buffer.from(envelope.ciphertext, "base64") : Buffer.alloc(0);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

function decryptSessionFields(raw, key, keyId) {
  const auth = raw?.auth ?? {};
  const account = raw?.account ?? {};
  const read = (value) => {
    if (typeof value === "string") return value;
    if (value && typeof value === "object" && value.$wbEncrypted === 1) {
      return decryptWorkBuddyField(value, key, keyId);
    }
    return null;
  };
  return {
    accessToken: read(auth.accessToken),
    refreshToken: read(auth.refreshToken),
    nickname: read(account.nickname),
  };
}

export function loadWorkBuddyDesktopSession({
  homeDir = os.homedir(),
  env = process.env,
  electronPath,
  execFileImpl = execFileSync,
  keyDescriptorLoader = loadWorkBuddyKeyDescriptor,
} = {}) {
  const authFile = findWorkBuddyAuthFile({ homeDir, env });
  if (!authFile) {
    throw new Error("未找到 WorkBuddy 登录态；请先打开 WorkBuddy 桌面客户端完成登录");
  }
  let raw;
  try {
    raw = JSON.parse(readFileSync(authFile, "utf8"));
  } catch (error) {
    throw new Error(`读取 WorkBuddy 登录态失败：${error?.message ?? error}`);
  }
  const auth = raw?.auth ?? {};
  const account = raw?.account ?? {};
  const encrypted = [auth.accessToken, auth.refreshToken, account.nickname]
    .some((value) => value && typeof value === "object" && value.$wbEncrypted === 1);

  let fields;
  if (encrypted) {
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const descriptor = keyDescriptorLoader({ electronPath, execFileImpl });
        const key = createHash("sha256").update(String(descriptor.atRestSecretKey), "utf8").digest();
        const keyId = createHash("sha256").update(key).digest("hex").slice(0, 16);
        const wrapper = auth.accessToken?.$wbEncrypted === 1 ? auth.accessToken : auth.refreshToken;
        if (wrapper && envelopeKeyId(wrapper) && envelopeKeyId(wrapper) !== keyId) {
          clearWorkBuddyKeyDescriptorCache();
          throw new Error("WorkBuddy 凭据保护密钥与登录态不匹配");
        }
        fields = decryptSessionFields(raw, key, keyId);
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        clearWorkBuddyKeyDescriptorCache();
      }
    }
    if (lastError) throw lastError;
  } else {
    fields = {
      accessToken: typeof auth.accessToken === "string" ? auth.accessToken : null,
      refreshToken: typeof auth.refreshToken === "string" ? auth.refreshToken : null,
      nickname: typeof account.nickname === "string" ? account.nickname : null,
    };
  }

  if (!fields.accessToken) throw new Error("WorkBuddy 登录态缺少 accessToken，请重新登录 WorkBuddy 客户端");
  const claims = decodeJwtClaims(fields.accessToken);
  const uid = account.uid ?? claims?.sub ?? null;
  if (!uid) throw new Error("WorkBuddy 登录态缺少账号 uid，请重新登录 WorkBuddy 客户端");
  const domain = typeof auth.domain === "string" && auth.domain.trim()
    ? auth.domain.trim()
    : claims?.iss ? new URL(claims.iss).hostname : null;
  const region = regionForDomain(domain);
  if (region !== "cn") {
    throw new Error(`暂不支持该 WorkBuddy 区域（${domain ?? "unknown"}）；当前只支持国内版 www.workbuddy.cn`);
  }
  return {
    type: "workbuddy_session",
    providerId: "workbuddy",
    accessToken: fields.accessToken,
    refreshToken: fields.refreshToken,
    uid: String(uid),
    domain,
    region,
    expiresAt: parseTimestamp(auth.expiresAt, claims?.exp ? claims.exp * 1000 : null),
    refreshExpiresAt: parseTimestamp(auth.refreshExpiresAt, null),
    nickname: fields.nickname
      || (typeof claims?.nickname === "string" ? claims.nickname : null)
      || (typeof claims?.preferred_username === "string" ? claims.preferred_username : null),
    email: typeof claims?.email === "string" && claims.email.trim() ? claims.email.trim() : null,
    tokenType: typeof auth.tokenType === "string" ? auth.tokenType : "Bearer",
    scope: typeof auth.scope === "string" ? auth.scope : null,
    machineId: typeof raw?.machineId === "string" ? raw.machineId : null,
    enterpriseId: typeof account.enterpriseId === "string" ? account.enterpriseId : null,
    authFile,
    updatedAt: new Date().toISOString(),
  };
}

export function normalizeWorkBuddySession(value) {
  if (!value || typeof value !== "object") throw new Error("WorkBuddy 会话格式无效");
  const session = value.session && typeof value.session === "object" ? value.session : value;
  const accessToken = stripWrapping(session.accessToken);
  if (!accessToken) throw new Error("WorkBuddy 会话缺少 accessToken");
  const claims = decodeJwtClaims(accessToken);
  const uid = stripWrapping(session.uid) || claims?.sub;
  if (!uid) throw new Error("WorkBuddy 会话缺少 uid");
  const domain = stripWrapping(session.domain) || (claims?.iss ? new URL(claims.iss).hostname : "www.workbuddy.cn");
  if (regionForDomain(domain) !== "cn") throw new Error("暂不支持 WorkBuddy 国际版");
  return {
    type: "workbuddy_session",
    providerId: "workbuddy",
    accessToken,
    refreshToken: stripWrapping(session.refreshToken) || null,
    uid: String(uid),
    domain,
    region: "cn",
    expiresAt: parseTimestamp(session.expiresAt, claims?.exp ? claims.exp * 1000 : null),
    refreshExpiresAt: parseTimestamp(session.refreshExpiresAt, null),
    nickname: stripWrapping(session.nickname) || null,
    email: stripWrapping(session.email) || (typeof claims?.email === "string" && claims.email.trim() ? claims.email.trim() : null),
    tokenType: stripWrapping(session.tokenType) || "Bearer",
    scope: stripWrapping(session.scope) || null,
    machineId: stripWrapping(session.machineId) || null,
    enterpriseId: stripWrapping(session.enterpriseId) || null,
    updatedAt: stripWrapping(session.updatedAt) || new Date().toISOString(),
  };
}

function refreshHeaders(session) {
  const headers = {
    Accept: "application/json",
    "Content-Type": "application/json",
    "User-Agent": "Mozilla/5.0 (compatible; Genie-IDE/1.0)",
    "X-Product-Code": "codebuddy",
    "X-IDE-Type": "vscode",
    "X-IDE-Name": "Visual Studio Code",
    "X-IDE-Version": "1.70.2",
    "X-Product-Version": "4.10.33259736",
    "X-Machine-Id": session.machineId ?? "",
    "X-User-Id": session.uid,
    "X-Domain": session.domain,
    "X-Refresh-Token": session.refreshToken,
    "X-Auth-Refresh-Source": "plugin",
  };
  if (session.enterpriseId) {
    headers["X-Enterprise-Id"] = session.enterpriseId;
    headers["X-Tenant-Id"] = session.enterpriseId;
  }
  return headers;
}

export async function refreshWorkBuddySession({
  session,
  endpoint = WORKBUDDY_CN_BASE_URL,
  fetchImpl = fetch,
  timeoutMs = 30_000,
} = {}) {
  if (!session?.refreshToken) throw new Error("WorkBuddy 会话没有 refreshToken，请重新登录 WorkBuddy 客户端");
  const url = `${String(endpoint).replace(/\/+$/, "")}${WORKBUDDY_REFRESH_PATH}`;
  let body;
  try {
    ({ body } = await fetchJson(url, {
      method: "POST",
      headers: refreshHeaders(session),
      body: "{}",
    }, { timeoutMs, fetchImpl }));
  } catch (error) {
    if (error?.status === 401 || error?.status === 403) {
      const authError = new Error("WorkBuddy 登录已失效，请重新登录 WorkBuddy 客户端");
      authError.status = error.status;
      authError.authExpired = true;
      throw authError;
    }
    throw new Error(`刷新 WorkBuddy 登录态失败：${error?.message ?? error}`);
  }
  const payload = body?.data?.data ?? body?.data ?? body;
  if (!payload || typeof payload !== "object" || typeof payload.accessToken !== "string") {
    throw new Error("WorkBuddy 刷新登录态返回无效结果");
  }
  const now = Date.now();
  const claims = decodeJwtClaims(payload.accessToken);
  const expiresAt = parseTimestamp(payload.expiresAt, null)
    ?? (Number.isFinite(Number(payload.expiresIn)) ? now + Number(payload.expiresIn) * 1000 : null)
    ?? (claims?.exp ? claims.exp * 1000 : session.expiresAt);
  const refreshExpiresAt = parseTimestamp(payload.refreshExpiresAt, null)
    ?? (Number.isFinite(Number(payload.refreshExpiresIn)) ? now + Number(payload.refreshExpiresIn) * 1000 : session.refreshExpiresAt);
  return {
    ...session,
    accessToken: payload.accessToken,
    refreshToken: typeof payload.refreshToken === "string" ? payload.refreshToken : session.refreshToken,
    expiresAt,
    refreshExpiresAt,
    tokenType: typeof payload.tokenType === "string" ? payload.tokenType : session.tokenType,
    scope: typeof payload.scope === "string" ? payload.scope : session.scope,
    updatedAt: new Date(now).toISOString(),
  };
}

function sessionBaseHeaders(session) {
  const headers = {
    Authorization: `Bearer ${session.accessToken}`,
    "X-User-Id": session.uid,
  };
  if (session.domain) headers["X-Domain"] = session.domain;
  if (session.enterpriseId) {
    headers["X-Enterprise-Id"] = session.enterpriseId;
    headers["X-Tenant-Id"] = session.enterpriseId;
  } else {
    headers["X-No-Enterprise-Id"] = "1";
  }
  return headers;
}

export function workbuddyChatHeaders(session) {
  return {
    "User-Agent": WORKBUDDY_CHAT_UA,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "Accept-Language": "zh-CN",
    Origin: WORKBUDDY_CN_BASE_URL,
    Referer: `${WORKBUDDY_CN_BASE_URL}/`,
    "X-CodeBuddy-Request": "1",
    "X-Agent-Purpose": "conversation",
    "X-Requested-With": "XMLHttpRequest",
    "X-Product": "SaaS",
    ...sessionBaseHeaders(session),
  };
}

export function workbuddyCatalogHeaders(session) {
  return {
    Accept: "application/json",
    Authorization: `Bearer ${session.accessToken}`,
    Origin: "https://www.codebuddy.cn",
    Referer: "https://www.codebuddy.cn/",
    "User-Agent": WORKBUDDY_CATALOG_UA,
  };
}

export function workbuddyBillingHeaders(session) {
  return {
    ...sessionBaseHeaders(session),
    Accept: "application/json, text/plain, */*",
    "Content-Type": "application/json",
    "X-Client-Platform": "web",
    "User-Agent": WORKBUDDY_BROWSER_UA,
    Origin: WORKBUDDY_CN_BASE_URL,
    Referer: `${WORKBUDDY_CN_BASE_URL}/profile/plans-usage`,
  };
}

export function workbuddyCheckinHeaders(session) {
  return {
    ...sessionBaseHeaders(session),
    Accept: "application/json",
    "Content-Type": "application/json",
    "User-Agent": WORKBUDDY_BROWSER_UA,
    Origin: WORKBUDDY_CN_BASE_URL,
    Referer: `${WORKBUDDY_CN_BASE_URL}/`,
  };
}
