import { Plugin } from "@opencode/plugin/tui"
import { createSignal, For, Show } from "solid-js"
import { readGoKeyUsage } from "./go-api"
import { readGoCredential } from "./credential"
import { circle, remaining, resetIn, type GoUsage, type Meter } from "./format"

const REFRESH_MS = 30_000
const EVENT_DELAY_MS = 2_000

export default Plugin.define({
  id: "go-usage-meter",
  setup(context) {
    const [usage, setUsage] = createSignal<GoUsage>()
    const [status, setStatus] = createSignal("Loading usage…")
    const [updated, setUpdated] = createSignal(0)
    let controller: AbortController | undefined
    let savedKey: string | undefined
    let disposed = false
    let inFlight = false
    let pending = false
    let lastRequest = 0
    let scheduled: ReturnType<typeof setTimeout> | undefined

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
            if (!disposed) { setUsage(value); setStatus(""); setUpdated(Date.now()) }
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
          setUpdated(Date.now())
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
    const stop = context.data.listen(({ details }) => {
      if (details.type === "session.execution.succeeded" || details.type === "session.execution.failed" || details.type === "session.execution.interrupted") schedule()
    })
    const timer = setInterval(() => void refresh(), REFRESH_MS)
    void refresh()

    function MeterRow(props: { label: string; meter: Meter }) {
      const left = () => remaining(props.meter)
      const color = () => left() <= 10 ? context.theme.text.feedback.error.base : context.theme.text.base
      return <box marginBottom={1}>
        <text fg={color()}>{circle(left())} {props.label}  {left().toFixed(0)}% left</text>
        <text fg={context.theme.text.muted}>  {resetIn(props.meter.resetsAt)}</text>
      </box>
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
        <Show when={updated()}><text fg={context.theme.text.muted}>Model breakdown: unavailable</text></Show>
      </box>,
    })
    const unregisterHome = context.ui.slot({
      append: "home.footer",
      render: () => <box>
        <Show when={usage()} fallback={<text fg={context.theme.text.muted}>Go usage: {status()}</text>}>
          {(value) => <text fg={context.theme.text.muted}>Go  {circle(remaining(value().rolling))} {remaining(value().rolling).toFixed(0)}% 5h  {circle(remaining(value().weekly))} {remaining(value().weekly).toFixed(0)}% week  {circle(remaining(value().monthly))} {remaining(value().monthly).toFixed(0)}% month{status() ? " · stale" : ""}</text>}
        </Show>
      </box>,
    })
    return () => {
      disposed = true
      controller?.abort()
      clearInterval(timer)
      if (scheduled) clearTimeout(scheduled)
      stop()
      unregister()
      unregisterHome()
    }
  },
})
