import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { runOpencode } from "./credential"
import {
  buildNexusUsage,
  findNexusKeySpec,
  headerValue,
  interpretNexusBodies,
  isNexusDefiniteRefusal,
  isValidIdSegment,
  mergeOpencodeConfigs,
  nexusGatewayBase,
  nexusSummary,
  parseNexusPlanUsage,
  parseRetryAfterMs,
  parseUserResourceName,
  stripJsonComments,
} from "./nexus-core"
import type { NexusIdentity, NexusUsage } from "./nexus-core"

export {
  buildNexusUsage,
  findNexusKeySpec,
  nexusGatewayBase,
  nexusSummary,
  parseNexusPlanUsage,
  parseRetryAfterMs,
}
export type { NexusIdentity, NexusUsage }

/** Largest JSON body read from the gateway (mirrors Nexus CLI's 256 KB cap). */
export const NEXUS_MAX_BODY_CHARS = 256 * 1024
export const NEXUS_REQUEST_TIMEOUT_MS = 5_000

export class NexusHttpError extends Error {
  status: number
  retryAfterMs: number | undefined
  constructor(status: number, retryAfterMs?: number) {
    super(`Nexus usage HTTP ${status}`)
    this.name = "NexusHttpError"
    this.status = status
    this.retryAfterMs = retryAfterMs
  }
}

export type NexusFetchLike = (input: string, init?: {
  method?: string
  headers?: Record<string, string>
  redirect?: "error" | "follow" | "manual"
  signal?: AbortSignal
}) => Promise<{
  ok: boolean
  status: number
  headers: unknown
  text(): Promise<string>
}>

function retryAfterMsFromHeaders(headers: unknown): number | undefined {
  const value = headerValue(headers, "retry-after")
  if (!value) return undefined
  if (/^\d+$/.test(value)) return Math.min(15 * 60_000, Number(value) * 1000)
  const at = Date.parse(value)
  return Number.isFinite(at) ? Math.min(15 * 60_000, Math.max(0, at - Date.now())) : undefined
}

function withTimeoutSignal(parent: AbortSignal, timeoutMs: number): { signal: AbortSignal; done: () => void } {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  const onAbort = () => { clearTimeout(timer); ctrl.abort() }
  if (parent.aborted) ctrl.abort()
  else parent.addEventListener("abort", onAbort, { once: true })
  return {
    signal: ctrl.signal,
    done: () => {
      clearTimeout(timer)
      parent.removeEventListener("abort", onAbort)
    },
  }
}

async function getJson(
  url: string,
  key: string,
  signal: AbortSignal,
  fetchImpl: NexusFetchLike,
  timeoutMs: number,
): Promise<{ ok: boolean; status: number; headers: unknown; body: unknown }> {
  const bounded = withTimeoutSignal(signal, timeoutMs)
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      redirect: "error",
      signal: bounded.signal,
    })
    const retryAfterMs = retryAfterMsFromHeaders(response.headers)
    if (!response.ok) {
      await response.text().catch(() => "")
      throw new NexusHttpError(response.status, retryAfterMs)
    }
    const text = await response.text()
    if (text.length > NEXUS_MAX_BODY_CHARS) throw new Error("Nexus response body too large")
    return { ok: true, status: response.status, headers: response.headers, body: text.trim() ? JSON.parse(text) : {} }
  } finally {
    bounded.done()
  }
}

