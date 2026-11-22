export type Meter = { percent: number; limited: boolean; resetsAt: number }
export type GoUsage = { rolling: Meter; weekly: Meter; monthly: Meter }

export function remaining(meter: Meter): number {
  return Math.max(0, Math.min(100, 100 - meter.percent))
}

// Unicode circles are deliberately accompanied by a number: the symbol is only an overview.
export function circle(percentLeft: number): string {
  if (percentLeft <= 0) return "○"
  if (percentLeft < 25) return "◔"
  if (percentLeft < 50) return "◑"
  if (percentLeft < 75) return "◕"
  return "●"
}

export function resetIn(at: number, now = Date.now()): string {
  const minutes = Math.max(0, Math.ceil((at - now) / 60_000))
  if (minutes === 0) return "reset due"
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  if (days) return `resets in ${days}d ${hours}h`
  if (hours) return `resets in ${hours}h ${minutes % 60}m`
  return `resets in ${minutes}m`
}
