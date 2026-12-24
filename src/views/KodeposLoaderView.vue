<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import {
  AlertTriangle,
  CheckCircle2,
  Database,
  Download,
  FileSpreadsheet,
  Info,
  KeyRound,
  Loader2,
  PauseCircle,
  Play,
  Square,
  Lock,
  Settings2,
  Wand2,
  ScanLine,
} from 'lucide-vue-next'
import axios from 'axios'
import LoadingButton from '../components/LoadingButton.vue'
import FileSourceButton from '../components/upload/FileSourceButton.vue'
import FileSourceSummary from '../components/upload/FileSourceSummary.vue'
import { toUploadPayload, type PickedFile } from '../lib/dataWarriorSource'
import LoaderJobHistory from '../components/loader/LoaderJobHistory.vue'
import KotaWilayahSettings from '../components/loader/KotaWilayahSettings.vue'
import HubKotaSettings from '../components/loader/HubKotaSettings.vue'
import WilayahMasterCard from '../components/loader/WilayahMasterCard.vue'
import ResiIssuesPanel from '../components/loader/ResiIssuesPanel.vue'
import { useAsyncAction } from '../composables/useAsyncAction'
import { authStore } from '../stores/auth'
import { formatDateTime, formatNumber, locale, t, type MessageKey } from '../i18n'
import { apiErrorMessage, localizeMessage } from '../i18n/systemMessages'
import {
  cancelJob,
  downloadResult,
  getJob,
  getWilayahOptions,
  hasRecheckerToken,
  senderPreview,
  resumeJob,
  startApiJob,
  type DownloadInfo,
  duplicatesAsIssueRows,
  type ResiIssuesReport,
  type EmptyReport,
  type KotaFallbackReason,
  type KotaPenerimaReport,
  type LoaderJob,
  type LoaderReport,
  type Precheck,
  type WilayahOption,
} from '../lib/loaderApi'

interface WilayahSummary { wilayah: string | null; count: number }

const MAX_BYTES = 10 * 1024 * 1024
const POLL_MS = 1500

const canRun = computed(() => authStore.can('loader.run'))
const canRecheck = computed(() => authStore.can('loader.recheck'))
// Reference data is READ-ONLY here; it is edited in Master Data.
const canManageMasterData = computed(() => authStore.can('master_data.manage'))
const canEditRechecker = computed(() => authStore.can('number_rechecking.run'))

// --- form ----------------------------------------------------------------------
type Mode = 'file' | 'api'
const mode = ref<Mode>('file')
const templateFile = ref<PickedFile | null>(null)
const recheckedFile = ref<PickedFile | null>(null)

// Wilayah + kota from Master Data (migration 014). Cust IDs are filled from the
// selected wilayah and read-only; the server resolves them again from the DB.
const wilayahOptions = ref<WilayahOption[]>([])
const wilayahLoadError = ref('')
const wilayahId = ref('')
const kotaId = ref('')
const selectedWilayah = computed(() => wilayahOptions.value.find((w) => String(w.id) === wilayahId.value) ?? null)
/** Kota of the selected wilayah only. */
const kotaOptions = computed(() => selectedWilayah.value?.kota ?? [])
const selectedKota = computed(() => kotaOptions.value.find((k) => String(k.id) === kotaId.value) ?? null)
const custIdNonCod = computed(() => selectedWilayah.value?.custIdNonCod ?? '')
const custIdCod = computed(() => selectedWilayah.value?.custIdCod ?? '')
const sender = computed(() => (selectedWilayah.value ? senderPreview(selectedWilayah.value, selectedKota.value) : null))
watch(wilayahId, () => {
  // A kota of another wilayah is never kept; a single kota is picked automatically.
  if (!kotaOptions.value.some((k) => String(k.id) === kotaId.value)) kotaId.value = ''
  if (kotaOptions.value.length === 1) kotaId.value = String(kotaOptions.value[0].id)
  formError.value = ''
})

async function loadWilayahOptions(): Promise<void> {
  wilayahLoadError.value = ''
  try {
    wilayahOptions.value = await getWilayahOptions()
  } catch (err) {
    wilayahLoadError.value = apiErrorMessage(err, 'loader.wilayahLoadFailed')
  }
}

// Rule 4 switch: convert Berat from Berat Asli (default ON). Remembered per
// browser only as a convenience — the server default is ON as well.
const WEIGHT_PREF_KEY = 'oneops.loader.convertWeight'
function readWeightPref(): boolean {
  try {
    return localStorage.getItem(WEIGHT_PREF_KEY) !== 'off'
  } catch {
    return true
  }
}
const convertWeight = ref(readWeightPref())
watch(convertWeight, (on) => {
  try {
    localStorage.setItem(WEIGHT_PREF_KEY, on ? 'on' : 'off')
  } catch {
    /* storage unavailable: keep the in-memory value */
  }
})
const formError = ref<MessageKey | ''>('')
const serverError = ref('')
const tokenReady = ref(hasRecheckerToken())

// Upload buttons (Komputer Lokal / Data Warrior) per slot, for the "switch source" shortcuts.
const templateButton = ref<InstanceType<typeof FileSourceButton> | null>(null)
const recheckedButton = ref<InstanceType<typeof FileSourceButton> | null>(null)
const buttonOf = (slot: 'template' | 'rechecked') => (slot === 'template' ? templateButton.value : recheckedButton.value)

function setMode(next: Mode): void {
  if (busy.value) return
  mode.value = next
  formError.value = ''
  serverError.value = ''
  precheckResult.value = null
  tokenReady.value = hasRecheckerToken()
}

