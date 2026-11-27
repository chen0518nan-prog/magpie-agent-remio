// Remio Desktop & CLI Agent plugin for Magpie.
//
// Magpie writes the selected model, gateway endpoint, API key, and available
// model catalog into ~/.remio/magpie-agent.json. The companion Bun runtime
// (index.mjs) watches this bridge file and atomically syncs a dedicated
// "Magpie" custom provider into Remio's SQLite database (remiodb), preserving
// all user-defined custom providers and restoring previous settings on
// disconnect.

export const agent = {
  id: "remio",
  name: "Remio",
  bin: "remio",
  dir: "~/Library/Application Support/remio",
  config: "~/.remio/magpie-agent.json",
  format: "json",
  model: "model",
  effort: true,
  ua: ["remio", "Remio"],
  notice:
    "Restart Remio Desktop (or reopen Preferences → AI Service) if the new model does not take effect immediately. 若新模型未立即生效，请重启 Remio 桌面端或重新打开「设置 → AI 服务」。",
}

function summarizeModel(m) {
  if (!m || !m.id) return null
  const efforts = Array.isArray(m.efforts) ? m.efforts.filter(Boolean) : []
  return {
    id: String(m.id),
    name: String(m.name || m.id),
    context: typeof m.context === "number" && m.context > 0 ? m.context : 128000,
    reasoning: efforts.length > 0,
    efforts,
  }
}

export function connect({ gateway, model, models }) {
  const catalog = []
  const seen = new Set()

  const addModel = (entry) => {
    const item = summarizeModel(entry)
    if (!item || seen.has(item.id)) return
    seen.add(item.id)
    catalog.push(item)
  }

  if (model) addModel(model)
  if (Array.isArray(models)) {
    for (const m of models) {
      addModel(m)
      if (catalog.length >= 100) break
    }
  }

  const selected = summarizeModel(model)

  return {
    enabled: true,
    baseURL: gateway.v1,
    apiKey: gateway.key,
    modelName: selected?.name || "",
    context: selected?.context || 128000,
    reasoning: selected?.reasoning || false,
    efforts: selected?.efforts || [],
    models: catalog,
  }
}

export function own({ model }) {
  const list = [
    {
      value: "remio",
      model: "remio",
      direct: "Remio",
    },
  ]
  if (model && model !== "remio") {
    list.push({
      value: model,
      model,
      direct: "Remio",
    })
  }
  return list
}
