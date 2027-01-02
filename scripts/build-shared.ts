import fs from "node:fs"
import path from "node:path"
import ts from "typescript"

const ROOT = path.join(import.meta.dir, "..")

export const SHARED_PAIRS = [
  { tsFile: "src/vercel-core.ts", jsFile: "gui/vercel-usage.js", label: "vercel-usage" },
  { tsFile: "src/nexus-core.ts", jsFile: "gui/nexus-usage.js", label: "nexus-usage" },
] as const

export function buildSharedCjs(tsFile: string): string {
  const source = fs.readFileSync(path.join(ROOT, tsFile), "utf8")
  const out = ts.transpileModule(source, {
    fileName: tsFile,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
      removeComments: false,
    },
  }).outputText
  return `// Generated from ${tsFile} by scripts/build-shared.ts. Do not edit directly.\n${out}`
}

function main() {
  for (const pair of SHARED_PAIRS) {
    const code = buildSharedCjs(pair.tsFile)
    fs.writeFileSync(path.join(ROOT, pair.jsFile), code)
    console.log(`wrote ${pair.jsFile} from ${pair.tsFile}`)
  }
}

if (import.meta.main) main()