/** A file from the computer or from Data Warrior (format + size checked by the button / the server). */
function pickFile(target: 'template' | 'rechecked', file: PickedFile): void {
  formError.value = ''
  serverError.value = ''
  precheckResult.value = null
  if (file.source === 'local' && file.size > MAX_BYTES) return void (formError.value = 'loader.fileTooLarge')
  if (target === 'template') templateFile.value = file
  else recheckedFile.value = file
}
function filePickProblem(message: string): void {
  formError.value = ''
  serverError.value = message
}

function validate(): MessageKey | '' {
  if (!templateFile.value || (mode.value === 'file' && !recheckedFile.value)) {
    return mode.value === 'file' ? 'loader.filesRequired' : 'loader.templateRequired'
  }
  if (!selectedWilayah.value) return 'loader.wilayahRequired'
  if (!selectedKota.value) return 'loader.kotaRequired'
  if (!custIdCod.value || !custIdNonCod.value) return 'loader.custIdMissing'
  if (mode.value === 'api' && !hasRecheckerToken()) return 'loader.tokenMissing'
  return ''
}

// --- results (both modes) ----------------------------------------------------------
const report = ref<LoaderReport | null>(null)
const download = ref<DownloadInfo | null>(null)
const downloadError = ref('')

const downloadAction = useAsyncAction(async (info?: DownloadInfo): Promise<void> => {
  const target = info || download.value
  if (!target) return
  downloadError.value = ''
  try {
    await downloadResult(target)
  } catch (err) {
    downloadError.value = apiErrorMessage(err, 'loader.downloadFailed')
  }
})

// --- file mode ---------------------------------------------------------------------
// File mode pre-check: resi issues (double / invalid characters) in the
// template → confirmation (red panel with the reason per row).
const duplicateCheck = ref<ResiIssuesReport | null>(null)

const processAction = useAsyncAction(async (acknowledge = false): Promise<void> => {
  serverError.value = ''
  formError.value = validate()
  if (formError.value) return
  try {
    const [template, rechecked] = await Promise.all([toUploadPayload(templateFile.value!), toUploadPayload(recheckedFile.value!)])
    const resp = await axios.post('/api/loader/process', {
      template,
      rechecked,
      wilayahId: Number(wilayahId.value),
      kotaId: Number(kotaId.value),
      convertWeightFromActual: convertWeight.value,
      acknowledgeWarnings: acknowledge,
      locale: locale.value, // language of the issue notes in the file
    })
    duplicateCheck.value = null
    report.value = resp.data.report
    download.value = resp.data.download
    historyKey.value++
    await downloadAction.run()
  } catch (err) {
    report.value = null
    download.value = null
    const e = err as { response?: { status?: number; data?: { code?: string; details?: { resiIssues?: ResiIssuesReport } } } }
    if (e.response?.status === 409 && e.response.data?.code === 'RESI_ISSUES' && e.response.data.details?.resiIssues) {
      duplicateCheck.value = e.response.data.details.resiIssues
      return
    }
    serverError.value = apiErrorMessage(err, 'loader.processFailed')
  }
})
// Another template / wilayah → the confirmation no longer applies.
watch([templateFile, recheckedFile, wilayahId, kotaId, mode], () => {
  duplicateCheck.value = null
})

/** The API pre-check's resi issues (rows with their reasons) for the red panel. */
const precheckDuplicates = computed<ResiIssuesReport | null>(() => {
  const r = precheckResult.value?.resiIssues
  return r && r.summary.withIssues ? r : null
})
/** Title of a resi issue panel: totals per kind. */
function issueTitle(r: ResiIssuesReport) {
  return {
    count: formatNumber(r.summary.withIssues),
    dup: formatNumber(r.summary.duplicateRows),
    invalid: formatNumber(r.summary.invalidRows),
  }
}

// --- API mode: pre-check → job → poll ---------------------------------------------------
const precheckResult = ref<Precheck | null>(null)
const job = ref<LoaderJob | null>(null)
let pollTimer = 0

const jobActive = computed(() => job.value && (job.value.status === 'running' || job.value.status === 'processing'))
const busy = computed(() => processAction.pending || startAction.pending || Boolean(jobActive.value))
const jobPercent = computed(() => {
  const p = job.value?.progress
  return p && p.total ? Math.round((p.processed / p.total) * 100) : 0
})

function stopPolling(): void {
  window.clearTimeout(pollTimer)
  pollTimer = 0
}

async function poll(): Promise<void> {
  if (!job.value) return
  try {
    const next = await getJob(job.value.id)
    const finishedNow = job.value.status !== 'done' && next.status === 'done'
    job.value = next
    if (next.status === 'done' && next.report) {
      report.value = next.report
      download.value = next.download
      if (finishedNow) await downloadAction.run()
    }
    if (next.status === 'running' || next.status === 'processing') {
      pollTimer = window.setTimeout(poll, POLL_MS)
    } else {
      historyKey.value++
    }
  } catch (err) {
    serverError.value = apiErrorMessage(err, 'loader.jobLoadFailed')
    pollTimer = window.setTimeout(poll, POLL_MS * 2)
  }
}

/**
 * `justStarted`: the job was started/resumed by this click. A fast run can
 * already be done in the server's reply — no poll follows, so download here.
 */
async function trackJob(next: LoaderJob, justStarted = false): Promise<void> {
  stopPolling()
  job.value = next
  report.value = next.report ?? null
  download.value = next.download
  if (next.status === 'running' || next.status === 'processing') pollTimer = window.setTimeout(poll, POLL_MS)
  else if (justStarted && next.status === 'done' && next.download) await downloadAction.run()
}

