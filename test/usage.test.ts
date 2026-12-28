import { describe, expect, test } from "bun:test"
import { circle, remaining, resetIn } from "../src/format"
import { readGoKeyUsage } from "../src/go-api"
import { parseVercelCredits, readVercelCredits, resolveVercelKey, vercelSummary, VercelHttpError } from "../src/vercel-api"

const vercelCredits = {
  balance: "-0.0827036",
  token_pass: {
    granted: "5",
    remaining: "3.1289040324",
    resets_at: "2027-01-18T08:00:00.000Z",
    window: {
      limit: "1",
      used: "0.0124177506",
      started_at: "2026-12-28T14:38:19.359Z",
      resets_at: "2026-12-28T19:38:19.359Z",
    },
  },
  total_used: "10.4124919743",
}

describe("Go meter", () => {
  test("formats remaining usage and resets", () => {
    expect(remaining({ percent: 98, limited: false, resetsAt: 0 })).toBe(2)
    expect(circle(0)).toBe("○")
    expect(circle(100)).toBe("●")
    expect(resetIn(90 * 60_000, 0)).toBe("resets in 1h 30m")
  })
  test("decodes the official usage response and rejects invalid data", async () => {
    const original = globalThis.fetch
    try {
      globalThis.fetch = (async () => Response.json({ usage: Object.fromEntries(["rolling", "weekly", "monthly"].map(k => [k, { percent: 12, status: "ok", resetsAt: "2026-12-01T00:00:00Z" }])) })) as unknown as typeof fetch
      expect((await readGoKeyUsage("example", new AbortController().signal)).monthly.percent).toBe(12)
      globalThis.fetch = (async () => Response.json({ usage: {} })) as unknown as typeof fetch
      await expect(readGoKeyUsage("example", new AbortController().signal)).rejects.toThrow()
    } finally { globalThis.fetch = original }
  })
})

describe("Vercel Token Pass meter", () => {
  test("parses credits and supports Token Pass Plus and fallback grant", () => {
    const ready = parseVercelCredits(vercelCredits)
    expect(ready.kind).toBe("ready")
    if (ready.kind !== "ready") return
    expect(ready.usage.plan).toBe("Token Pass")
    expect(ready.usage.monthly.left).toBe(63)
    expect(ready.usage.window?.left).toBe(99)
    const summary = vercelSummary(ready.usage, Date.parse("2026-12-28T15:00:00.000Z"))
    expect(summary.rows.map((row) => row.usedPct)).toEqual([1, 37])
    const plus = parseVercelCredits({ token_pass: { granted: "20", remaining: "10", resets_at: "2027-01-18T08:00:00.000Z", window: null } })
    expect(plus.kind).toBe("ready")
    if (plus.kind === "ready") {
      expect(plus.usage.plan).toBe("Token Pass Plus")
      expect(plus.usage.window).toBeNull()
      expect(plus.usage.monthly.left).toBe(50)
    }
    const inferred = parseVercelCredits({ token_pass: { remaining: "2", resets_at: "2027-01-18T08:00:00.000Z", window: { limit: "1", used: "0.5", resets_at: "2026-12-28T19:38:19.359Z" } } })
    expect(inferred.kind).toBe("ready")
    if (inferred.kind === "ready") expect(inferred.usage.monthly.granted).toBe(5)
    expect(parseVercelCredits({ token_pass: null }).kind).toBe("no-pass")
    expect(parseVercelCredits({ token_pass: { remaining: null, resets_at: "x" } }).kind).toBe("unavailable")
    expect(parseVercelCredits({ token_pass: { granted: "x", remaining: "1", resets_at: "2027-01-18T08:00:00.000Z" } }).kind).toBe("invalid")
  })
  test("fetches the documented endpoint with bearer auth and exposes 403", async () => {
    const original = globalThis.fetch
    try {
      let seenUrl = ""
      let seenAuth = ""
      globalThis.fetch = (async (url: any, init: any) => {
        seenUrl = String(url)
        seenAuth = (init?.headers as Record<string, string>)?.Authorization ?? ""
        return Response.json(vercelCredits)
      }) as unknown as typeof fetch
      const result = await readVercelCredits("test-key", new AbortController().signal)
      expect(seenUrl).toBe("https://ai-gateway.vercel.sh/v1/credits")
      expect(seenAuth).toBe("Bearer test-key")
      expect(result.kind).toBe("ready")
      globalThis.fetch = (async () => new Response("{}", { status: 403 })) as unknown as typeof fetch
      try {
        await readVercelCredits("test-key", new AbortController().signal)
        throw new Error("expected 403")
      } catch (error) {
        expect(error).toBeInstanceOf(VercelHttpError)
        expect((error as VercelHttpError).status).toBe(403)
      }
    } finally { globalThis.fetch = original }
  })
  test("resolves Vercel credentials in the documented order", async () => {
    const signal = new AbortController().signal
    const stored = async () => "stored-key"
    expect(await resolveVercelKey({ OPENCODE_VERCEL_USAGE_KEY: " override ", AI_GATEWAY_API_KEY: "gateway" }, undefined, stored, signal)).toBe("override")
    expect(await resolveVercelKey({ OPENCODE_VERCEL_USAGE_KEY: "   ", AI_GATEWAY_API_KEY: "gateway" }, undefined, stored, signal)).toBe("gateway")
    expect(await resolveVercelKey({ AI_GATEWAY_API_KEY: "gateway", VERCEL_OIDC_TOKEN: "oidc" }, undefined, stored, signal)).toBe("gateway")
    expect(await resolveVercelKey({ VERCEL_OIDC_TOKEN: "oidc" }, undefined, stored, signal)).toBe("oidc")
    expect(await resolveVercelKey({}, "saved", stored, signal)).toBe("saved")
    expect(await resolveVercelKey({}, undefined, stored, signal)).toBe("stored-key")
  })
})
