import { describe, expect, test } from "bun:test"
import {
  NEXUS_HOME_URL,
  buildNexusUsage,
  findNexusKeySpec,
  isNexusLimitReached,
  mergeOpencodeConfigs,
  nexusGatewayBase,
  nexusSummary,
  nexusPlanLabel,
  parseNexusAccount,
  parseNexusPlans,
  parseNexusPlanUsage,
  parseRetryAfterMs,
  parseUserResourceName,
  sendsToFireworks,
  stripJsonComments,
} from "../gui/nexus-usage.js"
import {
  NexusHttpError,
  readNexusUsage,
  readOpenCodeConfigNexusKey,
  resolveNexusIdentity,
  resolveNexusKey,
  type NexusFetchLike,
} from "../src/nexus-api"

const planUsageBody = {
  name: "accounts/acct-1/users/user-1/nexusPlanUsage",
  monthly: { startTime: "2027-01-02T00:00:00Z", endTime: "2027-02-02T00:00:00Z", usedPercent: 0.68057325 },
  rollingWindow: { startTime: "2027-01-02T10:00:00Z", endTime: "2027-01-02T15:00:00Z", usedPercent: 3.40286625 },
  overageStatus: "OVERAGE_STATUS_ACTIVE",
}

const accountBody = { name: "accounts/acct-1", suspendState: "CREDIT_DEPLETED" }
const plansBody = { nexusPlans: [{ tier: "PRO", state: "ACTIVE", allowModelChoice: true }] }

