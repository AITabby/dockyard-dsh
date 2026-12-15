import { defineProviderModule } from "../../../packages/core/src/provider-module.mjs";

export function createWorkBuddyModule({ driver = {} } = {}) {
  return defineProviderModule({
    id: "workbuddy",
    displayName: "WorkBuddy",
    capabilities: [
      "oauth_discovery",
      "oauth_import",
      "oauth_refresh",
      "quota",
      "catalog",
      "invoke",
      "stream",
    ],
    driver,
  });
}

export {
  WorkBuddyDriver,
  BUILTIN_WORKBUDDY_MODELS,
  claimWorkBuddyDailyCheckin,
  createWorkBuddyCatalogLoader,
  createWorkBuddyDriver,
  parseWorkBuddyCatalog,
  parseWorkBuddyCredits,
  summarizeWorkBuddyCandidate,
  workBuddyQuotaSnapshot,
} from "./driver.mjs";

export {
  DEFAULT_WORKBUDDY_CHAT_ENDPOINT,
  buildWorkBuddyMessages,
  buildWorkBuddyRequest,
  createWorkBuddyNativeExecutor,
  workbuddyNativeTransportConstants,
} from "./native-transport.mjs";

export {
  WORKBUDDY_BROWSER_UA,
  WORKBUDDY_CATALOG_UA,
  WORKBUDDY_CHAT_PATH,
  WORKBUDDY_CHAT_UA,
  WORKBUDDY_CN_BASE_URL,
  WORKBUDDY_CN_CATALOG_URL,
  WORKBUDDY_CHECKIN_PATH,
  WORKBUDDY_CHECKIN_STATUS_PATH,
  WORKBUDDY_CREDITS_PATH,
  WORKBUDDY_REFRESH_PATH,
  clearWorkBuddyKeyDescriptorCache,
  decryptWorkBuddyField,
  findWorkBuddyAuthFile,
  loadWorkBuddyDesktopSession,
  loadWorkBuddyKeyDescriptor,
  normalizeWorkBuddySession,
  refreshWorkBuddySession,
  resolveWorkBuddyElectronExecutable,
  workbuddyBillingHeaders,
  workbuddyCatalogHeaders,
  workbuddyChatHeaders,
  workbuddyCheckinHeaders,
} from "./workbuddy-auth.mjs";
