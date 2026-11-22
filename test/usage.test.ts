import { describe, expect, test } from "bun:test"
import { circle, remaining, resetIn } from "../src/format"
import { readGoKeyUsage } from "../src/go-api"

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
