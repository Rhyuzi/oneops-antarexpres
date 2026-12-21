<script setup lang="ts">
/**
 * 3PL Loader → Scan resi. Wilayah + cabang first (Master Data relation,
 * lib/loaderScan.ts) — the scan card stays hidden until both are chosen; a
 * leader hub's wilayah is fixed by the account. The date is always today
 * (read-only; the server sets it too). Then every scan (scanner Enter or paste) is saved right
 * away for that wilayah + cabang + date as NOT processed. A resi becomes
 * processed when the Loader Kodepos turns a template with it into a loader
 * file. The export is the TEMPLATE 3PL format.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { AlertTriangle, CalendarDays, History, CheckCircle2, ChevronRight, ClipboardList, Download, Lock, MapPin, Play, RotateCcw, ScanLine, Search, ShieldAlert, Trash2, Volume2, VolumeX, Wand2, XCircle } from 'lucide-vue-next'
import LoadingButton from '../components/LoadingButton.vue'
import { useAsyncAction } from '../composables/useAsyncAction'
import { authStore } from '../stores/auth'
import { formatDate, formatDateTime, formatNumber, t } from '../i18n'
import { apiErrorMessage } from '../i18n/systemMessages'
import {
  cabangOptions,
  initialSelection,
  jakartaToday,
  resiProblem,
  scanBlock,
  scanCardVisible,
  selectCabang,
  selectWilayah,
  splitResi,
  wilayahLocked,
  type ResiProblem,
  type ScanScope,
  type ScanSelection,
  type WilayahScanOption,
} from '../lib/loaderScan'
import { branchSoundUrl, createScanSound, MUTE_KEY } from '../lib/scanSound'
import { announceScan } from '../lib/scanSync'
import {
  deleteProcessedItems,
  deleteUnprocessedItems,
  exportScan,
  getBranchSounds,
  getScanBatch,
  getScanOptions,
  listScanItems,
  sendScans,
  setBatchClosed,
  type ScanBatch,
  type ScanContext,
  type ScanItem,
  type ScanResult,
  type ScanStatusFilter,
} from '../lib/loaderScanApi'

const SEL_KEY = 'oneops.loaderScan.selection'
const canScan = computed(() => authStore.can('scan_resi.scan'))
const canExport = computed(() => authStore.can('scan_resi.export'))
const canDelete = computed(() => authStore.can('scan_resi.delete'))
const canDeleteUnprocessed = computed(() => authStore.can('scan_resi.delete_unprocessed'))
const showDeleteCol = computed(() => canDelete.value || canDeleteUnprocessed.value)
const canDeleteItem = (state: string): boolean => (state === 'processed' ? canDelete.value : canDeleteUnprocessed.value)

const options = ref<WilayahScanOption[]>([])
const optionsError = ref('')
const optionsLoaded = ref(false)
const scope = ref<ScanScope>({ mode: 'all' })
const locked = computed(() => wilayahLocked(scope.value))
const sel = ref<ScanSelection>({ wilayahId: null, kotaId: null })
const date = ref(jakartaToday())
const batch = ref<ScanBatch | null>(null)
const batchError = ref('')

const cabangList = computed(() => cabangOptions(options.value, sel.value.wilayahId))
const ctx = computed<ScanContext | null>(() =>
  sel.value.wilayahId !== null && sel.value.kotaId !== null && date.value ? { wilayahId: sel.value.wilayahId, kotaId: sel.value.kotaId, date: date.value } : null
)
const cardVisible = computed(() => scanCardVisible(sel.value, scope.value))
const wilayahName = computed(() => options.value.find((w) => w.id === sel.value.wilayahId)?.name ?? '')
const cabangName = computed(() => cabangList.value.find((c) => c.id === sel.value.kotaId)?.name ?? '')
const block = computed(() => scanBlock(sel.value, { closed: batch.value?.status === 'closed', canScan: canScan.value }))
const BLOCK_TEXT = { wilayah: 'loaderScan.blockWilayah', cabang: 'loaderScan.blockCabang', closed: 'loaderScan.blockClosed', permission: 'loaderScan.blockPermission' } as const

function onWilayah(e: Event): void {
  if (locked.value) return
  const v = (e.target as HTMLSelectElement).value
  sel.value = selectWilayah(options.value, sel.value, v ? Number(v) : null)
}
function onCabang(e: Event): void {
  const v = (e.target as HTMLSelectElement).value
  sel.value = selectCabang(options.value, sel.value, v ? Number(v) : null)
}

// -- batch + recap -----------------------------------------------------------------------
const filter = ref<ScanStatusFilter>('all')
const search = ref('')
const page = ref(1)
const PAGE_SIZE = 50
const items = ref<ScanItem[]>([])
const itemsTotal = ref(0)
const itemsLoading = ref(false)
let loadSeq = 0

async function loadBatch(): Promise<void> {
  batchError.value = ''
  const c = ctx.value
  if (!c) {
    batch.value = null
    items.value = []
    itemsTotal.value = 0
    return
  }
  try {
    batch.value = (await getScanBatch(c)).batch
    await loadItems()
  } catch (err) {
    batch.value = null
    batchError.value = apiErrorMessage(err, 'loaderScan.loadFailed')
  }
}
async function loadItems(): Promise<void> {
  const b = batch.value
  const seq = ++loadSeq
  if (!b) {
    items.value = []
    itemsTotal.value = 0
    return
  }
  itemsLoading.value = true
  try {
    const r = await listScanItems(b.id, { status: filter.value, q: search.value.trim() || undefined, page: page.value, pageSize: PAGE_SIZE })
    if (seq !== loadSeq) return
    items.value = r.items
    itemsTotal.value = r.total
    batch.value = r.batch
  } catch (err) {
    if (seq === loadSeq) batchError.value = apiErrorMessage(err, 'loaderScan.loadFailed')
  } finally {
    if (seq === loadSeq) itemsLoading.value = false
  }
}
let itemsTimer = 0
function reloadItemsSoon(): void {
  window.clearTimeout(itemsTimer)
  itemsTimer = window.setTimeout(() => void loadItems(), 400)
}
watch([() => sel.value.wilayahId, () => sel.value.kotaId, date], () => {
  localStorage.setItem(SEL_KEY, JSON.stringify(sel.value))
  page.value = 1
  feedback.value = []
  void loadBatch()
})
watch(filter, () => {
  page.value = 1
  void loadItems()
})
watch(search, () => {
  page.value = 1
  reloadItemsSoon()
})
watch(page, () => void loadItems())
const pages = computed(() => Math.max(1, Math.ceil(itemsTotal.value / PAGE_SIZE)))

// -- scanning: a queue, so fast scanner input is never lost or reordered -------------------
interface Feedback extends Partial<ScanResult> { key: number; resi: string; state: 'pending' | 'ok' | 'duplicate' | 'invalid' | 'error'; error?: string; problem?: ResiProblem }
const feedback = ref<Feedback[]>([])
const scanInput = ref('')
const scanEl = ref<HTMLInputElement | null>(null)
const pasteOpen = ref(false)
const pasteText = ref('')
let feedbackSeq = 0
const queue: Array<{ entry: Feedback; ctx: ScanContext; cabang: string }> = []
const sending = ref(false)

// Sounds: success ALWAYS says the cabang name — its recording ("Kartini" →
// sounds/cabang/kartini.mp3, levelled + crisp) or, without one, the device's most
// natural Indonesian voice; failure is "tet tot" (lib/scanSound.ts).
const sound = createScanSound()
const muted = ref(sound.isMuted())
const branchSounds = ref<Record<string, string>>({})
const hasRecording = computed(() => Boolean(cabangName.value && branchSoundUrl(branchSounds.value, cabangName.value)))
async function loadBranchSounds(): Promise<void> {
  try {
    branchSounds.value = await getBranchSounds()
  } catch {
    branchSounds.value = {} // no list → chime for every cabang; scanning still works
  }
  sound.setBranchSounds(branchSounds.value)
  sound.preload(cabangName.value)
}
watch(cabangName, (name) => sound.preload(name))
function toggleMute(): void {
  sound.setMuted(!muted.value)
  muted.value = sound.isMuted()
}
function onStorage(e: StorageEvent): void {
  if (e.key === MUTE_KEY) muted.value = sound.isMuted()
}
/** Example buttons: hear the success / failure sound without scanning. */
function previewSuccess(): void {
  sound.unlock()
  void sound.success(cabangName.value)
}
function previewFailure(): void {
  sound.unlock()
  sound.failure()
}
/** One sound per answer: any rejected / failed resi → "tet tot", else the cabang name. */
function playResult(failed: boolean, cabang: string): void {
  if (failed) sound.failure()
  else void sound.success(cabang)
}