describe("Nexus pure parsing and summary", () => {
  test("parses live nexusPlanUsage shape into 5-hour and Monthly rows", () => {
    const now = Date.parse("2027-01-02T10:15:00Z")
    const parsed = parseNexusPlanUsage(planUsageBody)
    expect(parsed.kind).toBe("ready")
    if (parsed.kind !== "ready") return
    expect(parsed.usage.window?.resetsAt).toBe(Date.parse("2027-01-02T15:00:00Z"))
    expect(parsed.usage.monthly?.resetsAt).toBe(Date.parse("2027-02-02T00:00:00Z"))

    const usage = buildNexusUsage(parsed.usage, parseNexusAccount(accountBody), parseNexusPlans(plansBody))
    const sum = nexusSummary(usage, now)
    expect(sum.plan).toBe("Pro")
    expect(sum.rows.map((r) => r.key)).toEqual(["window", "monthly"])
    expect(sum.rows.map((r) => r.left)).toEqual([97, 99])
    expect(sum.rows.map((r) => r.usedPct)).toEqual([3, 1])
    expect(sum.rows.map((r) => r.tone)).toEqual(["status-success", "status-success"])
    expect(sum.binding!.key).toBe("window")
    // Under cap: even with suspendState CREDIT_DEPLETED and overage ACTIVE, no wallet credit banner is shown (Nexus CLI rule).
    expect(sum.creditNotice).toBeNull()
  })

  test("handles null rollingWindow, unavailable and invalid bodies", () => {
    const monthlyOnly = parseNexusPlanUsage({ monthly: { usedPercent: 25, endTime: "2027-02-01T00:00:00Z" }, rollingWindow: null })
    expect(monthlyOnly.kind).toBe("ready")
    if (monthlyOnly.kind === "ready") {
      const sum = nexusSummary(buildNexusUsage(monthlyOnly.usage, null, null))
      expect(sum.rows.map((r) => r.key)).toEqual(["monthly"])
      expect(sum.rows[0].left).toBe(75)
      expect(sum.plan).toBe("Nexus")
    }
    expect(parseNexusPlanUsage({ monthly: null, rollingWindow: null }).kind).toBe("unavailable")
    expect(parseNexusPlanUsage(null).kind).toBe("invalid")
    expect(parseNexusPlanUsage([]).kind).toBe("invalid")
    expect(parseNexusPlanUsage({ monthly: { usedPercent: "10" }, rollingWindow: { usedPercent: -1 } }).kind).toBe("unavailable")
    // Missing endTime still yields valid usage with null reset time, never NaN.
    const noEnd = parseNexusPlanUsage({ rollingWindow: { usedPercent: 40 } })
    expect(noEnd.kind).toBe("ready")
    if (noEnd.kind === "ready") {
      const sum = nexusSummary(buildNexusUsage(noEnd.usage, null, null))
      expect(sum.rows[0].resetAt).toBeNull()
      expect(sum.rows[0].reset).toBe("reset time unavailable")
      expect(sum.rows[0].help).not.toContain("NaN")
    }
  })

  test("applies limit cap threshold on raw usedPercent and tone thresholds", () => {
    expect(isNexusLimitReached(99.6)).toBe(false)
    expect(isNexusLimitReached(100)).toBe(true)
    const almost = buildNexusUsage({ monthly: null, window: { usedPercent: 99.6, resetsAt: 1 }, overageStatus: null }, null, null)
    expect(almost.window?.limited).toBe(false)
    const capped = parseNexusPlanUsage({
      rollingWindow: { usedPercent: 100, endTime: "2027-01-02T15:00:00Z" },
      monthly: { usedPercent: 62, endTime: "2027-02-02T00:00:00Z" },
    })
    if (capped.kind !== "ready") throw new Error("expected ready")
    const sum = nexusSummary(buildNexusUsage(capped.usage, null, { tier: "MAX", state: "ACTIVE" }), Date.parse("2027-01-02T10:00:00Z"))
    expect(sum.binding!.key).toBe("window")
    expect(sum.binding!.left).toBe(0)
    expect(sum.binding!.limited).toBe(true)
    expect(sum.binding!.tone).toBe("status-danger")
    const w20 = buildNexusUsage({ monthly: null, window: { usedPercent: 80, resetsAt: null }, overageStatus: null }, null, null)
    expect(w20.window?.left).toBe(20)
    expect(nexusSummary(w20).rows[0].tone).toBe("status-danger")
    const w50 = buildNexusUsage({ monthly: null, window: { usedPercent: 50, resetsAt: null }, overageStatus: null }, null, null)
    expect(nexusSummary(w50).rows[0].tone).toBe("status-warning")
  })

  test("matches Nexus CLI credit standing rules only when a plan cap is reached", () => {
    const cappedWindow = { monthly: { usedPercent: 20, resetsAt: 1 }, window: { usedPercent: 100, resetsAt: 2 }, overageStatus: "OVERAGE_STATUS_ACTIVE" }
    const available = buildNexusUsage(cappedWindow, parseNexusAccount({ suspendState: "UNSUSPENDED" }), null)
    expect(available.creditNotice?.text).toBe("5-hour limit reached · using wallet credits")
    expect(available.creditNotice?.tone).toBe("status-warning")

    const bothCapped = {
      monthly: { usedPercent: 100, resetsAt: 1 },
      window: { usedPercent: 100, resetsAt: 2 },
      overageStatus: "OVERAGE_STATUS_ACTIVE",
    }
    const depleted = buildNexusUsage(bothCapped, parseNexusAccount({ suspendState: "CREDIT_DEPLETED" }), null)
    expect(depleted.creditNotice?.text).toBe("Monthly limit reached · credits used up")
    expect(depleted.creditNotice?.tone).toBe("status-danger")
    expect(depleted.creditNotice?.billingUrl).toContain("nexus.fireworks.ai")

    // Org-billed wallets or disabled overage never show "using wallet credits".
    const org = buildNexusUsage(cappedWindow, parseNexusAccount({ suspendState: "UNSUSPENDED", organization: "organizations/o1" }), null)
    expect(org.creditNotice).toBeNull()
    const disabled = buildNexusUsage({ ...cappedWindow, overageStatus: "OVERAGE_STATUS_DISABLED" }, parseNexusAccount({ suspendState: "UNSUSPENDED" }), null)
    expect(disabled.creditNotice).toBeNull()
  })

  test("selects plan in force like Nexus CLI and formats tier labels", () => {
    expect(parseNexusPlans({ nexusPlans: [{ tier: "MAX", state: "PENDING" }, { tier: "PRO", state: "ACTIVE" }] })).toEqual({ tier: "PRO", state: "ACTIVE" })
    // Nexus CLI picks the first plan in IN_FORCE_STATES in list order (newest first).
    expect(parseNexusPlans({ nexusPlans: [{ tier: "PRO", state: "CANCELING" }, { tier: "MAX", state: "ACTIVE" }] })).toEqual({ tier: "PRO", state: "CANCELING" })
    expect(parseNexusPlans({ nexusPlans: [] })).toBeNull()
    expect(nexusPlanLabel({ tier: "PRO", state: "ACTIVE" })).toBe("Pro")
    expect(nexusPlanLabel({ tier: "MAX", state: "CANCELING" })).toBe("Max · Canceling")
    expect(nexusPlanLabel({ tier: "ULTRA", state: "ACTIVE" })).toBe("Ultra")
    expect(nexusPlanLabel({ tier: "TEAMS", state: "ACTIVE" })).toBe("Team")
    expect(parseUserResourceName("accounts/a1/users/u1")?.userName).toBe("accounts/a1/users/u1")
    expect(parseUserResourceName("accounts/a1/users/")).toBeNull()
  })

  test("parses Retry-After seconds and HTTP dates with a cap", () => {
    expect(parseRetryAfterMs("120")).toBe(120_000)
    expect(parseRetryAfterMs("0")).toBe(0)
    const now = Date.parse("2027-01-02T10:00:00Z")
    expect(parseRetryAfterMs("2027-01-02T10:01:00Z", now)).toBe(60_000)
    expect(parseRetryAfterMs("99999")).toBe(15 * 60_000)
    expect(parseRetryAfterMs("not a date")).toBeNull()
  })
})