/** Step 1 (and step 2 with acknowledge): pre-check runs server-side before any API call. */
const startAction = useAsyncAction(async (acknowledge: boolean): Promise<void> => {
  serverError.value = ''
  formError.value = validate()
  tokenReady.value = hasRecheckerToken()
  if (formError.value) return
  report.value = null
  download.value = null
  try {
    const started = await startApiJob({
      template: await toUploadPayload(templateFile.value!),
      wilayahId: Number(wilayahId.value),
      kotaId: Number(kotaId.value),
      convertWeightFromActual: convertWeight.value,
      acknowledgeWarnings: acknowledge,
      locale: locale.value,
    })
    precheckResult.value = null
    historyKey.value++
    await trackJob(started, true)
  } catch (err) {
    const e = err as { response?: { status?: number; data?: { code?: string; precheck?: Precheck } } }
    const data = e.response?.data
    if (data?.precheck && (data.code === 'PRECHECK_WARNINGS' || data.code === 'PRECHECK_FAILED')) {
      precheckResult.value = data.precheck
      return
    }
    serverError.value = apiErrorMessage(err, 'loader.processFailed')
  }
})

const cancelAction = useAsyncAction(async (): Promise<void> => {
  if (!job.value) return
  try {
    await cancelJob(job.value.id)
    await poll()
  } catch (err) {
    serverError.value = apiErrorMessage(err, 'loader.processFailed')
  }
})

const resumeAction = useAsyncAction(async (): Promise<void> => {
  if (!job.value) return
  serverError.value = ''
  tokenReady.value = hasRecheckerToken()
  if (!tokenReady.value) return void (formError.value = 'loader.tokenMissing')
  try {
    await trackJob(await resumeJob(job.value.id), true)
  } catch (err) {
    serverError.value = apiErrorMessage(err, 'loader.processFailed')
  }
})

function precheckLabel(code: string): MessageKey {
  const map: Record<string, MessageKey> = {
    DUPLICATE_RESI: 'loader.pcDuplicateResi',
    INVALID_RESI: 'loader.pcInvalidResi',
    EMPTY_RESI: 'loader.pcEmptyResi',
    KECAMATAN_MISSING: 'loader.warnKodeposMissing',
    KECAMATAN_AMBIGUOUS: 'loader.warnKodeposAmbiguous',
    UNKNOWN_COD: 'loader.warnUnknownCod',
    MISSING_COLUMNS: 'loader.pcMissingColumns',
    NO_ROWS: 'loader.pcNoRows',
  }
  return map[code] || 'loader.pcOther'
}

function precheckItem(item: Record<string, unknown>): string {
  if (item.resi !== undefined) {
    const rows = Array.isArray(item.rows) ? ` — ${t('loader.dupRowsList', { rows: (item.rows as number[]).join(', ') })}` : ''
    return `${item.resi} ×${item.count}${rows}`
  }
  if (item.kecamatan !== undefined) {
    const opts = Array.isArray(item.options) ? `: ${(item.options as string[]).join(', ')}` : ''
    return `${item.kecamatan}${opts} — ${t('loader.rowsCount', { count: Number(item.count) })}`
  }
  if (item.value !== undefined) return `${item.value} — ${t('loader.rowsCount', { count: Number(item.count) })}`
  return JSON.stringify(item)
}

const KOTA_REASONS: Record<KotaFallbackReason, MessageKey> = {
  no_gerai: 'loader.kotaReasonNoGerai',
  unknown_hub: 'loader.kotaReasonUnknownHub',
  no_label: 'loader.kotaReasonNoLabel',
}

/** Shared by the result and the pre-check notices. */
function noticeWarnings(empty: EmptyReport | null | undefined, kota: KotaPenerimaReport | null | undefined) {
  const list: Array<{ key: MessageKey; count: number; items: string[] }> = []
  if (kota && kota.fallback) {
    list.push({
      key: 'loader.warnKotaFallback',
      count: kota.fallback,
      items: kota.fallbackGroups.map((g) =>
        `${g.hub || '—'} → ${g.label || '∅'} · ${t(KOTA_REASONS[g.reason])} — ${t('loader.rowsCount', { count: g.count })}`
      ),
    })
  }
  if (empty) {
    if (empty.rowsWithEmpty) {
      list.push({
        key: 'loader.warnEmptyCells',
        count: empty.rowsWithEmpty,
        items: [
          t('loader.emptyByColumn', { columns: empty.byColumn.map((c) => `${c.column} ${formatNumber(c.count)}`).join(' · ') }),
          ...empty.rows.map((r) => `${t('loader.rowNumber', { row: r.row })}${r.resi ? ` · ${r.resi}` : ''}: ${r.columns.join(', ')}`),
        ],
      })
    }
    if (empty.emptyColumns.length) list.push({ key: 'loader.warnEmptyColumns', count: empty.emptyColumns.length, items: empty.emptyColumns })
    if (empty.blankRows.length) {
      list.push({ key: 'loader.warnBlankRows', count: empty.blankRows.length, items: empty.blankRows.map((n) => t('loader.rowNumber', { row: n })) })
    }
  }
  return list
}

const precheckNotices = computed(() =>
  precheckResult.value?.notices ? noticeWarnings(precheckResult.value.notices.empty, precheckResult.value.notices.kotaPenerima) : []
)

const RECHECK_CODES: Record<string, MessageKey> = {
  not_found: 'loader.rcNotFound',
  invalid_phone: 'loader.rcInvalidPhone',
  upstream: 'loader.rcUpstream',
}