/**
 * Every resi is checked here first (exactly 12 digits, lib/loaderScan.ts):
 * a wrong one is rejected right away — never sent — with "tet tot".
 */
function enqueue(resiList: string[]): void {
  const c = ctx.value
  if (!c || block.value) return
  sound.unlock()
  const cabang = cabangName.value
  let rejected = 0
  for (const resi of resiList) {
    const problem = resiProblem(resi)
    const entry: Feedback = problem ? { key: ++feedbackSeq, resi, state: 'invalid', problem } : { key: ++feedbackSeq, resi, state: 'pending' }
    feedback.value = [entry, ...feedback.value].slice(0, 30)
    if (problem) rejected++
    else queue.push({ entry, ctx: c, cabang })
  }
  if (rejected) sound.failure()
  void drain()
}
function update(entry: Feedback, patch: Partial<Feedback>): void {
  feedback.value = feedback.value.map((f) => (f.key === entry.key ? { ...f, ...patch } : f))
}
async function drain(): Promise<void> {
  if (sending.value) return
  sending.value = true
  try {
    while (queue.length) {
      const first = queue[0].ctx
      const same = (c: ScanContext) => c.wilayahId === first.wilayahId && c.kotaId === first.kotaId && c.date === first.date
      const chunk: typeof queue = []
      while (queue.length && chunk.length < 500 && same(queue[0].ctx)) chunk.push(queue.shift()!)
      try {
        const r = await sendScans(first, chunk.map((q) => q.entry.resi))
        r.results.forEach((res, i) => update(chunk[i].entry, { ...res, state: res.status }))
        announceScan()
        playResult(r.results.some((res) => res.status === 'invalid'), chunk[chunk.length - 1].cabang)
        // The server dates every scan itself (today in Asia/Jakarta).
        if (r.batch.date && r.batch.date !== date.value) {
          date.value = r.batch.date
          continue
        }
        if (ctx.value && same(ctx.value)) {
          batch.value = r.batch
          reloadItemsSoon()
        }
      } catch (err) {
        const error = apiErrorMessage(err, 'loaderScan.scanFailed')
        for (const q of chunk) update(q.entry, { state: 'error', error })
        playResult(true, '')
        if (ctx.value && same(ctx.value)) void loadBatch()
      }
    }
  } finally {
    sending.value = false
  }
}
function onScanEnter(): void {
  const list = splitResi(scanInput.value)
  scanInput.value = ''
  if (list.length) enqueue(list)
}
function submitPaste(): void {
  const list = splitResi(pasteText.value)
  if (!list.length) return
  enqueue(list)
  pasteText.value = ''
  pasteOpen.value = false
}
function feedbackText(f: Feedback): string {
  if (f.state === 'pending') return t('loaderScan.fbPending')
  if (f.state === 'invalid') {
    if (f.problem === 'not_number') return t('loaderScan.fbNotNumber')
    if (f.problem === 'length') return t('loaderScan.fbLength', { length: formatNumber(f.resi.length) })
    return t('loaderScan.fbInvalid')
  }
  if (f.state === 'error') return t('loaderScan.fbError', { error: f.error || '' })
  const done = f.processed ? t('loaderScan.fbProcessed', { time: formatDateTime(f.processedAt ?? null) }) : t('loaderScan.fbUnprocessed')
  if (f.state === 'duplicate') {
    const first = f.firstScannedBy
      ? t('loaderScan.fbDuplicateBy', { time: formatDateTime(f.firstScannedAt ?? null, { seconds: true }), name: f.firstScannedBy })
      : t('loaderScan.fbDuplicate', { time: formatDateTime(f.firstScannedAt ?? null, { seconds: true }) })
    return `${first.replace(/\.$/, '')} — ${done}`
  }
  return `${t('loaderScan.fbOk')} ${done}`
}
const FB_CLASS: Record<Feedback['state'], string> = {
  pending: 'border-slate-200 bg-slate-50 text-slate-600',
  ok: 'border-emerald-200 bg-emerald-50 text-emerald-800',
  duplicate: 'border-amber-200 bg-amber-50 text-amber-800',
  invalid: 'border-rose-200 bg-rose-50 text-rose-700',
  error: 'border-rose-300 bg-rose-100 text-rose-800',
}
watch(block, async (b) => {
  if (!b) {
    await nextTick()
    scanEl.value?.focus()
  }
})

