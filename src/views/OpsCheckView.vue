<script setup lang="ts">
/**
 * Ops SLA Check — the LPB data is imported first; then every resi entered
 * (type + Enter, or paste many) is checked at once: SLA (reference date -
 * Tgl. Over SLA External) and whether it belongs to the place being worked on.
 * The result is shown in colour and SPOKEN in Indonesian (src/lib/opsSound.ts).
 * No scanner needed. Server: /api/ops.
 */
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { AlertTriangle, Clock, FileUp, HelpCircle, ListChecks, MapPinOff, PackageCheck, Play, Plus, Trash2, Truck, Volume2, VolumeX, X } from 'lucide-vue-next'
import LoadingButton from '../components/LoadingButton.vue'
import { useAsyncAction } from '../composables/useAsyncAction'
import { authStore } from '../stores/auth'
import { formatDate, formatDateTime, formatNumber, t, type MessageKey } from '../i18n'
import { apiErrorMessage } from '../i18n/systemMessages'
import { ALERT_ORDER, alertsFor, blocked, muted, noIndonesianVoice, phraseOf, playAlerts, prepareVoices, setMuted, useRecordings } from '../lib/opsSound'
import {
  OPS_STATUSES, addOpsResi, checkOpsSession, createOpsSession, deleteOpsData, deleteOpsSession, getOpsMeta, getOpsSession, importOpsFile, listOpsSessions, removeOpsItem,
  type OpsCheckResult, type OpsDetail, type OpsItem, type OpsMeta, type OpsSession, type OpsStatus,
} from '../lib/opsApi'

const PAGE_SIZE = 50
const LOOK: Record<OpsStatus | 'waiting', { chip: string; icon: unknown }> = {
  must_deliver: { chip: 'bg-emerald-100 text-emerald-800', icon: Truck },
  can_pending: { chip: 'bg-sky-100 text-sky-800', icon: Clock },
  mismatch: { chip: 'bg-rose-600 text-white', icon: MapPinOff },
  out_of_range: { chip: 'bg-amber-100 text-amber-900', icon: AlertTriangle },
  done: { chip: 'bg-slate-200 text-slate-700', icon: PackageCheck },
  incomplete: { chip: 'bg-amber-50 text-amber-800', icon: HelpCircle },
  not_found: { chip: 'bg-amber-50 text-amber-800', icon: HelpCircle },
  waiting: { chip: 'bg-slate-100 text-slate-500', icon: Clock },
}
const ALERT_BOX: Record<OpsStatus, string> = {
  mismatch: 'border-rose-600 bg-rose-600 text-white',
  must_deliver: 'border-emerald-600 bg-emerald-600 text-white',
  can_pending: 'border-sky-600 bg-sky-600 text-white',
  out_of_range: 'border-amber-400 bg-amber-100 text-amber-900',
  incomplete: 'border-amber-400 bg-amber-100 text-amber-900',
  not_found: 'border-amber-400 bg-amber-100 text-amber-900',
  done: 'border-slate-300 bg-slate-100 text-slate-700',
}
const RULES = ALERT_ORDER.slice(0, 4)
const LAST_LIST = 'oneops.ops.list'

const meta = ref<OpsMeta | null>(null)
const sessions = ref<OpsSession[]>([])
const detail = ref<OpsDetail | null>(null)
const sessionId = ref<number | null>(null)
const error = ref('')
const message = ref('')
const status = ref('')
const search = ref('')
const page = ref(1)

const statusText = (s: OpsStatus | 'waiting'): string => t(`ops.status.${s}` as MessageKey)
const day = (d: string | null): string => (d ? formatDate(`${d} 12:00:00`) : t('common.dash'))
const signed = (n: number | null): string => (n === null ? t('common.dash') : n > 0 ? `+${n}` : String(n))
function reasonText(i: OpsItem): string {
  if (!i.reason) return ''
  const place = detail.value?.session
  return t(`ops.reason.${i.reason}` as MessageKey, { resi: i.resi_place ?? '', place: (i.reason === 'hub' ? place?.hub : place?.wilayah) ?? '' })
}
function fail(err: unknown): void {
  message.value = ''
  error.value = apiErrorMessage(err, 'ops.failed')
}

