import { PROVIDER_BEHAVIOR_CAPABILITIES, defineProviderModule } from "../../../packages/core/src/index.mjs";

export function createTraeCnModule({ driver = {} } = {}) {
  return defineProviderModule({
    id: "trae-cn",
    displayName: "Trae CN",
    // Trae CN has its own authorization page, so the panel offers a real
    // "log in" button: the plugin runs the loopback callback and takes the
    // credential from the page, exactly as the IDE itself does.
    capabilities: [
      "oauth_authorization",
      "oauth_import",
      "quota",
      "catalog",
      "invoke",
      "stream",
      // Trae rotates its lineup (a new DeepSeek release appeared in the
      // client while the old list was cached); opening the model panel
      // should read the roster live instead of serving a stale catalog.
      PROVIDER_BEHAVIOR_CAPABILITIES.FORCE_LIVE_CATALOG,
    ],
    driver,
  });
}

export {
  TraeCnSubscriptionDriver,
  createTraeCnDriver,
  parseTraeCnCatalog,
  mergeTraeCnRoster,
  summarizeTraeCnCandidate,
  traeCnEntryFromLive,
} from "./driver.mjs";

export {
  PROVIDER_ID,
  TRAE_CN_CHAT_FUNCTION,
  TRAE_CN_CONTEXT_FALLBACK,
  TRAE_CN_MODEL_FUNCTIONS,
  TRAE_CN_MODELS,
  TRAE_CN_SITE,
  TRAE_CN_UNSUPPORTED_MODEL_IDS,
  claimTraeDailyCredits,
  createTraeNativeExecutor,
  exchangeTraeTokenByAuthCode,
  exchangeTraeTokenByRefreshToken,
  newTraeDevice,
  newTraeDeviceKeyPair,
  newTraePkce,
  readTraeCallback,
  readTraeCredits,
  readTraeModelRoster,
  readTraeUserPayIdentity,
  signTraeDeviceProof,
  startTraeSignIn,
  traeAuthorizationUrl,
  traeChatBody,
  traeTools,
  traeRequestError,
  traeHeaders,
  traeMessages,
  traeSseEvents,
  traeWhen,
} from "./native-transport.mjs";
