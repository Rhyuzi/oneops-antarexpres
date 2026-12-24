<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { Calculator, Download, FileSpreadsheet, Settings2 } from 'lucide-vue-next'
import LoadingButton from '../components/LoadingButton.vue'
import IncentiveSettingsDialog from '../components/incentive/IncentiveSettingsDialog.vue'
import type { UploadPayload } from '../lib/loaderApi'
import { toUploadPayload, type PickedFile } from '../lib/dataWarriorSource'
import FileSourceButton from '../components/upload/FileSourceButton.vue'
import FileSourceSummary from '../components/upload/FileSourceSummary.vue'
import {
  calculateIncentive,
  exportIncentive,
  getIncentiveSettings,
  percent,
  rupiah,
  type IncentiveResult,
  type IncentiveSettings,
} from '../lib/incentiveApi'
import { useAsyncAction } from '../composables/useAsyncAction'
import { formatNumber, intlLocale, t, type MessageKey } from '../i18n'
import { apiErrorMessage } from '../i18n/systemMessages'

/**
 * Insentif: upload the KPI Subcon export → preview of the INSENTIF sheet
 * (per AREA from Master Data), the KPI breakdown of wilayah on the KPI
 * matrix, DISTRIC COORD and the rows that were not calculated (with the
 * reason) → download the INSENTIF .xlsx. The file stays in the browser; it
 * is sent again for the export (nothing is stored on the server).
 */
const settings = ref<IncentiveSettings | null>(null)
const settingsOpen = ref(false)
const file = ref<PickedFile | null>(null)
const payload = ref<UploadPayload | null>(null)
const period = ref('')
const result = ref<IncentiveResult | null>(null)
const outName = ref('')
const error = ref('')
const message = ref('')
const tab = ref('insentif')
const sourceButton = ref<InstanceType<typeof FileSourceButton> | null>(null)

const pct = (v: number | null | undefined): string => percent(v, intlLocale())

async function loadSettings(): Promise<void> {
  try {
    settings.value = await getIncentiveSettings()
  } catch (err) {
    error.value = apiErrorMessage(err, 'incentive.settingsFailed')
  }
}
onMounted(loadSettings)

/** KPI file from the computer or from Data Warrior (the server reads a Data Warrior file itself). */
async function pick(f: PickedFile): Promise<void> {
  file.value = f
  payload.value = await toUploadPayload(f)
  result.value = null
  message.value = ''
  error.value = ''
}

const calc = useAsyncAction(async () => {
  if (!payload.value) return
  error.value = ''
  message.value = ''
  try {
    const out = await calculateIncentive(payload.value, period.value)
    result.value = out.result
    outName.value = out.fileName
    if (!period.value) period.value = out.result.period
    tab.value = 'insentif'
  } catch (err) {
    result.value = null
    error.value = apiErrorMessage(err, 'incentive.calcFailed')
  }
})
const exp = useAsyncAction(async () => {
  if (!payload.value || !result.value) return
  error.value = ''
  try {
    await exportIncentive(payload.value, period.value, outName.value)
    message.value = t('incentive.exported')
  } catch (err) {
    error.value = apiErrorMessage(err, 'incentive.exportFailed')
  }
})

async function onSettingsSaved(s: IncentiveSettings): Promise<void> {
  settings.value = s
  settingsOpen.value = false
  // Recalculate with the new settings first (it clears the messages), then confirm.
  if (result.value) await calc.run()
  message.value = t('incentive.st.saved')
}

