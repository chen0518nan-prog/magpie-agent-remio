// Companion Bun runtime for magpie-agent-remio.
//
// Watches ~/.remio/magpie-agent.json (written and restored by Magpie via
// remio.agent.js) and reconciles it with Remio Desktop's local SQLite database
// (remiodb), creating/updating a dedicated "Magpie" custom provider while
// leaving all user-defined custom providers intact.

import { Database } from "bun:sqlite"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const PLUGIN_ID = "agent-remio"
const PROVIDER_ID = "magpie-gateway"
const PROVIDER_NAME = "Magpie"
const BACKUP_VERSION = 1
const POLL_INTERVAL_MS = 2000

const KEY_MODEL_SETTING = "model_setting"
const KEY_CUSTOM_PROVIDER_ID = "custom_provider_id"
const KEY_LLM_USER_SETTINGS_V2 = "llm_user_settings_v2"

/**
 * Encrypt an API key using Remio's exact AES-256-CBC scheme:
 *   key = sha256("everdent.remio." + userId)
 *   iv  = sha256(userId + ".remio.ai").subarray(0, 16)
 */
function encryptRemioApiKey(plainText, userId) {
  const uid = String(userId ?? "")
  const key = crypto.createHash("sha256").update(`everdent.remio.${uid}`).digest()
  const iv = crypto.createHash("sha256").update(`${uid}.remio.ai`).digest().subarray(0, 16)
  const cipher = crypto.createCipheriv("aes-256-cbc", key, iv)
  let out = cipher.update(String(plainText), "utf8", "base64")
  out += cipher.final("base64")
  return out
}

function decryptRemioApiKey(cipherText, userId) {
  const uid = String(userId ?? "")
  const key = crypto.createHash("sha256").update(`everdent.remio.${uid}`).digest()
  const iv = crypto.createHash("sha256").update(`${uid}.remio.ai`).digest().subarray(0, 16)
  const decipher = crypto.createDecipheriv("aes-256-cbc", key, iv)
  let out = decipher.update(String(cipherText), "base64", "utf8")
  out += decipher.final("utf8")
  return out
}

function expandHome(p) {
  if (!p) return ""
  if (p === "~") return os.homedir()
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2))
  return p
}

function getDefaultRemioDataDir() {
  const home = os.homedir()
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Application Support", "remio")
  }
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming")
    return path.join(appData, "remio")
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(home, ".config")
  return path.join(xdg, "remio")
}

function resolveRemioPaths(remioDataDir) {
  const baseDir = expandHome(remioDataDir) || getDefaultRemioDataDir()
  const usersDir = path.join(baseDir, "Users")
  const globalDbPath = path.join(usersDir, "SharedData", "globaldb")

  if (!fs.existsSync(usersDir)) {
    return null
  }

  let userId = ""
  if (fs.existsSync(globalDbPath)) {
    let gdb
    try {
      gdb = new Database(globalDbPath, { readonly: true })
      gdb.run("PRAGMA busy_timeout = 3000")
      const auidRow = gdb.query("SELECT value FROM global_config WHERE key = 'auid' LIMIT 1").get()
      if (auidRow && auidRow.value != null && String(auidRow.value).trim()) {
        userId = String(auidRow.value).trim().replace(/^"|"$/g, "")
      } else {
        const row = gdb.query("SELECT id FROM profile LIMIT 1").get()
        if (row && row.id != null) {
          userId = String(row.id)
        }
      }
    } catch {
      // Fallback: proceed even if globaldb cannot be read
    } finally {
      gdb?.close()
    }
  }

  // Locate the active user directory containing remiodb:
  // 1) Prefer a directory with a matching remiocore_<HASH>.lock in baseDir
  // 2) Otherwise pick the most recently modified remiodb / remiodb-wal
  let bestDb = null
  let bestScore = -1
  let entries = []
  try {
    entries = fs.readdirSync(usersDir, { withFileTypes: true })
  } catch {
    return null
  }

  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name === "SharedData" || ent.name.startsWith(".")) continue
    const candidate = path.join(usersDir, ent.name, "remiodb")
    if (!fs.existsSync(candidate)) continue
    try {
      const dbMtime = fs.statSync(candidate).mtimeMs
      const walPath = `${candidate}-wal`
      const walMtime = fs.existsSync(walPath) ? fs.statSync(walPath).mtimeMs : 0
      const lockPath = path.join(baseDir, `remiocore_${ent.name}.lock`)
      const hasLock = fs.existsSync(lockPath)
      const score = Math.max(dbMtime, walMtime) + (hasLock ? 1e15 : 0)
      if (score > bestScore) {
        bestScore = score
        bestDb = candidate
      }
    } catch {
      // ignore unreadable entry
    }
  }

  if (!bestDb) return null
  return { baseDir, globalDbPath, remioDbPath: bestDb, userId }
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null
    const raw = fs.readFileSync(filePath, "utf8").trim()
    if (!raw) return null
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 })
  fs.renameSync(tmp, filePath)
}

