import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { agent, connect, own } from "./remio.agent.js"
import { _internal } from "./index.mjs"

function createMockRemioDb(dir) {
  const dbPath = path.join(dir, "remiodb")
  const db = new Database(dbPath)
  db.run(`
    CREATE TABLE custom_providers (
      id varchar PRIMARY KEY NOT NULL,
      name varchar NOT NULL,
      api_host varchar NOT NULL,
      api_key_encrypted varchar NOT NULL,
      created_at datetime NOT NULL DEFAULT (datetime('now')),
      updated_at datetime NOT NULL DEFAULT (datetime('now')),
      default_basic_model varchar NULL,
      default_advanced_model varchar NULL
    );
    CREATE TABLE custom_models (
      id varchar PRIMARY KEY NOT NULL,
      provider_id varchar NOT NULL,
      name varchar NOT NULL,
      model_id varchar NOT NULL,
      max_context_length integer NOT NULL,
      created_at datetime NOT NULL DEFAULT (datetime('now')),
      updated_at datetime NOT NULL DEFAULT (datetime('now')),
      reasoning_mode varchar NOT NULL DEFAULT 'supported',
      supported_reasoning_efforts text NOT NULL DEFAULT '["medium"]',
      default_reasoning_effort varchar NULL DEFAULT 'medium',
      FOREIGN KEY (provider_id) REFERENCES custom_providers (id) ON DELETE CASCADE
    );
    CREATE TABLE storage_main (
      key varchar PRIMARY KEY NOT NULL,
      value varchar NOT NULL
    );
    CREATE TABLE storage_render (
      key varchar PRIMARY KEY NOT NULL,
      value varchar NOT NULL
    );
  `)
  return dbPath
}

describe("remio.agent.js", () => {
  test("exports valid agent metadata", () => {
    expect(agent.id).toBe("remio")
    expect(agent.name).toBe("Remio")
    expect(agent.config).toBe("~/.remio/magpie-agent.json")
    expect(agent.format).toBe("json")
    expect(agent.model).toBe("model")
  })

  test("connect writes gateway endpoint, api key, and deduplicated model catalog", () => {
    const out = connect({
      gateway: { url: "http://127.0.0.1:3425", v1: "http://127.0.0.1:3425/v1", key: "magpie-remio-key" },
      model: { id: "anthropic/claude-sonnet-4-5", name: "Claude Sonnet 4.5", context: 200000, efforts: ["low", "high"] },
      models: [
        { id: "anthropic/claude-sonnet-4-5", name: "Claude Sonnet 4.5", context: 200000, efforts: ["low", "high"] },
        { id: "openai/gpt-5", name: "GPT-5", context: 400000, efforts: ["medium"] },
      ],
    })

    expect(out.enabled).toBe(true)
    expect(out.baseURL).toBe("http://127.0.0.1:3425/v1")
    expect(out.apiKey).toBe("magpie-remio-key")
    expect(out.modelName).toBe("Claude Sonnet 4.5")
    expect(out.reasoning).toBe(true)
    expect(out.models).toHaveLength(2)
  })

  test("own returns Remio default entry", () => {
    const list = own({ model: "remio" })
    expect(list).toEqual([{ value: "remio", model: "remio", direct: "Remio" }])
  })
})