describe("Nexus config extraction and security guards", () => {
  test("prefers v2 providers settings over v1 provider options and strips JSONC safely", () => {
    const docA = JSON.parse(stripJsonComments(`{
      // OpenCode config for Nexus
      "model": "nexus-fireworks/auto",
      "provider": {
        "nexus-fireworks": {
          "options": {
            "apiKey": "fw_v1key",
            "baseURL": "https://api.fireworks.ai/inference/v1", // inline comment after url with https:// inside string
          },
        },
      },
      /* block comment */
      "providers": {
        "nexus-fireworks": {
          "settings": {
            "apiKey": "fw_v2key",
            "baseURL": "https://api.fireworks.ai/inference/v1",
          },
          "headers": { "HTTP-Referer": "nexus/v0.12.13" },
        },
      },
    }`))
    const spec = findNexusKeySpec(docA)
    expect(spec).toEqual({ kind: "literal", key: "fw_v2key", providerId: "nexus-fireworks" })

    const v1Only = { provider: { "nexus-fireworks": { options: { apiKey: "fw_v1only", baseURL: "https://api.fireworks.ai/inference/v1" } } } }
    expect(findNexusKeySpec(v1Only)).toEqual({ kind: "literal", key: "fw_v1only", providerId: "nexus-fireworks" })
    expect(findNexusKeySpec({})).toBeNull()
  })

  test("merges documents in ascending precedence order", () => {
    const merged = mergeOpencodeConfigs([
      { model: "nexus-fireworks/auto", provider: { "nexus-fireworks": { options: { apiKey: "fw_old", baseURL: "https://api.fireworks.ai/inference/v1" } } } },
      { provider: { "nexus-fireworks": { options: { apiKey: "fw_new" } } } },
    ])
    const spec = findNexusKeySpec(merged)
    expect(spec?.kind).toBe("literal")
    if (spec?.kind === "literal") expect(spec.key).toBe("fw_new")
    expect(merged.model).toBe("nexus-fireworks/auto")
  })

  test("refuses non-Fireworks baseURLs and unattributed legacy providers", () => {
    const proxyProvider = {
      provider: {
        "nexus-fireworks": {
          options: { apiKey: "fw_proxykey", baseURL: "https://proxy.example.com/v1" },
        },
      },
    }
    expect(findNexusKeySpec(proxyProvider)).toBeNull()
    expect(sendsToFireworks("https://us.api.fireworks.ai/inference/v1")).toBe(true)
    expect(sendsToFireworks("http://api.fireworks.ai/inference/v1")).toBe(false)

    const handWrittenFireworks = {
      provider: {
        "fireworks-ai": { options: { apiKey: "fw_handwritten", baseURL: "https://api.fireworks.ai/inference/v1" } },
      },
    }
    // Hand-written fireworks-ai without Nexus HTTP-Referer is not treated as Nexus-owned.
    expect(findNexusKeySpec(handWrittenFireworks)).toBeNull()

    const nexusAttributed = {
      model: "fireworks-ai/accounts/fireworks/models/x",
      provider: {
        "fireworks-ai": {
          options: {
            apiKey: "fw_attributed",
            baseURL: "https://api.fireworks.ai/inference/v1",
            headers: { "HTTP-Referer": "nexus/v0.12.13" },
          },
        },
      },
    }
    expect(findNexusKeySpec(nexusAttributed)).toEqual({ kind: "literal", key: "fw_attributed", providerId: "fireworks-ai" })

    const envRef = { provider: { "nexus-fireworks": { options: { apiKey: "{env:MY_FW_KEY}" } } } }
    expect(findNexusKeySpec(envRef)).toEqual({ kind: "env", envName: "MY_FW_KEY", providerId: "nexus-fireworks" })
  })

  test("gateway base refuses non-HTTPS remote URLs and embedded credentials", () => {
    expect(nexusGatewayBase({})).toBe("https://api.fireworks.ai")
    expect(nexusGatewayBase({ NEXUS_GATEWAY_URL: "http://127.0.0.1:8765/" })).toBe("http://127.0.0.1:8765")
    expect(nexusGatewayBase({ NEXUS_GATEWAY_URL: "http://api.fireworks.ai" })).toBe("")
    expect(nexusGatewayBase({ NEXUS_GATEWAY_URL: "https://user:pass@api.fireworks.ai" })).toBe("")
    expect(nexusGatewayBase({ NEXUS_GATEWAY_URL: "not a url" })).toBe("")
  })
})