const warnings = computed(() => {
  const r = report.value
  if (!r) return []
  const list: Array<{ key: MessageKey; count: number; items: string[] }> = []
  const add = (key: MessageKey, items: string[]) => items.length && list.push({ key, count: items.length, items })
  if (r.recheck) add('loader.warnRecheckFailed', r.recheck.failures.map((f) => `${f.resi} — ${t(RECHECK_CODES[f.code] || 'loader.rcUpstream')}${f.message ? ` (${localizeMessage(f.message)})` : ''}`))
  add('loader.warnKodeposMissing', r.kodepos.missing.map((m) => `${m.kecamatan} — ${t('loader.rowsCount', { count: m.count })}`))
  add('loader.warnKodeposAmbiguous', r.kodepos.ambiguous.map((m) => `${m.kecamatan}: ${m.options.join(', ')}`))
  if (!r.recheck) add('loader.warnNotInRechecked', r.phone.notInRechecked)
  add('loader.warnPhoneInvalid', r.phone.invalid.map((p) => `${p.resi} — ${p.value || '∅'} (${p.issue === 'empty' ? t('loader.phoneEmpty') : t('loader.phoneInvalid')})`))
  add('loader.warnKodeposInvalid', (r.kodepos.invalid || []).map((p) => `${p.resi} — ${p.value || '∅'} (${p.issue === 'empty' ? t('loader.kodeposEmpty') : t('loader.kodeposInvalid')})`))
  add('loader.warnUnknownCod', r.unknownCod.map((u) => `${u.resi} — ${u.value || '∅'}`))
  add('loader.warnNegative', r.negativeNilaiBarang.map((u) => `${u.resi} — ${formatNumber(Number(u.value))}`))
  add('loader.warnInvalidNumbers', r.invalidNumbers.map((u) => `${u.resi} — ${u.field}`))
  add('loader.warnWeightInvalid', r.weight.invalid.map((u) => `${u.resi}`))
  list.push(...noticeWarnings(r.empty, r.kotaPenerima))
  return list
})

const statusChip: Record<string, string> = {
  running: 'bg-sky-100 text-sky-700',
  processing: 'bg-sky-100 text-sky-700',
  paused: 'bg-amber-100 text-amber-700',
  done: 'bg-emerald-100 text-emerald-700',
  failed: 'bg-rose-100 text-rose-700',
  cancelled: 'bg-slate-200 text-slate-600',
  interrupted: 'bg-slate-200 text-slate-600',
}

// --- reference -----------------------------------------------------------------------
const summary = ref<{ total: number; wilayah: WilayahSummary[] } | null>(null)
const summaryError = ref('')
const historyKey = ref(0)

async function loadSummary(): Promise<void> {
  summaryError.value = ''
  try {
    const resp = await axios.get('/api/loader/reference/summary')
    summary.value = { total: resp.data.total, wilayah: resp.data.wilayah }
  } catch (err) {
    summaryError.value = apiErrorMessage(err, 'loader.referenceLoadFailed')
  }
}

// Read-only kodepos lookup (GET /api/loader/reference) — no editing here.
interface RefRow { id: number; wilayah: string | null; kecamatan: string; kodepos: string }
const refSearch = ref('')
const refRows = ref<RefRow[]>([])
const refError = ref('')
let refTimer = 0
watch(refSearch, (v) => {
  window.clearTimeout(refTimer)
  const q = v.trim()
  if (q.length < 2) {
    refRows.value = []
    return
  }
  refTimer = window.setTimeout(async () => {
    refError.value = ''
    try {
      refRows.value = (await axios.get('/api/loader/reference', { params: { search: q } })).data.rows.slice(0, 20)
    } catch (err) {
      refError.value = apiErrorMessage(err, 'loader.referenceLoadFailed')
    }
  }, 250)
})

function refreshTokenState(): void {
  tokenReady.value = hasRecheckerToken()
}

onMounted(() => {
  void loadSummary()
  void loadWilayahOptions()
  window.addEventListener('focus', refreshTokenState)
})
onUnmounted(() => {
  stopPolling()
  window.removeEventListener('focus', refreshTokenState)
})
</script>

