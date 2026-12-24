<script setup lang="ts">
/**
 * Data Warrior picker as a file manager (second step of the upload modal,
 * UploadSourceDialog) — same interaction as the Data Warrior Move dialog:
 *
 *  header   Up one level · breadcrumb from Root · search (this folder and
 *           below) · "compatible formats only" · sort
 *  body     sub-folders first (click / double-click to open), then the files of
 *           the folder (icon, name, size, updated, format badge); click a file
 *           to select it, double-click to use it at once
 *  footer   location badge + selected file · Komputer Lokal (quick switch) ·
 *           Batal · Gunakan File Ini
 *
 * Only folders leading to a file the user may download are listed, and only
 * files of folders with can_view + can_download (server/dataWarriorSource.js
 * browseFolder / listFiles). A file with another format or over the module's
 * limit is shown but cannot be chosen; the server checks the same again when
 * the file is used.
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { AlertTriangle, ArrowUp, CheckCircle2, ChevronRight, Folder, FolderOpen, HardDrive, Home, Loader2, Lock, RefreshCw, Search } from 'lucide-vue-next'
import { formatNumber, t } from '../../i18n'
import { apiErrorMessage } from '../../i18n/systemMessages'
import { formatBytes, formatDate } from '../../lib/storageApi'
import FileIcon from '../storage/FileIcon.vue'
import { browseDw, extLabel, listDwFiles, type DwBrowseFolder, type DwBrowseResult, type DwCrumb, type DwFile } from '../../lib/dataWarriorSource'

const props = withDefaults(defineProps<{ exts: string[]; maxMb?: number | null; confirmText?: string; showCancel?: boolean; allowLocal?: boolean }>(), {
  maxMb: null,
  confirmText: '',
  showCancel: true,
  allowLocal: false,
})
const emit = defineEmits<{ (e: 'select', file: DwFile): void; (e: 'cancel'): void; (e: 'local'): void }>()

const PAGE_SIZE = 50
/** The last folder opened, so the next upload starts there (this tab only). */
const LAST_KEY = 'axcore.dwPicker.folder'

const folderId = ref<number | null>(readLast())
const search = ref('')
const compatibleOnly = ref(true)
const sort = ref<'name' | 'updated' | 'size'>('name')
const page = ref(1)

const view = ref<DwBrowseResult | null>(null)
const results = ref<DwFile[]>([])
const resultTotal = ref(0)
const loading = ref(false)
const loadedOnce = ref(false)
const error = ref('')
const selected = ref<DwFile | null>(null)

const searching = computed(() => search.value.trim().length > 0)
const crumbs = computed<DwCrumb[]>(() => view.value?.breadcrumb || [])
const subfolders = computed<DwBrowseFolder[]>(() => (searching.value ? [] : view.value?.folders || []))
const files = computed<DwFile[]>(() => (searching.value ? results.value : view.value?.files || []))
const total = computed(() => (searching.value ? resultTotal.value : view.value?.total || 0))
const pages = computed(() => Math.max(1, Math.ceil(total.value / PAGE_SIZE)))
const locationText = computed(() => [t('storage.mvRoot'), ...crumbs.value.map((c) => c.name)].join(' / '))
const noDownloadHere = computed(() => !searching.value && view.value?.folder && !view.value.folder.canDownload)
const isEmpty = computed(() => loadedOnce.value && !error.value && !subfolders.value.length && !files.value.length)
const emptyText = computed(() => {
  if (searching.value) return t('upload.empty')
  if (folderId.value === null) return t('upload.noFolders')
  return t('upload.emptyFolder')
})
const usable = (f: DwFile): boolean => f.compatible && f.withinLimit

function readLast(): number | null {
  try {
    const v = Number(sessionStorage.getItem(LAST_KEY))
    return Number.isInteger(v) && v > 0 ? v : null
  } catch {
    return null
  }
}
function saveLast(id: number | null): void {
  try {
    if (id) sessionStorage.setItem(LAST_KEY, String(id))
    else sessionStorage.removeItem(LAST_KEY)
  } catch {
    /* storage off: start at Root next time */
  }
}

