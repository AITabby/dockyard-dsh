import { defineProviderModule } from "../../../packages/core/src/provider-module.mjs";

export function createMinimaxModule({ driver = {} } = {}) {
  return defineProviderModule({
    id: "minimax",
    displayName: "MiniMax",
    capabilities: [
      "api_key_auth",
      "catalog",
      "quota",
      "invoke",
      "stream",
    ],
    driver,
  });
}

export {
  MinimaxDriver,
  BUILTIN_MINIMAX_MODELS,
  MINIMAX_REASONING,
  createMinimaxCatalogLoader,
  createMinimaxDriver,
  discoverLocalMinimaxKeys,
  discoverMinimaxKeysFromDshCredentials,
  minimaxQuotaWindows,
  parseMinimaxCatalog,
  summarizeMinimaxCandidate,
} from "./driver.mjs";

export {
  DEFAULT_MINIMAX_CHAT_ENDPOINT,
  DEFAULT_MINIMAX_MODELS_ENDPOINT,
  DEFAULT_MINIMAX_QUOTA_ENDPOINT,
  buildMinimaxMessages,
  buildMinimaxRequest,
  createMinimaxNativeExecutor,
  minimaxNativeTransportConstants,
} from "./native-transport.mjs";

export {
  MINIMAX_CODE_OAUTH_CLIENT_ID,
  MINIMAX_CODE_SIGNIN_BASE,
  MINIMAX_CODE_SIGN_SECRET,
  claimMinimaxCodeDailyCheckin,
  loadMinimaxCodeSessions,
  minimaxCodeSigninHeaders,
  minimaxCodeSigninQuery,
  persistMinimaxCodeSession,
  refreshMinimaxCodeSession,
} from "./minimax-code-auth.mjs";
