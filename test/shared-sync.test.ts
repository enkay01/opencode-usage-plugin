import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { buildSharedCjs, SHARED_PAIRS } from "../scripts/build-shared"

const ROOT = path.join(import.meta.dir, "..")

describe("generated desktop shared helpers", () => {
  test("gui CJS helpers are in sync with TypeScript ESM sources", () => {
    for (const pair of SHARED_PAIRS) {
      const generated = buildSharedCjs(pair.tsFile)
      const onDisk = fs.readFileSync(path.join(ROOT, pair.jsFile), "utf8")
      expect(onDisk).toBe(generated)
    }
  })
})