const tabs = computed(() => {
  const r = result.value
  if (!r) return []
  const list: Array<{ id: string; label: string }> = [{ id: 'insentif', label: t('incentive.tab.insentif') }]
  for (const b of r.breakdowns) list.push({ id: `bd-${b.destCode}`, label: t('incentive.tab.breakdown', { code: b.destCode }) })
  list.push({ id: 'district', label: t('incentive.tab.district') })
  list.push({ id: 'skipped', label: t('incentive.tab.skipped', { count: formatNumber(r.skipped.length) }) })
  if (r.warnings.length) list.push({ id: 'warnings', label: t('incentive.tab.warnings', { count: formatNumber(r.warnings.length) }) })
  return list
})
const breakdown = computed(() => result.value?.breakdowns.find((b) => `bd-${b.destCode}` === tab.value) || null)
const cards = computed(() => {
  const s = result.value?.totals
  if (!s) return []
  return [
    { label: 'incentive.sum.gerai' as MessageKey, value: formatNumber(s.gerai), testid: 'gerai' },
    { label: 'incentive.sum.avgSla' as MessageKey, value: pct(s.avgSla), testid: 'avg-sla' },
    { label: 'incentive.sum.coord' as MessageKey, value: rupiah(s.coord), testid: 'coord' },
    { label: 'incentive.sum.asscord' as MessageKey, value: rupiah(s.asscord), testid: 'asscord' },
    { label: 'incentive.sum.cod' as MessageKey, value: rupiah(s.cod), testid: 'cod' },
    { label: 'incentive.sum.district' as MessageKey, value: rupiah(s.district), testid: 'district' },
    { label: 'incentive.sum.total' as MessageKey, value: rupiah(s.all), testid: 'total' },
  ]
})
const REASON: Record<string, MessageKey> = {
  unknown_gerai: 'incentive.reason.unknown_gerai',
  not_last_mile: 'incentive.reason.not_last_mile',
  no_wilayah: 'incentive.reason.no_wilayah',
  no_sla: 'incentive.reason.no_sla',
}
function reasonText(s: IncentiveResult['skipped'][number]): string {
  return t(REASON[s.reason] || 'incentive.reason.unknown_gerai', { type: s.hubType || '-', code: s.destCode || '-' })
}
function warningText(w: IncentiveResult['warnings'][number]): string {
  if (w.type === 'area_mismatch') return t('incentive.warn.area_mismatch', { granular: w.granular || '', file: w.fileArea || '', db: w.dbArea || '' })
  if (w.type === 'aggregated') return t('incentive.warn.aggregated', { granular: w.granular || '', rows: formatNumber(w.rows || 0) })
  return t('incentive.warn.coordinator_gerai_missing', { coordinator: w.coordinator || '', count: formatNumber(w.count || 0) })
}
const tierClass = (tier: number): string => (tier === 1 ? 'bg-emerald-50 text-emerald-700' : tier === 2 ? 'bg-amber-50 text-amber-700' : 'bg-rose-50 text-rose-700')
</script>

