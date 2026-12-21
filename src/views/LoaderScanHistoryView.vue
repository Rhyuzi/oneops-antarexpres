<script setup lang="ts">
/**
 * 3PL Loader → Scan resi → History (scan_resi.history). Every scanned resi of
 * a date range — past days too — for the operational team: filters date
 * range, wilayah, cabang, status and resi search; a summary for the filter;
 * export in the TEMPLATE 3PL format (scan_resi.export). A leader hub given
 * this key only sees the wilayah of the account (the server narrows it too).
 * The list refreshes every 30 s while today is in the range, and right away
 * when the scan page (another tab) saves a scan (lib/scanSync.ts).
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { CalendarDays, Download, History, Lock, ScanLine, Search, ShieldAlert, Trash2 } from 'lucide-vue-next'
import LoadingButton from '../components/LoadingButton.vue'
import { useAsyncAction } from '../composables/useAsyncAction'
import { authStore } from '../stores/auth'
import { formatDate, formatDateTime, formatNumber, t } from '../i18n'
import { apiErrorMessage } from '../i18n/systemMessages'
import {
  activePreset,
  cabangOptions,
  HISTORY_MAX_DAYS,
  historyPresetRange,
  historyRangeProblem,
  jakartaToday,
  wilayahLocked,
  type HistoryPreset,
  type ScanScope,
  type WilayahScanOption,
} from '../lib/loaderScan'
import { isScanEvent } from '../lib/scanSync'
import {
  deleteHistoryItems,
  deleteScanHistory,
  exportScanHistory,
  getScanHistory,
  getScanOptions,
  type ScanHistoryItem,
  type ScanHistoryQuery,
  type ScanHistoryStatus,
  type ScanHistorySummary,
} from '../lib/loaderScanApi'

const canExport = computed(() => authStore.can('scan_resi.export'))
// Delete: processed rows need scan_resi.delete, not processed rows
// scan_resi.delete_unprocessed — the same rules as the scan page (server checks again).
const canDelete = computed(() => authStore.can('scan_resi.delete'))
const canDeleteUnprocessed = computed(() => authStore.can('scan_resi.delete_unprocessed'))
const showDeleteCol = computed(() => canDelete.value || canDeleteUnprocessed.value)
const canDeleteItem = (state: string): boolean => (state === 'processed' ? canDelete.value : canDeleteUnprocessed.value)
const canScan = computed(() => authStore.can('scan_resi.view'))

const today = ref(jakartaToday())
const options = ref<WilayahScanOption[]>([])
const scope = ref<ScanScope>({ mode: 'all' })
const locked = computed(() => wilayahLocked(scope.value))
const optionsError = ref('')

const dateFrom = ref(today.value)
const dateTo = ref(today.value)
const wilayahId = ref<number | null>(null)
const kotaId = ref<number | null>(null)
const status = ref<ScanHistoryStatus>('all')
const search = ref('')
const page = ref(1)
const PAGE_SIZE = 50

const cabangList = computed(() => cabangOptions(options.value, wilayahId.value))
const rangeProblem = computed(() => historyRangeProblem(dateFrom.value, dateTo.value))
const preset = computed(() => activePreset(dateFrom.value, dateTo.value, today.value))
const PRESETS: Array<{ value: HistoryPreset; label: 'loaderScanHistory.today' | 'loaderScanHistory.yesterday' | 'loaderScanHistory.last7' | 'loaderScanHistory.last30' }> = [
  { value: 'today', label: 'loaderScanHistory.today' },
  { value: 'yesterday', label: 'loaderScanHistory.yesterday' },
  { value: 'last7', label: 'loaderScanHistory.last7' },
  { value: 'last30', label: 'loaderScanHistory.last30' },
]
function choosePreset(p: HistoryPreset): void {
  const r = historyPresetRange(p, today.value)
  dateFrom.value = r.dateFrom
  dateTo.value = r.dateTo
}

const STATUSES: Array<{ value: ScanHistoryStatus; label: 'loaderScan.filterAll' | 'loaderScan.filterProcessed' | 'loaderScan.filterUnprocessed' | 'loaderScanHistory.filterRescanned' }> = [
  { value: 'all', label: 'loaderScan.filterAll' },
  { value: 'processed', label: 'loaderScan.filterProcessed' },
  { value: 'unprocessed', label: 'loaderScan.filterUnprocessed' },
  { value: 'rescanned', label: 'loaderScanHistory.filterRescanned' },
]

const query = computed<ScanHistoryQuery>(() => ({
  dateFrom: dateFrom.value,
  dateTo: dateTo.value,
  wilayahId: wilayahId.value,
  kotaId: kotaId.value,
  status: status.value,
  q: search.value,
}))

const items = ref<ScanHistoryItem[]>([])
const summary = ref<ScanHistorySummary | null>(null)
const total = ref(0)
const loading = ref(false)
const error = ref('')
const pages = computed(() => Math.max(1, Math.ceil(total.value / PAGE_SIZE)))
const statusCount = (s: ScanHistoryStatus): number => {
  const c = summary.value
  if (!c) return 0
  return s === 'all' ? c.total : c[s]
}
let seq = 0

async function load(): Promise<void> {
  if (rangeProblem.value) {
    items.value = []
    summary.value = null
    total.value = 0
    return
  }
  const mine = ++seq
  loading.value = true
  try {
    const r = await getScanHistory(query.value, page.value, PAGE_SIZE)
    if (mine !== seq) return
    error.value = ''
    items.value = r.items
    summary.value = r.summary
    total.value = r.total
    if (r.today) today.value = r.today
  } catch (err) {
    if (mine !== seq) return
    error.value = apiErrorMessage(err, 'loaderScanHistory.loadFailed')
  } finally {
    if (mine === seq) loading.value = false
  }
}

// Any filter change → back to page 1 (search debounced while typing).
let searchTimer = 0
watch([dateFrom, dateTo, wilayahId, kotaId, status], () => {
  if (page.value !== 1) page.value = 1
  else void load()
})
watch(search, () => {
  window.clearTimeout(searchTimer)
  searchTimer = window.setTimeout(() => {
    if (page.value !== 1) page.value = 1
    else void load()
  }, 300)
})
watch(page, () => void load())

function onWilayah(e: Event): void {
  if (locked.value) return
  const v = (e.target as HTMLSelectElement).value
  wilayahId.value = v ? Number(v) : null
  if (kotaId.value !== null && !cabangList.value.some((c) => c.id === kotaId.value)) kotaId.value = null
}
function onCabang(e: Event): void {
  const v = (e.target as HTMLSelectElement).value
  kotaId.value = v ? Number(v) : null
}

const notice = ref<{ kind: 'error' | 'success'; text: string } | null>(null)
const exportAction = useAsyncAction(async (): Promise<void> => {
  notice.value = null
  try {
    await exportScanHistory(query.value)
  } catch (err) {
    notice.value = { kind: 'error', text: apiErrorMessage(err, 'loaderScan.exportFailed') }
  }
})

// -- delete (one row, or the ticked rows of this page; any date / cabang) --------------
const selected = ref<number[]>([])
const deletable = computed(() => items.value.filter((it) => canDeleteItem(it.state)))
const allSelected = computed(() => deletable.value.length > 0 && deletable.value.every((it) => selected.value.includes(it.id)))
function toggleAll(): void {
  selected.value = allSelected.value ? [] : deletable.value.map((it) => it.id)
}
function toggleOne(id: number): void {
  selected.value = selected.value.includes(id) ? selected.value.filter((x) => x !== id) : [...selected.value, id]
}
const confirmDeleteId = ref<number | null>(null)
const confirmBulk = ref(false)
const deleteAction = useAsyncAction(async (ids: number[]): Promise<void> => {
  const rows = items.value.filter((it) => ids.includes(it.id))
  notice.value = null
  try {
    const r = await deleteHistoryItems(rows, { processed: canDelete.value, unprocessed: canDeleteUnprocessed.value })
    notice.value = {
      kind: 'success',
      text: r.skipped
        ? t('loaderScanHistory.deleteDoneSkipped', { count: formatNumber(r.deleted), skipped: formatNumber(r.skipped) })
        : t('loaderScanHistory.deleteDone', { count: formatNumber(r.deleted) }),
    }
  } catch (err) {
    notice.value = { kind: 'error', text: apiErrorMessage(err, 'loaderScan.deleteFailed') }
  }
  confirmDeleteId.value = null
  confirmBulk.value = false
  selected.value = []
  await load()
})
// "Hapus semua": every resi of the current filter (all pages, not just the ticked rows).
const confirmAll = ref(false)
// Its own key (scan_resi.history_delete_all): both kinds of the filter go, so the count is the list total.
const canDeleteAll = computed(() => authStore.can('scan_resi.history_delete_all'))
const deleteAllCount = computed(() => (canDeleteAll.value ? total.value : 0))
const deleteAllAction = useAsyncAction(async (): Promise<void> => {
  notice.value = null
  try {
    const r = await deleteScanHistory(query.value)
    notice.value = {
      kind: 'success',
      text: r.skipped
        ? t('loaderScanHistory.deleteDoneSkipped', { count: formatNumber(r.deleted), skipped: formatNumber(r.skipped) })
        : t('loaderScanHistory.deleteDone', { count: formatNumber(r.deleted) }),
    }
  } catch (err) {
    notice.value = { kind: 'error', text: apiErrorMessage(err, 'loaderScan.deleteFailed') }
  }
  confirmAll.value = false
  selected.value = []
  await load()
})
watch(query, () => {
  confirmAll.value = false
})
// Another page / filter → nothing ticked, no open confirmation.
watch(items, () => {
  const ids = new Set(items.value.map((it) => it.id))
  selected.value = selected.value.filter((id) => ids.has(id))
  if (confirmDeleteId.value !== null && !ids.has(confirmDeleteId.value)) confirmDeleteId.value = null
  if (!selected.value.length) confirmBulk.value = false
})

// Today in the range: keep the list live (new scans, Loader Kodepos processing).
const includesToday = computed(() => dateFrom.value <= today.value && today.value <= dateTo.value)
function refreshIfVisible(): void {
  if (document.visibilityState !== 'visible' || !includesToday.value || loading.value) return
  void load()
}
function onStorage(e: StorageEvent): void {
  if (isScanEvent(e) && includesToday.value) void load()
}
let pollTimer = 0
onMounted(async () => {
  document.addEventListener('visibilitychange', refreshIfVisible)
  window.addEventListener('storage', onStorage)
  pollTimer = window.setInterval(refreshIfVisible, 30000)
  try {
    const o = await getScanOptions()
    options.value = o.wilayah
    scope.value = o.scope
    if (o.today) {
      today.value = o.today
      dateFrom.value = o.today
      dateTo.value = o.today
    }
    if (o.scope.mode === 'scoped') wilayahId.value = o.scope.wilayahId
  } catch (err) {
    optionsError.value = apiErrorMessage(err, 'loaderScan.loadFailed')
  }
  await load()
})
onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', refreshIfVisible)
  window.removeEventListener('storage', onStorage)
  window.clearInterval(pollTimer)
  window.clearTimeout(searchTimer)
})

const dayLabel = (d: string): string => formatDate(`${d}T12:00:00`)
</script>

<template>
  <div class="space-y-6">
    <div class="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h1 class="flex items-center gap-2 text-xl font-bold text-slate-900">
          <History :size="22" class="text-indigo-600" /> {{ t('loaderScanHistory.title') }}
        </h1>
        <p class="mt-1 text-sm text-slate-500">{{ t('loaderScanHistory.subtitle') }}</p>
      </div>
      <router-link v-if="canScan" :to="{ name: 'loader-scan' }" class="btn btn-secondary" data-testid="history-to-scan">
        <ScanLine :size="16" /> {{ t('loaderScanHistory.toScan') }}
      </router-link>
    </div>

    <p v-if="optionsError" class="rounded-xl bg-rose-50 p-4 text-sm text-rose-700">{{ optionsError }}</p>

    <section v-if="scope.mode === 'missing'" class="card flex items-start gap-3 border-2 border-rose-200 bg-rose-50 p-5 text-rose-800" data-testid="history-scope-missing">
      <ShieldAlert :size="22" class="mt-0.5 shrink-0" />
      <div>
        <p class="text-base font-bold">{{ t('loaderScan.scopeMissingTitle') }}</p>
        <p class="mt-1 text-sm">{{ t('loaderScan.scopeMissing') }}</p>
      </div>
    </section>

    <template v-else>
      <!-- Filters -->
      <section class="card space-y-4 p-5" data-testid="history-filters">
        <div class="flex flex-wrap items-center gap-2" data-testid="history-presets">
          <CalendarDays :size="18" class="text-slate-400" />
          <button
            v-for="p in PRESETS"
            :key="p.value"
            type="button"
            class="rounded-full border px-3 py-1 text-xs font-semibold transition"
            :class="preset === p.value ? 'border-indigo-500 bg-indigo-600 text-white' : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'"
            :data-preset="p.value"
            :aria-pressed="preset === p.value"
            @click="choosePreset(p.value)"
          >
            {{ t(p.label) }}
          </button>
        </div>
        <div class="grid gap-4 md:grid-cols-2 xl:grid-cols-5">
          <div>
            <label class="label" for="history-from">{{ t('loaderScanHistory.dateFrom') }}</label>
            <input id="history-from" v-model="dateFrom" type="date" class="input" :max="today" data-testid="history-from" />
          </div>
          <div>
            <label class="label" for="history-to">{{ t('loaderScanHistory.dateTo') }}</label>
            <input id="history-to" v-model="dateTo" type="date" class="input" :max="today" data-testid="history-to" />
          </div>
          <div>
            <label class="label" for="history-wilayah">{{ t('loaderScan.wilayah') }}</label>
            <div v-if="locked" class="input flex items-center gap-2 bg-indigo-50 font-semibold text-indigo-900" data-testid="history-wilayah-locked">
              <Lock :size="14" class="shrink-0 text-indigo-500" />
              <span class="truncate">{{ scope.mode === 'scoped' ? scope.wilayahName : '' }}</span>
            </div>
            <select v-else id="history-wilayah" class="input" data-testid="history-wilayah" :value="wilayahId ?? ''" @change="onWilayah">
              <option value="">{{ t('loaderScanHistory.allWilayah') }}</option>
              <option v-for="w in options" :key="w.id" :value="w.id">{{ w.name }}</option>
            </select>
          </div>
          <div>
            <label class="label" for="history-cabang">{{ t('loaderScan.cabang') }}</label>
            <select id="history-cabang" class="input" data-testid="history-cabang" :value="kotaId ?? ''" :disabled="wilayahId === null" @change="onCabang">
              <option value="">{{ wilayahId === null ? t('loaderScanHistory.chooseWilayahFirst') : t('loaderScanHistory.allCabang') }}</option>
              <option v-for="c in cabangList" :key="c.id" :value="c.id">{{ c.name }}</option>
            </select>
          </div>
          <div>
            <label class="label" for="history-search">{{ t('loaderScanHistory.searchLabel') }}</label>
            <div class="relative">
              <Search :size="16" class="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
              <input id="history-search" v-model="search" type="search" inputmode="numeric" class="input pl-9" :placeholder="t('loaderScan.searchResi')" data-testid="history-search" />
            </div>
          </div>
        </div>
        <p v-if="rangeProblem" class="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800" data-testid="history-range-problem">
          {{ rangeProblem === 'order' ? t('errors.server.scanDateRange') : rangeProblem === 'too_long' ? t('errors.server.scanDateRangeTooLong', { max: String(HISTORY_MAX_DAYS) }) : t('errors.server.scanDateInvalid') }}
        </p>
      </section>

      <!-- Summary + list -->
      <section class="card space-y-4 p-5" data-testid="history-list">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <h2 class="section-title">
            {{ dateFrom === dateTo ? t('loaderScanHistory.listDay', { date: dayLabel(dateFrom) }) : t('loaderScanHistory.listRange', { from: dayLabel(dateFrom), to: dayLabel(dateTo) }) }}
          </h2>
          <div class="flex flex-wrap gap-2">
            <button
              v-if="showDeleteCol && selected.length && !confirmBulk && !confirmAll"
              type="button"
              class="btn btn-secondary text-rose-600"
              data-testid="history-delete-selected"
              @click="confirmBulk = true; confirmAll = false"
            >
              <Trash2 :size="16" /> {{ t('loaderScanHistory.deleteSelected', { count: formatNumber(selected.length) }) }}
            </button>
            <button
              v-if="deleteAllCount > 0 && !rangeProblem && !confirmAll && !confirmBulk"
              type="button"
              class="btn btn-secondary text-rose-600"
              data-testid="history-delete-all"
              @click="confirmAll = true; confirmBulk = false"
            >
              <Trash2 :size="16" /> {{ t('loaderScanHistory.deleteAll', { count: formatNumber(deleteAllCount) }) }}
            </button>
            <LoadingButton v-if="canExport" class="btn btn-secondary" :loading="exportAction.pending" :disabled="!total || !!rangeProblem" data-testid="history-export" @click="exportAction.run()">
              <Download :size="16" /> {{ t('loaderScanHistory.export', { count: formatNumber(total) }) }}
            </LoadingButton>
          </div>
        </div>

        <div v-if="confirmAll && deleteAllCount > 0" class="flex flex-wrap items-center gap-3 rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-900" data-testid="history-delete-all-confirm">
          <span class="flex-1">{{
            dateFrom === dateTo
              ? t('loaderScanHistory.deleteAllConfirmDay', { count: formatNumber(deleteAllCount), date: dayLabel(dateFrom) })
              : t('loaderScanHistory.deleteAllConfirmRange', { count: formatNumber(deleteAllCount), from: dayLabel(dateFrom), to: dayLabel(dateTo) })
          }}</span>
          <button type="button" class="btn btn-secondary" @click="confirmAll = false">{{ t('common.cancel') }}</button>
          <LoadingButton class="btn btn-danger" :loading="deleteAllAction.pending" data-testid="history-delete-all-yes" @click="deleteAllAction.run()">
            <Trash2 :size="16" /> {{ t('loaderScanHistory.deleteAllYes') }}
          </LoadingButton>
        </div>

        <div v-if="confirmBulk && selected.length" class="flex flex-wrap items-center gap-3 rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-900" data-testid="history-delete-confirm">
          <span class="flex-1">{{ t('loaderScanHistory.deleteConfirm', { count: formatNumber(selected.length) }) }}</span>
          <button type="button" class="btn btn-secondary" @click="confirmBulk = false">{{ t('common.cancel') }}</button>
          <LoadingButton class="btn btn-danger" :loading="deleteAction.pending" data-testid="history-delete-yes" @click="deleteAction.run(selected.slice())">
            <Trash2 :size="16" /> {{ t('loaderScan.deleteYes') }}
          </LoadingButton>
        </div>

        <div class="grid grid-cols-2 gap-3 md:grid-cols-4" data-testid="history-summary">
          <div class="rounded-xl border border-slate-200 p-3">
            <p class="text-xs text-slate-500">{{ t('loaderScan.countScanned') }}</p>
            <p class="text-xl font-bold text-slate-900" data-testid="history-count-total">{{ formatNumber(summary?.total ?? 0) }}</p>
            <p class="text-xs text-slate-400">{{ t('loaderScanHistory.batches', { count: formatNumber(summary?.batches ?? 0) }) }}</p>
          </div>
          <div class="rounded-xl border border-emerald-200 bg-emerald-50 p-3">
            <p class="text-xs text-emerald-700">{{ t('loaderScan.countProcessed') }}</p>
            <p class="text-xl font-bold text-emerald-800" data-testid="history-count-processed">{{ formatNumber(summary?.processed ?? 0) }}</p>
          </div>
          <div class="rounded-xl border border-rose-200 bg-rose-50 p-3">
            <p class="text-xs text-rose-700">{{ t('loaderScan.countUnprocessed') }}</p>
            <p class="text-xl font-bold text-rose-800" data-testid="history-count-unprocessed">{{ formatNumber(summary?.unprocessed ?? 0) }}</p>
          </div>
          <div class="rounded-xl border border-amber-200 bg-amber-50 p-3">
            <p class="text-xs text-amber-700">{{ t('loaderScanHistory.countRescanned') }}</p>
            <p class="text-xl font-bold text-amber-800" data-testid="history-count-rescanned">{{ formatNumber(summary?.rescanned ?? 0) }}</p>
          </div>
        </div>

        <div class="inline-flex flex-wrap overflow-hidden rounded-lg border border-slate-200 bg-slate-50 p-0.5" role="group" data-testid="history-status">
          <button
            v-for="s in STATUSES"
            :key="s.value"
            type="button"
            class="rounded-md px-3 py-1.5 text-xs font-semibold transition"
            :class="status === s.value ? 'bg-white text-indigo-700 shadow-sm' : 'text-slate-500 hover:text-slate-700'"
            :data-status="s.value"
            :aria-pressed="status === s.value"
            @click="status = s.value"
          >
            {{ t(s.label) }} ({{ formatNumber(statusCount(s.value)) }})
          </button>
        </div>

        <p v-if="notice" class="rounded-lg px-3 py-2 text-sm" :class="notice.kind === 'error' ? 'bg-rose-50 text-rose-700' : 'bg-emerald-50 text-emerald-800'" data-testid="history-notice">{{ notice.text }}</p>
        <p v-if="error" class="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700" data-testid="history-error">{{ error }}</p>

        <div class="overflow-x-auto rounded-xl border border-slate-200">
          <table class="w-full text-left text-sm" data-testid="history-table">
            <thead class="bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
              <tr>
                <th v-if="showDeleteCol" class="w-px px-3 py-2">
                  <input
                    type="checkbox"
                    class="h-4 w-4"
                    data-testid="history-select-all"
                    :checked="allSelected"
                    :disabled="!deletable.length"
                    :aria-label="t('loaderScanHistory.selectAll')"
                    @change="toggleAll"
                  />
                </th>
                <th class="px-3 py-2">{{ t('loaderScan.colResi') }}</th>
                <th class="px-3 py-2">{{ t('loaderScanHistory.colDate') }}</th>
                <th class="px-3 py-2">{{ t('loaderScan.colScannedAt') }}</th>
                <th class="px-3 py-2">{{ t('loaderScan.wilayah') }} / {{ t('loaderScan.cabang') }}</th>
                <th class="px-3 py-2">{{ t('loaderScan.colState') }}</th>
                <th class="px-3 py-2">{{ t('loaderScan.colScannedBy') }}</th>
                <th class="px-3 py-2">{{ t('loaderScan.colProcessed') }}</th>
                <th v-if="showDeleteCol" class="w-px px-3 py-2"><span class="sr-only">{{ t('loaderScanHistory.deleteRow') }}</span></th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="!items.length">
                <td :colspan="showDeleteCol ? 9 : 7" class="px-3 py-8 text-center text-slate-400" data-testid="history-empty">{{ loading ? t('common.loading') : t('loaderScanHistory.empty') }}</td>
              </tr>
              <tr v-for="it in items" :key="it.id" class="border-t border-slate-100" :data-resi="it.resi" :data-state="it.state" :data-date="it.date" data-testid="history-row">
                <td v-if="showDeleteCol" class="px-3 py-2">
                  <input
                    v-if="canDeleteItem(it.state)"
                    type="checkbox"
                    class="h-4 w-4"
                    data-testid="history-select"
                    :checked="selected.includes(it.id)"
                    :aria-label="t('loaderScanHistory.selectRow', { resi: it.resi })"
                    @change="toggleOne(it.id)"
                  />
                </td>
                <td class="px-3 py-2 font-mono">{{ it.resi }}</td>
                <td class="whitespace-nowrap px-3 py-2 text-slate-600">{{ dayLabel(it.date) }}</td>
                <td class="whitespace-nowrap px-3 py-2 text-slate-600">{{ it.scannedAt ? formatDateTime(it.scannedAt, { seconds: true }) : '—' }}</td>
                <td class="px-3 py-2 text-slate-700">
                  {{ it.wilayah }} <span class="text-slate-400">›</span> <span class="font-semibold">{{ it.cabang }}</span>
                  <span v-if="it.batchStatus === 'closed'" class="ml-1 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-slate-500">{{ t('loaderScanHistory.closed') }}</span>
                </td>
                <td class="px-3 py-2">
                  <span class="rounded-full px-2 py-0.5 text-xs font-semibold" :class="it.state === 'processed' ? 'bg-emerald-100 text-emerald-800' : 'bg-rose-100 text-rose-700'">
                    {{ it.state === 'processed' ? t('loaderScan.stateProcessed') : t('loaderScan.stateUnprocessed') }}
                  </span>
                  <span v-if="it.scanCount > 1" class="ml-1 text-xs text-amber-700">{{ t('loaderScan.scannedTimes', { count: formatNumber(it.scanCount) }) }}</span>
                </td>
                <td class="px-3 py-2 text-slate-600">{{ it.scannedBy || '—' }}</td>
                <td class="px-3 py-2 text-slate-600">
                  <template v-if="it.processedAt">
                    {{ formatDateTime(it.processedAt) }}
                    <span class="block max-w-[16rem] truncate text-xs text-slate-400" :title="it.processedTemplate || ''">{{ [it.processedBy, it.processedTemplate].filter(Boolean).join(' · ') }}</span>
                  </template>
                  <template v-else>—</template>
                </td>
                <td v-if="showDeleteCol" class="whitespace-nowrap px-3 py-2 text-right">
                  <template v-if="canDeleteItem(it.state)">
                    <span v-if="confirmDeleteId === it.id" class="inline-flex items-center gap-1" data-testid="history-row-delete-confirm">
                      <button type="button" class="btn btn-ghost px-2 py-1 text-xs" @click="confirmDeleteId = null">{{ t('common.cancel') }}</button>
                      <LoadingButton class="btn btn-danger px-2 py-1 text-xs" :loading="deleteAction.pending" data-testid="history-row-delete-yes" @click="deleteAction.run([it.id])">
                        {{ t('loaderScan.deleteRowYes') }}
                      </LoadingButton>
                    </span>
                    <button
                      v-else
                      type="button"
                      class="btn btn-ghost px-2 py-1 text-rose-600"
                      :title="t(it.state === 'processed' ? 'loaderScan.deleteRow' : 'loaderScan.deleteRowUnprocessed')"
                      :aria-label="t(it.state === 'processed' ? 'loaderScan.deleteRow' : 'loaderScan.deleteRowUnprocessed')"
                      data-testid="history-row-delete"
                      @click="confirmDeleteId = it.id"
                    >
                      <Trash2 :size="14" />
                    </button>
                  </template>
                  <span v-else class="text-xs text-slate-300" :title="t(canDelete ? 'loaderScan.deleteOnlyProcessed' : 'loaderScan.deleteOnlyUnprocessed')">—</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-if="pages > 1" class="flex items-center justify-end gap-2 text-sm" data-testid="history-pager">
          <button type="button" class="btn btn-secondary px-3 py-1" :disabled="page <= 1" @click="page--">‹</button>
          <span class="text-slate-500">{{ t('loaderScan.pageOf', { page: formatNumber(page), pages: formatNumber(pages) }) }}</span>
          <button type="button" class="btn btn-secondary px-3 py-1" :disabled="page >= pages" @click="page++">›</button>
        </div>
      </section>
    </template>
  </div>
</template>
