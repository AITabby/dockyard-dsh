import { PROVIDER_BEHAVIOR_CAPABILITIES, defineProviderModule } from "../../../packages/core/src/index.mjs";

export function createRuncomputerModule({ driver = {} } = {}) {
  return defineProviderModule({
    id: "runcomputer",
    displayName: "Runcomputer",
    capabilities: [
      "api_key_auth",
      "catalog",
      "quota",
      "invoke",
      "stream",
      // Loads RUNCOMPUTER_API_KEY from DSH Credentials (the same ref the
      // custom llm-pi-ai provider uses), so the account appears automatically.
      PROVIDER_BEHAVIOR_CAPABILITIES.AUTO_PROVISION_FREE_ACCOUNT,
      // The service rotates its free models frequently; opening the model
      // panel should always read the live catalog instead of a stale cache.
      PROVIDER_BEHAVIOR_CAPABILITIES.FORCE_LIVE_CATALOG,
    ],
    driver,
  });
}

export {
  RuncomputerDriver,
  createRuncomputerCatalogLoader,
  createRuncomputerDriver,
  discoverLocalRuncomputerKeys,
  discoverRuncomputerKeysFromDshCredentials,
  parseRuncomputerCatalog,
  parseRuncomputerPriceBoard,
  summarizeRuncomputerCandidate,
} from "./driver.mjs";

export {
  DEFAULT_RUNCOMPUTER_BASE_URL,
  DEFAULT_RUNCOMPUTER_CHAT_ENDPOINT,
  DEFAULT_RUNCOMPUTER_CREDITS_ENDPOINT,
  DEFAULT_RUNCOMPUTER_ME_ENDPOINT,
  DEFAULT_RUNCOMPUTER_MODELS_ENDPOINT,
  DEFAULT_RUNCOMPUTER_PRICE_PAGE,
  buildRuncomputerMessages,
  buildRuncomputerRequest,
  createRuncomputerNativeExecutor,
  isRuncomputerNonChatModel,
  runcomputerInputModalities,
  runcomputerThinkingDisabled,
  runcomputerNativeTransportConstants,
  runcomputerReasoningFor,
} from "./native-transport.mjs";