describe("index.mjs runtime bridge", () => {
  test("encryptRemioApiKey and decryptRemioApiKey round-trip identically", () => {
    const secret = "mp_agent_remio_test_secret_123456"
    const userId = "2606295347"
    const encrypted = _internal.encryptRemioApiKey(secret, userId)
    expect(encrypted).not.toBe(secret)
    expect(_internal.decryptRemioApiKey(encrypted, userId)).toBe(secret)
  })

  test("connect syncs Magpie provider & models while preserving existing custom providers, and disconnect restores cleanly", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-agent-remio-test-"))
    try {
      const remioDbPath = createMockRemioDb(tmp)
      const backupPath = path.join(tmp, "magpie-backup.json")
      const userId = "2606295347"

      // Seed an existing user custom provider and previous storage settings
      const seedDb = new Database(remioDbPath)
      seedDb
        .query(
          "INSERT INTO custom_providers (id, name, api_host, api_key_encrypted) VALUES (?, ?, ?, ?)",
        )
        .run("user-existing", "My OpenRouter", "https://openrouter.ai/api/v1", "enc-existing")
      seedDb
        .query("INSERT INTO storage_render (key, value) VALUES (?, ?)")
        .run("model_setting", "remio")
      seedDb.close()

      // 1. Connect
      const res1 = _internal.applyConnectedState({
        remioDbPath,
        userId,
        backupPath,
        syncCatalog: true,
        bridge: {
          enabled: true,
          baseURL: "http://127.0.0.1:3425/v1",
          apiKey: "mp-key-123",
          model: "anthropic/claude-sonnet-4-5",
          modelName: "Claude Sonnet 4.5",
          context: 200000,
          reasoning: true,
          efforts: ["low", "medium", "high"],
          models: [
            { id: "anthropic/claude-sonnet-4-5", name: "Claude Sonnet 4.5", context: 200000, reasoning: true, efforts: ["low", "medium", "high"] },
            { id: "openai/gpt-5", name: "GPT-5", context: 400000, reasoning: true, efforts: ["medium"] },
          ],
        },
      })
      expect(res1.ok).toBe(true)
      expect(res1.action).toBe("connected")
      expect(res1.count).toBe(2)

      // Verify DB state
      const checkDb = new Database(remioDbPath, { readonly: true })
      const providers = checkDb.query("SELECT id, name, api_host, api_key_encrypted, default_basic_model FROM custom_providers ORDER BY id").all()
      expect(providers).toHaveLength(2)
      const magpieProv = providers.find((p) => p.id === _internal.PROVIDER_ID)
      expect(magpieProv.name).toBe("Magpie")
      expect(magpieProv.api_host).toBe("http://127.0.0.1:3425/v1")
      expect(_internal.decryptRemioApiKey(magpieProv.api_key_encrypted, userId)).toBe("mp-key-123")
      expect(magpieProv.default_basic_model).toBe("Claude Sonnet 4.5")

      const models = checkDb.query("SELECT model_id, name, max_context_length, reasoning_mode FROM custom_models WHERE provider_id = ?").all(_internal.PROVIDER_ID)
      expect(models).toHaveLength(2)

      const ms = checkDb.query("SELECT value FROM storage_render WHERE key = 'model_setting'").get()
      const cpid = checkDb.query("SELECT value FROM storage_render WHERE key = 'custom_provider_id'").get()
      const v2 = JSON.parse(checkDb.query("SELECT value FROM storage_main WHERE key = 'llm_user_settings_v2'").get().value)
      expect(ms.value).toBe("baseUrl")
      expect(cpid.value).toBe(_internal.PROVIDER_ID)
      expect(v2.basicModel.modelId).toBe("anthropic/claude-sonnet-4-5")
      expect(v2.basicModel.customProviderId).toBe(_internal.PROVIDER_ID)
      checkDb.close()

      // 2. Disconnect
      const res2 = _internal.applyDisconnectedState({ remioDbPath, backupPath })
      expect(res2.ok).toBe(true)
      expect(res2.action).toBe("disconnected")
      expect(fs.existsSync(backupPath)).toBe(false)

      // Verify restoration & preservation of existing provider
      const afterDb = new Database(remioDbPath, { readonly: true })
      const remainingProviders = afterDb.query("SELECT id FROM custom_providers").all()
      expect(remainingProviders).toEqual([{ id: "user-existing" }])
      expect(afterDb.query("SELECT value FROM storage_render WHERE key = 'model_setting'").get().value).toBe("remio")
      expect(afterDb.query("SELECT value FROM storage_render WHERE key = 'custom_provider_id'").get()).toBeNull()
      expect(afterDb.query("SELECT value FROM storage_main WHERE key = 'llm_user_settings_v2'").get()).toBeNull()
      afterDb.close()
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