function isBridgeConnected(bridge) {
  return Boolean(
    bridge &&
      typeof bridge === "object" &&
      typeof bridge.baseURL === "string" &&
      bridge.baseURL.trim() &&
      typeof bridge.apiKey === "string" &&
      bridge.apiKey.trim() &&
      typeof bridge.model === "string" &&
      bridge.model.trim() &&
      bridge.model !== "remio",
  )
}

function normalizeEfforts(efforts) {
  const allowed = new Set(["minimal", "low", "medium", "high", "xhigh"])
  if (!Array.isArray(efforts)) return ["medium"]
  const cleaned = efforts
    .map((e) => String(e).toLowerCase().trim())
    .filter((e) => allowed.has(e))
  return cleaned.length > 0 ? [...new Set(cleaned)] : ["medium"]
}

function makeCustomModelRowId(modelId) {
  const hash = crypto.createHash("sha256").update(`${PROVIDER_ID}:${modelId}`).digest("hex").slice(0, 16)
  return `magpie-model-${hash}`
}

function getStorageValue(db, table, key) {
  const row = db.query(`SELECT value FROM ${table} WHERE key = ?`).get(key)
  return row ? row.value : null
}

function setStorageValue(db, table, key, value) {
  if (value === null || value === undefined) {
    db.query(`DELETE FROM ${table} WHERE key = ?`).run(key)
  } else {
    db.query(`INSERT INTO ${table} (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(
      key,
      String(value),
    )
  }
}

function tableExists(db, tableName) {
  const row = db
    .query("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName)
  return Boolean(row)
}

function applyConnectedState({ remioDbPath, userId, bridge, backupPath, syncCatalog = true }) {
  const db = new Database(remioDbPath)
  try {
    db.run("PRAGMA busy_timeout = 5000")
    db.run("PRAGMA foreign_keys = ON")

    if (
      !tableExists(db, "custom_providers") ||
      !tableExists(db, "custom_models") ||
      !tableExists(db, "storage_render") ||
      !tableExists(db, "storage_main")
    ) {
      return { ok: false, reason: "remiodb missing required tables" }
    }

    // Create a one-time backup of Remio's pre-Magpie settings before first write
    if (!fs.existsSync(backupPath)) {
      const backup = {
        version: BACKUP_VERSION,
        savedAt: new Date().toISOString(),
        storageRender: {
          [KEY_MODEL_SETTING]: getStorageValue(db, "storage_render", KEY_MODEL_SETTING),
          [KEY_CUSTOM_PROVIDER_ID]: getStorageValue(db, "storage_render", KEY_CUSTOM_PROVIDER_ID),
        },
        storageMain: {
          [KEY_LLM_USER_SETTINGS_V2]: getStorageValue(db, "storage_main", KEY_LLM_USER_SETTINGS_V2),
        },
      }
      writeJsonAtomic(backupPath, backup)
    }

    const apiHost = bridge.baseURL.trim().replace(/\/+$/, "")
    const apiKey = bridge.apiKey.trim()
    const encryptedKey = userId ? encryptRemioApiKey(apiKey, userId) : apiKey
    const selectedId = bridge.model.trim()
    const selectedName = (bridge.modelName || selectedId).trim()
    const selectedContext =
      typeof bridge.context === "number" && bridge.context > 0 ? bridge.context : 128000
    const selectedReasoning = Boolean(bridge.reasoning)
    const selectedEfforts = normalizeEfforts(bridge.efforts)

    const modelsToSync = []
    const seen = new Set()
    const addModel = (m) => {
      if (!m || !m.id) return
      const id = String(m.id).trim()
      if (!id || seen.has(id)) return
      seen.add(id)
      const name = String(m.name || id).trim()
      const context = typeof m.context === "number" && m.context > 0 ? m.context : 128000
      const reasoning = Boolean(m.reasoning)
      const efforts = normalizeEfforts(m.efforts)
      modelsToSync.push({
        rowId: makeCustomModelRowId(id),
        modelId: id,
        name,
        maxContextLength: context,
        reasoningMode: reasoning ? "supported" : "notsupported",
        supportedEfforts: JSON.stringify(efforts),
        defaultEffort: efforts.includes("medium") ? "medium" : efforts[0],
      })
    }

    addModel({
      id: selectedId,
      name: selectedName,
      context: selectedContext,
      reasoning: selectedReasoning,
      efforts: selectedEfforts,
    })

    if (syncCatalog && Array.isArray(bridge.models)) {
      for (const m of bridge.models) {
        addModel(m)
      }
    }

    const llmModelConfig = {
      provider: PROVIDER_NAME,
      modelId: selectedId,
      modelName: selectedName,
      contextLength: selectedContext,
      supportReasoning: selectedReasoning,
      useSystemModel: false,
      isCustomProvider: true,
      customProviderId: PROVIDER_ID,
      apiKey,
    }

    const existingV2Raw = getStorageValue(db, "storage_main", KEY_LLM_USER_SETTINGS_V2)
    let existingV2 = {}
    if (existingV2Raw) {
      try {
        const parsed = JSON.parse(existingV2Raw)
        if (parsed && typeof parsed === "object") existingV2 = parsed
      } catch {
        existingV2 = {}
      }
    }

    const nextV2 = {
      ...existingV2,
      basicModel: llmModelConfig,
      advancedModel: llmModelConfig,
    }

    const tx = db.transaction(() => {
      // 1. Upsert dedicated Magpie custom provider
      db.query(
        `INSERT INTO custom_providers
           (id, name, api_host, api_key_encrypted, default_basic_model, default_advanced_model, created_at, updated_at)
         VALUES
           (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           api_host = excluded.api_host,
           api_key_encrypted = excluded.api_key_encrypted,
           default_basic_model = excluded.default_basic_model,
           default_advanced_model = excluded.default_advanced_model,
           updated_at = datetime('now')`,
      ).run(PROVIDER_ID, PROVIDER_NAME, apiHost, encryptedKey, selectedName, selectedName)

      // 2. Replace custom_models belonging ONLY to magpie-gateway
      db.query("DELETE FROM custom_models WHERE provider_id = ?").run(PROVIDER_ID)
      const insertModel = db.query(
        `INSERT INTO custom_models
           (id, provider_id, name, model_id, max_context_length, reasoning_mode, supported_reasoning_efforts, default_reasoning_effort, created_at, updated_at)
         VALUES
           (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`,
      )
      for (const m of modelsToSync) {
        insertModel.run(
          m.rowId,
          PROVIDER_ID,
          m.name,
          m.modelId,
          m.maxContextLength,
          m.reasoningMode,
          m.supportedEfforts,
          m.defaultEffort,
        )
      }

      // 3. Point Remio's active provider & V2 model settings to Magpie
      setStorageValue(db, "storage_render", KEY_MODEL_SETTING, "baseUrl")
      setStorageValue(db, "storage_render", KEY_CUSTOM_PROVIDER_ID, PROVIDER_ID)
      setStorageValue(db, "storage_main", KEY_LLM_USER_SETTINGS_V2, JSON.stringify(nextV2))
    })

    tx()
    return { ok: true, action: "connected", model: selectedId, count: modelsToSync.length }
  } finally {
    db.close()
  }
}

function applyDisconnectedState({ remioDbPath, backupPath }) {
  const backup = readJsonSafe(backupPath)
  const db = new Database(remioDbPath)
  try {
    db.run("PRAGMA busy_timeout = 5000")
    db.run("PRAGMA foreign_keys = ON")

    if (!tableExists(db, "custom_providers")) {
      return { ok: false, reason: "remiodb missing custom_providers" }
    }

    const hadProvider = Boolean(
      db.query("SELECT 1 AS ok FROM custom_providers WHERE id = ?").get(PROVIDER_ID),
    )

    if (!hadProvider && !backup) {
      return { ok: true, action: "noop" }
    }

    const tx = db.transaction(() => {
      // Remove only Magpie's custom provider (FK cascade cleans custom_models)
      db.query("DELETE FROM custom_models WHERE provider_id = ?").run(PROVIDER_ID)
      db.query("DELETE FROM custom_providers WHERE id = ?").run(PROVIDER_ID)

      if (backup) {
        if (tableExists(db, "storage_render") && backup.storageRender) {
          setStorageValue(
            db,
            "storage_render",
            KEY_MODEL_SETTING,
            backup.storageRender[KEY_MODEL_SETTING],
          )
          setStorageValue(
            db,
            "storage_render",
            KEY_CUSTOM_PROVIDER_ID,
            backup.storageRender[KEY_CUSTOM_PROVIDER_ID],
          )
        }
        if (tableExists(db, "storage_main") && backup.storageMain) {
          setStorageValue(
            db,
            "storage_main",
            KEY_LLM_USER_SETTINGS_V2,
            backup.storageMain[KEY_LLM_USER_SETTINGS_V2],
          )
        }
      }
    })

    tx()

    if (fs.existsSync(backupPath)) {
      try {
        fs.unlinkSync(backupPath)
      } catch {
        // ignore
      }
    }

    return { ok: true, action: "disconnected" }
  } finally {
    db.close()
  }
}

function createReconciler({ bridgePath, backupPath, remioDataDir, syncCatalog, log }) {
  let lastFingerprint = null

  return function reconcile() {
    let raw = ""
    try {
      raw = fs.existsSync(bridgePath) ? fs.readFileSync(bridgePath, "utf8") : ""
    } catch {
      raw = ""
    }

    const fingerprint = `${raw}|${fs.existsSync(backupPath) ? "1" : "0"}`
    if (fingerprint === lastFingerprint) return

    const paths = resolveRemioPaths(remioDataDir)
    if (!paths) return

    let bridge = null
    if (raw.trim()) {
      try {
        bridge = JSON.parse(raw)
      } catch {
        bridge = null
      }
    }

    try {
      const result = isBridgeConnected(bridge)
        ? applyConnectedState({
            remioDbPath: paths.remioDbPath,
            userId: paths.userId,
            bridge,
            backupPath,
            syncCatalog,
          })
        : applyDisconnectedState({
            remioDbPath: paths.remioDbPath,
            backupPath,
          })

      if (result.ok) {
        lastFingerprint = `${raw}|${fs.existsSync(backupPath) ? "1" : "0"}`
        if (result.action === "connected") {
          log("info", `synced Magpie model ${result.model} (${result.count} models) to Remio`)
        } else if (result.action === "disconnected") {
          log("info", "restored Remio provider settings and removed Magpie custom provider")
        }
      }
    } catch (err) {
      log("warn", `reconcile failed: ${err?.message || String(err)}`)
    }
  }
}

export default {
  id: PLUGIN_ID,
  async server(input, options) {
    const opts = options || input?.magpie?.options || {}
    const remioDir = path.join(os.homedir(), ".remio")
    const bridgePath = path.join(remioDir, "magpie-agent.json")
    const backupPath = path.join(remioDir, "magpie-backup.json")
    const syncCatalog = opts.syncCatalog !== false

    const log = (level, message) => {
      try {
        input?.client?.app?.log?.({
          body: { service: PLUGIN_ID, level, message },
        })
      } catch {
        // ignore logging failures
      }
    }

    const reconcile = createReconciler({
      bridgePath,
      backupPath,
      remioDataDir: opts.remioDataDir || "",
      syncCatalog,
      log,
    })

    // Initial sync on plugin host start
    reconcile()

    // Watch ~/.remio for immediate updates when Magpie edits magpie-agent.json
    try {
      fs.mkdirSync(remioDir, { recursive: true })
      const watcher = fs.watch(remioDir, (_eventType, filename) => {
        if (!filename || filename === "magpie-agent.json") {
          reconcile()
        }
      })
      watcher.unref?.()
    } catch {
      // Fallback polling below handles environments where fs.watch is unavailable
    }

    const timer = setInterval(reconcile, POLL_INTERVAL_MS)
    timer.unref?.()

    // Return empty hooks: this package is an Agent plugin (declared via
    // magpie.agent in package.json), not a model provider.
    return {}
  },
}

export const _internal = {
  PROVIDER_ID,
  PROVIDER_NAME,
  encryptRemioApiKey,
  decryptRemioApiKey,
  isBridgeConnected,
  normalizeEfforts,
  makeCustomModelRowId,
  resolveRemioPaths,
  applyConnectedState,
  applyDisconnectedState,
  createReconciler,
}