// -- finish, export ----------------------------------------------------------------------
const notice = ref<{ kind: 'success' | 'error' | 'info'; text: string } | null>(null)
const confirmClose = ref(false)
const closeAction = useAsyncAction(async (closed: boolean): Promise<void> => {
  if (!batch.value) return
  try {
    batch.value = (await setBatchClosed(batch.value.id, closed)).batch
    confirmClose.value = false
    // Finished: show what is still open right away.
    if (closed && batch.value.counts.unprocessed) filter.value = 'unprocessed'
    await loadItems()
  } catch (err) {
    notice.value = { kind: 'error', text: apiErrorMessage(err, 'loaderScan.closeFailed') }
  }
})
const exportAction = useAsyncAction(async (): Promise<void> => {
  if (!batch.value) return
  try {
    await exportScan(batch.value.id, filter.value)
  } catch (err) {
    notice.value = { kind: 'error', text: apiErrorMessage(err, 'loaderScan.exportFailed') }
  }
})

// Delete: processed rows need scan_resi.delete, not processed rows (wrong scans)
// scan_resi.delete_unprocessed — each endpoint only ever removes its own kind (the server checks it again).
type DeleteKind = 'processed' | 'unprocessed'
const confirmDeleteAll = ref<DeleteKind | null>(null)
const confirmDeleteId = ref<number | null>(null)
const deleteAction = useAsyncAction(async (kind: DeleteKind, itemId?: number): Promise<void> => {
  if (!batch.value) return
  try {
    const ids = itemId === undefined ? undefined : [itemId]
    const r = kind === 'processed' ? await deleteProcessedItems(batch.value.id, ids) : await deleteUnprocessedItems(batch.value.id, ids)
    batch.value = r.batch
    confirmDeleteAll.value = null
    confirmDeleteId.value = null
    notice.value = { kind: 'success', text: t(kind === 'processed' ? 'loaderScan.deleteDone' : 'loaderScan.deleteUnprocessedDone', { count: formatNumber(r.deleted) }) }
    await loadItems()
  } catch (err) {
    notice.value = { kind: 'error', text: apiErrorMessage(err, 'loaderScan.deleteFailed') }
  }
})
watch(() => batch.value?.id, () => {
  confirmDeleteAll.value = null
  confirmDeleteId.value = null
})