let seq = 0
async function load(): Promise<void> {
  const mine = ++seq
  loading.value = true
  error.value = ''
  try {
    const common = { exts: props.exts, compatibleOnly: compatibleOnly.value, limitMb: props.maxMb, sort: sort.value, page: page.value, pageSize: PAGE_SIZE }
    if (searching.value) {
      const r = await listDwFiles({ ...common, search: search.value, folderId: folderId.value })
      if (mine !== seq) return
      results.value = r.files
      resultTotal.value = r.total
    } else {
      let r: DwBrowseResult
      try {
        r = await browseDw({ ...common, folderId: folderId.value })
      } catch (err) {
        // The remembered folder is gone or no longer allowed: start at Root.
        const status = (err as { response?: { status?: number } })?.response?.status
        if (folderId.value === null || (status !== 403 && status !== 404)) throw err
        folderId.value = null
        saveLast(null)
        r = await browseDw({ ...common, folderId: null })
      }
      if (mine !== seq) return
      view.value = r
    }
  } catch (err) {
    if (mine === seq) error.value = apiErrorMessage(err, 'upload.error')
  } finally {
    if (mine === seq) {
      loading.value = false
      loadedOnce.value = true
    }
  }
}

function open(id: number | null): void {
  if (loading.value && id === folderId.value) return
  search.value = ''
  page.value = 1
  folderId.value = id
  saveLast(id)
  void load()
}
function up(): void {
  if (folderId.value === null) return
  const c = crumbs.value
  open(c.length > 1 ? c[c.length - 2].id : null)
}

let timer: ReturnType<typeof setTimeout> | null = null
watch(search, () => {
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => {
    page.value = 1
    void load()
  }, 300)
})
watch([compatibleOnly, sort], () => {
  page.value = 1
  void load()
})
watch(page, () => void load())
onMounted(load)
onBeforeUnmount(() => {
  if (timer) clearTimeout(timer)
})

function choose(f: DwFile): void {
  if (usable(f)) selected.value = f
}
function useNow(f: DwFile): void {
  if (!usable(f)) return
  selected.value = f
  emit('select', f)
}
function confirm(): void {
  if (selected.value) emit('select', selected.value)
}
</script>

