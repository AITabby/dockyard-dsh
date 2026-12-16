import assert from "node:assert/strict";
import test from "node:test";

import { migrateLegacyRuncomputerProfile } from "../packages/dsh-plugin/src/runcomputer-profile-migration.mjs";

function settingsWith(value, { revision = 7 } = {}) {
  const calls = [];
  let state = structuredClone(value);
  return {
    calls,
    state: () => state,
    describe: () => [{ ns: "llm-pi-ai", revision, value: structuredClone(state) }],
    async mutate(ns, ops, expectedRevision) {
      calls.push({ ns, ops, expectedRevision });
      for (const op of ops) {
        if (op.op === "unset") delete state.providers[op.path[1]];
      }
    },
  };
}

test("the legacy hand-written Runcomputer provider is removed and the key ref stays", async () => {
  const settings = settingsWith({
    providers: {
      runcomputer: {
        displayName: "openai-completions",
        apiKeyEnv: "RUNCOMPUTER_API_KEY",
        api: "openai-completions",
        baseURL: "https://api.runcomputer.id/v1",
        models: [{ id: "deepseek-v4.1-flash-1017" }],
      },
      other: { apiKeyEnv: "OTHER_KEY", baseURL: "https://other.example/v1" },
    },
  });
  const result = await migrateLegacyRuncomputerProfile({ settings });
  assert.equal(result.migrated, true);
  assert.deepEqual(settings.calls, [{
    ns: "llm-pi-ai",
    ops: [{ op: "unset", path: ["providers", "runcomputer"] }],
    expectedRevision: 7,
  }]);
  assert.deepEqual(Object.keys(settings.state().providers), ["other"]);
  assert.equal(settings.state().providers.other.apiKeyEnv, "OTHER_KEY");
});

test("a Runcomputer entry pointing at a different endpoint is left alone", async () => {
  const settings = settingsWith({
    providers: {
      runcomputer: { apiKeyEnv: "RUNCOMPUTER_API_KEY", baseURL: "https://proxy.example/v1" },
    },
  });
  const result = await migrateLegacyRuncomputerProfile({ settings });
  assert.equal(result.migrated, false);
  assert.equal(result.reason, "different-base-url");
  assert.equal(settings.calls.length, 0);
});

test("no custom Runcomputer profile means nothing is written", async () => {
  const settings = settingsWith({ providers: { other: { baseURL: "https://other.example/v1" } } });
  const result = await migrateLegacyRuncomputerProfile({ settings });
  assert.equal(result.migrated, false);
  assert.equal(result.reason, "absent");
  assert.equal(settings.calls.length, 0);
});

test("a write refusal is reported without throwing", async () => {
  const settings = {
    describe: () => [{
      ns: "llm-pi-ai",
      revision: 1,
      user: { providers: { runcomputer: { baseURL: "https://api.runcomputer.id/v1" } } },
    }],
    async mutate() {
      const error = new Error("conflict");
      error.code = "SETTINGS_CONFLICT";
      throw error;
    },
  };
  const warnings = [];
  const result = await migrateLegacyRuncomputerProfile({ settings, logger: { warn: (message) => warnings.push(message) } });
  assert.equal(result.migrated, false);
  assert.equal(result.reason, "write-failed");
  assert.ok(warnings.some((message) => message.includes("conflict")));
});

test("a missing settings service is handled silently", async () => {
  assert.equal((await migrateLegacyRuncomputerProfile({ settings: null })).reason, "settings-unavailable");
});
