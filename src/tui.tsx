import { Plugin } from "@opencode/plugin/tui"
import { createSignal, For, Show } from "solid-js"
import { readGoKeyUsage } from "./go-api"
import { readCredential, readGoCredential, readVercelCredential } from "./credential"
import { circle, remaining, resetIn, type GoUsage, type Meter } from "./format"
import { readVercelCredits, resolveVercelKey, vercelSummary, VercelHttpError, type VercelUsage } from "./vercel-api"
import {
  nexusGatewayBase,
  nexusSummary,
  readNexusUsage,
  readOpenCodeConfigNexusKey,
  resolveNexusKey,
  NexusHttpError,
  type NexusIdentity,
  type NexusUsage,
} from "./nexus-api"

const REFRESH_MS = 30_000
const EVENT_DELAY_MS = 2_000
const NEXUS_POLL_MS = 60_000
const NEXUS_NO_PLAN_POLL_MS = 5 * 60_000
const NEXUS_MANUAL_GAP_MS = 10_000

export default Plugin.define({
  id: "go-usage-meter",
  setup(context) {
    const [usage, setUsage] = createSignal<GoUsage>()
    const [status, setStatus] = createSignal("Loading usage…")
    const [vercelUsage, setVercelUsage] = createSignal<VercelUsage>()
    const [vercelStatus, setVercelStatus] = createSignal("")
    const [vercelShown, setVercelShown] = createSignal(false)
    const [nexusUsage, setNexusUsage] = createSignal<NexusUsage>()
    const [nexusStatus, setNexusStatus] = createSignal("")
    const [nexusShown, setNexusShown] = createSignal(false)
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
    let nexusController: AbortController | undefined
    let savedNexusKey: string | undefined
    let nexusIdentity: NexusIdentity | undefined
    let nexusInFlight = false
    let nexusPending = false
    let nexusLastRequest = 0
    let nexusScheduled: ReturnType<typeof setTimeout> | undefined
    let nexusCooldownUntil = 0
    let nexusCooldownKind = ""
    let nexusNoPlan = false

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
    function optionNexusKey(): string {
      try {
        const value = context.options && context.options.nexusFireworksApiKey
        return typeof value === "string" && value.trim() ? value.trim() : ""
      } catch {
        return ""
      }
    }
    async function refreshNexus(force = false) {
      if (disposed) return
      const now = Date.now()
      if (nexusCooldownUntil > now && !(force && nexusCooldownKind !== "rate")) return
      const minGap = force ? NEXUS_MANUAL_GAP_MS : (nexusNoPlan ? NEXUS_NO_PLAN_POLL_MS : NEXUS_POLL_MS)
      if (now - nexusLastRequest < minGap) return
      if (nexusInFlight) { nexusPending = true; return }
      nexusInFlight = true
      nexusLastRequest = now
      nexusController = new AbortController()
      const signal = nexusController.signal
      const deadline = setTimeout(() => nexusController?.abort(), 15_000)
      try {
        const baseUrl = nexusGatewayBase(process.env)
        const overrideKey = optionNexusKey() || (process.env.OPENCODE_NEXUS_FIREWORKS_USAGE_KEY || "").trim()
        let key = overrideKey || savedNexusKey || ""
        if (!key) {
          key = await resolveNexusKey(
            process.env,
            optionNexusKey(),
            (s) => readOpenCodeConfigNexusKey(process.env, s),
            (target, s) => readCredential(target, s),
            signal,
          ) || ""
        }
        if (disposed) return
        if (!key) {
          savedNexusKey = undefined
          nexusIdentity = undefined
          nexusNoPlan = false
          setNexusShown(false)
          setNexusUsage(undefined)
          setNexusStatus("")
          return
        }
        if (!baseUrl) {
          setNexusShown(true)
          setNexusStatus("Nexus gateway URL must use HTTPS")
          if (!nexusUsage()) setNexusUsage(undefined)
          return
        }
        if (savedNexusKey && savedNexusKey !== key) nexusIdentity = undefined
        savedNexusKey = key
        setNexusShown(true)

        const result = await readNexusUsage(key, signal, { baseUrl, identity: nexusIdentity })
        if (disposed) return
        if (result.kind === "ready") {
          nexusIdentity = result.identity
          nexusNoPlan = false
          nexusCooldownUntil = 0
          nexusCooldownKind = ""
          setNexusUsage(result.usage)
          setNexusStatus("")
        } else if (result.kind === "no-plan") {
          nexusIdentity = undefined
          nexusNoPlan = true
          if (nexusUsage()) setNexusStatus("No active Fireworks Nexus plan · showing last reading")
          else {
            setNexusUsage(undefined)
            setNexusStatus("No active Fireworks Nexus plan")
          }
        } else if (result.kind === "no-user") {
          nexusIdentity = undefined
          nexusNoPlan = true
          if (nexusUsage()) setNexusStatus("No Nexus user · showing last reading")
          else {
            setNexusUsage(undefined)
            setNexusStatus("No Nexus user identity for this key")
          }
        } else {
          if (nexusUsage()) setNexusStatus("Nexus plan usage unavailable · showing last reading")
          else {
            setNexusUsage(undefined)
            setNexusStatus("Nexus plan usage unavailable")
          }
        }
      } catch (error) {
        if (disposed) return
        if (savedNexusKey || optionNexusKey() || (process.env.OPENCODE_NEXUS_FIREWORKS_USAGE_KEY || "").trim()) {
          setNexusShown(true)
        }
        const status = error instanceof NexusHttpError ? error.status : 0
        if (status === 401) {
          savedNexusKey = undefined
          nexusIdentity = undefined
          nexusNoPlan = true
          nexusCooldownUntil = Date.now() + NEXUS_NO_PLAN_POLL_MS
          nexusCooldownKind = "auth"
          setNexusUsage(undefined)
          setNexusStatus("Nexus key was rejected")
        } else if (status === 429) {
          const retryMs = error instanceof NexusHttpError && error.retryAfterMs ? error.retryAfterMs : NEXUS_POLL_MS
          nexusCooldownUntil = Date.now() + Math.max(NEXUS_POLL_MS, retryMs) + Math.floor(Math.random() * 10_000)
          nexusCooldownKind = "rate"
          setNexusStatus(nexusUsage() ? "Nexus rate-limited · showing last reading" : "Nexus usage rate-limited")
          if (!nexusUsage()) setNexusUsage(undefined)
        } else {
          if (status === 408 || status >= 500 || status === 0) {
            nexusCooldownUntil = Date.now() + NEXUS_POLL_MS + Math.floor(Math.random() * 10_000)
            nexusCooldownKind = "transient"
          }
          if (nexusUsage()) setNexusStatus("Nexus refresh failed · showing last reading")
          else {
            setNexusUsage(undefined)
            setNexusStatus("Nexus usage unavailable")
          }
        }
      } finally {
        clearTimeout(deadline)
        nexusController = undefined
        nexusInFlight = false
        if (nexusPending && !disposed) {
          nexusPending = false
          nexusSchedule()
        }
      }
    }
    function nexusSchedule() {
      if (disposed || nexusScheduled) return
      const minGap = nexusNoPlan ? NEXUS_NO_PLAN_POLL_MS : NEXUS_POLL_MS
      const delay = Math.max(EVENT_DELAY_MS, nexusLastRequest + minGap - Date.now())
      nexusScheduled = setTimeout(() => { nexusScheduled = undefined; void refreshNexus(false) }, delay)
    }

    const stop = context.data.listen(({ details }) => {
      if (details.type === "session.execution.succeeded" || details.type === "session.execution.failed" || details.type === "session.execution.interrupted") {
        schedule()
        vercelSchedule()
        nexusSchedule()
      }
    })
    const timer = setInterval(() => void refresh(), REFRESH_MS)
    const vercelTimer = setInterval(() => void refreshVercel(), REFRESH_MS)
    const nexusTimer = setInterval(() => void refreshNexus(false), NEXUS_POLL_MS)
    void refresh()
    void refreshVercel()
    void refreshNexus(true)

    function MeterRow(props: { label: string; meter: Meter }) {
      const left = () => remaining(props.meter)
      const color = () => left() <= 10 ? context.theme.text.feedback.error.base : context.theme.text.base
      return <box marginBottom={1}>
        <text fg={color()}>{circle(left())} {props.label}  {left().toFixed(0)}% left</text>
        <text fg={context.theme.text.muted}>  {resetIn(props.meter.resetsAt)}</text>
      </box>
    }
    function providerRowColor(row: { left: number | null; limited: boolean }): string {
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
        <Show when={vercelShown() || nexusShown()}>
          <box marginTop={1}>
            <text fg={context.theme.text.base}><b>Other providers</b></text>
            <Show when={vercelShown()}>
              <Show when={vercelUsage()} fallback={<text fg={context.theme.text.muted}>{vercelStatus() ? "Vercel: " + vercelStatus() : ""}</text>}>
                {(value) => {
                  const summary = () => vercelSummary(value(), Date.now())
                  return (
                    <box>
                      <text fg={context.theme.text.base}><b>Vercel</b> {summary().plan}</text>
                      <For each={summary().rows}>{(row) => (
                        <box marginBottom={1}>
                          <text fg={providerRowColor(row)}>{circle(row.left ?? 0)} {row.label}  {row.left != null ? row.left.toFixed(0) + "% left" : row.amount}</text>
                          <text fg={context.theme.text.muted}>  {row.reset}{row.usedPct != null ? "  " + row.usedPct + "% used" : ""}{row.left != null ? "  " + row.amount : ""}</text>
                        </box>
                      )}</For>
                      <Show when={vercelStatus()}><text fg={context.theme.text.muted}>{vercelStatus()}</text></Show>
                    </box>
                  )
                }}
              </Show>
            </Show>
            <Show when={nexusShown()}>
              <box marginTop={vercelShown() ? 1 : 0}>
                <text fg={context.theme.text.base}><b>Nexus Fireworks</b>{nexusUsage() ? " " + nexusUsage()!.plan : ""}</text>
                <Show when={nexusUsage()} fallback={<text fg={context.theme.text.muted}>{nexusStatus() ? "Nexus: " + nexusStatus() : "Loading Nexus usage…"}</text>}>
                  {(value) => {
                    const summary = () => nexusSummary(value(), Date.now())
                    return (
                      <box>
                        <For each={summary().rows}>{(row) => (
                          <box marginBottom={1}>
                            <text fg={providerRowColor(row)}>{circle(row.left ?? 0)} {row.label}  {row.left != null ? row.left.toFixed(0) + "% left" : row.amount}</text>
                            <text fg={context.theme.text.muted}>  {row.reset}{row.usedPct != null ? "  " + row.usedPct + "% used" : ""}{row.limited ? "  Limit reached" : ""}</text>
                          </box>
                        )}</For>
                        <Show when={summary().creditNotice}>
                          {(notice) => <box marginBottom={1}><text fg={notice().tone === "status-danger" ? context.theme.text.feedback.error.base : context.theme.text.base}>{notice().text}</text></box>}
                        </Show>
                        <Show when={nexusStatus()}>
                          <text fg={context.theme.text.muted}>{nexusStatus()}</text>
                        </Show>
                      </box>
                    )
                  }}
                </Show>
              </box>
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
        <Show when={nexusShown() ? nexusUsage() : undefined}>
          {(value) => {
            const summary = () => nexusSummary(value(), Date.now())
            const item = summary().binding
            const text = item && item.left != null
              ? `Nexus  ${circle(item.left)} ${item.left.toFixed(0)}% ${item.short}${nexusStatus() ? " · stale" : ""}`
              : `Nexus  ${value().plan}`
            return <text fg={context.theme.text.muted}>{text}</text>
          }}
        </Show>
        <Show when={nexusShown() && !nexusUsage() && nexusStatus()}>
          <text fg={context.theme.text.muted}>Nexus: {nexusStatus()}</text>
        </Show>
      </box>,
    })
    return () => {
      disposed = true
      controller?.abort()
      vercelController?.abort()
      nexusController?.abort()
      clearInterval(timer)
      clearInterval(vercelTimer)
      clearInterval(nexusTimer)
      if (scheduled) clearTimeout(scheduled)
      if (vercelScheduled) clearTimeout(vercelScheduled)
      if (nexusScheduled) clearTimeout(nexusScheduled)
      stop()
      unregister()
      unregisterHome()
    }
  },
})