<template>
  <div class="flex min-h-0 flex-col gap-3" data-testid="dw-picker">
    <!-- Header: Up · breadcrumb · search -->
    <div class="flex flex-wrap items-center gap-2">
      <button
        type="button"
        class="btn btn-secondary px-2.5 py-1.5 text-xs"
        :disabled="folderId === null || loading"
        :title="t('upload.up')"
        data-testid="dw-picker-up"
        @click="up"
      >
        <ArrowUp :size="15" /> {{ t('upload.up') }}
      </button>
      <nav class="flex min-w-0 flex-1 flex-wrap items-center gap-0.5 rounded-xl bg-slate-50 px-2 py-1.5 text-sm" :aria-label="t('upload.location')" data-testid="dw-picker-breadcrumb">
        <button
          type="button"
          class="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 hover:bg-white"
          :class="folderId === null ? 'font-semibold text-slate-900' : 'text-brand-700'"
          data-testid="dw-crumb"
          data-crumb-id="root"
          @click="open(null)"
        >
          <Home :size="14" /> {{ t('storage.mvRoot') }}
        </button>
        <template v-for="(c, i) in crumbs" :key="c.id">
          <ChevronRight :size="14" class="shrink-0 text-slate-400" />
          <button
            type="button"
            class="max-w-[12rem] truncate rounded-md px-1.5 py-0.5 hover:bg-white"
            :class="i === crumbs.length - 1 ? 'font-semibold text-slate-900' : 'text-brand-700'"
            :title="c.name"
            :data-crumb-id="c.id"
            data-testid="dw-crumb"
            @click="open(c.id)"
          >
            {{ c.name }}
          </button>
        </template>
      </nav>
      <label class="relative w-full sm:w-64">
        <span class="sr-only">{{ t('upload.search') }}</span>
        <Search :size="15" class="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
        <input v-model="search" type="search" class="input py-1.5 pl-9 text-sm" :placeholder="folderId === null ? t('upload.search') : t('upload.searchHere')" data-testid="dw-picker-search" />
      </label>
    </div>

    <!-- Filters -->
    <div class="flex flex-wrap items-center justify-between gap-3 text-xs text-slate-600">
      <label class="flex items-center gap-1.5">
        <input v-model="compatibleOnly" type="checkbox" class="h-3.5 w-3.5 rounded border-slate-300" data-testid="dw-picker-compatible" />
        {{ t('upload.compatibleOnly') }} ({{ extLabel(exts) }})<template v-if="maxMb"> · {{ t('upload.upToMb', { mb: maxMb }) }}</template>
      </label>
      <label class="flex items-center gap-1.5">
        {{ t('upload.sort') }}
        <select v-model="sort" class="input w-auto py-1 text-xs" data-testid="dw-picker-sort">
          <option value="name">{{ t('upload.sortName') }}</option>
          <option value="updated">{{ t('upload.sortUpdated') }}</option>
          <option value="size">{{ t('upload.sortSize') }}</option>
        </select>
      </label>
    </div>

    <!-- Body -->
    <div class="relative min-h-[16rem] overflow-hidden rounded-xl border border-slate-200" :aria-busy="loading">
      <div v-if="loading" class="absolute inset-0 z-10 flex items-start justify-center bg-white/60 pt-12" role="status" aria-live="polite" data-testid="dw-picker-loading">
        <span class="inline-flex items-center gap-2 rounded-full bg-white px-4 py-2 text-sm font-semibold text-brand-800 shadow-md ring-1 ring-brand-200">
          <Loader2 :size="16" class="animate-spin text-brand-600" /> {{ t('upload.loading') }}
        </span>
      </div>

      <div class="hidden grid-cols-[minmax(0,1fr)_6rem_9rem_8rem] gap-3 border-b border-slate-100 bg-slate-50 px-3 py-2 text-[11px] font-semibold uppercase tracking-wide text-slate-500 sm:grid">
        <span>{{ t('upload.colName') }}</span>
        <span class="text-right">{{ t('upload.colSize') }}</span>
        <span>{{ t('upload.colUpdated') }}</span>
        <span class="text-right">{{ t('upload.colFormat') }}</span>
      </div>

      <p v-if="searching && !error" class="border-b border-slate-100 bg-brand-50/50 px-3 py-1.5 text-xs text-brand-800" data-testid="dw-picker-search-note">
        {{ t('upload.searchIn', { path: locationText }) }}
      </p>
      <p v-if="noDownloadHere" class="flex items-center gap-1.5 border-b border-amber-100 bg-amber-50 px-3 py-1.5 text-xs text-amber-800" data-testid="dw-picker-no-download">
        <Lock :size="13" /> {{ t('upload.noDownloadHere') }}
      </p>

      <div v-if="error" class="flex flex-col items-center gap-2 px-4 py-10 text-center" data-testid="dw-picker-error">
        <AlertTriangle :size="22" class="text-rose-500" />
        <p class="text-sm text-rose-700">{{ error }}</p>
        <button type="button" class="btn btn-secondary px-3 py-1.5 text-xs" @click="load"><RefreshCw :size="14" /> {{ t('upload.retry') }}</button>
      </div>
      <div v-else-if="isEmpty" class="flex flex-col items-center gap-2 px-4 py-10 text-center" data-testid="dw-picker-empty">
        <FolderOpen :size="24" class="text-slate-400" />
        <p class="max-w-md text-sm text-slate-500">{{ emptyText }}</p>
      </div>
      <ul v-else class="max-h-[22rem] divide-y divide-slate-100 overflow-y-auto transition-opacity" :class="loading ? 'opacity-40' : ''" role="listbox" :aria-label="t('upload.pickerTitle')">
        <li v-for="f in subfolders" :key="`d${f.id}`">
          <button
            type="button"
            class="grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-3 px-3 py-2 text-left hover:bg-slate-50 sm:grid-cols-[minmax(0,1fr)_6rem_9rem_8rem]"
            :title="t('upload.openFolder', { name: f.name })"
            :data-folder-id="f.id"
            data-testid="dw-picker-folder-item"
            @click="open(f.id)"
          >
            <span class="flex min-w-0 items-center gap-2.5">
              <span class="inline-flex shrink-0 items-center justify-center rounded-lg bg-amber-50 p-1.5 text-amber-600"><Folder :size="18" /></span>
              <span class="truncate text-sm font-medium text-slate-800">{{ f.name }}</span>
            </span>
            <span class="hidden text-right text-xs text-slate-500 sm:block">{{ t('upload.folderFiles', { count: formatNumber(f.fileCount) }) }}</span>
            <span class="hidden text-xs text-slate-500 sm:block">{{ f.updatedAt ? formatDate(f.updatedAt) : '—' }}</span>
            <span class="flex justify-end"><ChevronRight :size="16" class="text-slate-400" /></span>
          </button>
        </li>
        <li v-for="f in files" :key="`f${f.id}`">
          <button
            type="button"
            role="option"
            :aria-selected="selected?.id === f.id"
            :aria-disabled="!usable(f)"
            class="grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-3 px-3 py-2 text-left sm:grid-cols-[minmax(0,1fr)_6rem_9rem_8rem]"
            :class="[selected?.id === f.id ? 'bg-brand-50 ring-1 ring-inset ring-brand-300' : usable(f) ? 'hover:bg-slate-50' : 'cursor-not-allowed opacity-60']"
            :data-file-id="f.id"
            data-testid="dw-picker-item"
            @click="choose(f)"
            @dblclick="useNow(f)"
          >
            <span class="flex min-w-0 items-center gap-2.5">
              <FileIcon :extension="f.ext" class="shrink-0" />
              <span class="min-w-0">
                <span class="block truncate text-sm font-medium text-slate-800" data-testid="dw-picker-name">{{ f.name }}</span>
                <span class="block truncate text-[11px] text-slate-500">
                  <template v-if="searching">{{ f.folderPath }}</template>
                  <template v-else-if="f.uploadedBy">{{ t('upload.by', { name: f.uploadedBy }) }}</template>
                  <span class="sm:hidden"> · {{ formatBytes(f.size) }}</span>
                </span>
              </span>
            </span>
            <span class="hidden text-right text-xs tabular-nums text-slate-600 sm:block">{{ formatBytes(f.size) }}</span>
            <span class="hidden text-xs text-slate-500 sm:block">{{ formatDate(f.updatedAt) }}</span>
            <span class="flex flex-col items-end gap-1">
              <span
                class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold"
                :class="f.compatible ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-600'"
                data-testid="dw-picker-compat"
              >
                <CheckCircle2 v-if="f.compatible" :size="12" />{{ f.compatible ? t('upload.compatible') : t('upload.incompatible') }}
              </span>
              <span v-if="!f.withinLimit && maxMb" class="rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-800">{{ t('upload.tooLarge', { mb: maxMb }) }}</span>
            </span>
          </button>
        </li>
      </ul>
    </div>

    <div class="flex items-center justify-between gap-2 text-xs text-slate-500">
      <span data-testid="dw-picker-total">{{ subfolders.length ? t('upload.totalFolders', { folders: formatNumber(subfolders.length), count: formatNumber(total) }) : t('upload.total', { count: formatNumber(total) }) }}</span>
      <span v-if="pages > 1" class="flex items-center gap-2">
        <button type="button" class="btn btn-secondary btn-sm" :disabled="loading || page <= 1" @click="page--">{{ t('common.prev') }}</button>
        <span>{{ page }} / {{ pages }}</span>
        <button type="button" class="btn btn-secondary btn-sm" :disabled="loading || page >= pages" @click="page++">{{ t('common.next') }}</button>
      </span>
    </div>

    <!-- Footer: location + selection · actions -->
    <div class="flex flex-col gap-3 border-t border-slate-100 pt-3 sm:flex-row sm:items-center sm:justify-between">
      <div class="min-w-0 space-y-1 text-xs">
        <div class="flex min-w-0 items-center gap-1.5">
          <span class="inline-flex shrink-0 items-center gap-1 rounded-full bg-slate-100 px-2 py-0.5 font-semibold text-slate-700"><FolderOpen :size="12" /> {{ t('upload.location') }}</span>
          <span class="truncate text-slate-600" :title="locationText" data-testid="dw-picker-path">{{ locationText }}</span>
        </div>
        <div class="flex min-w-0 items-center gap-1.5">
          <span class="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 font-semibold" :class="selected ? 'bg-brand-50 text-brand-700' : 'bg-slate-100 text-slate-500'">
            <CheckCircle2 :size="12" /> {{ t('upload.fileLabel') }}
          </span>
          <span class="truncate" :class="selected ? 'font-medium text-slate-800' : 'text-slate-400'" :title="selected ? `${selected.folderPath} / ${selected.name}` : undefined" data-testid="dw-picker-selected">
            {{ selected ? `${selected.name} · ${formatBytes(selected.size)}` : t('upload.noSelection') }}
          </span>
        </div>
      </div>
      <div class="flex shrink-0 flex-wrap items-center justify-end gap-2">
        <button v-if="allowLocal" type="button" class="btn btn-secondary px-3 py-1.5 text-sm" data-testid="dw-picker-local" @click="emit('local')">
          <HardDrive :size="15" /> {{ t('upload.sourceLocal') }}
        </button>
        <button v-if="showCancel" type="button" class="btn btn-secondary px-3 py-1.5 text-sm" data-testid="dw-picker-cancel" @click="emit('cancel')">{{ t('common.cancel') }}</button>
        <button type="button" class="btn btn-primary px-3 py-1.5 text-sm" :disabled="!selected" data-testid="dw-picker-use" @click="confirm">
          {{ confirmText || t('upload.use') }}
        </button>
      </div>
    </div>
  </div>
</template>