// --- sound --------------------------------------------------------------------------------
// Optional recordings of the phrases (src/assets/sounds/ops/<status>.wav|mp3).
useRecordings(import.meta.glob('../assets/sounds/ops/*.{wav,mp3}', { eager: true, query: '?url', import: 'default' }) as Record<string, string>)
function toggleMute(): void {
  setMuted(!muted.value)
  if (!muted.value) void playAlerts(['must_deliver'])
}

// --- lists ----------------------------------------------------------------------------------
async function loadBase(): Promise<void> {
  try {
    ;[meta.value, sessions.value] = await Promise.all([getOpsMeta(), listOpsSessions()])
  } catch (err) { fail(err) }
}
let seq = 0
async function loadDetail(): Promise<void> {
  if (!sessionId.value) return void (detail.value = null)
  const mine = ++seq
  try {
    const d = await getOpsSession(sessionId.value, { page: page.value, pageSize: PAGE_SIZE, status: status.value || undefined, search: search.value.trim() || undefined })
    if (mine !== seq) return
    detail.value = d
    const inMenu = sessions.value.find((s) => s.id === d.session.id)
    if (inMenu) inMenu.items = d.summary.total
  } catch (err) { if (mine === seq) fail(err) }
}
function open(id: number | null): void {
  sessionId.value = id
  try { if (id) localStorage.setItem(LAST_LIST, String(id)); else localStorage.removeItem(LAST_LIST) } catch { /* private window: not remembered */ }
  status.value = ''
  search.value = ''
  page.value = 1
  result.value = null
  error.value = ''
  void loadDetail()
}
watch(status, () => { page.value = 1; void loadDetail() })
let timer = 0
watch(search, () => { window.clearTimeout(timer); timer = window.setTimeout(() => { page.value = 1; void loadDetail() }, 300) })
const pages = computed(() => Math.max(1, Math.ceil((detail.value?.total ?? 0) / PAGE_SIZE)))
function go(p: number): void { page.value = Math.min(Math.max(1, p), pages.value); void loadDetail() }

const wilayahId = ref('')
const hubId = ref('')
const referenceDate = ref('')
const hubs = computed(() => (meta.value?.hubs ?? []).filter((h) => String(h.wilayah_id) === wilayahId.value))
watch(wilayahId, () => { hubId.value = '' })
const create = useAsyncAction(async (): Promise<void> => {
  error.value = ''
  if (!wilayahId.value) return void (error.value = t('ops.chooseWilayahFirst'))
  try {
    const s = await createOpsSession({ wilayah_id: Number(wilayahId.value), hub_id: hubId.value ? Number(hubId.value) : null, reference_date: referenceDate.value || null })
    message.value = t('ops.listCreated', { name: s.name })
    sessions.value = await listOpsSessions()
    open(s.id)
  } catch (err) { fail(err) }
})
const canDelete = computed(() => Boolean(meta.value?.canCheck && detail.value && (authStore.isSuperAdmin || detail.value.session.created_by_id === authStore.state.user?.id)))
async function removeList(): Promise<void> {
  const s = detail.value?.session
  if (!s || !window.confirm(t('ops.confirmDeleteList', { name: s.name }))) return
  try {
    await deleteOpsSession(s.id)
    open(null)
    message.value = t('ops.listDeleted', { name: s.name })
    sessions.value = await listOpsSessions()
  } catch (err) { fail(err) }
}

// --- delete the imported data (an export is usually needed only once) -----------------------------
const deleteOpen = ref(false)
const deleteLists = ref(false)
const deleteData = useAsyncAction(async (): Promise<void> => {
  error.value = ''
  message.value = ''
  try {
    const r = await deleteOpsData(deleteLists.value)
    deleteOpen.value = false
    result.value = null
    await loadBase()
    if (sessionId.value && !sessions.value.some((s) => s.id === sessionId.value)) open(null)
    else await loadDetail()
    message.value = t('ops.dataDeleted', { resi: formatNumber(r.resi), lists: formatNumber(r.lists) })
  } catch (err) { fail(err) }
})