<template>
  <div class="space-y-6">
    <div class="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h1 class="flex items-center gap-2 text-xl font-bold text-slate-900">
          <Wand2 :size="22" class="text-brand-600" /> {{ t('loader.title') }}
        </h1>
        <p class="mt-1 text-sm text-slate-500">{{ t('loader.subtitle') }}</p>
      </div>
      <router-link v-if="authStore.can('scan_resi.view')" :to="{ name: 'loader-scan' }" class="btn btn-secondary" data-testid="to-loader-scan">
        <ScanLine :size="16" /> {{ t('nav.loaderScan') }}
      </router-link>
    </div>

    <div class="grid gap-6 xl:grid-cols-3">
      <!-- Process -->
      <section class="card space-y-5 p-5 xl:col-span-2">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <h2 class="section-title">{{ t('loader.processCard') }}</h2>
          <!-- Phone source mode -->
          <div class="inline-flex overflow-hidden rounded-lg border border-slate-200 bg-slate-50 p-0.5" role="group" :aria-label="t('loader.modeLabel')">
            <button
              v-for="m in (['file', 'api'] as const)"
              :key="m"
              type="button"
              class="rounded-md px-3 py-1.5 text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-40"
              :class="mode === m ? 'bg-white text-brand-700 shadow-sm' : 'text-slate-500 hover:text-slate-800'"
              :aria-pressed="mode === m"
              :disabled="busy || (m === 'api' && !canRecheck)"
              :title="m === 'api' && !canRecheck ? t('loader.noRecheckPermission') : undefined"
              @click="setMode(m)"
            >
              {{ m === 'file' ? t('loader.modeFile') : t('loader.modeApi') }}
            </button>
          </div>
        </div>
        <p class="-mt-2 text-xs text-slate-400">{{ mode === 'file' ? t('loader.modeFileHint') : t('loader.modeApiHint') }}</p>

        <div class="grid gap-4" :class="mode === 'file' ? 'md:grid-cols-2' : ''">
          <div v-for="slot in (mode === 'file' ? ['template', 'rechecked'] as const : ['template'] as const)" :key="slot">
            <p class="label">{{ slot === 'template' ? t('loader.templateFile') : t('loader.recheckedFile') }}</p>
            <div class="flex items-center gap-3 rounded-xl border border-dashed border-slate-300 bg-slate-50 p-3" :data-testid="`loader-slot-${slot}`">
              <FileSpreadsheet v-if="!(slot === 'template' ? templateFile : recheckedFile)" :size="22" class="shrink-0 text-emerald-600" />
              <div class="min-w-0 flex-1">
                <FileSourceSummary
                  v-if="(slot === 'template' ? templateFile : recheckedFile)"
                  :picked="(slot === 'template' ? templateFile : recheckedFile)!"
                  :busy="busy"
                  @switch-local="buttonOf(slot)?.openLocal()"
                  @switch-dw="buttonOf(slot)?.openDataWarrior()"
                />
                <p v-else class="text-sm text-slate-400">{{ t('loader.noFile') }}</p>
              </div>
              <FileSourceButton
                :ref="(el) => (slot === 'template' ? (templateButton = el as InstanceType<typeof FileSourceButton> | null) : (recheckedButton = el as InstanceType<typeof FileSourceButton> | null))"
                accept=".xlsx,.xls"
                :max-mb="10"
                button-class="btn btn-secondary shrink-0 px-3 py-1.5 text-xs"
                :disabled="busy"
                :input-testid="`loader-file-${slot}`"
                :testid="`loader-choose-${slot}`"
                @pick="(f) => pickFile(slot, f)"
                @problem="filePickProblem"
              >
                {{ (slot === 'template' ? templateFile : recheckedFile) ? t('loader.changeFile') : t('loader.chooseFile') }}
              </FileSourceButton>
            </div>
            <p class="mt-1 text-xs text-slate-400">{{ slot === 'template' ? t('loader.templateHint') : t('loader.recheckedHint') }}</p>
          </div>
        </div>

        <!-- API mode: rechecker token status (existing token system) -->
        <div
          v-if="mode === 'api'"
          class="flex flex-wrap items-center gap-3 rounded-xl border px-3 py-2.5 text-sm"
          :class="tokenReady ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-amber-200 bg-amber-50 text-amber-800'"
        >
          <KeyRound :size="16" class="shrink-0" />
          <span class="flex-1">{{ tokenReady ? t('loader.tokenReady') : t('loader.tokenMissing') }}</span>
          <router-link v-if="canEditRechecker" class="btn btn-secondary px-3 py-1 text-xs" to="/ops/number-rechecking/settings">
            {{ t('loader.openTokenSettings') }}
          </router-link>
        </div>

        <!-- Wilayah + kota (Master Data) → read-only Cust IDs + sender columns -->
        <div class="grid gap-4 md:grid-cols-2">
          <div>
            <label class="label" for="loader-wilayah">{{ t('loader.wilayah') }}<span class="text-rose-500"> *</span></label>
            <select id="loader-wilayah" v-model="wilayahId" class="input" required :disabled="busy">
              <option value="" disabled>{{ t('loader.chooseWilayah') }}</option>
              <option v-for="w in wilayahOptions" :key="w.id" :value="String(w.id)">{{ w.name }}</option>
            </select>
          </div>
          <div>
            <label class="label" for="loader-kota">{{ t('loader.kota') }}<span class="text-rose-500"> *</span></label>
            <select id="loader-kota" v-model="kotaId" class="input" required :disabled="busy || !selectedWilayah">
              <option value="" disabled>{{ selectedWilayah ? t('loader.chooseKota') : t('loader.chooseWilayahFirst') }}</option>
              <option v-for="k in kotaOptions" :key="k.id" :value="String(k.id)">{{ k.aliases.length ? `${k.kota} · ${k.aliases.join(', ')}` : k.kota }}</option>
            </select>
          </div>
          <div>
            <label class="label flex items-center gap-1.5" for="cust-noncod">{{ t('loader.custIdNonCod') }} <Lock :size="12" class="text-slate-400" /></label>
            <input id="cust-noncod" :value="custIdNonCod" class="input bg-slate-50 font-mono text-slate-600" readonly tabindex="-1" :placeholder="t('loader.custIdAuto')" />
          </div>
          <div>
            <label class="label flex items-center gap-1.5" for="cust-cod">{{ t('loader.custIdCod') }} <Lock :size="12" class="text-slate-400" /></label>
            <input id="cust-cod" :value="custIdCod" class="input bg-slate-50 font-mono text-slate-600" readonly tabindex="-1" :placeholder="t('loader.custIdAuto')" />
          </div>
        </div>
        <p v-if="wilayahLoadError" class="-mt-2 rounded-xl bg-rose-50 px-3 py-2 text-xs text-rose-700">{{ wilayahLoadError }}</p>
        <p v-else-if="selectedWilayah && (!custIdCod || !custIdNonCod)" class="-mt-2 rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-800">{{ t('loader.custIdMissing') }}</p>
        <p class="-mt-2 text-xs text-slate-400">{{ t('loader.custIdReadOnlyHint') }} {{ t('loader.wilayahHint') }}</p>
        <div v-if="sender" class="-mt-1 grid gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600 sm:grid-cols-2" data-testid="sender-preview">
          <p><span class="font-semibold text-slate-500">{{ t('loader.kotaPengirim') }}</span> {{ sender.kotaPengirim || t('loader.kotaPengirimEmpty') }}</p>
          <p><span class="font-semibold text-slate-500">{{ t('loader.namaPengirim') }}</span> {{ sender.namaPengirim }}</p>
        </div>

        <!-- Rule 4 switch: Berat from Berat Asli -->
        <div class="flex items-start gap-3 rounded-xl border border-slate-200 px-3 py-2.5">
          <button
            id="convert-weight"
            type="button"
            role="switch"
            class="relative mt-0.5 inline-flex h-5 w-9 shrink-0 items-center rounded-full transition disabled:cursor-not-allowed disabled:opacity-50"
            :class="convertWeight ? 'bg-brand-600' : 'bg-slate-300'"
            :aria-checked="convertWeight"
            :disabled="busy"
            @click="convertWeight = !convertWeight"
          >
            <span class="inline-block h-4 w-4 rounded-full bg-white shadow transition" :class="convertWeight ? 'translate-x-4' : 'translate-x-0.5'"></span>
          </button>
          <label for="convert-weight" class="cursor-pointer text-sm">
            <span class="font-medium text-slate-700">{{ t('loader.convertWeight') }}</span>
            <span class="block text-xs text-slate-400">{{ convertWeight ? t('loader.convertWeightOnHint') : t('loader.convertWeightOffHint') }}</span>
          </label>
        </div>

        <p v-if="formError || serverError" class="flex items-start gap-2 rounded-xl bg-rose-50 px-3 py-2 text-sm text-rose-700">
          <AlertTriangle :size="16" class="mt-0.5 shrink-0" /> {{ formError ? t(formError) : serverError }}
        </p>

        <!-- Pre-check result (API mode) -->
        <div v-if="precheckResult" class="space-y-2 rounded-xl border p-3" :class="precheckResult.ok ? 'border-amber-200 bg-amber-50/60' : 'border-rose-200 bg-rose-50'">
          <p class="text-sm font-semibold" :class="precheckResult.ok ? 'text-amber-800' : 'text-rose-700'">
            {{ precheckResult.ok ? t('loader.pcWarningsTitle') : t('loader.pcErrorsTitle') }}
          </p>
          <p v-for="e in precheckResult.errors" :key="e.code" class="text-sm text-rose-700">
            {{ t(precheckLabel(e.code), { count: formatNumber(e.columns?.length || 0) }) }}<span v-if="e.columns">: {{ e.columns.join(', ') }}</span>
          </p>
          <ResiIssuesPanel
            v-if="precheckDuplicates"
            :rows="precheckDuplicates.rows"
            :truncated="precheckDuplicates.truncated"
            :title-key="'loader.resiIssue.title'"
            :title-params="issueTitle(precheckDuplicates)"
            hint="loader.dupHintPrecheck"
          />
          <details v-for="w in precheckResult.warnings.filter((x) => x.code !== 'DUPLICATE_RESI' && x.code !== 'INVALID_RESI')" :key="w.code" class="rounded-lg bg-white/70 px-3 py-2">
            <summary class="cursor-pointer text-sm font-medium text-amber-800">{{ t(precheckLabel(w.code), { count: formatNumber(w.count) }) }}</summary>
            <ul class="mt-2 max-h-40 space-y-0.5 overflow-auto font-mono text-xs text-slate-700">
              <li v-for="(item, i) in w.items" :key="i">{{ precheckItem(item) }}</li>
            </ul>
          </details>
          <details v-for="w in precheckNotices" :key="w.key" class="rounded-lg bg-white/70 px-3 py-2">
            <summary class="cursor-pointer text-sm font-medium text-slate-700">{{ t(w.key, { count: formatNumber(w.count) }) }}</summary>
            <ul class="mt-2 max-h-40 space-y-0.5 overflow-auto font-mono text-xs text-slate-700">
              <li v-for="(item, i) in w.items" :key="i">{{ item }}</li>
            </ul>
          </details>
          <p v-if="precheckResult.ok" class="text-xs text-slate-600">
            {{ t('loader.pcCounts', { rows: formatNumber(precheckResult.counts.rows), awb: formatNumber(precheckResult.counts.uniqueResi) }) }}
          </p>
          <div v-if="precheckResult.ok" class="flex gap-2">
            <LoadingButton class="btn btn-primary px-3 py-1.5 text-xs" :loading-text="t('loader.starting')" :loading="startAction.pending" @click="startAction.run(true)">
              <Play :size="14" /> {{ t('loader.pcContinue') }}
            </LoadingButton>
            <button type="button" class="btn btn-ghost px-3 py-1.5 text-xs" :disabled="startAction.pending" @click="precheckResult = null">{{ t('common.cancel') }}</button>
          </div>
        </div>

        <!-- File mode pre-check: resi double must be confirmed -->
        <ResiIssuesPanel
          v-if="duplicateCheck && mode === 'file'"
          :rows="duplicateCheck.rows"
          :truncated="duplicateCheck.truncated"
          :title-key="'loader.resiIssue.title'"
          :title-params="issueTitle(duplicateCheck)"
          hint="loader.dupHintConfirm"
        >
          <div class="flex gap-2">
            <LoadingButton class="btn btn-primary px-3 py-1.5 text-xs" :loading-text="t('loader.processing')" :loading="processAction.pending" @click="processAction.run(true)">
              <Play :size="14" /> {{ t('loader.dupProcessAnyway') }}
            </LoadingButton>
            <button type="button" class="btn btn-ghost px-3 py-1.5 text-xs" :disabled="processAction.pending" @click="duplicateCheck = null">{{ t('common.cancel') }}</button>
          </div>
        </ResiIssuesPanel>

        <div class="flex flex-wrap items-center gap-3">
          <LoadingButton
            v-if="mode === 'file'"
            class="btn btn-primary"
            :loading-text="t('loader.processing')"
            :loading="processAction.pending"
            :disabled="!canRun || busy"
            @click="processAction.run(false)"
          >
            <Wand2 :size="16" /> {{ t('loader.process') }}
          </LoadingButton>
          <LoadingButton
            v-else
            class="btn btn-primary"
            :loading-text="t('loader.prechecking')"
            :loading="startAction.pending"
            :disabled="!canRun || !canRecheck || busy || Boolean(precheckResult)"
            @click="startAction.run(false)"
          >
            <Wand2 :size="16" /> {{ t('loader.startApi') }}
          </LoadingButton>
          <LoadingButton
            v-if="download"
            class="btn btn-secondary"
            :loading-text="t('loader.downloading')"
            :loading="downloadAction.pending"
            :disabled="busy"
            @click="downloadAction.run()"
          >
            <Download :size="16" /> {{ t('loader.downloadAgain') }}
          </LoadingButton>
        </div>
        <p v-if="download && !downloadError" class="text-xs text-slate-500">
          {{ t('loader.downloadedAs', { name: download.filename, time: formatDateTime(download.expiresAt) }) }}
        </p>
        <p v-if="downloadError" class="rounded-xl bg-rose-50 px-3 py-2 text-sm text-rose-700">{{ downloadError }}</p>

        <!-- API job progress -->
        <div v-if="job && mode === 'api'" class="space-y-3 rounded-xl border border-slate-200 p-4" aria-live="polite">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <p class="text-sm font-semibold text-slate-800">{{ t('loader.jobTitle') }}</p>
            <span class="chip" :class="statusChip[job.status]">{{ t(`loader.jobStatus.${job.status}` as MessageKey) }}</span>
          </div>
          <div>
            <div class="mb-1 flex justify-between text-xs text-slate-500">
              <span>{{ t('loader.jobProgress', { done: formatNumber(job.progress.processed), total: formatNumber(job.progress.total) }) }}</span>
              <span>{{ t('loader.jobFound', { success: formatNumber(job.progress.success), failed: formatNumber(job.progress.failed) }) }}</span>
            </div>
            <div class="h-2 overflow-hidden rounded-full bg-slate-100">
              <div class="h-full rounded-full bg-brand-500 transition-all" :style="{ width: `${job.status === 'done' ? 100 : jobPercent}%` }" />
            </div>
          </div>
          <p v-if="job.status === 'processing'" class="flex items-center gap-2 text-xs text-slate-500">
            <Loader2 :size="14" class="animate-spin" /> {{ t('loader.jobBuilding') }}
          </p>
          <div v-if="job.status === 'paused'" class="space-y-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
            <p class="flex items-start gap-2"><PauseCircle :size="16" class="mt-0.5 shrink-0" /> {{ t('loader.jobPaused') }}</p>
            <p v-if="job.error" class="text-xs">{{ localizeMessage(job.error.message) }}</p>
          </div>
          <p v-if="job.status === 'failed' && job.error" class="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">{{ localizeMessage(job.error.message) }}</p>
          <div class="flex flex-wrap gap-2">
            <LoadingButton
              v-if="job.status === 'paused'"
              class="btn btn-primary px-3 py-1.5 text-xs"
              :loading-text="t('loader.resuming')"
              :loading="resumeAction.pending"
              @click="resumeAction.run()"
            >
              <Play :size="14" /> {{ t('loader.resume') }}
            </LoadingButton>
            <LoadingButton
              v-if="job.status === 'running' || job.status === 'paused'"
              class="btn btn-secondary px-3 py-1.5 text-xs"
              :loading-text="t('loader.cancelling')"
              :loading="cancelAction.pending"
              @click="cancelAction.run()"
            >
              <Square :size="14" /> {{ t('loader.cancelJob') }}
            </LoadingButton>
          </div>
        </div>
      </section>

      <!-- Reference -->
      <section class="card space-y-4 p-5">
        <h2 class="section-title flex items-center gap-2"><Database :size="18" class="text-brand-600" /> {{ t('loader.referenceCard') }}</h2>
        <p v-if="summaryError" class="rounded-xl bg-rose-50 px-3 py-2 text-sm text-rose-700">{{ summaryError }}</p>
        <template v-else-if="summary">
          <p v-if="!summary.total" class="rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-800">{{ t('loader.referenceEmpty') }}</p>
          <template v-else>
            <p class="text-sm font-medium text-slate-700">{{ t('loader.referenceTotal', { count: formatNumber(summary.total) }) }}</p>
            <div class="flex flex-wrap gap-1.5">
              <span v-for="w in summary.wilayah" :key="w.wilayah || ''" class="chip bg-slate-100 text-slate-600">
                {{ w.wilayah || '—' }} · {{ formatNumber(w.count) }}
              </span>
            </div>
          </template>
        </template>
        <div v-else class="flex justify-center py-4 text-slate-400"><Loader2 :size="20" class="animate-spin" /></div>

        <!-- Read-only lookup; changes happen in Master Data -->
        <div class="space-y-2">
          <input v-model="refSearch" type="text" class="input py-2" :placeholder="t('loader.refSearchPlaceholder')" :aria-label="t('loader.refSearchPlaceholder')" />
          <p v-if="refError" class="rounded-xl bg-rose-50 px-3 py-2 text-sm text-rose-700">{{ refError }}</p>
          <ul v-if="refRows.length" class="max-h-48 divide-y divide-slate-100 overflow-auto rounded-xl border border-slate-200 text-xs">
            <li v-for="r in refRows" :key="r.id" class="flex items-center justify-between gap-2 px-3 py-1.5">
              <span class="truncate text-slate-700">{{ r.kecamatan }}</span>
              <span class="shrink-0 text-slate-400">{{ r.wilayah || t('common.dash') }}</span>
              <span class="shrink-0 font-mono text-slate-600">{{ r.kodepos }}</span>
            </li>
          </ul>
          <p v-else-if="refSearch.trim().length >= 2" class="text-xs text-slate-400">{{ t('loader.refNoMatch') }}</p>
        </div>
        <p class="flex items-start gap-1.5 text-xs text-slate-500"><Lock :size="13" class="mt-0.5 shrink-0" /> {{ t('loader.referenceReadOnly') }}</p>
        <router-link v-if="canManageMasterData" class="btn btn-secondary w-full" :to="{ name: 'master-data-kodepos' }">
          <Settings2 :size="16" /> {{ t('loader.manageInMasterData') }}
        </router-link>
      </section>
    </div>

    <!-- Result -->
    <section v-if="report" class="card space-y-5 p-5">
      <h2 class="section-title">{{ t('loader.resultTitle') }}</h2>
      <div class="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
        <div v-for="stat in [
          { label: t('loader.statRows'), value: report.rows },
          { label: t('loader.statCod'), value: report.cod },
          { label: t('loader.statNonCod'), value: report.nonCod },
          { label: t('loader.statWeight'), value: report.weight.conversion === false ? t('loader.convertWeightOff') : report.weight.normalized },
          { label: t('loader.statKodepos'), value: `${formatNumber(report.kodepos.filled)} / ${formatNumber(report.rows)}` },
          { label: report.recheck ? t('loader.statPhonesApi') : t('loader.statPhones'), value: `${formatNumber(report.phone.fromRechecked)} / ${formatNumber(report.rows)}` },
        ]" :key="stat.label" class="rounded-xl border border-slate-200 p-3">
          <p class="text-lg font-bold text-slate-900">{{ typeof stat.value === 'number' ? formatNumber(stat.value) : stat.value }}</p>
          <p class="text-xs text-slate-500">{{ stat.label }}</p>
        </div>
      </div>

      <div class="space-y-1 text-xs text-slate-500">
        <p v-if="report.weight.conversion === false" class="flex items-center gap-1.5"><Info :size="13" /> {{ t('loader.convertWeightOffNote') }}</p>
        <p v-if="report.weight.guardSkipped" class="flex items-center gap-1.5"><Info :size="13" /> {{ t('loader.guardNote', { count: formatNumber(report.weight.guardSkipped) }) }}</p>
        <p v-if="report.weight.zeroToOne" class="flex items-center gap-1.5"><Info :size="13" /> {{ t('loader.zeroToOneNote', { count: formatNumber(report.weight.zeroToOne) }) }}</p>
        <p v-if="report.deskripsiDefaulted" class="flex items-center gap-1.5"><Info :size="13" /> {{ t('loader.deskripsiNote', { count: formatNumber(report.deskripsiDefaulted) }) }}</p>
        <p v-if="report.kodepos.fromTemplate || report.kodepos.fromAddress" class="flex items-center gap-1.5"><Info :size="13" /> {{ t('loader.kodeposSourceNote', { template: formatNumber(report.kodepos.fromTemplate || 0), address: formatNumber(report.kodepos.fromAddress || 0) }) }}</p>
        <p v-if="report.nilaiBarangDefaulted" class="flex items-center gap-1.5"><Info :size="13" /> {{ t('loader.defaultedNote', { count: formatNumber(report.nilaiBarangDefaulted) }) }}</p>
        <p v-if="report.addressCleaned" class="flex items-center gap-1.5"><Info :size="13" /> {{ t('loader.addressCleanedNote', { count: formatNumber(report.addressCleaned) }) }}</p>
        <p v-if="report.sheets" class="flex items-start gap-1.5"><Info :size="13" class="mt-0.5 shrink-0" /> {{ t('loader.sheetsNote', { main: report.sheets[0], phone: report.senderPhone || '' }) }}</p>
        <p v-if="report.sender" class="flex items-start gap-1.5"><Info :size="13" class="mt-0.5 shrink-0" /> {{ t('loader.senderNote', { wilayah: report.sender.wilayah, kota: report.sender.kota, kotaPengirim: report.sender.kotaPengirim || t('loader.kotaPengirimEmpty'), namaPengirim: report.sender.namaPengirim }) }}</p>
        <p v-if="report.kotaPenerima" class="flex items-center gap-1.5"><Info :size="13" /> {{ t('loader.kotaPenerimaNote', { mapped: formatNumber(report.kotaPenerima.mapped), fallback: formatNumber(report.kotaPenerima.fallback) }) }}</p>
        <p class="flex items-start gap-1.5"><Info :size="13" class="mt-0.5 shrink-0" /> {{ t('loader.columnsNote', { columns: report.columns.join(' · ') }) }}</p>
      </div>

      <ResiIssuesPanel
        v-if="report.resiIssues && report.resiIssues.summary.withIssues"
        :rows="report.resiIssues.rows"
        :truncated="report.resiIssues.truncated"
        :title-key="'loader.resiIssue.title'"
        :title-params="issueTitle(report.resiIssues)"
        hint="loader.dupHintResult"
      />
      <ResiIssuesPanel
        v-if="report.rechecked?.duplicateResi && report.rechecked.duplicateResi.groups"
        :rows="duplicatesAsIssueRows(report.rechecked.duplicateResi)"
        :title-key="'loader.dupRecheckedTitle'"
        :title-params="{ count: formatNumber(report.rechecked.duplicateResi.groups), rows: formatNumber(report.rechecked.duplicateResi.rows) }"
        hint="loader.dupHintRechecked"
      />
      <p v-if="!warnings.length" class="flex items-center gap-2 rounded-xl bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
        <CheckCircle2 :size="16" /> {{ t('loader.noWarnings') }}
      </p>
      <div v-else class="space-y-2">
        <p class="text-sm font-semibold text-amber-700">{{ t('loader.warningsTitle') }}</p>
        <details v-for="w in warnings" :key="w.key" class="rounded-xl border border-amber-200 bg-amber-50/60 px-3 py-2">
          <summary class="cursor-pointer text-sm font-medium text-amber-800">{{ t(w.key, { count: formatNumber(w.count) }) }}</summary>
          <ul class="mt-2 max-h-56 space-y-0.5 overflow-auto font-mono text-xs text-slate-700">
            <li v-for="(item, i) in w.items" :key="i">{{ item }}</li>
          </ul>
        </details>
      </div>
    </section>

    <div class="grid gap-6 xl:grid-cols-3">
      <LoaderJobHistory :key="historyKey" class="xl:col-span-2" @track="(j) => { setMode(j.mode); trackJob(j) }" @download="(d) => downloadAction.run(d)" />
      <KotaWilayahSettings />
    </div>
    <WilayahMasterCard :options="wilayahOptions" :error="wilayahLoadError" />
    <HubKotaSettings />
  </div>
</template>