const FILTERS: Array<{ value: ScanStatusFilter; label: 'loaderScan.filterAll' | 'loaderScan.filterProcessed' | 'loaderScan.filterUnprocessed' }> = [
  { value: 'all', label: 'loaderScan.filterAll' },
  { value: 'processed', label: 'loaderScan.filterProcessed' },
  { value: 'unprocessed', label: 'loaderScan.filterUnprocessed' },
]
const filterCount = (f: ScanStatusFilter) => {
  const c = batch.value?.counts
  if (!c) return 0
  return f === 'processed' ? c.processed : f === 'unprocessed' ? c.unprocessed : c.total
}

// Processing happens in Loader Kodepos (often another tab): refresh the recap
// when the operator comes back, and every 30 s while the page is visible.
function refreshIfVisible(): void {
  if (document.visibilityState !== 'visible') return
  // After midnight (WIB) the operational date moves on by itself.
  const today = jakartaToday()
  if (date.value !== today) {
    date.value = today
    return
  }
  if (batch.value && !itemsLoading.value) void loadItems()
}
let pollTimer = 0
onMounted(() => {
  document.addEventListener('visibilitychange', refreshIfVisible)
  window.addEventListener('focus', refreshIfVisible)
  window.addEventListener('storage', onStorage)
  pollTimer = window.setInterval(refreshIfVisible, 30000)
})
onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', refreshIfVisible)
  window.removeEventListener('focus', refreshIfVisible)
  window.removeEventListener('storage', onStorage)
  window.clearInterval(pollTimer)
  sound.stop()
})

onMounted(async () => {
  void loadBranchSounds()
  try {
    const o = await getScanOptions()
    options.value = o.wilayah
    scope.value = o.scope
    if (o.today) date.value = o.today
    let saved: Partial<ScanSelection> | null = null
    try {
      saved = JSON.parse(localStorage.getItem(SEL_KEY) || 'null') as Partial<ScanSelection> | null
    } catch {
      saved = null
    }
    sel.value = initialSelection(options.value, scope.value, saved && typeof saved === 'object' ? saved : null)
  } catch (err) {
    optionsError.value = apiErrorMessage(err, 'loaderScan.loadFailed')
  } finally {
    optionsLoaded.value = true
  }
})
onBeforeUnmount(() => window.clearTimeout(itemsTimer))
</script>