<template>
  <div class="mx-auto max-w-7xl space-y-5">
    <header class="flex flex-wrap items-start justify-between gap-3">
      <div class="min-w-0">
        <h1 class="text-2xl font-bold text-slate-900">{{ t('incentive.title') }}</h1>
        <p class="mt-1 max-w-3xl text-sm text-slate-500">{{ t('incentive.subtitle') }}</p>
      </div>
      <button v-if="settings" type="button" class="btn btn-secondary px-3 py-1.5 text-sm" data-testid="incentive-settings-btn" @click="settingsOpen = true">
        <Settings2 :size="15" /> {{ t('incentive.settings') }}
      </button>
    </header>

    <section class="card space-y-4 p-5">
      <div class="grid gap-4 md:grid-cols-[1fr_16rem_auto] md:items-end">
        <div>
          <span class="label">{{ t('incentive.file') }}</span>
          <FileSourceButton
            ref="sourceButton"
            class="flex w-full"
            plain
            accept=".xlsx,.xls"
            :max-mb="10"
            button-class="flex w-full items-center gap-3 rounded-xl border border-dashed border-slate-300 px-4 py-3 text-left hover:border-brand-400 hover:bg-brand-50/40"
            :disabled="calc.pending"
            testid="incentive-file-btn"
            input-testid="incentive-file"
            @pick="pick"
            @problem="(m) => (error = m)"
          >
            <FileSpreadsheet :size="20" class="shrink-0 text-emerald-600" />
            <span class="min-w-0 flex-1">
              <span class="block truncate text-sm font-medium text-slate-800" data-testid="incentive-file-name">{{ file ? file.name : t('incentive.chooseFile') }}</span>
              <span class="block text-xs text-slate-500">{{ t('incentive.fileHint') }}</span>
            </span>
          </FileSourceButton>
          <div v-if="file" class="mt-2"><FileSourceSummary :picked="file" :busy="calc.pending" @switch-local="sourceButton?.openLocal()" @switch-dw="sourceButton?.openDataWarrior()" /></div>
        </div>
        <div>
          <label class="label" for="incentive-period">{{ t('incentive.period') }}</label>
          <input id="incentive-period" v-model="period" class="input" maxlength="60" :placeholder="t('incentive.periodPlaceholder')" data-testid="incentive-period" />
          <p class="mt-1 text-xs text-slate-400">{{ t('incentive.periodHint') }}</p>
        </div>
        <div class="flex flex-wrap gap-2 md:pb-5">
          <LoadingButton class="btn btn-primary" :disabled="!payload" :loading-text="t('incentive.calculating')" :loading="calc.pending" data-testid="incentive-calculate" @click="calc.run()">
            <Calculator :size="16" /> {{ t('incentive.calculate') }}
          </LoadingButton>
          <LoadingButton
            v-if="settings?.canExport"
            class="btn btn-secondary"
            :disabled="!result"
            :loading-text="t('incentive.exporting')"
            :loading="exp.pending"
            data-testid="incentive-export"
            @click="exp.run()"
          >
            <Download :size="16" /> {{ t('incentive.export') }}
          </LoadingButton>
        </div>
      </div>
      <p v-if="error" class="rounded-xl bg-rose-50 px-3 py-2 text-sm text-rose-700" data-testid="incentive-error">{{ error }}</p>
      <p v-if="message" class="rounded-xl bg-emerald-50 px-3 py-2 text-sm text-emerald-800" data-testid="incentive-message">{{ message }}</p>
      <p v-if="!result && !error" class="py-6 text-center text-sm text-slate-400">{{ t('incentive.empty') }}</p>
    </section>

    <template v-if="result">
      <div class="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-7">
        <div v-for="c in cards" :key="c.testid" class="card p-3" :data-testid="`incentive-sum-${c.testid}`">
          <p class="text-[11px] font-semibold uppercase tracking-wide text-slate-500">{{ t(c.label) }}</p>
          <p class="mt-1 truncate text-base font-bold text-slate-900">{{ c.value }}</p>
        </div>
      </div>

      <section class="card space-y-4 p-5">
        <p class="text-xs text-slate-500">{{ t('incentive.rowsRead', { count: formatNumber(result.rawRows), sheet: result.sheetName }) }}</p>
        <div class="flex flex-wrap gap-2" role="tablist">
          <button
            v-for="x in tabs"
            :key="x.id"
            type="button"
            role="tab"
            class="rounded-full border px-3 py-1 text-sm"
            :class="tab === x.id ? 'border-brand-400 bg-brand-50 font-semibold text-brand-800' : 'border-slate-200 text-slate-600 hover:bg-slate-50'"
            :aria-selected="tab === x.id"
            :data-testid="`incentive-tab-${x.id}`"
            @click="tab = x.id"
          >
            {{ x.label }}
          </button>
        </div>

        <!-- INSENTIF -->
        <div v-if="tab === 'insentif'" class="overflow-auto rounded-xl border border-slate-200">
          <table class="w-full text-left text-sm" data-testid="incentive-table">
            <thead class="bg-brand-50 text-xs uppercase text-slate-600">
              <tr>
                <th class="px-3 py-2">{{ result.period ? `INSENTIF ${result.period}` : t('incentive.col.area') }}</th>
                <th class="px-3 py-2 text-center">{{ t('incentive.col.sla') }}</th>
                <th class="px-3 py-2 text-center">{{ t('incentive.col.cod') }}</th>
                <th class="px-3 py-2 text-right">{{ t('incentive.col.coord') }}</th>
                <th class="px-3 py-2 text-right">{{ t('incentive.col.asscord') }}</th>
                <th class="px-3 py-2 text-right">{{ t('incentive.col.codIncentive') }}</th>
              </tr>
            </thead>
            <tbody>
              <template v-for="a in result.areas" :key="a.wilayahId">
                <tr class="bg-yellow-100 font-semibold text-slate-900" data-testid="incentive-area" :data-area="a.area">
                  <td class="px-3 py-1.5">{{ a.area }} <span class="ml-1 rounded-full bg-white/70 px-2 py-0.5 text-[10px] font-semibold uppercase text-slate-500">{{ t(a.scheme === 'kpi' ? 'incentive.scheme.kpi' : 'incentive.scheme.sla') }}</span></td>
                  <td class="px-3 py-1.5 text-center">{{ pct(a.avgSla) }}</td>
                  <td class="px-3 py-1.5 text-center">{{ pct(a.avgCod) }}</td>
                  <td class="whitespace-nowrap px-3 py-1.5 text-right">{{ rupiah(a.coord) }}</td>
                  <td class="whitespace-nowrap px-3 py-1.5 text-right">{{ rupiah(a.asscord) }}</td>
                  <td class="whitespace-nowrap px-3 py-1.5 text-right">{{ rupiah(a.cod) }}</td>
                </tr>
                <tr v-for="g in a.gerai" :key="g.hubId" class="border-t border-slate-100" data-testid="incentive-gerai">
                  <td class="px-3 py-1.5 text-slate-700">{{ g.name }}</td>
                  <td class="px-3 py-1.5 text-center" :class="g.kpi.gated ? 'font-semibold text-rose-600' : 'text-slate-700'" :title="g.kpi.gated ? t('incentive.gated') : undefined">{{ pct(g.metrics.sla) }}</td>
                  <td class="px-3 py-1.5 text-center text-slate-700">{{ pct(g.metrics.cod) }}</td>
                  <td class="whitespace-nowrap px-3 py-1.5 text-right text-slate-700">{{ rupiah(g.coord) }}</td>
                  <td class="whitespace-nowrap px-3 py-1.5 text-right text-slate-700">{{ rupiah(g.asscord) }}</td>
                  <td class="whitespace-nowrap px-3 py-1.5 text-right text-slate-700">{{ rupiah(g.cod) }}</td>
                </tr>
              </template>
              <tr class="border-t border-slate-200 bg-brand-50 font-bold text-slate-900">
                <td class="px-3 py-2">{{ t('incentive.grandTotal') }}</td>
                <td class="px-3 py-2 text-center">{{ pct(result.totals.avgSla) }}</td>
                <td class="px-3 py-2 text-center">{{ pct(result.totals.avgCod) }}</td>
                <td class="whitespace-nowrap px-3 py-2 text-right" data-testid="incentive-total-coord">{{ rupiah(result.totals.coord) }}</td>
                <td class="whitespace-nowrap px-3 py-2 text-right">{{ rupiah(result.totals.asscord) }}</td>
                <td class="whitespace-nowrap px-3 py-2 text-right">{{ rupiah(result.totals.cod) }}</td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- BREAKDOWN (KPI matrix) -->
        <div v-else-if="breakdown" class="overflow-auto rounded-xl border border-slate-200">
          <table class="w-full text-left text-xs" data-testid="incentive-breakdown">
            <thead class="bg-slate-50 uppercase text-slate-600">
              <tr>
                <th class="px-3 py-2">{{ t('incentive.col.gerai') }}</th>
                <th v-for="k in ['SLA_PERFORMANCE', 'COD_TRANSFERRED_RATE', 'FAILED_DELIVERY_RATE', 'BACKLOG_RATE']" :key="k" class="px-3 py-2 text-center">{{ k }}</th>
                <th class="px-3 py-2 text-center">{{ t('incentive.col.totalWeight') }}</th>
                <th class="px-3 py-2 text-right">{{ t('incentive.col.totalFee') }}</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-100">
              <tr v-for="g in breakdown.gerai" :key="g.hubId" data-testid="incentive-breakdown-row">
                <td class="whitespace-nowrap px-3 py-2 font-semibold text-slate-800">{{ g.name }}</td>
                <td v-for="k in (['sla', 'cod', 'fd', 'backlog'] as const)" :key="k" class="px-3 py-2 text-center">
                  <span class="block font-semibold text-slate-800">{{ pct(g.kpi[k].value) }}</span>
                  <span class="mt-0.5 inline-block rounded px-1.5 text-[10px] font-semibold" :class="tierClass(g.kpi[k].tier)">{{ t('incentive.col.tier') }} {{ g.kpi[k].tier }}</span>
                  <span class="block text-[11px] text-slate-500">{{ pct(g.kpi[k].weight) }} · {{ rupiah(g.kpi[k].fee) }}</span>
                </td>
                <td class="px-3 py-2 text-center font-semibold">{{ pct(g.kpi.totalWeight) }}</td>
                <td class="whitespace-nowrap px-3 py-2 text-right font-bold text-slate-900">{{ rupiah(g.kpi.totalFee) }}</td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- DISTRIC COORD -->
        <div v-else-if="tab === 'district'">
          <p v-if="!result.district.length" class="rounded-xl bg-slate-50 px-3 py-4 text-center text-sm text-slate-500" data-testid="incentive-no-district">{{ t('incentive.noDistrict') }}</p>
          <div v-else class="overflow-auto rounded-xl border border-slate-200">
            <table class="w-full text-left text-sm" data-testid="incentive-district">
              <thead class="bg-brand-50 text-xs uppercase text-slate-600">
                <tr>
                  <th class="px-3 py-2">{{ t('incentive.col.coordinator') }}</th>
                  <th class="px-3 py-2 text-center">{{ t('incentive.col.sla') }}</th>
                  <th class="px-3 py-2 text-right">{{ t('incentive.col.amount') }}</th>
                </tr>
              </thead>
              <tbody>
                <template v-for="c in result.district" :key="c.id">
                  <tr class="bg-yellow-100 font-semibold">
                    <td class="px-3 py-1.5">{{ c.name }}</td>
                    <td class="px-3 py-1.5 text-center">{{ pct(c.avgSla) }}</td>
                    <td class="whitespace-nowrap px-3 py-1.5 text-right">{{ rupiah(c.total) }}</td>
                  </tr>
                  <tr v-for="g in c.gerai" :key="g.hubId" class="border-t border-slate-100">
                    <td class="px-3 py-1.5 text-slate-700">{{ g.name }}</td>
                    <td class="px-3 py-1.5 text-center text-slate-700">{{ pct(g.sla) }}</td>
                    <td class="whitespace-nowrap px-3 py-1.5 text-right font-semibold text-slate-800">{{ rupiah(g.amount) }}</td>
                  </tr>
                </template>
                <tr class="border-t border-slate-200 bg-brand-50 font-bold">
                  <td class="px-3 py-2">{{ t('incentive.grandTotal') }}</td>
                  <td class="px-3 py-2 text-center">{{ pct(result.totals.districtAvgSla) }}</td>
                  <td class="whitespace-nowrap px-3 py-2 text-right">{{ rupiah(result.totals.district) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <!-- Not calculated -->
        <div v-else-if="tab === 'skipped'">
          <p v-if="!result.skipped.length" class="rounded-xl bg-emerald-50 px-3 py-4 text-center text-sm text-emerald-800">{{ t('incentive.noSkipped') }}</p>
          <div v-else class="overflow-auto rounded-xl border border-slate-200">
            <table class="w-full text-left text-sm" data-testid="incentive-skipped">
              <thead class="bg-slate-50 text-xs uppercase text-slate-500">
                <tr><th class="px-3 py-2">{{ t('incentive.col.granular') }}</th><th class="px-3 py-2">{{ t('incentive.col.reason') }}</th></tr>
              </thead>
              <tbody class="divide-y divide-slate-100">
                <tr v-for="s in result.skipped" :key="s.granular" :data-reason="s.reason">
                  <td class="px-3 py-1.5 font-mono text-xs text-slate-700">{{ s.granular }}</td>
                  <td class="px-3 py-1.5 text-slate-600">{{ reasonText(s) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <!-- Notes -->
        <ul v-else-if="tab === 'warnings'" class="space-y-1 text-sm text-amber-800" data-testid="incentive-warnings">
          <li v-for="(w, i) in result.warnings" :key="i" class="rounded-lg bg-amber-50 px-3 py-1.5">{{ warningText(w) }}</li>
        </ul>
      </section>
    </template>

    <IncentiveSettingsDialog v-if="settingsOpen && settings" :settings="settings" @close="settingsOpen = false" @saved="onSettingsSaved" />
  </div>
</template>
