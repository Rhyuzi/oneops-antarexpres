/**
 * KPI matrix display helpers — the same condition texts as the MATRICS sheet
 * (server/incentive/rules.js conditionTexts; parity checked in tests/test-incentive.js).
 */
import type { ComponentKey, Matrix } from './incentiveApi'

export const COMPONENTS: ComponentKey[] = ['sla', 'cod', 'fd', 'backlog']
export const COMPONENT_LABEL: Record<ComponentKey, string> = {
  sla: 'SLA_PERFORMANCE',
  cod: 'COD_TRANSFERRED_RATE',
  fd: 'FAILED_DELIVERY_RATE',
  backlog: 'BACKLOG_RATE',
}

const q = (v: number): number => Math.round(v * 1e6) / 1e6
/** 0.96 → "96.00%". */
export function pct(v: number): string {
  return `${(Math.round(v * 10000) / 100).toFixed(2)}%`
}
const below = (v: number): number => q(v - 0.0001)

/** Condition text of every tier, written like the template ("≥ 96.00%", "> 95.00%  -  ≤95.99%", "< 95.99%"). */
export function conditionTexts(component: Matrix['components'][ComponentKey]): string[] {
  const t = component.tiers
  const last = t.length - 1
  const lim = (i: number): number => Number(t[i].limit)
  return t.map((tier, i) => {
    if (component.direction === 'higher') {
      if (i === 0) return lim(0) >= 1 ? pct(1) : `≥ ${pct(lim(0))}`
      if (i < last) return `> ${pct(lim(i))}  -  ≤${pct(below(lim(i - 1)))}`
      return last === 1 ? `≤ ${pct(below(lim(0)))}` : `< ${pct(below(lim(last - 2)))}`
    }
    if (i === 0) return `≤ ${pct(lim(0))}`
    if (i < last) return `> ${pct(lim(i - 1))}  -  ≤${pct(lim(i))}`
    return last === 1 ? `> ${pct(lim(0))}` : `< ${pct(lim(last - 1))}`
  })
}
