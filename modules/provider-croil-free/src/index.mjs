import { defineProviderModule, PROVIDER_CAPABILITIES, PROVIDER_BEHAVIOR_CAPABILITIES } from "../../../packages/core/src/index.mjs";
import { createCroliFreeDriver } from "./driver.mjs";

export function createCroliFreeModule(options = {}) {
  const driver = options.driver ?? createCroliFreeDriver(options);
  return defineProviderModule({
    id: "croli-free",
    displayName: "Croli Free",
    capabilities: [
      ...PROVIDER_CAPABILITIES,
      PROVIDER_BEHAVIOR_CAPABILITIES.API_KEY_AUTH,
      PROVIDER_BEHAVIOR_CAPABILITIES.AUTO_PROVISION_FREE_ACCOUNT,
      PROVIDER_BEHAVIOR_CAPABILITIES.FORCE_LIVE_CATALOG,
    ],
    driver,
  });
}

export {
  CroliFreeDriver,
  createCroliFreeCatalogLoader,
  createCroliFreeDriver,
  fetchCroliFreeUsage,
  parseCroliFreeCatalog,
  summarizeCroliFreeCandidate,
} from "./driver.mjs";

export {
  BUILTIN_CROLI_FREE_MODELS,
  CROLI_FREE_ANTHROPIC_VERSION,
  CROLI_FREE_FALLBACK_BASE,
  CROLI_FREE_USER_AGENT,
  buildCroliFreeRequest,
  createCroliFreeNativeExecutor,
  croliFreeHeaders,
  croliFreeNativeTransportConstants,
  discoverCroliProxy,
  estimateCroliFreeTokens,
  normalizeCroliProxyBaseUrl,
  parseCroliProxyPaste,
  fingerprintCroliKey,
  maskCroliKey,
} from "./native-transport.mjs";
