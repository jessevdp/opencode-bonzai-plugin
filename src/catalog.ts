export const DEFAULT_BASE_URL = "https://connect.iobonzai.com"
export const BEDROCK = "bonzai-bedrock"
export const OPENAI = "bonzai-openai"
export const UNIVERSAL = "bonzai-universal"
export const VERTEX = "bonzai-vertex"
export const IMAGES = "bonzai-images"

export const PROVIDER_IDS = [UNIVERSAL, OPENAI, BEDROCK, VERTEX, IMAGES] as const
export type ProviderID = (typeof PROVIDER_IDS)[number]

export type Json = Record<string, any>
export type Inventory = Record<ProviderID, Json[]>

const MODELS_DEV_URL = "https://models.dev/api.json"
const MIN_CONTEXT = 100_000
const DEFAULT_EFFORTS = ["low", "medium", "high"]
const GPT_IMAGE_QUALITIES = ["low", "medium", "high"]
const ADAPTIVE_THINKING = { type: "adaptive", display: "summarized" }
const BEDROCK_ANTHROPIC_BETA =
  "claude-code-20250219,interleaved-thinking-2025-05-14,fine-grained-tool-streaming-2025-05-14"

const MODELS_DEV_PROVIDER: Record<string, string> = {
  azure: "azure",
  bedrock: "amazon-bedrock",
  vertex_ai: "google-vertex",
  mistral: "mistral",
}

// Gemini goes through Bonzai's native Gemini route: its OpenAI-style image responses carry nulls opencode rejects.
function imageRoutes(baseURL: string): Record<string, { package: string; baseURL: string }> {
  return {
    azure: { package: "@opencode/ai/providers/openai-compatible/images", baseURL: `${baseURL}/v1` },
    vertex_ai: { package: "@opencode/ai/providers/google/images", baseURL: `${baseURL}/v1beta` },
  }
}

export function providerInfos(baseURL: string, apiKey: string): Record<ProviderID, Json> {
  return {
    [UNIVERSAL]: {
      id: UNIVERSAL,
      name: "Bonzai Universal",
      activation: "enabled",
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL, apiKey, litellmProxy: true, provider: UNIVERSAL },
    },
    [OPENAI]: {
      id: OPENAI,
      name: "Bonzai OpenAI",
      activation: "enabled",
      package: "@opencode/ai/providers/openai",
      settings: { baseURL: `${baseURL}/v1`, apiKey, litellmProxy: true },
    },
    [BEDROCK]: {
      id: BEDROCK,
      name: "Bonzai Bedrock",
      activation: "enabled",
      package: "@opencode/ai/providers/amazon-bedrock",
      headers: { "anthropic-beta": BEDROCK_ANTHROPIC_BETA },
      settings: { baseURL: `${baseURL}/bedrock`, apiKey, region: "eu-central-1", litellmProxy: true },
    },
    [VERTEX]: {
      id: VERTEX,
      name: "Bonzai Vertex",
      activation: "enabled",
      package: "@opencode/ai/providers/anthropic",
      settings: { baseURL: `${baseURL}/v1`, apiKey },
    },
    [IMAGES]: {
      id: IMAGES,
      name: "Bonzai Images",
      activation: "auto",
      package: "",
      settings: { apiKey },
    },
  }
}

const perMillion = (perToken: unknown) => (typeof perToken === "number" ? Math.round(perToken * 1e9) / 1e3 : 0)

