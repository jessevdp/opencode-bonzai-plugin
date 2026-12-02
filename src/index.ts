import { createHash } from "crypto"
import { realpathSync } from "fs"
import { appendFile } from "fs/promises"
import { homedir, tmpdir } from "os"
import { join, resolve } from "path"
import {
  DEFAULT_BASE_URL,
  fetchInventory,
  PROVIDER_IDS,
  providerInfos,
  type Inventory,
  type Json,
} from "./catalog"

const PLUGIN_ID = "io.bonzai"
const INTEGRATION_ID = "bonzai"
const REFRESH_MS = 60 * 60 * 1000
const LOG_FILE = join(tmpdir(), "opencode-bonzai.log")

interface KeyConfig {
  apiKey: string
  projects?: string | string[]
}

interface BonzaiOptions {
  baseURL?: string
  apiKey?: string
  keys?: KeyConfig[]
}

interface KeyEntry {
  key: string
  label: string
  projects: string[]
  priority: number
}

interface ResolvedKey {
  key: string
  label: string
  reason: string
}

// Plugins have no logger and console output never reaches opencode.log.
const log = (message: unknown) =>
  appendFile(
    LOG_FILE,
    `${new Date().toISOString()} ${message instanceof Error ? message.stack || String(message) : String(message)}\n`,
  ).catch(() => {})

function expandPath(pattern: string): string {
  const expanded = pattern === "~" ? homedir() : pattern.startsWith("~/") ? join(homedir(), pattern.slice(2)) : pattern
  return expanded.replace(/\/+$/, "")
}

function canonicalPath(path: string): string {
  const resolved = resolve(path)
  try {
    return realpathSync(resolved)
  } catch {
    return resolved
  }
}

function canonicalWildcard(pattern: string): string {
  const star = pattern.indexOf("*")
  const slash = pattern.lastIndexOf("/", star)
  if (slash <= 0) return pattern
  return `${canonicalPath(pattern.slice(0, slash))}${pattern.slice(slash)}`
}

function matchesPattern(target: string, rawPattern: string): number {
  const normalizedTarget = canonicalPath(target)
  const pattern = expandPath(rawPattern)
  if (!pattern) return -1

  if (!pattern.includes("*")) {
    const resolvedPattern = canonicalPath(pattern)
    if (normalizedTarget === resolvedPattern || normalizedTarget.startsWith(`${resolvedPattern}/`)) {
      return resolvedPattern.length
    }
    return -1
  }

  const normalizedPattern = canonicalWildcard(pattern)
  const escaped = normalizedPattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, ".*")
    .replace(/\*/g, "[^/]*")
  const regex = new RegExp(`^${escaped}(?:/.*)?$`)
  if (!regex.test(normalizedTarget)) return -1
  return normalizedPattern.replace(/\*/g, "").length
}

function extractKey(value: unknown): string | undefined {
  if (!value) return undefined
  if (typeof value === "string") return value.trim() || undefined
  if (typeof value === "object") {
    const record = value as Json
    if (typeof record.key === "string") return record.key.trim() || undefined
    if (typeof record.value === "string") return record.value.trim() || undefined
  }
  return undefined
}

function parseProjects(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.flatMap((item) => (typeof item === "string" ? parseProjects(item) : []))
  }
  if (typeof raw !== "string") return []
  return raw
    .split(/[,\n]/)
    .map((entry) => entry.trim())
    .filter(Boolean)
}

async function collectEntries(ctx: any, options: BonzaiOptions): Promise<KeyEntry[]> {
  const entries: KeyEntry[] = []

  for (const [index, item] of (options.keys ?? []).entries()) {
    const key = item?.apiKey?.trim()
    if (!key) continue
    entries.push({ key, label: `options.keys[${index}]`, projects: parseProjects(item.projects), priority: 3 })
  }

  const response = await ctx.integration.get({ integrationID: INTEGRATION_ID })
  const connections: Json[] = response?.data?.connections ?? response?.connections ?? []
  const active = await ctx.integration.connection.active(INTEGRATION_ID)

  for (const conn of connections) {
    const resolved = await ctx.integration.connection.resolve(conn)
    const key = extractKey(resolved)
    if (!key) continue

    if (conn.type === "env") {
      entries.push({ key, label: conn.name || "BONZAI_API_KEY", projects: [], priority: 0 })
      continue
    }

    const isActive = active?.type === "credential" && active.id === conn.id
    entries.push({
      key,
      label: conn.label || conn.id || "Bonzai",
      projects: parseProjects(resolved?.metadata?.projects),
      priority: isActive ? 2 : 1,
    })
  }

  return entries
}

async function resolveApiKey(ctx: any, options: BonzaiOptions): Promise<ResolvedKey | undefined> {
  const directKey = options.apiKey?.trim()
  if (directKey) return { key: directKey, label: "options.apiKey", reason: "config" }

  const locations = [ctx.location?.directory, ctx.location?.project?.canonical].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  )
  const entries = await collectEntries(ctx, options)

  let bestScoped: { key: string; label: string; pattern: string; score: number; priority: number } | undefined
  let bestGlobal: { key: string; label: string; priority: number } | undefined

  for (const entry of entries) {
    if (entry.projects.length === 0) {
      if (!bestGlobal || entry.priority > bestGlobal.priority) {
        bestGlobal = { key: entry.key, label: entry.label, priority: entry.priority }
      }
      continue
    }

    for (const pattern of entry.projects) {
      for (const loc of locations) {
        const score = matchesPattern(loc, pattern)
        if (score < 0) continue
        if (
          !bestScoped ||
          score > bestScoped.score ||
          (score === bestScoped.score && entry.priority > bestScoped.priority)
        ) {
          bestScoped = { key: entry.key, label: entry.label, pattern, score, priority: entry.priority }
        }
      }
    }
  }

  if (bestScoped) {
    return { key: bestScoped.key, label: bestScoped.label, reason: `matched ${bestScoped.pattern}` }
  }
  if (bestGlobal) {
    return { key: bestGlobal.key, label: bestGlobal.label, reason: "global" }
  }
  return undefined
}

