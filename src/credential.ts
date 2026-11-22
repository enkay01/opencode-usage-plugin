/** Read the active Go credential through OpenCode's supported local export command.
 * Never log its output or persist it. The targeted export excludes other integrations.
 */
export async function readGoCredential(signal: AbortSignal): Promise<string | undefined> {
  const command = process.platform === "win32"
    ? ["cmd.exe", "/d", "/s", "/c", "opencode.cmd auth export opencode-go"]
    : ["opencode", "auth", "export", "opencode-go"]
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