async function getJson(url: string, headers: Record<string, string> = {}) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) })
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`)
  return response.json()
}

function isUsable(entry: Json) {
  const info = entry.model_info ?? {}
  return (
    info.mode === "chat" &&
    info.supports_function_calling === true &&
    (info.max_input_tokens ?? 0) >= MIN_CONTEXT &&
    !entry.model_name.startsWith("uncompliant-")
  )
}

const isImage = (entry: Json) => entry.model_info?.mode === "image_generation"

function providerFor(route: string, backendID: string): ProviderID {
  if (route === "azure") return OPENAI
  if (!backendID.includes("claude")) return UNIVERSAL
  return route === "vertex_ai" ? VERTEX : BEDROCK
}

// Bedrock is reached through its own native route, so it takes the backend ID. Vertex is reached
// through LiteLLM's /v1/messages, which only accepts a model_name alias.
function ids(providerID: ProviderID, backendID: string, names: string[]) {
  if (providerID === BEDROCK) return { id: backendID, modelID: backendID }
  const shortest = [...names].sort((a, b) => a.length - b.length)[0]
  if (providerID === VERTEX) {
    return { id: backendID.replace(/@.*$/, ""), modelID: names.find((name) => name.endsWith("-vertex")) ?? shortest }
  }
  const id = names.includes(backendID) ? backendID : shortest
  return { id, modelID: id }
}

// One entry per backend model: LiteLLM lists aliases and duplicate deployments separately.
function dedupe(entries: Json[]) {
  const groups = new Map<string, Json[]>()
  for (const entry of entries) {
    const backend = entry.litellm_params.model as string
    groups.set(backend, [...(groups.get(backend) ?? []), entry])
  }
  return [...groups.entries()].map(([backend, group]) => {
    const [route, ...rest] = backend.split("/")
    const backendID = rest.join("/")
    const names = group.map((entry) => entry.model_name as string)
    const providerID = providerFor(route, backendID)
    return { ...ids(providerID, backendID, names), providerID, route, backendID, info: group[0].model_info as Json }
  })
}

function lookup(modelsDev: Json, route: string, backendID: string): Json | undefined {
  const preferred = modelsDev[MODELS_DEV_PROVIDER[route]]?.models?.[backendID]
  if (preferred) return preferred
  const bare = backendID.replace(/^[a-z]+\./, "")
  for (const provider of Object.values<Json>(modelsDev)) {
    const match = provider.models?.[backendID] ?? provider.models?.[bare]
    if (match) return match
  }
}

function costs(info: Json) {
  const base = {
    input: perMillion(info.input_cost_per_token),
    output: perMillion(info.output_cost_per_token),
    cache: {
      read: perMillion(info.cache_read_input_token_cost),
      write: perMillion(info.cache_creation_input_token_cost),
    },
  }
  const tiers = [128, 200, 272, 512].flatMap((k) => {
    const input = info[`input_cost_per_token_above_${k}k_tokens`]
    if (typeof input !== "number") return []
    return [
      {
        tier: { type: "context", size: k * 1000 },
        input: perMillion(input),
        output: perMillion(info[`output_cost_per_token_above_${k}k_tokens`] ?? info.output_cost_per_token),
        cache: {
          read: perMillion(info[`cache_read_input_token_cost_above_${k}k_tokens`] ?? info.cache_read_input_token_cost),
          write: perMillion(
            info[`cache_creation_input_token_cost_above_${k}k_tokens`] ?? info.cache_creation_input_token_cost,
          ),
        },
      },
    ]
  })
  return [base, ...tiers]
}

// Mirrors opencode core's variant.ts, which config-defined models get but plugin-defined models don't.
function variants(providerID: ProviderID, backendID: string, info: Json, dev: Json | undefined) {
  if (!info.supports_reasoning) return []
  const options: Json[] | undefined = dev?.reasoning_options
  const effort = options ? options.find((option) => option.type === "effort") : { values: DEFAULT_EFFORTS }
  if (!effort) return []
  const efforts = (effort.values ?? DEFAULT_EFFORTS).filter((value: string) => value !== "none")
  if (providerID === UNIVERSAL || providerID === OPENAI) {
    return efforts.map((id: string) => ({ id, settings: { reasoningEffort: id } }))
  }
  const version = /(opus|sonnet|haiku)-(\d+)(?:-(\d+))?/.exec(backendID)
  const major = Number(version?.[2])
  const minor = Number(version?.[3] ?? 0)
  const manualThinking = (major === 3 && minor === 7) || (major === 4 && minor < 6)
  if (providerID === VERTEX) {
    return efforts.map((id: string) => ({
      id,
      settings: { ...(manualThinking ? {} : { thinking: ADAPTIVE_THINKING }), effort: id },
    }))
  }
  return efforts.map((id: string) => ({
    id,
    body: {
      additionalModelRequestFields: {
        ...(manualThinking ? {} : { thinking: ADAPTIVE_THINKING }),
        output_config: { effort: id },
      },
    },
  }))
}

function toModel(model: ReturnType<typeof dedupe>[number], dev: Json | undefined) {
  const { id, modelID, providerID, backendID, info } = model
  const input = ["text"]
  if (info.supports_vision) input.push("image")
  if (info.supports_pdf_input) input.push("pdf")
  return {
    id,
    modelID,
    providerID,
    ...(dev?.family ? { family: dev.family } : {}),
    name: dev?.name?.replace(/ \((EU|Global|US)\)$/, "") ?? id,
    capabilities: { tools: true, input, output: ["text"] },
    variants: variants(providerID, backendID, info, dev),
    time: { released: dev?.release_date ? Date.parse(dev.release_date) : 0 },
    cost: costs(info),
    status: dev?.status === "beta" ? "beta" : "active",
    enabled: true,
    limit: {
      context: dev?.limit?.context ?? info.max_input_tokens,
      input: info.max_input_tokens,
      output: info.max_output_tokens ?? dev?.limit?.output ?? 32_000,
    },
  }
}

function toImageModel(
  model: ReturnType<typeof dedupe>[number],
  dev: Json | undefined,
  routes: Record<string, { package: string; baseURL: string }>,
) {
  const { id, modelID, route, info } = model
  const input = ["text"]
  // Bonzai's Azure deployments 404 on /images/edits, so only Vertex models get input images.
  if (route !== "azure" && dev?.modalities?.input?.includes("image")) input.push("image")
  const qualities = dev?.family === "gpt-image" ? GPT_IMAGE_QUALITIES : []
  return {
    id,
    modelID,
    providerID: IMAGES,
    type: "image",
    package: routes[route].package,
    settings: { baseURL: routes[route].baseURL },
    ...(dev?.family ? { family: dev.family } : {}),
    name: dev?.name ?? id,
    capabilities: { tools: false, input, output: ["image"] },
    variants: qualities.map((quality) => ({ id: quality, settings: { quality } })),
    time: { released: dev?.release_date ? Date.parse(dev.release_date) : 0 },
    cost: [
      {
        input: perMillion(info.input_cost_per_token),
        output: perMillion(info.output_cost_per_image_token ?? info.output_cost_per_token),
        cache: { read: perMillion(info.cache_read_input_token_cost), write: 0 },
      },
    ],
    status: dev?.status === "beta" ? "beta" : "active",
    enabled: true,
    limit: { context: info.max_input_tokens ?? 0, output: info.max_output_tokens ?? 0 },
  }
}

export async function fetchInventory(baseURL: string, apiKey: string): Promise<Inventory> {
  const normalizedBase = baseURL.replace(/\/+$/, "")
  const routes = imageRoutes(normalizedBase)
  const [bonzai, modelsDev] = await Promise.all([
    getJson(`${normalizedBase}/model/info`, { Authorization: `Bearer ${apiKey}` }),
    getJson(MODELS_DEV_URL).catch(() => ({})),
  ])
  const inventory: Inventory = {
    [BEDROCK]: [],
    [VERTEX]: [],
    [OPENAI]: [],
    [UNIVERSAL]: [],
    [IMAGES]: [],
  }
  for (const model of dedupe(bonzai.data.filter(isUsable))) {
    const dev = lookup(modelsDev, model.route, model.backendID)
    if (dev?.status === "deprecated") continue
    inventory[model.providerID].push(toModel(model, dev))
  }
  for (const model of dedupe(bonzai.data.filter(isImage))) {
    if (!routes[model.route]) continue
    const dev = lookup(modelsDev, model.route, model.backendID)
    if (dev?.status === "deprecated") continue
    inventory[IMAGES].push(toImageModel(model, dev, routes))
  }
  return inventory
}