// --- enter resi → checked at once ------------------------------------------------------------
const resiText = ref('')
const resiInput = ref<HTMLTextAreaElement | null>(null)
const invalidResi = ref<string[]>([])
const pendingInputs = ref(0)
let inputQueue: Promise<void> = Promise.resolve()
/**
 * Takes the text at once, so the next resi can be typed while the previous one
 * is still being checked; inputs are handled one after the other.
 */
function submitResi(): void {
  const id = sessionId.value
  const text = resiText.value
  if (!id || !text.trim()) return
  resiText.value = ''
  pendingInputs.value++
  inputQueue = inputQueue.then(async () => {
    error.value = ''
    message.value = ''
    try {
      const r = await addOpsResi(id, text)
      invalidResi.value = r.invalid
      if (r.keys.length && sessionId.value === id) await runCheck(r.keys)
    } catch (err) {
      fail(err)
      if (!resiText.value) resiText.value = text // nothing typed is lost
    } finally {
      pendingInputs.value--
    }
  })
  resiInput.value?.focus()
}
/** Enter checks; Shift+Enter starts a new line. */
function onEnter(e: KeyboardEvent): void {
  if (e.shiftKey) return
  e.preventDefault()
  submitResi()
}

const fileInput = ref<HTMLInputElement | null>(null)
const fileToList = ref(false)
function pickFile(toList: boolean): void { fileToList.value = toList; fileInput.value?.click() }
const importing = useAsyncAction(async (file: File): Promise<void> => {
  error.value = ''
  message.value = ''
  try {
    const r = await importOpsFile(file, fileToList.value ? sessionId.value : null)
    const parts: string[] = []
    if (r.hasData) parts.push(t('ops.imported', { saved: formatNumber(r.saved), date: day(r.snapshotDate) }))
    if (fileToList.value) parts.push(t('ops.importAdded', { added: formatNumber(r.added), finished: formatNumber(r.finished) }))
    if (r.invalid) parts.push(t('ops.importInvalid', { count: formatNumber(r.invalid) }))
    message.value = parts.join(' ')
    if (fileToList.value && r.added) await runCheck()
    await Promise.all([loadBase(), loadDetail()])
  } catch (err) { fail(err) }
})
function onFile(e: Event): void {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (file) void importing.run(file)
}
async function removeItem(i: OpsItem): Promise<void> {
  if (!sessionId.value) return
  try { await removeOpsItem(sessionId.value, i.id); await loadDetail() } catch (err) { fail(err) }
}

// --- check ------------------------------------------------------------------------------------
const result = ref<OpsCheckResult | null>(null)
async function runCheck(keys?: string[]): Promise<void> {
  if (!sessionId.value) return
  const r = await checkOpsSession(sessionId.value, keys)
  result.value = r
  void playAlerts(alertsFor(r.counts))
  await loadDetail()
}
const check = useAsyncAction(async (): Promise<void> => {
  error.value = ''
  message.value = ''
  try { await runCheck() } catch (err) { fail(err) }
})
const alerts = computed(() => (result.value ? alertsFor(result.value.counts) : []))

/** The check runs on a date later than the imported data: statuses may have moved on. */
const stale = computed(() => {
  const snap = meta.value?.lastImport?.snapshot_date
  const ref_ = detail.value?.session.reference_date || meta.value?.today
  return Boolean(snap && ref_ && snap < ref_)
})

onMounted(async () => {
  void prepareVoices()
  await loadBase()
  // Back to the list used last, ready for the next resi.
  let last = 0
  try { last = Number(localStorage.getItem(LAST_LIST)) } catch { /* private window */ }
  if (last && sessions.value.some((s) => s.id === last)) {
    open(last)
    await nextTick()
  }
})
</script>

