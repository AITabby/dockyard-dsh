/**
 * Runcomputer used to be configured by hand as a custom `llm-pi-ai` provider:
 *
 *   - id: llm-pi-ai
 *     config:
 *       providers:
 *         runcomputer: { apiKeyEnv: RUNCOMPUTER_API_KEY, baseURL: https://api.runcomputer.id/v1, ... }
 *
 * DSH allows one adapter per provider route, so that block also claims the
 * `runcomputer` route this plugin now serves with a live catalog and balance.
 * The key itself stays in DSH Credentials (the plugin discovers
 * `RUNCOMPUTER_API_KEY`), so the custom profile is redundant. This migration
 * removes only that one provider entry, only when its baseURL is the official
 * Runcomputer API, and leaves every other custom provider untouched.
 */
const RUNCOMPUTER_ROUTE = "runcomputer";
const RUNCOMPUTER_BASE_URL = /^https:\/\/api\.runcomputer\.id(?:\/|$)/iu;

function providerProfiles(descriptor) {
  const user = descriptor?.user;
  if (user && typeof user === "object" && user.providers && typeof user.providers === "object") return user.providers;
  const value = descriptor?.value;
  if (value && typeof value === "object" && value.providers && typeof value.providers === "object") return value.providers;
  return null;
}

/**
 * Remove the legacy hand-written Runcomputer provider from `llm-pi-ai`, if it
 * points at the official Runcomputer API. Never throws: a host without a
 * writable settings service simply keeps the old route, and the adapter
 * registration fallback keeps every other provider working.
 */
export async function migrateLegacyRuncomputerProfile({ settings = null, logger = null } = {}) {
  if (!settings || typeof settings.describe !== "function" || typeof settings.mutate !== "function") {
    return { migrated: false, reason: "settings-unavailable" };
  }
  let descriptor;
  try {
    const described = settings.describe({ redactSecrets: true });
    const list = Array.isArray(described) ? described : [];
    descriptor = list.find((entry) => entry?.ns === "llm-pi-ai") ?? null;
  } catch (error) {
    return { migrated: false, reason: "describe-failed", error };
  }
  if (!descriptor) return { migrated: false, reason: "no-pi-ai-namespace" };
  const providers = providerProfiles(descriptor);
  const profile = providers?.[RUNCOMPUTER_ROUTE] ?? null;
  if (!profile) return { migrated: false, reason: "absent" };
  const baseURL = typeof profile?.baseURL === "string" ? profile.baseURL.trim() : "";
  if (!RUNCOMPUTER_BASE_URL.test(baseURL)) {
    return { migrated: false, reason: "different-base-url", baseURL };
  }
  try {
    await settings.mutate(
      "llm-pi-ai",
      [{ op: "unset", path: ["providers", RUNCOMPUTER_ROUTE] }],
      descriptor.revision ?? undefined,
    );
  } catch (error) {
    logger?.warn?.(`迁移旧 Runcomputer 自定义配置失败（保留原配置）：${error?.message ?? error}`);
    return { migrated: false, reason: "write-failed", error };
  }
  logger?.info?.("已将 Runcomputer 从 llm-pi-ai 自定义服务商迁移为 Dockyard 内置 provider；API Key 仍保留在 DSH Credentials（RUNCOMPUTER_API_KEY）。");
  return { migrated: true, baseURL };
}
