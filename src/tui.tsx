import { Plugin } from "@opencode/plugin/tui"
import { createSignal, For, Show } from "solid-js"
import { readGoKeyUsage } from "./go-api"
import { readGoCredential, readVercelCredential } from "./credential"
import { circle, remaining, resetIn, type GoUsage, type Meter } from "./format"
import { readVercelCredits, resolveVercelKey, vercelSummary, VercelHttpError, type VercelUsage } from "./vercel-api"

const REFRESH_MS = 30_000
const EVENT_DELAY_MS = 2_000

export default Plugin.define({
  id: "go-usage-meter",
  setup(context) {
    const [usage, setUsage] = createSignal<GoUsage>()
    const [status, setStatus] = createSignal("Loading usage…")
    const [vercelUsage, setVercelUsage] = createSignal<VercelUsage>()
    const [vercelStatus, setVercelStatus] = createSignal("")
    const [vercelShown, setVercelShown] = createSignal(false)
    let controller: AbortController | undefined
    let savedKey: string | undefined
    let disposed = false
    let inFlight = false
    let pending = false
    let lastRequest = 0
    let scheduled: ReturnType<typeof setTimeout> | undefined
    let vercelController: AbortController | undefined
    let savedVercelKey: string | undefined
    let vercelInFlight = false
    let vercelPending = false
    let vercelLastRequest = 0
    let vercelScheduled: ReturnType<typeof setTimeout> | undefined

    async function refresh() {
      if (disposed) return
      if (inFlight) { pending = true; return }
      inFlight = true
      lastRequest = Date.now()
      try {
        controller = new AbortController()
        const deadline = setTimeout(() => controller?.abort(), 15_000)
        let key: string | undefined
        try {
          key = process.env.OPENCODE_GO_USAGE_KEY || savedKey || await readGoCredential(controller.signal)
          if (key) {
            savedKey = key
            const value = await readGoKeyUsage(key, controller.signal)
            if (!disposed) { setUsage(value); setStatus("") }
            return
          }
        } finally { clearTimeout(deadline); controller = undefined }
        const result = await context.client.experimental.usage.limits({ location: context.location ?? context.data.location.default() })
        if (disposed) return
        const info = result.data
        if (!info) {
          setUsage(undefined)
          setStatus("Connect OpenCode Go or Console with /connect")
        } else if (!info.go) {
          setUsage(undefined)
          setStatus("No Go subscription for this workspace")
        } else {
          setUsage(info.go)
          setStatus("")
        }
      } catch {
        if (!disposed) setStatus(usage() ? "Refresh failed · showing last reading" : "Usage unavailable · retrying")
      } finally {
        inFlight = false
        if (pending && !disposed) { pending = false; schedule() }
      }
    }
    function schedule() {
      if (disposed || scheduled) return
      const delay = Math.max(EVENT_DELAY_MS, lastRequest + 10_000 - Date.now())
      scheduled = setTimeout(() => { scheduled = undefined; void refresh() }, delay)
    }
    async function refreshVercel() {
      if (disposed) return
      const now = Date.now()
      if (now - vercelLastRequest < 10_000) return
      if (vercelInFlight) { vercelPending = true; return }
      vercelInFlight = true
      vercelLastRequest = now
      try {
        vercelController = new AbortController()
        const deadline = setTimeout(() => vercelController?.abort(), 15_000)
        try {
          const key = await resolveVercelKey(process.env, savedVercelKey, readVercelCredential, vercelController.signal)
          if (disposed) return
          if (!key) {
            savedVercelKey = undefined
            setVercelShown(false)
            setVercelUsage(undefined)
            setVercelStatus("")
            return
          }
          savedVercelKey = key
          setVercelShown(true)
          const result = await readVercelCredits(key, vercelController.signal)
          if (disposed) return
          if (result.kind === "ready") {
            setVercelUsage(result.usage)
            setVercelStatus("")
          } else if (result.kind === "no-pass") {
            setVercelUsage(undefined)
            setVercelStatus("No active Vercel Token Pass")
          } else if (result.kind === "unavailable") {
            if (vercelUsage()) setVercelStatus("Vercel balance unavailable · showing last reading")
            else {
              setVercelUsage(undefined)
              setVercelStatus("Vercel balance unavailable")
            }
          } else {
            throw new Error("Invalid Vercel usage response")
          }
        } finally { clearTimeout(deadline); vercelController = undefined }
      } catch (error) {
        if (disposed) return
        if (error instanceof VercelHttpError && error.status === 401) {
          savedVercelKey = undefined
          setVercelUsage(undefined)
          setVercelStatus("Vercel key was rejected")
        } else if (error instanceof VercelHttpError && error.status === 403) {
          savedVercelKey = undefined
          setVercelUsage(undefined)
          setVercelStatus("Vercel key cannot read usage. Use a standard AI Gateway key.")
        } else if (vercelUsage()) {
          setVercelStatus("Vercel refresh failed · showing last reading")
        } else {
          setVercelUsage(undefined)
          setVercelStatus("Vercel usage unavailable")
        }
      } finally {
        vercelInFlight = false
        if (vercelPending && !disposed) { vercelPending = false; vercelSchedule() }
      }
    }
    function vercelSchedule() {
      if (disposed || vercelScheduled) return
      const delay = Math.max(EVENT_DELAY_MS, vercelLastRequest + 10_000 - Date.now())
      vercelScheduled = setTimeout(() => { vercelScheduled = undefined; void refreshVercel() }, delay)
    }
    const stop = context.data.listen(({ details }) => {
      if (details.type === "session.execution.succeeded" || details.type === "session.execution.failed" || details.type === "session.execution.interrupted") {
        schedule()
        vercelSchedule()
      }
    })
    const timer = setInterval(() => void refresh(), REFRESH_MS)
    const vercelTimer = setInterval(() => void refreshVercel(), REFRESH_MS)
    void refresh()
    void refreshVercel()

    function MeterRow(props: { label: string; meter: Meter }) {
      const left = () => remaining(props.meter)
      const color = () => left() <= 10 ? context.theme.text.feedback.error.base : context.theme.text.base
      return <box marginBottom={1}>
        <text fg={color()}>{circle(left())} {props.label}  {left().toFixed(0)}% left</text>
        <text fg={context.theme.text.muted}>  {resetIn(props.meter.resetsAt)}</text>
      </box>
    }
    function vercelRowColor(row: { left: number | null; limited: boolean }): string {
      return row.limited || (row.left != null && row.left <= 20) ? context.theme.text.feedback.error.base : context.theme.text.base
    }
    function vercelHomeText(snapshot: VercelUsage): string {
      const summary = vercelSummary(snapshot, Date.now())
      const item = summary.binding
      const value = item.left != null ? item.left.toFixed(0) + "% " + item.short : item.amount
      return `Vercel  ${circle(item.left ?? 0)} ${value}${vercelStatus() ? " · stale" : ""}`
    }
    const unregister = context.ui.slot({
      append: "sidebar.content",
      render: () => <box marginTop={1}>
        <text fg={context.theme.text.base}><b>Go usage</b></text>
        <Show when={usage()}>{(value) => <For each={[
          { label: "5-hour", key: "rolling" as const },
          { label: "Weekly", key: "weekly" as const },
          { label: "Monthly", key: "monthly" as const },
        ]}>{(item) => <MeterRow label={item.label} meter={value()[item.key]} />}</For>}</Show>
        <Show when={status()}><text fg={context.theme.text.muted}>{status()}</text></Show>
        <Show when={vercelShown()}>
          <box marginTop={1}>
            <text fg={context.theme.text.base}><b>Other providers</b></text>
            <Show when={vercelUsage()} fallback={<text fg={context.theme.text.muted}>{vercelStatus() ? "Vercel: " + vercelStatus() : ""}</text>}>
              {(value) => {
                const summary = () => vercelSummary(value(), Date.now())
                return (
                  <box>
                    <text fg={context.theme.text.base}><b>Vercel</b> {summary().plan}</text>
                    <For each={summary().rows}>{(row) => (
                      <box marginBottom={1}>
                        <text fg={vercelRowColor(row)}>{circle(row.left ?? 0)} {row.label}  {row.left != null ? row.left.toFixed(0) + "% left" : row.amount}</text>
                        <text fg={context.theme.text.muted}>  {row.reset}{row.usedPct != null ? "  " + row.usedPct + "% used" : ""}{row.left != null ? "  " + row.amount : ""}</text>
                      </box>
                    )}</For>
                    <Show when={vercelStatus()}><text fg={context.theme.text.muted}>{vercelStatus()}</text></Show>
                  </box>
                )
              }}
            </Show>
          </box>
        </Show>
      </box>,
    })
    const unregisterHome = context.ui.slot({
      append: "home.footer",
      render: () => <box>
        <Show when={usage()} fallback={<text fg={context.theme.text.muted}>Go usage: {status()}</text>}>
          {(value) => <text fg={context.theme.text.muted}>Go  {circle(remaining(value().rolling))} {remaining(value().rolling).toFixed(0)}% 5h  {circle(remaining(value().weekly))} {remaining(value().weekly).toFixed(0)}% week  {circle(remaining(value().monthly))} {remaining(value().monthly).toFixed(0)}% month{status() ? " · stale" : ""}</text>}
        </Show>
        <Show when={vercelShown() ? vercelUsage() : undefined}>
          {(value) => <text fg={context.theme.text.muted}>{vercelHomeText(value())}</text>}
        </Show>
        <Show when={vercelShown() && !vercelUsage() && vercelStatus()}>
          <text fg={context.theme.text.muted}>Vercel: {vercelStatus()}</text>
        </Show>
      </box>,
    })
    return () => {
      disposed = true
      controller?.abort()
      vercelController?.abort()
      clearInterval(timer)
      clearInterval(vercelTimer)
      if (scheduled) clearTimeout(scheduled)
      if (vercelScheduled) clearTimeout(vercelScheduled)
      stop()
      unregister()
      unregisterHome()
    }
  },
})