<template>
  <div class="space-y-6">
    <div class="flex flex-wrap items-start justify-between gap-3">
      <div class="min-w-0">
        <h1 class="text-xl font-bold text-slate-900">{{ t('ops.title') }}</h1>
        <p class="text-sm text-slate-500">{{ t('ops.subtitle') }}</p>
      </div>
      <button type="button" class="btn btn-secondary px-3 py-1.5 text-sm" :aria-pressed="muted" data-testid="ops-mute" @click="toggleMute">
        <VolumeX v-if="muted" :size="16" class="text-rose-600" /><Volume2 v-else :size="16" class="text-emerald-600" />
        {{ muted ? t('ops.soundOff') : t('ops.soundOn') }}
      </button>
    </div>

    <p v-if="blocked && !muted" class="flex flex-wrap items-center gap-2 rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-900" data-testid="ops-sound-blocked">
      {{ t('ops.soundBlocked') }}
      <button type="button" class="font-semibold underline" @click="playAlerts(['must_deliver'])">{{ t('ops.soundEnable') }}</button>
    </p>
    <p v-if="noIndonesianVoice && !muted" class="rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-900" data-testid="ops-no-voice">{{ t('ops.noVoice') }}</p>
    <p v-if="error" class="rounded-xl bg-rose-50 px-3 py-2 text-sm text-rose-700" role="alert" data-testid="ops-error">{{ error }}</p>
    <p v-if="message" class="rounded-xl bg-emerald-50 px-3 py-2 text-sm text-emerald-800" data-testid="ops-message">{{ message }}</p>

    <!-- rules + sound preview -->
    <section class="grid gap-3 sm:grid-cols-2 xl:grid-cols-4" :aria-label="t('ops.rules')">
      <div v-for="k in RULES" :key="k" class="card flex items-start justify-between gap-2 p-4">
        <div class="min-w-0">
          <p class="text-sm font-semibold text-slate-900">{{ phraseOf(k) }}</p>
          <p class="mt-0.5 text-xs text-slate-500">{{ t(`ops.rule.${k}` as MessageKey) }}</p>
        </div>
        <button type="button" class="shrink-0 rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-indigo-600 disabled:opacity-40" :disabled="muted" :aria-label="t('ops.playSound', { name: phraseOf(k) })" :data-testid="`ops-play-${k}`" @click="playAlerts([k])"><Play :size="16" /></button>
      </div>
    </section>

    <p class="-mt-3 text-xs text-slate-400">{{ t('ops.machineVoice') }}</p>

    <!-- data -->
    <section class="card flex flex-wrap items-center justify-between gap-3 p-5">
      <div class="min-w-0 text-sm">
        <h2 class="section-title">{{ t('ops.data') }}</h2>
        <p v-if="meta?.lastImport" class="mt-1 text-xs text-slate-500" data-testid="ops-last-import">
          {{ t('ops.lastImport', { file: meta.lastImport.file_name, rows: formatNumber(meta.lastImport.rows_saved), date: day(meta.lastImport.snapshot_date), time: formatDateTime(meta.lastImport.created_at) }) }}
        </p>
        <p v-else-if="meta" class="mt-1 text-xs text-amber-700">{{ t('ops.noImport') }}</p>
        <p v-if="stale" class="mt-1 text-xs font-medium text-amber-700" data-testid="ops-stale">{{ t('ops.stale', { date: day(meta?.lastImport?.snapshot_date ?? null) }) }}</p>
      </div>
      <div class="flex flex-wrap gap-2">
        <button v-if="meta?.canImport && meta.dataRows && !deleteOpen" type="button" class="btn btn-ghost text-rose-600" :disabled="importing.pending" data-testid="ops-delete-data" @click="deleteOpen = true; deleteLists = false"><Trash2 :size="15" /> {{ t('ops.deleteData') }}</button>
        <LoadingButton v-if="meta?.canImport" class="btn btn-secondary" :loading="importing.pending" :loading-text="t('ops.importing')" data-testid="ops-import" @click="pickFile(false)"><FileUp :size="16" /> {{ t('ops.importData') }}</LoadingButton>
      </div>
      <input ref="fileInput" type="file" accept=".csv,.xlsx,.xls" class="hidden" data-testid="ops-file" @change="onFile" />
      <div v-if="deleteOpen" class="w-full space-y-3 rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-900" role="alertdialog" :aria-label="t('ops.deleteData')" data-testid="ops-delete-panel">
        <p class="font-semibold">{{ t('ops.deleteDataTitle', { count: formatNumber(meta?.dataRows ?? 0) }) }}</p>
        <p>{{ t('ops.deleteDataBody') }}</p>
        <label v-if="meta?.canCheck" class="flex items-center gap-2"><input v-model="deleteLists" type="checkbox" class="rounded border-rose-300" data-testid="ops-delete-lists" /> {{ authStore.isSuperAdmin ? t('ops.deleteListsAll') : t('ops.deleteListsOwn') }}</label>
        <div class="flex flex-wrap gap-2">
          <LoadingButton class="btn bg-rose-600 text-white hover:bg-rose-700" :loading="deleteData.pending" data-testid="ops-delete-confirm" @click="deleteData.run()"><Trash2 :size="15" /> {{ t('ops.deleteDataConfirm') }}</LoadingButton>
          <button type="button" class="btn btn-ghost" :disabled="deleteData.pending" data-testid="ops-delete-cancel" @click="deleteOpen = false">{{ t('common.cancel') }}</button>
        </div>
      </div>
    </section>

    <!-- lists -->
    <section class="card space-y-4 p-5">
      <div class="flex flex-wrap items-end gap-3">
        <div class="min-w-[240px] flex-1">
          <label class="label" for="ops-session">{{ t('ops.openList') }}</label>
          <select id="ops-session" class="input" :value="sessionId ?? ''" data-testid="ops-session" @change="open(Number(($event.target as HTMLSelectElement).value) || null)">
            <option value="">{{ t('ops.newList') }}</option>
            <option v-for="s in sessions" :key="s.id" :value="s.id">{{ s.name }} · {{ s.hub || s.wilayah }} ({{ formatNumber(s.items ?? 0) }})</option>
          </select>
        </div>
        <button v-if="canDelete" type="button" class="btn btn-ghost text-rose-600" data-testid="ops-delete-list" @click="removeList"><Trash2 :size="15" /> {{ t('ops.deleteList') }}</button>
      </div>

      <form v-if="!sessionId && meta?.canCheck" class="grid gap-3 border-t border-slate-100 pt-4 sm:grid-cols-2 lg:grid-cols-4" @submit.prevent="create.run()">
        <div>
          <label class="label" for="ops-wilayah">{{ t('ops.wilayah') }} <span class="text-rose-500">*</span></label>
          <select id="ops-wilayah" v-model="wilayahId" class="input" data-testid="ops-wilayah">
            <option value="" disabled>{{ t('ops.chooseWilayah') }}</option>
            <option v-for="w in meta.wilayah" :key="w.id" :value="String(w.id)">{{ w.name }}{{ w.dest_code ? ` (${w.dest_code})` : '' }}</option>
          </select>
        </div>
        <div>
          <label class="label" for="ops-hub">{{ t('ops.hub') }}</label>
          <select id="ops-hub" v-model="hubId" class="input" :disabled="!wilayahId" data-testid="ops-hub">
            <option value="">{{ t('ops.anyHub') }}</option>
            <option v-for="h in hubs" :key="h.id" :value="String(h.id)">{{ h.hub }}</option>
          </select>
        </div>
        <div>
          <label class="label" for="ops-date">{{ t('ops.referenceDate') }}</label>
          <input id="ops-date" v-model="referenceDate" type="date" class="input" data-testid="ops-date" />
          <p class="mt-1 text-xs text-slate-500">{{ t('ops.referenceHint') }}</p>
        </div>
        <div class="sm:pt-6"><LoadingButton type="submit" class="btn btn-primary" :loading="create.pending" data-testid="ops-create"><Plus :size="16" /> {{ t('ops.createList') }}</LoadingButton></div>
      </form>
    </section>

    <template v-if="detail">
      <!-- step 1 -->
      <section class="card space-y-3 p-5">
        <div class="flex flex-wrap items-baseline justify-between gap-2">
          <h2 class="section-title">{{ t('ops.step1') }}</h2>
          <p class="text-xs text-slate-500" data-testid="ops-context">{{ t('ops.context', { place: detail.session.hub ? `${detail.session.hub} (${detail.session.wilayah})` : detail.session.wilayah, date: detail.session.reference_date ? day(detail.session.reference_date) : t('ops.today') }) }}</p>
        </div>
        <form v-if="meta?.canCheck" class="space-y-3" @submit.prevent="submitResi">
          <label class="sr-only" for="ops-resi">{{ t('ops.resiLabel') }}</label>
          <textarea id="ops-resi" ref="resiInput" v-model="resiText" rows="3" class="input font-mono" autocomplete="off" spellcheck="false" :placeholder="t('ops.resiPlaceholder')" data-testid="ops-resi" @keydown.enter="onEnter" />
          <div class="flex flex-wrap items-center gap-3">
            <LoadingButton type="submit" class="btn btn-primary" :loading="pendingInputs > 0" :loading-text="t('ops.checking')" :disabled="!resiText.trim()" data-testid="ops-add"><ListChecks :size="16" /> {{ t('ops.checkResi') }}</LoadingButton>
            <LoadingButton v-if="meta.canImport" class="btn btn-secondary" :loading="importing.pending" :loading-text="t('ops.importing')" data-testid="ops-import-list" @click="pickFile(true)"><FileUp :size="16" /> {{ t('ops.importToList') }}</LoadingButton>
          </div>
          <p v-if="invalidResi.length" class="text-xs text-rose-700" data-testid="ops-invalid">{{ t('ops.invalidResi', { count: formatNumber(invalidResi.length), list: invalidResi.slice(0, 5).join(', ') }) }}</p>
        </form>
      </section>

      <!-- step 2 -->
      <section class="card space-y-4 p-5">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <h2 class="section-title">{{ t('ops.step2') }}</h2>
          <LoadingButton v-if="meta?.canCheck" class="btn btn-secondary" :loading="check.pending" :loading-text="t('ops.checking')" :disabled="!detail.summary.total" data-testid="ops-check" @click="check.run()"><ListChecks :size="16" /> {{ t('ops.check', { count: formatNumber(detail.summary.total) }) }}</LoadingButton>
        </div>

        <div v-if="result" class="space-y-2" role="status" aria-live="assertive" data-testid="ops-result">
          <div v-for="k in alerts" :key="k" class="flex items-center gap-3 rounded-xl border-2 px-4 py-3" :class="ALERT_BOX[k]" :data-testid="`ops-alert-${k}`">
            <component :is="LOOK[k].icon" :size="24" class="shrink-0" />
            <div class="min-w-0">
              <p class="text-lg font-bold">{{ phraseOf(k) }}<template v-if="!result.item"> · {{ formatNumber(result.counts[k] ?? 0) }}</template></p>
              <p v-if="result.item" class="text-sm">{{ result.item.resi }} · {{ statusText(result.item.status) }} · {{ t('ops.slaValue', { sla: signed(result.item.sla) }) }}<template v-if="reasonText(result.item)"> · {{ reasonText(result.item) }}</template></p>
            </div>
          </div>
          <p class="text-xs text-slate-500">{{ t('ops.checkedLine', { count: formatNumber(result.checked), date: day(result.referenceDate) }) }}</p>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <button type="button" class="rounded-full border px-3 py-1 text-xs font-medium" :class="!status ? 'border-indigo-300 bg-indigo-50 text-indigo-700' : 'border-slate-200 text-slate-600'" @click="status = ''">{{ t('ops.all') }} {{ formatNumber(detail.summary.total) }}</button>
          <template v-for="s in (['waiting', ...OPS_STATUSES] as const)" :key="s">
            <button v-if="detail.summary[s]" type="button" class="rounded-full border-2 px-3 py-1 text-xs font-medium" :class="[LOOK[s].chip, status === s ? 'border-indigo-500' : 'border-transparent']" :data-testid="`ops-count-${s}`" @click="status = status === s ? '' : s">{{ statusText(s) }} {{ formatNumber(detail.summary[s]) }}</button>
          </template>
          <input v-model="search" type="search" inputmode="numeric" class="input ml-auto w-48 py-1.5 text-sm" :placeholder="t('ops.searchResi')" :aria-label="t('ops.searchResi')" data-testid="ops-search" />
        </div>

        <div class="overflow-auto rounded-xl border border-slate-200">
          <table class="w-full text-left text-sm" data-testid="ops-table">
            <thead class="bg-slate-50 text-xs uppercase text-slate-500">
              <tr>
                <th class="px-3 py-2">{{ t('ops.resiLabel') }}</th><th class="px-3 py-2">{{ t('ops.result') }}</th><th class="px-3 py-2 text-right">{{ t('ops.sla') }}</th>
                <th class="px-3 py-2">{{ t('ops.dueDate') }}</th><th class="px-3 py-2">{{ t('ops.destination') }}</th><th class="px-3 py-2">{{ t('ops.lastGerai') }}</th><th class="px-3 py-2"></th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-100">
              <tr v-for="i in detail.items" :key="i.id" :class="i.status === 'mismatch' ? 'bg-rose-50' : ''" :data-testid="`ops-row-${i.resi}`">
                <td class="whitespace-nowrap px-3 py-2 font-mono text-slate-800">{{ i.resi }}</td>
                <td class="px-3 py-2">
                  <span class="inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-semibold" :class="LOOK[i.status].chip"><component :is="LOOK[i.status].icon" :size="13" /> {{ statusText(i.status) }}</span>
                  <span v-if="reasonText(i)" class="mt-0.5 block text-xs text-slate-600">{{ reasonText(i) }}</span>
                </td>
                <td class="px-3 py-2 text-right font-mono font-semibold text-slate-800">{{ signed(i.sla) }}</td>
                <td class="whitespace-nowrap px-3 py-2 text-xs text-slate-600">{{ day(i.due_date) }}</td>
                <td class="px-3 py-2 text-xs text-slate-600">{{ [i.tujuan_kecamatan, i.tujuan_kota].filter(Boolean).join(', ') || t('common.dash') }}<span v-if="i.perwakilan" class="block text-slate-400">{{ i.perwakilan }}</span></td>
                <td class="px-3 py-2 text-xs text-slate-600">{{ i.gerai_terakhir || t('common.dash') }}<span v-if="i.last_status" class="block text-slate-400">{{ i.last_status }}</span></td>
                <td class="px-3 py-2 text-right"><button v-if="meta?.canCheck" type="button" class="rounded p-1 text-slate-400 hover:text-rose-600" :aria-label="t('ops.removeResi', { resi: i.resi })" @click="removeItem(i)"><X :size="15" /></button></td>
              </tr>
              <tr v-if="!detail.items.length"><td colspan="7" class="px-3 py-6 text-center text-sm text-slate-400">{{ detail.summary.total ? t('ops.noRows') : t('ops.emptyList') }}</td></tr>
            </tbody>
          </table>
        </div>
        <div v-if="pages > 1" class="flex items-center justify-between text-sm text-slate-600">
          <span>{{ t('employees.pageOf', { page: formatNumber(page), pages: formatNumber(pages) }) }}</span>
          <div class="flex gap-2">
            <button type="button" class="btn btn-secondary px-3 py-1.5" :disabled="page <= 1" @click="go(page - 1)">{{ t('common.prev') }}</button>
            <button type="button" class="btn btn-secondary px-3 py-1.5" :disabled="page >= pages" @click="go(page + 1)">{{ t('common.next') }}</button>
          </div>
        </div>
      </section>
    </template>
  </div>
</template>