<template>
  <div class="space-y-6">
    <div class="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h1 class="flex items-center gap-2 text-xl font-bold text-slate-900">
          <ScanLine :size="22" class="text-indigo-600" /> {{ t('loaderScan.title') }}
        </h1>
        <p class="mt-1 text-sm text-slate-500">{{ t('loaderScan.subtitle') }}</p>
      </div>
      <div class="flex flex-wrap gap-2">
        <router-link v-if="authStore.can('scan_resi.history')" :to="{ name: 'loader-scan-history' }" class="btn btn-secondary" data-testid="to-scan-history">
          <History :size="16" /> {{ t('loaderScanHistory.open') }}
        </router-link>
        <router-link v-if="authStore.can('loader.view')" :to="{ name: 'kodepos-loader' }" class="btn btn-secondary">
          <Wand2 :size="16" /> {{ t('loaderScan.toLoader') }}
        </router-link>
      </div>
    </div>

    <p v-if="optionsError" class="rounded-xl bg-rose-50 p-4 text-sm text-rose-700">{{ optionsError }}</p>

    <!-- 1. Wilayah → cabang (the important step) + today's date -->
    <section v-if="optionsLoaded && scope.mode === 'missing'" class="card flex items-start gap-3 border-2 border-rose-200 bg-rose-50 p-5 text-rose-800" data-testid="scan-scope-missing">
      <ShieldAlert :size="22" class="mt-0.5 shrink-0" />
      <div>
        <p class="text-base font-bold">{{ t('loaderScan.scopeMissingTitle') }}</p>
        <p class="mt-1 text-sm">{{ t('loaderScan.scopeMissing') }}</p>
      </div>
    </section>
    <section v-else class="card space-y-4 border-2 p-5" :class="cardVisible ? 'border-emerald-200' : 'border-indigo-200'" data-testid="scan-context">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h2 class="flex items-center gap-2 text-lg font-bold text-slate-900">
          <MapPin :size="20" class="text-indigo-600" /> {{ t('loaderScan.stepTitle') }}
        </h2>
        <span v-if="locked" class="inline-flex items-center gap-1 rounded-full bg-indigo-50 px-3 py-1 text-xs font-semibold text-indigo-700" data-testid="scan-leader-hub-badge">
          <Lock :size="12" /> {{ t('loaderScan.leaderHubBadge') }}
        </span>
      </div>
      <div class="grid gap-4 md:grid-cols-3">
        <div>
          <label class="mb-1.5 block text-base font-bold uppercase tracking-wide text-slate-800" for="scan-wilayah">{{ t('loaderScan.wilayah') }}</label>
          <div
            v-if="locked"
            class="flex h-14 items-center gap-2 rounded-xl border-2 border-indigo-300 bg-indigo-50 px-4 text-xl font-extrabold text-indigo-900"
            data-testid="scan-wilayah-locked"
            :title="t('loaderScan.wilayahLockedHint')"
          >
            <Lock :size="18" class="shrink-0 text-indigo-500" />
            <span class="truncate">{{ wilayahName || (scope.mode === 'scoped' ? scope.wilayahName : '') }}</span>
          </div>
          <select
            v-else
            id="scan-wilayah"
            class="input h-14 border-2 text-xl font-extrabold"
            :class="sel.wilayahId !== null ? 'border-indigo-400 text-indigo-900' : 'border-amber-300 text-slate-500'"
            data-testid="scan-wilayah"
            :value="sel.wilayahId ?? ''"
            @change="onWilayah"
          >
            <option value="">{{ t('loaderScan.chooseWilayah') }}</option>
            <option v-for="w in options" :key="w.id" :value="w.id">{{ w.name }}</option>
          </select>
          <p v-if="locked" class="mt-1 text-xs text-indigo-700">{{ t('loaderScan.wilayahLockedHint') }}</p>
        </div>
        <div>
          <label class="mb-1.5 block text-base font-bold uppercase tracking-wide text-slate-800" for="scan-cabang">{{ t('loaderScan.cabang') }}</label>
          <select
            id="scan-cabang"
            class="input h-14 border-2 text-xl font-extrabold"
            :class="sel.kotaId !== null ? 'border-indigo-400 text-indigo-900' : sel.wilayahId !== null ? 'border-amber-300 text-slate-500' : 'text-slate-400'"
            data-testid="scan-cabang"
            :value="sel.kotaId ?? ''"
            :disabled="sel.wilayahId === null"
            @change="onCabang"
          >
            <option value="">{{ sel.wilayahId === null ? t('loaderScan.chooseWilayahFirst') : t('loaderScan.chooseCabang') }}</option>
            <option v-for="c in cabangList" :key="c.id" :value="c.id">{{ c.name }}</option>
          </select>
        </div>
        <div>
          <label class="mb-1.5 block text-sm font-semibold text-slate-600" for="scan-date">{{ t('loaderScan.date') }}</label>
          <div class="relative">
            <CalendarDays :size="16" class="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              id="scan-date"
              type="text"
              readonly
              tabindex="-1"
              class="input pointer-events-none h-14 select-none bg-slate-50 pl-9 text-base text-slate-700"
              data-testid="scan-date"
              :data-date="date"
              :value="formatDate(`${date}T12:00:00`)"
              :aria-description="t('loaderScan.dateHint')"
            />
          </div>
          <p class="mt-1 text-xs text-slate-400">{{ t('loaderScan.dateHint') }}</p>
        </div>
      </div>
      <p v-if="sel.wilayahId !== null && !cabangList.length" class="text-sm font-medium text-amber-700">{{ t('loaderScan.noCabang') }}</p>
      <div v-if="!cardVisible" class="flex items-start gap-3 rounded-xl border border-amber-200 bg-amber-50 p-4 text-base font-medium text-amber-800" data-testid="scan-choose-hint">
        <Lock :size="20" class="mt-0.5 shrink-0" />
        <span>{{ sel.wilayahId === null ? t('loaderScan.blockWilayah') : t('loaderScan.blockCabang') }}</span>
      </div>
    </section>

    <div v-if="cardVisible" class="grid gap-6 xl:grid-cols-3">
      <!-- 2. Scan -->
      <section class="card space-y-4 p-5" data-testid="scan-card">
        <div class="flex items-center justify-between gap-2">
          <h2 class="section-title">{{ t('loaderScan.scanCard') }}</h2>
          <button
            type="button"
            class="btn btn-secondary px-2.5 py-1.5 text-xs"
            data-testid="scan-sound-toggle"
            :aria-pressed="muted"
            :title="muted ? t('loaderScan.soundOff') : t('loaderScan.soundOn')"
            @click="toggleMute"
          >
            <VolumeX v-if="muted" :size="16" />
            <Volume2 v-else :size="16" />
            {{ muted ? t('loaderScan.soundOff') : t('loaderScan.soundOn') }}
          </button>
        </div>
        <p class="flex flex-wrap items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-3 text-xl font-extrabold text-white" data-testid="scan-target">
          <MapPin :size="20" class="shrink-0" />
          <span>{{ wilayahName }}</span>
          <ChevronRight :size="20" class="shrink-0 opacity-70" />
          <span>{{ cabangName }}</span>
        </p>
        <div v-if="!muted" class="-mt-2 space-y-1.5">
          <p class="text-xs text-slate-500" data-testid="scan-sound-source" :data-source="hasRecording ? 'file' : 'speech'">
            {{ hasRecording ? t('loaderScan.soundRecording', { cabang: cabangName }) : t('loaderScan.soundVoice', { cabang: cabangName }) }}
          </p>
          <div class="flex flex-wrap gap-2">
            <button type="button" class="inline-flex items-center gap-1 rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-xs font-semibold text-emerald-700 hover:bg-emerald-100" data-testid="scan-sound-try-ok" @click="previewSuccess">
              <Play :size="12" /> {{ t('loaderScan.soundTryOk') }}
            </button>
            <button type="button" class="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1 text-xs font-semibold text-rose-700 hover:bg-rose-100" data-testid="scan-sound-try-fail" @click="previewFailure">
              <Play :size="12" /> {{ t('loaderScan.soundTryFail') }}
            </button>
          </div>
        </div>
        <div v-if="block" class="flex items-start gap-3 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800" data-testid="scan-blocked">
          <Lock :size="18" class="mt-0.5 shrink-0" />
          <span>{{ t(BLOCK_TEXT[block]) }}</span>
        </div>
        <div>
          <label class="label" for="scan-input">{{ t('loaderScan.scanLabel') }}</label>
          <input
            id="scan-input"
            ref="scanEl"
            v-model="scanInput"
            class="input font-mono text-base"
            data-testid="scan-input"
            autocomplete="off"
            inputmode="numeric"
            :placeholder="block ? t('loaderScan.scanLocked') : t('loaderScan.scanPlaceholder')"
            :disabled="Boolean(block)"
            @keydown.enter.prevent="onScanEnter"
          />
          <p class="mt-1 text-xs text-slate-400">{{ t('loaderScan.scanHint') }}</p>
        </div>
        <div>
          <button type="button" class="text-xs font-semibold text-indigo-600 hover:underline disabled:opacity-40" :disabled="Boolean(block)" data-testid="paste-toggle" @click="pasteOpen = !pasteOpen">
            {{ t('loaderScan.pasteToggle') }}
          </button>
          <div v-if="pasteOpen && !block" class="mt-2 space-y-2">
            <textarea v-model="pasteText" rows="5" class="input font-mono text-sm" data-testid="paste-input" :placeholder="t('loaderScan.pastePlaceholder')" />
            <button type="button" class="btn btn-primary w-full" data-testid="paste-submit" :disabled="!pasteText.trim()" @click="submitPaste">
              {{ t('loaderScan.pasteSubmit', { count: formatNumber(splitResi(pasteText).length) }) }}
            </button>
          </div>
        </div>
        <ul class="space-y-1.5" data-testid="scan-feedback" aria-live="polite">
          <li v-for="f in feedback" :key="f.key" class="flex items-start gap-2 rounded-lg border px-3 py-2 text-sm" :class="FB_CLASS[f.state]" :data-state="f.state" data-testid="scan-feedback-item">
            <CheckCircle2 v-if="f.state === 'ok'" :size="16" class="mt-0.5 shrink-0" />
            <AlertTriangle v-else-if="f.state === 'duplicate'" :size="16" class="mt-0.5 shrink-0" />
            <XCircle v-else-if="f.state !== 'pending'" :size="16" class="mt-0.5 shrink-0" />
            <ScanLine v-else :size="16" class="mt-0.5 shrink-0 animate-pulse" />
            <span class="min-w-0">
              <span class="block font-mono font-semibold">{{ f.resi }}</span>
              <span class="block text-xs">{{ feedbackText(f) }}</span>
            </span>
          </li>
        </ul>
      </section>

      <!-- 3. Recap: processed / not processed -->
      <section class="card space-y-4 p-5 xl:col-span-2" data-testid="scan-recap">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <h2 class="section-title">{{ t('loaderScan.recapCard') }}</h2>
          <div v-if="batch" class="flex flex-wrap gap-2">
            <LoadingButton v-if="canExport" class="btn btn-secondary" :loading="exportAction.pending" :disabled="!itemsTotal" data-testid="scan-export" @click="exportAction.run()">
              <Download :size="16" /> {{ t('loaderScan.export', { filter: t(FILTERS.find((f) => f.value === filter)!.label) }) }}
            </LoadingButton>
            <button
              v-if="canDelete && batch.counts.processed > 0 && !confirmDeleteAll"
              type="button"
              class="btn btn-secondary text-rose-600"
              data-testid="scan-delete-processed"
              @click="confirmDeleteAll = 'processed'; confirmClose = false"
            >
              <Trash2 :size="16" /> {{ t('loaderScan.deleteProcessed', { count: formatNumber(batch.counts.processed) }) }}
            </button>
            <button
              v-if="canDeleteUnprocessed && batch.counts.unprocessed > 0 && !confirmDeleteAll"
              type="button"
              class="btn btn-secondary text-rose-600"
              data-testid="scan-delete-unprocessed"
              @click="confirmDeleteAll = 'unprocessed'; confirmClose = false"
            >
              <Trash2 :size="16" /> {{ t('loaderScan.deleteUnprocessed', { count: formatNumber(batch.counts.unprocessed) }) }}
            </button>
            <template v-if="canScan">
              <LoadingButton v-if="batch.status === 'closed'" class="btn btn-secondary" :loading="closeAction.pending" data-testid="scan-reopen" @click="closeAction.run(false)">
                <RotateCcw :size="16" /> {{ t('loaderScan.reopen') }}
              </LoadingButton>
              <button v-else-if="!confirmClose" type="button" class="btn btn-primary" data-testid="scan-close" @click="confirmClose = true">
                <ClipboardList :size="16" /> {{ t('loaderScan.finish') }}
              </button>
            </template>
          </div>
        </div>
        <p class="-mt-2 text-xs text-slate-400">{{ t('loaderScan.processedHint') }}</p>

        <div v-if="confirmClose && batch" class="flex flex-wrap items-center gap-3 rounded-xl border border-indigo-200 bg-indigo-50 p-3 text-sm text-indigo-900" data-testid="scan-close-confirm">
          <span class="flex-1">{{ t('loaderScan.finishConfirm', { unprocessed: formatNumber(batch.counts.unprocessed) }) }}</span>
          <button type="button" class="btn btn-secondary" @click="confirmClose = false">{{ t('common.cancel') }}</button>
          <LoadingButton class="btn btn-primary" :loading="closeAction.pending" data-testid="scan-close-yes" @click="closeAction.run(true)">{{ t('loaderScan.finishYes') }}</LoadingButton>
        </div>

        <div v-if="confirmDeleteAll && batch" class="flex flex-wrap items-center gap-3 rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-900" data-testid="scan-delete-confirm">
          <span class="flex-1">{{
            confirmDeleteAll === 'processed'
              ? t('loaderScan.deleteConfirm', { count: formatNumber(batch.counts.processed) })
              : t('loaderScan.deleteUnprocessedConfirm', { count: formatNumber(batch.counts.unprocessed) })
          }}</span>
          <button type="button" class="btn btn-secondary" @click="confirmDeleteAll = null">{{ t('common.cancel') }}</button>
          <LoadingButton class="btn btn-danger" :loading="deleteAction.pending" data-testid="scan-delete-yes" @click="confirmDeleteAll && deleteAction.run(confirmDeleteAll)">
            <Trash2 :size="16" /> {{ t('loaderScan.deleteYes') }}
          </LoadingButton>
        </div>

        <p v-if="notice" class="rounded-lg px-3 py-2 text-sm" :class="notice.kind === 'error' ? 'bg-rose-50 text-rose-700' : notice.kind === 'success' ? 'bg-emerald-50 text-emerald-800' : 'bg-slate-100 text-slate-700'" data-testid="scan-notice">{{ notice.text }}</p>
        <p v-if="batchError" class="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">{{ batchError }}</p>

        <p v-if="!batch" class="py-10 text-center text-sm text-slate-400" data-testid="scan-no-batch">{{ t('loaderScan.recapEmpty') }}</p>
        <template v-else>
          <!-- Finished: what is (not) processed, at a glance -->
          <div
            v-if="batch.status === 'closed'"
            class="rounded-xl border p-4 text-sm"
            :class="batch.counts.unprocessed ? 'border-rose-200 bg-rose-50 text-rose-800' : 'border-emerald-200 bg-emerald-50 text-emerald-800'"
            data-testid="scan-closed-banner"
          >
            <p class="font-semibold">{{ t('loaderScan.closedTitle', { time: formatDateTime(batch.closedAt), name: batch.closedBy || '—' }) }}</p>
            <p class="mt-1">
              {{ batch.counts.unprocessed ? t('loaderScan.closedOpen', { processed: formatNumber(batch.counts.processed), unprocessed: formatNumber(batch.counts.unprocessed) }) : t('loaderScan.closedAllDone', { processed: formatNumber(batch.counts.processed) }) }}
            </p>
          </div>

          <div class="grid grid-cols-3 gap-3" data-testid="scan-counts">
            <div class="rounded-xl border border-slate-200 p-3">
              <p class="text-xs text-slate-500">{{ t('loaderScan.countScanned') }}</p>
              <p class="text-xl font-bold text-slate-900" data-testid="count-total">{{ formatNumber(batch.counts.total) }}</p>
            </div>
            <div class="rounded-xl border border-emerald-200 bg-emerald-50 p-3">
              <p class="text-xs text-emerald-700">{{ t('loaderScan.countProcessed') }}</p>
              <p class="text-xl font-bold text-emerald-800" data-testid="count-processed">{{ formatNumber(batch.counts.processed) }}</p>
            </div>
            <div class="rounded-xl border border-rose-200 bg-rose-50 p-3">
              <p class="text-xs text-rose-700">{{ t('loaderScan.countUnprocessed') }}</p>
              <p class="text-xl font-bold text-rose-800" data-testid="count-unprocessed">{{ formatNumber(batch.counts.unprocessed) }}</p>
            </div>
          </div>

          <div class="flex flex-wrap items-center gap-2">
            <div class="inline-flex overflow-hidden rounded-lg border border-slate-200 bg-slate-50 p-0.5" role="group" data-testid="scan-filter">
              <button
                v-for="f in FILTERS"
                :key="f.value"
                type="button"
                class="rounded-md px-3 py-1.5 text-xs font-semibold transition"
                :class="filter === f.value ? 'bg-white text-indigo-700 shadow-sm' : 'text-slate-500 hover:text-slate-800'"
                :aria-pressed="filter === f.value"
                :data-filter="f.value"
                @click="filter = f.value"
              >
                {{ t(f.label) }} ({{ formatNumber(filterCount(f.value)) }})
              </button>
            </div>
            <div class="relative ml-auto">
              <Search class="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" :size="15" />
              <input v-model="search" type="search" class="input py-1.5 pl-9 text-sm" :placeholder="t('loaderScan.searchResi')" :aria-label="t('loaderScan.searchResi')" />
            </div>
          </div>

          <div class="overflow-x-auto rounded-xl border border-slate-200">
            <table class="w-full text-left text-sm" data-testid="scan-table">
              <thead class="bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
                <tr>
                  <th class="px-3 py-2">{{ t('loaderScan.colResi') }}</th>
                  <th class="px-3 py-2">{{ t('loaderScan.colState') }}</th>
                  <th class="px-3 py-2">{{ t('loaderScan.colScannedAt') }}</th>
                  <th class="px-3 py-2">{{ t('loaderScan.colScannedBy') }}</th>
                  <th class="px-3 py-2">{{ t('loaderScan.colProcessed') }}</th>
                  <th v-if="showDeleteCol" class="w-px px-3 py-2"><span class="sr-only">{{ t('loaderScan.deleteRow') }}</span></th>
                </tr>
              </thead>
              <tbody>
                <tr v-if="!items.length">
                  <td :colspan="showDeleteCol ? 6 : 5" class="px-3 py-8 text-center text-slate-400">{{ itemsLoading ? t('common.loading') : t('loaderScan.noRows') }}</td>
                </tr>
                <tr v-for="it in items" :key="it.id" class="border-t border-slate-100" :data-resi="it.resi" :data-state="it.state" data-testid="scan-row">
                  <td class="px-3 py-2 font-mono">{{ it.resi }}</td>
                  <td class="px-3 py-2">
                    <span class="rounded-full px-2 py-0.5 text-xs font-semibold" :class="it.state === 'processed' ? 'bg-emerald-100 text-emerald-800' : 'bg-rose-100 text-rose-700'">
                      {{ it.state === 'processed' ? t('loaderScan.stateProcessed') : t('loaderScan.stateUnprocessed') }}
                    </span>
                    <span v-if="it.scanCount > 1" class="ml-1 text-xs text-slate-400">{{ t('loaderScan.scannedTimes', { count: formatNumber(it.scanCount) }) }}</span>
                  </td>
                  <td class="px-3 py-2 text-slate-600">{{ it.scannedAt ? formatDateTime(it.scannedAt, { seconds: true }) : '—' }}</td>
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
                      <span v-if="confirmDeleteId === it.id" class="inline-flex items-center gap-1" data-testid="scan-row-delete-confirm">
                        <button type="button" class="btn btn-ghost px-2 py-1 text-xs" @click="confirmDeleteId = null">{{ t('common.cancel') }}</button>
                        <LoadingButton class="btn btn-danger px-2 py-1 text-xs" :loading="deleteAction.pending" data-testid="scan-row-delete-yes" @click="deleteAction.run(it.state === 'processed' ? 'processed' : 'unprocessed', it.id)">
                          {{ t('loaderScan.deleteRowYes') }}
                        </LoadingButton>
                      </span>
                      <button
                        v-else
                        type="button"
                        class="btn btn-ghost px-2 py-1 text-rose-600"
                        :title="t(it.state === 'processed' ? 'loaderScan.deleteRow' : 'loaderScan.deleteRowUnprocessed')"
                        :aria-label="t(it.state === 'processed' ? 'loaderScan.deleteRow' : 'loaderScan.deleteRowUnprocessed')"
                        data-testid="scan-row-delete"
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
          <div v-if="pages > 1" class="flex items-center justify-end gap-2 text-sm">
            <button type="button" class="btn btn-secondary px-3 py-1" :disabled="page <= 1" @click="page--">‹</button>
            <span class="text-slate-500">{{ t('loaderScan.pageOf', { page: formatNumber(page), pages: formatNumber(pages) }) }}</span>
            <button type="button" class="btn btn-secondary px-3 py-1" :disabled="page >= pages" @click="page++">›</button>
          </div>
        </template>
      </section>
    </div>
  </div>
</template>
