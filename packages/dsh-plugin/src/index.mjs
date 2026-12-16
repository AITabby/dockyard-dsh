import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PROVIDER_BEHAVIOR_CAPABILITIES } from "../../core/src/contracts.mjs";
import { createDefaultProviderEntries, DockyardRuntime } from "../../runtime/src/dockyard-runtime.mjs";
import { createDockyardLlmAdapter, defaultCatalogCachePath } from "../../dsh-bridge/src/index.mjs";
import {
  createAntigravityCatalogLoader,
  createAntigravityNativeExecutor,
  createAntigravityNativeQuotaReader,
  createAntigravityProjectResolver,
} from "../../../modules/provider-antigravity/src/index.mjs";
import { createGrokCatalogLoader, createGrokNativeExecutor } from "../../../modules/provider-grok/src/index.mjs";
import { createClaudeCatalogLoader, createClaudeNativeExecutor } from "../../../modules/provider-claude/src/index.mjs";
import { createAgentRouterCatalogLoader, createAgentRouterNativeExecutor } from "../../../modules/provider-agentrouter/src/index.mjs";
import { createMinimaxCatalogLoader, createMinimaxNativeExecutor } from "../../../modules/provider-minimax/src/index.mjs";
import { createWorkBuddyCatalogLoader, createWorkBuddyNativeExecutor } from "../../../modules/provider-workbuddy/src/index.mjs";
import { createCroliFreeCatalogLoader, createCroliFreeNativeExecutor } from "../../../modules/provider-croil-free/src/index.mjs";
import { createCursorCatalogLoader, createCursorNativeExecutor } from "../../../modules/provider-cursor/src/index.mjs";
import { createOpencodeCatalogLoader, createOpencodeNativeExecutor } from "../../../modules/provider-opencode/src/index.mjs";
import { createCommandCodeCatalogLoader, createCommandCodeNativeExecutor } from "../../../modules/provider-commandcode/src/index.mjs";
import { createHermesCatalogLoader, createHermesNativeExecutor } from "../../../modules/provider-hermes/src/index.mjs";
import { createOpenRouterFreeCatalogLoader, createOpenRouterFreeNativeExecutor } from "../../../modules/provider-openrouter-free/src/index.mjs";
import { createRuncomputerCatalogLoader, createRuncomputerNativeExecutor } from "../../../modules/provider-runcomputer/src/index.mjs";
import { runCliCommand } from "../../providers/src/cli-agent-transport.mjs";
import {
  createCodexDshCatalogLoader,
  createCodexDshRequestExecutor,
  createPiAiModelRegistryLoader,
} from "./codex-transport.mjs";
import { createDockyardCommand, DockyardDshService } from "./dockyard-service.mjs";
import { createDockyardCredentialStore } from "./dockyard-credential-store.mjs";
import { NativeKeyPoolHost } from "./native-key-pool-host.mjs";
import { patchFakeIpVpnSupport } from "./vpn-ssrf-patch.mjs";
import { migrateLegacyRuncomputerProfile } from "./runcomputer-profile-migration.mjs";

// Ensure VPN / Fake-IP SSRF protection is patched as early as possible
patchFakeIpVpnSupport();

export const name = "dockyard-dsh";
export const inject = ["llm", "commands", "credentials", "settings", "webServer"];

function contextLogger(ctx, name) {
  try {
    const factory = typeof ctx?.get === "function" ? ctx.get("logger") : null;
    if (typeof factory === "function") return factory(name);
  } catch {
    // Logger is optional; plugin diagnostics must never prevent DSH boot.
  }
  return console;
}

/**
 * DSH Cordis plugin entry.
 *
 * Provider modules are composed by DockyardRuntime. This plugin only exposes
 * their provider-neutral routes to DSH, so adding a future provider does not
 * require another branch in the DSH integration.
 */
// How often parked accounts are retried, in milliseconds.
const RELIST_INTERVAL_MS = 5 * 60 * 1000;