type RecordedCall = { url: string; auth: string | undefined; redirect: string | undefined }

function mockFetchRouter(handler: (url: string, init: any) => { status?: number; body?: unknown; headers?: Record<string, string> }): { calls: RecordedCall[]; fetchImpl: NexusFetchLike } {
  const calls: RecordedCall[] = []
  const fetchImpl: NexusFetchLike = async (url, init) => {
    calls.push({
      url: String(url),
      auth: init?.headers?.Authorization,
      redirect: init?.redirect,
    })
    const out = handler(String(url), init)
    const status = out.status ?? 200
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: out.headers || {},
      text: async () => (out.body === undefined ? "" : typeof out.body === "string" ? out.body : JSON.stringify(out.body)),
    }
  }
  return { calls, fetchImpl }
}

describe("Nexus HTTP flow", () => {
  test("resolves identity then reads usage with bearer auth and redirect:error, caching identity", async () => {
    const signal = new AbortController().signal
    const { calls, fetchImpl } = mockFetchRouter((url) => {
      if (url.endsWith("/verifyApiKey")) {
        return { status: 200, headers: { "x-fireworks-account-id": "accounts/acct-1", "x-fireworks-developer-email": "dev@example.com" } }
      }
      if (url.includes("/users?")) {
        return { status: 200, body: { users: [{ name: "accounts/acct-1/users/user-1" }] } }
      }
      if (url.endsWith("/nexusPlanUsage")) return { status: 200, body: planUsageBody }
      if (url.endsWith("/nexusPlans")) return { status: 200, body: plansBody }
      if (url.endsWith("/accounts/acct-1")) return { status: 200, body: accountBody }
      return { status: 404 }
    })
    const baseUrl = "http://127.0.0.1:9999"

    const r1 = await readNexusUsage("fw_test_secret", signal, { baseUrl, fetchImpl })
    expect(r1.kind).toBe("ready")
    expect(calls.length).toBe(5)
    expect(calls[0].url).toBe("http://127.0.0.1:9999/verifyApiKey")
    expect(calls[1].url).toContain("/v1/accounts/acct-1/users?filter=email%3D%22dev%40example.com%22&pageSize=2")
    for (const c of calls) {
      expect(c.auth).toBe("Bearer fw_test_secret")
      expect(c.redirect).toBe("error")
      expect(c.url).not.toContain("fw_test_secret")
    }
    if (r1.kind !== "ready") return
    expect(r1.usage.plan).toBe("Pro")

    // Second call with cached identity skips verifyApiKey and users lookup (3 calls, not 5).
    const r2 = await readNexusUsage("fw_test_secret", signal, { baseUrl, fetchImpl, identity: r1.identity })
    expect(r2.kind).toBe("ready")
    expect(calls.length).toBe(8)
    expect(calls.slice(5).every((c) => !c.url.includes("/verifyApiKey") && !c.url.includes("/users?"))).toBe(true)
  })

  test("handles 401, definite refusal no-plan, 429 Retry-After, oversized bodies and enrichment failures", async () => {
    const signal = new AbortController().signal
    const baseUrl = "http://127.0.0.1:9998"
    const identity = { accountId: "acct-1", userId: "user-1", userName: "accounts/acct-1/users/user-1" }

    // 401 on usage throws NexusHttpError 401 (key rejected).
    const u401 = mockFetchRouter((url) => url.endsWith("/nexusPlanUsage") ? { status: 401 } : { status: 200, body: {} })
    try {
      await readNexusUsage("k", signal, { baseUrl, identity, fetchImpl: u401.fetchImpl })
      throw new Error("expected 401")
    } catch (e) {
      expect(e).toBeInstanceOf(NexusHttpError)
      expect((e as NexusHttpError).status).toBe(401)
    }

    // 403/404 on usage returns no-plan (Nexus CLI definite refusal).
    for (const status of [403, 404]) {
      const np = mockFetchRouter((url) => url.endsWith("/nexusPlanUsage") ? { status } : { status: 200, body: {} })
      const out = await readNexusUsage("k", signal, { baseUrl, identity, fetchImpl: np.fetchImpl })
      expect(out.kind).toBe("no-plan")
    }

    // 429 throws NexusHttpError with Retry-After parsed.
    const u429 = mockFetchRouter((url) => url.endsWith("/nexusPlanUsage") ? { status: 429, headers: { "Retry-After": "120" } } : { status: 200, body: {} })
    try {
      await readNexusUsage("k", signal, { baseUrl, identity, fetchImpl: u429.fetchImpl })
      throw new Error("expected 429")
    } catch (e) {
      expect(e).toBeInstanceOf(NexusHttpError)
      expect((e as NexusHttpError).status).toBe(429)
      expect((e as NexusHttpError).retryAfterMs).toBe(120_000)
    }

    // Account and plans enrichment failing does not break plan usage rows.
    const partial = mockFetchRouter((url) => {
      if (url.endsWith("/nexusPlanUsage")) return { status: 200, body: planUsageBody }
      return { status: 500 }
    })
    const okPartial = await readNexusUsage("k", signal, { baseUrl, identity, fetchImpl: partial.fetchImpl })
    expect(okPartial.kind).toBe("ready")
    if (okPartial.kind === "ready") expect(okPartial.usage.monthly?.left).toBe(99)

    // Oversized body is rejected.
    const huge = mockFetchRouter((url) => url.endsWith("/nexusPlanUsage")
      ? { status: 200, body: "x".repeat(256 * 1024 + 10) }
      : { status: 200, body: {} })
    await expect(readNexusUsage("k", signal, { baseUrl, identity, fetchImpl: huge.fetchImpl })).rejects.toThrow()

    // Service account without email in verify headers yields no-user.
    const svc = mockFetchRouter(() => ({ status: 200, headers: { "x-fireworks-account-id": "acct-1" } }))
    const identityOut = await resolveNexusIdentity("k", signal, { baseUrl, fetchImpl: svc.fetchImpl })
    expect(identityOut).toBeNull()
    const noUser = await readNexusUsage("k", signal, { baseUrl, fetchImpl: svc.fetchImpl })
    expect(noUser.kind).toBe("no-user")
  })

  test("resolves keys in documented order", async () => {
    const signal = new AbortController().signal
    const noConfig = async () => undefined
    const cfg = async () => "config-key"
    const noCred = async () => undefined
    const cred = async () => "stored-key"

    expect(await resolveNexusKey({ OPENCODE_NEXUS_FIREWORKS_USAGE_KEY: " env-override ", FIREWORKS_API_KEY: "fw-env" }, " option-key ", cfg, cred, signal)).toBe("option-key")
    expect(await resolveNexusKey({ OPENCODE_NEXUS_FIREWORKS_USAGE_KEY: " env-override ", FIREWORKS_API_KEY: "fw-env" }, undefined, cfg, cred, signal)).toBe("env-override")
    expect(await resolveNexusKey({ FIREWORKS_API_KEY: "fw-env" }, undefined, cfg, cred, signal)).toBe("config-key")
    expect(await resolveNexusKey({ FIREWORKS_API_KEY: "fw-env" }, undefined, noConfig, cred, signal)).toBe("fw-env")
    expect(await resolveNexusKey({}, undefined, noConfig, cred, signal)).toBe("stored-key")
    expect(await resolveNexusKey({}, undefined, noConfig, noCred, signal)).toBeUndefined()

    const tried: string[] = []
    const targetReader = async (target: string) => {
      tried.push(target)
      return target === "fireworks-ai" ? "ai-key" : undefined
    }
    expect(await resolveNexusKey({}, undefined, noConfig, targetReader, signal)).toBe("ai-key")
    expect(tried).toEqual(["nexus-fireworks", "fireworks-ai"])
  })

  test("reads key from OpenCode config files discovered via debug config and fallback", async () => {
    const signal = new AbortController().signal
    const files: Record<string, string> = {
      "/cfg/opencode.json": JSON.stringify({
        model: "nexus-fireworks/auto",
        provider: { "nexus-fireworks": { options: { apiKey: "fw_basekey", baseURL: "https://api.fireworks.ai/inference/v1" } } },
      }),
      "/cfg/opencode.jsonc": `{
        // user override in jsonc
        "providers": {
          "nexus-fireworks": {
            "settings": { "apiKey": "fw_override_jsonc", "baseURL": "https://api.fireworks.ai/inference/v1" },
          },
        },
      }`,
    }
    const deps = {
      readTextFile: async (p: string) => {
        if (p in files) return files[p]
        throw new Error("ENOENT")
      },
      runCli: async (args: string[]) => {
        if (args[0] === "debug") {
          return JSON.stringify([
            { type: "document" },
            { type: "document", path: "/cfg/opencode.json" },
            { type: "document", path: "/cfg/opencode.jsonc" },
            { type: "directory", path: "/cfg" },
          ])
        }
        return undefined
      },
    }
    expect(await readOpenCodeConfigNexusKey({}, signal, deps)).toBe("fw_override_jsonc")

    // Fallback paths when debug config fails.
    const fallbackFiles: Record<string, string> = {
      "/home/u/.config/opencode/opencode.json": files["/cfg/opencode.json"],
    }
    expect(await readOpenCodeConfigNexusKey(
      { HOME: "/home/u" },
      signal,
      {
        readTextFile: async (p) => {
          if (p in fallbackFiles) return fallbackFiles[p]
          throw new Error("ENOENT")
        },
        runCli: async () => undefined,
      },
    )).toBe("fw_basekey")

    // {env:...} references resolve from provided env.
    expect(await readOpenCodeConfigNexusKey(
      { HOME: "/home/u", CUSTOM_FW_ENV: "fw_from_ref_env" },
      signal,
      {
        readTextFile: async () => JSON.stringify({ provider: { "nexus-fireworks": { options: { apiKey: "{env:CUSTOM_FW_ENV}" } } } }),
        runCli: async () => undefined,
      },
    )).toBe("fw_from_ref_env")
  })
})