/** Resolve accounts/{account}/users/{user} for a bearer key, the same way Nexus CLI does. */
export async function resolveNexusIdentity(
  key: string,
  signal: AbortSignal,
  options?: { baseUrl?: string; fetchImpl?: NexusFetchLike; timeoutMs?: number },
): Promise<NexusIdentity | null> {
  const baseUrl = (options?.baseUrl || nexusGatewayBase(process.env)).replace(/\/+$/, "")
  if (!baseUrl) throw new Error("Nexus gateway URL is not allowed")
  const fetchImpl = options?.fetchImpl || (fetch as unknown as NexusFetchLike)
  const timeoutMs = options?.timeoutMs ?? NEXUS_REQUEST_TIMEOUT_MS

  const verify = await getJson(`${baseUrl}/verifyApiKey`, key, signal, fetchImpl, timeoutMs)
  const accountHeader = headerValue(verify.headers, "x-fireworks-account-id").replace(/^accounts\//, "").trim()
  const email = headerValue(verify.headers, "x-fireworks-developer-email")
  if (!isValidIdSegment(accountHeader) || !email) return null

  const query = "filter=" + encodeURIComponent(`email="${email}"`) + "&pageSize=2"
  const usersUrl = `${baseUrl}/v1/accounts/${encodeURIComponent(accountHeader)}/users?${query}`
  const usersRes = await getJson(usersUrl, key, signal, fetchImpl, timeoutMs)
  const rawUsers = usersRes.body && typeof usersRes.body === "object" && !Array.isArray(usersRes.body)
    ? (usersRes.body as { users?: unknown }).users
    : undefined
  const list = Array.isArray(rawUsers) ? rawUsers : []
  const names = Array.from(new Set(
    list.map((u) => parseUserResourceName((u as { name?: unknown } | null)?.name)?.userName || "").filter(Boolean),
  ))
  if (names.length !== 1) return null
  const parsed = parseUserResourceName(names[0])
  if (!parsed || !isValidIdSegment(parsed.accountId) || !isValidIdSegment(parsed.userId)) return null
  return parsed
}

/** Read plan usage and optional account/plan enrichment. Non-2xx on usage throws NexusHttpError. */
export async function readNexusUsage(
  key: string,
  signal: AbortSignal,
  options?: {
    baseUrl?: string
    identity?: NexusIdentity | null
    fetchImpl?: NexusFetchLike
    timeoutMs?: number
  },
): Promise<
  | { kind: "ready"; usage: NexusUsage; identity: NexusIdentity }
  | { kind: "no-plan"; status: number; identity: NexusIdentity }
  | { kind: "no-user" }
  | { kind: "unavailable"; identity: NexusIdentity }
> {
  const baseUrl = (options?.baseUrl || nexusGatewayBase(process.env)).replace(/\/+$/, "")
  if (!baseUrl) throw new Error("Nexus gateway URL is not allowed")
  const fetchImpl = options?.fetchImpl || (fetch as unknown as NexusFetchLike)
  const timeoutMs = options?.timeoutMs ?? NEXUS_REQUEST_TIMEOUT_MS

  let identity = options?.identity && isValidIdSegment(options.identity.accountId) && isValidIdSegment(options.identity.userId)
    ? options.identity
    : null
  if (!identity) {
    identity = await resolveNexusIdentity(key, signal, { baseUrl, fetchImpl, timeoutMs })
    if (!identity) return { kind: "no-user" }
  }

  const acct = encodeURIComponent(identity.accountId)
  const user = encodeURIComponent(identity.userId)
  const usageUrl = `${baseUrl}/v1/accounts/${acct}/users/${user}/nexusPlanUsage`
  const accountUrl = `${baseUrl}/v1/accounts/${acct}`
  const plansUrl = `${baseUrl}/v1/accounts/${acct}/nexusPlans`

  const settled = await Promise.allSettled([
    getJson(usageUrl, key, signal, fetchImpl, timeoutMs),
    getJson(accountUrl, key, signal, fetchImpl, timeoutMs),
    getJson(plansUrl, key, signal, fetchImpl, timeoutMs),
  ])
  const usageS = settled[0]
  const accountS = settled[1]
  const plansS = settled[2]

  if (usageS.status === "rejected") {
    const err = usageS.reason
    if (err instanceof NexusHttpError && err.status !== 401 && isNexusDefiniteRefusal(err.status)) {
      return { kind: "no-plan", status: err.status, identity }
    }
    throw err
  }

  const accountBody = accountS.status === "fulfilled" ? accountS.value.body : null
  const planBody = plansS.status === "fulfilled" ? plansS.value.body : null
  const interpreted = interpretNexusBodies(usageS.value.body, accountBody, planBody)
  if (interpreted.kind === "invalid") throw new Error("Invalid Nexus usage response")
  if (interpreted.kind === "unavailable") return { kind: "unavailable", identity }
  return { kind: "ready", usage: interpreted.usage, identity }
}

/** Documented key order: plugin option -> OPENCODE_NEXUS_FIREWORKS_USAGE_KEY ->
 * OpenCode config file -> FIREWORKS_API_KEY -> opencode auth export credentials. */
export async function resolveNexusKey(
  env: Record<string, string | undefined>,
  optionKey: string | undefined,
  readConfigKey: (signal: AbortSignal) => Promise<string | undefined>,
  readCredential: (target: string, signal: AbortSignal) => Promise<string | undefined>,
  signal: AbortSignal,
): Promise<string | undefined> {
  const nonEmpty = (v: string | undefined) => (typeof v === "string" && v.trim() ? v.trim() : undefined)
  const directOption = nonEmpty(optionKey)
  if (directOption) return directOption
  const directEnv = nonEmpty(env.OPENCODE_NEXUS_FIREWORKS_USAGE_KEY)
  if (directEnv) return directEnv
  const fromConfig = nonEmpty(await readConfigKey(signal))
  if (fromConfig) return fromConfig
  const fireEnv = nonEmpty(env.FIREWORKS_API_KEY)
  if (fireEnv) return fireEnv
  for (const target of ["nexus-fireworks", "fireworks-ai", "fireworks"]) {
    if (signal.aborted) return undefined
    const stored = nonEmpty(await readCredential(target, signal))
    if (stored) return stored
  }
  return undefined
}

export type ConfigReadDeps = {
  readTextFile?: (filePath: string) => Promise<string>
  runCli?: (args: string[], signal: AbortSignal) => Promise<string | undefined>
}

async function defaultRunCli(args: string[], signal: AbortSignal): Promise<string | undefined> {
  const result = await runOpencode(args, signal)
  return result && result.ok ? result.stdout : undefined
}

/** Read the Nexus Fireworks key from OpenCode's own config documents.
 * Uses `opencode debug config` to find config file paths in load order, falling back
 * to ~/.config/opencode/opencode.json and opencode.jsonc. Never logs file contents.
 */
export async function readOpenCodeConfigNexusKey(
  env: Record<string, string | undefined>,
  signal: AbortSignal,
  deps: ConfigReadDeps = {},
): Promise<string | undefined> {
  const readTextFile = deps.readTextFile || ((filePath: string) => readFile(filePath, "utf8"))
  const runCli = deps.runCli || defaultRunCli

  const home = (env.HOME || env.USERPROFILE || homedir()).replace(/[\\/]+$/, "")
  const defaultPaths: string[] = []
  if (typeof env.OPENCODE_CONFIG === "string" && env.OPENCODE_CONFIG.trim()) {
    defaultPaths.push(env.OPENCODE_CONFIG.trim())
  }
  defaultPaths.push(
    path.join(home, ".config", "opencode", "opencode.json"),
    path.join(home, ".config", "opencode", "opencode.jsonc"),
  )

  // Fast path: read standard config files directly (no subprocess on normal setups).
  const paths: string[] = []
  let existingStandard = 0
  for (const p of defaultPaths) {
    try {
      const text = await readTextFile(p)
      if (text) {
        if (!paths.includes(p)) paths.push(p)
        existingStandard++
      }
    } catch {
      // Missing standard config file is normal when another config path is used.
    }
  }

  // Only consult opencode debug config when standard files are absent.
  if (existingStandard === 0) {
    try {
      const stdout = await runCli(["debug", "config"], signal)
      if (stdout) {
        const parsed: unknown = JSON.parse(stdout)
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (item && typeof item === "object" && (item as { type?: unknown }).type === "document") {
              const p = (item as { path?: unknown }).path
              if (typeof p === "string" && p.trim() && !paths.includes(p.trim())) paths.push(p.trim())
            }
          }
        }
      }
    } catch {
      // Fall back to standard paths below.
    }
  }
  if (!paths.length) paths.push(...defaultPaths)

  const uniquePaths = Array.from(new Set(paths)).slice(0, 8)
  const docs: unknown[] = []
  for (const filePath of uniquePaths) {
    if (signal.aborted) return undefined
    try {
      const text = await readTextFile(filePath)
      if (!text || text.length > 16 * 1024 * 1024) continue
      docs.push(JSON.parse(stripJsonComments(text)))
    } catch {
      // Missing or invalid config documents are skipped; others still apply.
    }
  }
  if (!docs.length) return undefined
  const spec = findNexusKeySpec(mergeOpencodeConfigs(docs))
  if (!spec) return undefined
  if (spec.kind === "literal") return spec.key
  const envValue = env[spec.envName]
  return typeof envValue === "string" && envValue.trim() ? envValue.trim() : undefined
}