export function apply(ctx, config = {}) {
  patchFakeIpVpnSupport();
  const runtimeOptions = { ...(config.runtimeOptions ?? {}) };
  let catalogWarmers = [];
  if (!config.runtime && !runtimeOptions.providers) {
    const antigravityOptions = {
      ...(runtimeOptions.antigravity ?? {}),
    };
    // Resolve the Code Assist project for the selected OAuth account before
    // native requests. A configured project remains an explicit fast path;
    // otherwise loadCodeAssist supplies the account-scoped project instead of
    // sending a fabricated default envelope.
    antigravityOptions.projectResolver = antigravityOptions.projectResolver
      ?? createAntigravityProjectResolver(antigravityOptions);
    antigravityOptions.quotaReader = runtimeOptions.antigravity?.quotaReader
      ?? createAntigravityNativeQuotaReader(antigravityOptions);
    runtimeOptions.antigravity = antigravityOptions;
    const modelRegistryLoader = runtimeOptions.modelRegistryLoader
      ?? createPiAiModelRegistryLoader();
    const antigravityCatalogLoader = runtimeOptions.catalogLoaders?.antigravity
      ?? createAntigravityCatalogLoader({ ...antigravityOptions, registryLoader: modelRegistryLoader });
    runtimeOptions.requestExecutors = {
      ...(runtimeOptions.requestExecutors ?? {}),
      "openai-codex": runtimeOptions.requestExecutors?.["openai-codex"] ?? createCodexDshRequestExecutor(),
      antigravity: runtimeOptions.requestExecutors?.antigravity ?? createAntigravityNativeExecutor({
        ...antigravityOptions,
      }),
      claude: runtimeOptions.requestExecutors?.claude ?? createClaudeNativeExecutor(runtimeOptions.claude ?? {}),
      cursor: runtimeOptions.requestExecutors?.cursor ?? createCursorNativeExecutor(runtimeOptions.cursor ?? {}),
      opencode: runtimeOptions.requestExecutors?.opencode ?? createOpencodeNativeExecutor(runtimeOptions.opencode ?? {}),
      grok: runtimeOptions.requestExecutors?.grok ?? createGrokNativeExecutor(runtimeOptions.grok ?? {}),
      commandcode: runtimeOptions.requestExecutors?.commandcode ?? createCommandCodeNativeExecutor(runtimeOptions.commandcode ?? {}),
      hermes: runtimeOptions.requestExecutors?.hermes ?? createHermesNativeExecutor(runtimeOptions.hermes ?? {}),
      "openrouter-free": runtimeOptions.requestExecutors?.["openrouter-free"] ?? createOpenRouterFreeNativeExecutor(runtimeOptions["openrouter-free"] ?? runtimeOptions.openrouterFree ?? {}),
      agentrouter: runtimeOptions.requestExecutors?.agentrouter ?? createAgentRouterNativeExecutor(runtimeOptions.agentrouter ?? {}),
      minimax: runtimeOptions.requestExecutors?.minimax ?? createMinimaxNativeExecutor(runtimeOptions.minimax ?? {}),
      workbuddy: runtimeOptions.requestExecutors?.workbuddy ?? createWorkBuddyNativeExecutor(runtimeOptions.workbuddy ?? {}),
      "croli-free": runtimeOptions.requestExecutors?.["croli-free"] ?? createCroliFreeNativeExecutor(runtimeOptions["croli-free"] ?? runtimeOptions.croliFree ?? {}),
      runcomputer: runtimeOptions.requestExecutors?.runcomputer ?? createRuncomputerNativeExecutor(runtimeOptions.runcomputer ?? {}),
    };
    runtimeOptions.catalogLoaders = {
      ...(runtimeOptions.catalogLoaders ?? {}),
      "openai-codex": runtimeOptions.catalogLoaders?.["openai-codex"] ?? createCodexDshCatalogLoader(runtimeOptions.codex ?? {}),
      antigravity: antigravityCatalogLoader,
      grok: runtimeOptions.catalogLoaders?.grok ?? createGrokCatalogLoader({
        ...(runtimeOptions.grok ?? {}),
        commandRunner: runtimeOptions.grok?.commandRunner ?? runCliCommand,
        registryLoader: modelRegistryLoader,
      }),
      claude: runtimeOptions.catalogLoaders?.claude ?? createClaudeCatalogLoader({ registryLoader: modelRegistryLoader }),
      cursor: runtimeOptions.catalogLoaders?.cursor ?? createCursorCatalogLoader(runtimeOptions.cursor ?? {}),
      opencode: runtimeOptions.catalogLoaders?.opencode ?? createOpencodeCatalogLoader({
        ...(runtimeOptions.opencode ?? {}),
        registryLoader: modelRegistryLoader,
      }),
      commandcode: runtimeOptions.catalogLoaders?.commandcode ?? createCommandCodeCatalogLoader(runtimeOptions.commandcode ?? {}),
      hermes: runtimeOptions.catalogLoaders?.hermes ?? createHermesCatalogLoader(runtimeOptions.hermes ?? {}),
      "openrouter-free": runtimeOptions.catalogLoaders?.["openrouter-free"] ?? createOpenRouterFreeCatalogLoader(runtimeOptions["openrouter-free"] ?? runtimeOptions.openrouterFree ?? {}),
      agentrouter: runtimeOptions.catalogLoaders?.agentrouter ?? createAgentRouterCatalogLoader(runtimeOptions.agentrouter ?? {}),
      minimax: runtimeOptions.catalogLoaders?.minimax ?? createMinimaxCatalogLoader(runtimeOptions.minimax ?? {}),
      workbuddy: runtimeOptions.catalogLoaders?.workbuddy ?? createWorkBuddyCatalogLoader(runtimeOptions.workbuddy ?? {}),
      "croli-free": runtimeOptions.catalogLoaders?.["croli-free"] ?? createCroliFreeCatalogLoader(runtimeOptions["croli-free"] ?? runtimeOptions.croliFree ?? {}),
      runcomputer: runtimeOptions.catalogLoaders?.runcomputer ?? createRuncomputerCatalogLoader(runtimeOptions.runcomputer ?? {}),
    };
    runtimeOptions.providers = createDefaultProviderEntries(runtimeOptions);
    catalogWarmers = Object.entries(runtimeOptions.catalogLoaders)
      .filter(([, loader]) => typeof loader === "function");
  }
  const runtime = config.runtime ?? new DockyardRuntime(runtimeOptions);

  // Catalogs load when a provider is opened, never at boot: eagerly fetching
  // every connected subscription's model list made startup wait on the network
  // for vendors the user is not looking at. DOCKYARD_WARM_CATALOGS=1 restores
  // the old eager behaviour for diagnostics.
  const warmCatalogs = String(process.env.DOCKYARD_WARM_CATALOGS ?? "") === "1";
  if (warmCatalogs && catalogWarmers.length > 0 && typeof runtime.init === "function") {
    void (async () => {
      await runtime.init();
      const providers = runtime.snapshot?.().providers ?? [];
      const accountsByProvider = new Map(providers.map((provider) => [provider.providerId, provider.accounts ?? []]));
      await Promise.all(catalogWarmers
        .filter(([providerId]) => runtime.hasProviderCapability?.(providerId, PROVIDER_BEHAVIOR_CAPABILITIES.CATALOG_WARMUP))
        .map(([providerId, loader]) => loader({ accounts: accountsByProvider.get(providerId) ?? [], secretStore: runtime.secretStore }).catch(() => null)));

      // An account whose authorization expired is parked, not deleted: an
      // official client may have rotated the token in the meantime. Retry those
      // on a slow timer so the panel is not the only thing that revives one.
      const relistTimer = setInterval(() => {
        Promise.resolve(runtime.relistExpiredAccounts?.() ?? null).catch(() => {});
      }, RELIST_INTERVAL_MS);
      relistTimer.unref?.();
      if (typeof ctx.on === "function") ctx.on("dispose", () => clearInterval(relistTimer));
    })().catch((error) => {
      contextLogger(ctx, "dockyard-dsh").warn?.(error);
    });
  }

  // DSH's adapter registry is all-or-nothing per registration: one route that
  // another adapter already owns (for example a hand-written `llm-pi-ai`
  // `runcomputer` profile that predates this plugin provider) makes
  // registerAdapter() throw and would leave every Dockyard provider unrouted.
  // Register what we own, skip only the conflicting route, and try to migrate
  // the legacy Runcomputer profile so the route can be reclaimed. This also
  // covers a route claimed between apply() and the effect running.
  const requestedProviderIds = config.providers ?? runtime.listProviderIds();
  const foreignProviderRoutes = () => {
    try {
      return new Set((ctx.llm?.listProviders?.() ?? []).map((provider) => provider?.id).filter(Boolean));
    } catch {
      return new Set();
    }
  };
  const isDuplicateAdapterError = (error) => error?.code === "DUPLICATE_ADAPTER"
    || /already registered/u.test(String(error?.message ?? ""));
  const adapterHandles = [];
  const ownedProviderIds = new Set();
  const skippedProviderIds = new Set();

  const adapter = createDockyardLlmAdapter({
    runtime,
    providerIds: requestedProviderIds,
    // Only announced when a catalog's model set really changed, so the picker
    // is not re-listed on every poll.
    onCatalogChanged: () => {
      try {
        ctx.emit("llm/adapters-updated");
        ctx.llm?.emitAdaptersUpdated?.();
      } catch {}
    },
    catalogCachePath: config.catalogCachePath ?? defaultCatalogCachePath(),
    // Resolve this only when a request is actually streamed. The attachment
    // service is installed by DSH's base profile after plugin composition;
    // reading it while the plugin graph is being composed breaks boot.
    attachmentsResolver: () => {
      try {
        return typeof ctx.get === "function" ? ctx.get("attachments") : ctx.attachments;
      } catch {
        return undefined;
      }
    },
  });
  const disposeOf = (result) => {
    // DSH may hand back a disposer for hot reload/unplug; keep it so the
    // effect can unregister instead of leaving a stale adapter behind.
    if (typeof result?.dispose === "function") return result.dispose.bind(result);
    if (typeof result === "function") return result;
    return null;
  };
  const registerProviderRoutes = (providerIds) => {
    let remaining = providerIds.filter((providerId) => !ownedProviderIds.has(providerId));
    while (remaining.length > 0) {
      try {
        const handle = disposeOf(ctx.llm.registerAdapter(remaining, adapter));
        if (handle) adapterHandles.push(handle);
        for (const providerId of remaining) {
          ownedProviderIds.add(providerId);
          skippedProviderIds.delete(providerId);
        }
        break;
      } catch (error) {
        if (!isDuplicateAdapterError(error)) throw error;
        const foreign = foreignProviderRoutes();
        const conflicting = remaining.filter((providerId) => foreign.has(providerId));
        if (conflicting.length > 0) {
          for (const providerId of conflicting) skippedProviderIds.add(providerId);
          remaining = remaining.filter((providerId) => !foreign.has(providerId));
          continue;
        }
        // The conflicting route is not visible in listProviders() yet, so the
        // failing batch cannot be narrowed. Register one route at a time so a
        // single foreign route does not cost every other Dockyard provider.
        for (const providerId of remaining.splice(0)) {
          try {
            const handle = disposeOf(ctx.llm.registerAdapter([providerId], adapter));
            if (handle) adapterHandles.push(handle);
            ownedProviderIds.add(providerId);
            skippedProviderIds.delete(providerId);
          } catch (routeError) {
            if (!isDuplicateAdapterError(routeError)) throw routeError;
            skippedProviderIds.add(providerId);
          }
        }
        break;
      }
    }
  };
  const disposeAdapter = () => {
    for (const dispose of adapterHandles.splice(0).reverse()) {
      try { dispose(); } catch { /* one failing dispose must not break teardown */ }
    }
    ownedProviderIds.clear();
  };
  if (typeof ctx.effect === "function") {
    ctx.effect(() => {
      registerProviderRoutes(adapter.providers());
      // When the settings service is not mounted yet (or at all), the
      // migration in the service effect cannot run, so report the skipped
      // route here instead of staying silent.
      const settingsAvailable = typeof ctx.get === "function" ? ctx.get("settings") : ctx.settings;
      if (skippedProviderIds.size > 0 && !settingsAvailable) {
        contextLogger(ctx, "dockyard-dsh").warn?.(
          `DSH 已有其他适配器占用 provider 路由：${[...skippedProviderIds].join(", ")}；`
          + "已跳过这些路由，请移除 DSH 自定义服务商中的同名配置后重启。",
        );
      }
      return () => { try { disposeAdapter(); } catch { /* ignore */ } };
    }, "dockyard-dsh: llm adapter");
  } else {
    registerProviderRoutes(adapter.providers());
  }

  // The runtime is the source of truth for DSH itself. Commands, the native
  // control surface, and generation all consume this same in-process runtime.
  if (typeof runtime.init === "function") {
    const notifyAdaptersUpdated = () => {
      try {
        adapter.invalidateCatalog?.();
        ctx.emit("llm/adapters-updated");
        ctx.llm?.emitAdaptersUpdated?.();
      } catch {}
    };
    const service = config.service ?? new DockyardDshService({
      runtime,
      ...(config.serviceOptions ?? {}),
      logger: config.serviceOptions?.logger ?? contextLogger(ctx, "dockyard-dsh"),
      notifyAdaptersUpdated,
    });
    if (typeof ctx.provide === "function") ctx.provide("dockyard", service);
    // Cordis only makes the injected credential/settings services available
    // after this effect enters the active plugin fiber. Do not construct the
    // host during apply(), or a missing service can abort the entire DSH boot.
    let nativeKeyPool = config.nativeKeyPool ?? null;
    const install = () => {
      try {
        const credentials = typeof ctx.get === "function" ? ctx.get("credentials") : ctx.credentials;
        if (credentials && typeof runtime.setSecretStore === "function") {
          runtime.setSecretStore(createDockyardCredentialStore(credentials, runtime.secretStore));
        }
      } catch (error) {
        contextLogger(ctx, "dockyard-dsh").warn?.(`DSH Credentials 接入失败，将保留原有安全存储：${error.message}`);
      }
      // Start after the Cordis effect enters the active plugin fiber. Native
      // key-pool wiring is optional and must never prevent the DSH web host
      // from booting while the service graph is still settling.
      nativeKeyPool ??= new NativeKeyPoolHost(ctx, {
        logger: config.serviceOptions?.logger ?? contextLogger(ctx, "dockyard-dsh"),
        contextWindowOverrides: runtime.contextWindowOverrides,
      });
      const nativeKeyPoolReady = nativeKeyPool.start();
      void nativeKeyPoolReady.catch((error) => {
        contextLogger(ctx, "dockyard-dsh").warn?.(error);
      });
      // A hand-written llm-pi-ai `runcomputer` profile claims the same route
      // and would block this plugin's adapter registration. DSH's settings
      // service is only reachable inside the active fiber, so the cleanup runs
      // here, then the skipped route can be claimed.
      const settings = typeof ctx.get === "function" ? ctx.get("settings") : ctx.settings;
      if (skippedProviderIds.has("runcomputer") && settings) {
        void migrateLegacyRuncomputerProfile({ settings, logger: contextLogger(ctx, "dockyard-dsh") })
          .then(async (result) => {
            if (!result?.migrated) {
              contextLogger(ctx, "dockyard-dsh").warn?.(
                "DSH 已有其他适配器占用 provider 路由：runcomputer；"
                + "已跳过该路由，请移除 DSH 自定义服务商中的同名配置后重启。",
              );
              return;
            }
            // The pi-ai adapter releases its route when the profile update is
            // applied; retry briefly so the reclaimed route is picked up.
            for (let attempt = 0; attempt < 5 && !ownedProviderIds.has("runcomputer"); attempt += 1) {
              if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 200));
              try {
                registerProviderRoutes(["runcomputer"]);
              } catch {}
            }
            if (ownedProviderIds.has("runcomputer")) {
              try {
                ctx.emit?.("llm/adapters-updated");
                ctx.llm?.emitAdaptersUpdated?.();
              } catch {}
            } else {
              contextLogger(ctx, "dockyard-dsh").warn?.(
                "Runcomputer 旧配置已移除，但 DSH 尚未释放该路由；请重启 DSH 生效。",
              );
            }
          })
          .catch((error) => {
            contextLogger(ctx, "dockyard-dsh").warn?.(`Runcomputer 路由接管失败：${error?.message ?? error}`);
          });
      } else if (skippedProviderIds.size > 0) {
        contextLogger(ctx, "dockyard-dsh").warn?.(
          `DSH 已有其他适配器占用 provider 路由：${[...skippedProviderIds].join(", ")}；`
          + "已跳过这些路由，请移除 DSH 自定义服务商中的同名配置后重启。",
        );
      }
      const unregister = ctx.commands?.register?.(createDockyardCommand(service));
      void service.start().catch((error) => {
        contextLogger(ctx, "dockyard-dsh").error?.(error);
      });

      // The native composer UI talks to the service through DSH's typed
      // Gateway. Keep this import lazy so the local runtime/tests remain
      // independent from a DSH installation, while a real DSH host gets the
      // visual account/quota controls mounted beside the model selector.
      let remoteFiberPromise;
      if (typeof ctx.plugin === "function") {
        remoteFiberPromise = import("./dockyard-remote-host.mjs")
          .then(({ DockyardRemoteService }) => ctx.plugin(DockyardRemoteService, { service, nativeKeyPool }))
          .catch((error) => {
            contextLogger(ctx, "dockyard-dsh").error?.(error);
            return null;
          });
      }
      let unregisterArtifactsRoute;
      try {
        const webServer = ctx.webServer ?? (typeof ctx.get === "function" ? ctx.get("webServer") : null);
        if (webServer && typeof webServer.register === "function") {
          unregisterArtifactsRoute = webServer.register({
            kind: "prefix",
            path: "/artifacts",
            handler: async (req, res) => {
              try {
                const url = new URL(req.url, "http://127.0.0.1");
                const cleanPath = url.pathname.replace(/^\/artifacts\/?/, "");
                if (!cleanPath || cleanPath.includes("..")) {
                  res.writeHead(403);
                  res.end("Forbidden");
                  return;
                }
                const filePath = join(process.cwd(), "artifacts", cleanPath);
                if (!existsSync(filePath)) {
                  res.writeHead(404);
                  res.end("Not Found");
                  return;
                }
                const ext = cleanPath.split(".").pop()?.toLowerCase();
                const mimeTypes = {
                  png: "image/png",
                  jpg: "image/jpeg",
                  jpeg: "image/jpeg",
                  webp: "image/webp",
                  gif: "image/gif",
                  svg: "image/svg+xml",
                };
                const contentType = mimeTypes[ext] ?? "application/octet-stream";
                const content = readFileSync(filePath);
                res.writeHead(200, {
                  "Content-Type": contentType,
                  "Content-Length": content.length,
                  "Cache-Control": "public, max-age=3600",
                });
                res.end(content);
              } catch (err) {
                res.writeHead(500);
                res.end("Internal Server Error");
              }
            },
          });
        }
      } catch (error) {
        contextLogger(ctx, "dockyard-dsh").warn?.(`Failed to register /artifacts/ route: ${error.message}`);
      }

      return async () => {
        // Isolate every cleanup step: one failing dispose must not prevent
        // the remaining teardown (command unregister, service dispose), which
        // would leave a stale `dockyard` command registered on hot reload.
        try { unregisterArtifactsRoute?.(); } catch { /* ignore */ }
        try { await remoteFiberPromise?.catch?.(() => null); } catch { /* ignore */ }
        try { await nativeKeyPoolReady.catch?.(() => null); } catch { /* ignore */ }
        try { nativeKeyPool?.dispose?.(); } catch { /* ignore */ }
        try { unregister?.(); } catch { /* ignore */ }
        try { await service.dispose(); } catch { /* ignore */ }
      };
    };
    if (typeof ctx.effect === "function") {
      ctx.effect(install, "dockyard-dsh: service and commands");
    } else {
      install();
    }
  }
}

export { DockyardRuntime };
export { createDockyardLlmAdapter };
export { NativeKeyPoolHost } from "./native-key-pool-host.mjs";
export { DockyardDshService, createDockyardCommand } from "./dockyard-service.mjs";
