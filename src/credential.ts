/** Run an OpenCode CLI subcommand without exposing unrelated credentials.
 * Never log its output. Callers pass only fixed, internal argument lists.
 */
export function runOpencode(args: string[], signal: AbortSignal): Promise<{ ok: boolean; stdout: string } | undefined> {
  return new Promise((resolve) => {
    const command = process.platform === "win32"
      ? ["cmd.exe", "/d", "/s", "/c", `opencode.cmd ${args.map((a) => `"${a.replace(/"/g, "")}"`).join(" ")}`]
      : ["opencode", ...args]
    let child: ReturnType<typeof Bun.spawn> | undefined
    try {
      child = Bun.spawn(command, {
        stdout: "pipe",
        stderr: "ignore",
        stdin: "ignore",
        env: { ...process.env, OPENCODE_DISABLE_AUTOUPDATE: "1" },
      })
    } catch {
      resolve(undefined)
      return
    }
    const proc = child
    const abort = () => { try { proc.kill() } catch {} }
    signal.addEventListener("abort", abort, { once: true })
    void (async () => {
      try {
        if (signal.aborted) { abort(); resolve(undefined); return }
        const [output, exit] = await Promise.all([new Response(proc.stdout as ReadableStream).text(), proc.exited])
        if (exit !== 0 || signal.aborted) { resolve(undefined); return }
        resolve({ ok: true, stdout: output })
      } catch {
        resolve(undefined)
      } finally {
        signal.removeEventListener("abort", abort)
      }
    })()
  })
}

/** Read an active key through OpenCode's supported local export command.
 * Never log its output or persist it. The targeted export excludes other integrations.
 */
export async function readCredential(target: string, signal: AbortSignal): Promise<string | undefined> {
  const result = await runOpencode(["auth", "export", target], signal)
  if (!result || !result.ok) return undefined
  try {
    const credentials: unknown = JSON.parse(result.stdout)
    if (!Array.isArray(credentials)) return undefined
    const active = credentials.find((entry) => entry?.active && entry?.value?.type === "key" && typeof entry.value.key === "string")
    return active?.value.key
  } catch {
    return undefined
  }
}

export function readGoCredential(signal: AbortSignal): Promise<string | undefined> {
  return readCredential("opencode-go", signal)
}

export function readVercelCredential(signal: AbortSignal): Promise<string | undefined> {
  return readCredential("vercel", signal)
}