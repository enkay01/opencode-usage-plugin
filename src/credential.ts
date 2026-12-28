/** Read an active key through OpenCode's supported local export command.
 * Never log its output or persist it. The targeted export excludes other integrations.
 */
async function readCredential(target: string, signal: AbortSignal): Promise<string | undefined> {
  const command = process.platform === "win32"
    ? ["cmd.exe", "/d", "/s", "/c", `opencode.cmd auth export ${target}`]
    : ["opencode", "auth", "export", target]
  const child = Bun.spawn(command, { stdout: "pipe", stderr: "ignore", stdin: "ignore" })
  const abort = () => child.kill()
  signal.addEventListener("abort", abort, { once: true })
  try {
    if (signal.aborted) { child.kill(); return undefined }
    const [output, exit] = await Promise.all([new Response(child.stdout).text(), child.exited])
    if (exit !== 0 || signal.aborted) return undefined
    const credentials: unknown = JSON.parse(output)
    if (!Array.isArray(credentials)) return undefined
    const active = credentials.find((entry) => entry?.active && entry?.value?.type === "key" && typeof entry.value.key === "string")
    return active?.value.key
  } catch {
    return undefined
  } finally {
    signal.removeEventListener("abort", abort)
  }
}

export function readGoCredential(signal: AbortSignal): Promise<string | undefined> {
  return readCredential("opencode-go", signal)
}

export function readVercelCredential(signal: AbortSignal): Promise<string | undefined> {
  return readCredential("vercel", signal)
}