const cacheKeyFor = (baseURL: string, apiKey: string) =>
  `inventory:${createHash("sha256").update(`${baseURL}\0${apiKey}`).digest("hex").slice(0, 16)}`

export default {
  id: PLUGIN_ID,
  async setup(ctx: any) {
    const options: BonzaiOptions = (ctx.options ?? {}) as BonzaiOptions
    const baseURL = (options.baseURL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, "")

    await ctx.integration.transform((editor: any) => {
      editor.update(INTEGRATION_ID, (integration: any) => {
        integration.name = "Bonzai"
      })
      editor.method.update({
        integrationID: INTEGRATION_ID,
        method: {
          type: "key",
          label: "Bonzai API key",
          form: [
            {
              key: "projects",
              type: "string",
              title: "Project directories (optional)",
              description: [
                "Leave blank for a global key (used everywhere unless a project path matches).",
                "- Single path: ~/projects/acme (matches subdirectories and git worktrees)",
                "- Multiple paths: ~/projects/acme, ~/projects/acme-infra",
                "Glob syntax (* and **) is also supported, e.g. ~/projects/acme-*.",
              ].join("\n"),
              placeholder: "Leave blank for a global key, or e.g. ~/projects/acme",
              required: false,
            },
          ],
        },
      })
      editor.method.update({
        integrationID: INTEGRATION_ID,
        method: { type: "env", names: ["BONZAI_API_KEY"] },
      })
    })

    let activeKey: string | undefined
    let activeDescription: string | undefined
    let inventory: Inventory | undefined
    let disposed = false

    const dir = ctx.location?.directory || "unknown"

    const loadLocal = async (reload: boolean): Promise<string | undefined> => {
      const resolved = await resolveApiKey(ctx, options)
      if (disposed) return undefined
      if (!resolved) {
        const hadState = activeKey !== undefined || inventory !== undefined
        activeKey = undefined
        activeDescription = undefined
        inventory = undefined
        if (hadState) void log(`[${dir}] no Bonzai key configured`)
        if (reload && hadState) await ctx.provider.reload()
        return undefined
      }

      const nextKey = resolved.key
      const nextDescription = `"${resolved.label}" (${resolved.reason})`
      const keyChanged = nextKey !== activeKey
      if (keyChanged || nextDescription !== activeDescription) {
        activeDescription = nextDescription
        void log(`[${dir}] using ${nextDescription}`)
      }
      activeKey = nextKey

      if (keyChanged || !inventory) {
        const cached = (await ctx.storage.get(cacheKeyFor(baseURL, nextKey))) as Inventory | undefined
        if (disposed || activeKey !== nextKey) return undefined
        inventory = cached
        if (reload) await ctx.provider.reload()
      }

      return nextKey
    }

    let refreshingKey: string | undefined
    let refreshPromise: Promise<void> | undefined

    const startRefresh = (key: string) => {
      if (disposed || (refreshPromise && refreshingKey === key)) return
      refreshingKey = key
      const promise = fetchInventory(baseURL, key)
        .then(async (fresh) => {
          if (disposed || activeKey !== key) return
          inventory = fresh
          await ctx.storage.set(cacheKeyFor(baseURL, key), fresh)
          if (disposed || activeKey !== key) return
          await ctx.provider.reload()
        })
        .catch(log)
        .finally(() => {
          if (refreshPromise === promise) {
            refreshPromise = undefined
            refreshingKey = undefined
          }
        })
      refreshPromise = promise
    }

    const sync = async () => {
      const nextKey = await loadLocal(true)
      if (!nextKey) return
      startRefresh(nextKey)
    }

    const initialKey = await loadLocal(false).catch((error) => {
      void log(error)
      return undefined
    })

    await ctx.provider.transform((editor: any) => {
      if (!activeKey || !inventory) return
      const infos = providerInfos(baseURL, activeKey)
      for (const providerID of PROVIDER_IDS) {
        const models = inventory[providerID] ?? []
        if (models.length === 0) continue
        if (editor.get(providerID)) {
          editor.update(providerID, (provider: any) => {
            provider.settings ??= {}
            if (!provider.settings.apiKey) provider.settings.apiKey = activeKey
          })
          editor.models.set(providerID, models)
        } else {
          editor.add({ info: infos[providerID], models })
        }
      }
    })

    if (initialKey) startRefresh(initialKey)

    const timer = setInterval(() => void sync().catch(log), REFRESH_MS)
    const events = new AbortController()
    void (async () => {
      try {
        for await (const _event of ctx.event.subscribe({
          types: ["credential.updated", "credential.switched", "integration.updated"],
          signal: events.signal,
        })) {
          void sync().catch(log)
        }
      } catch {
        // Aborted on plugin unload.
      }
    })()

    return () => {
      disposed = true
      clearInterval(timer)
      events.abort()
    }
  },
}
