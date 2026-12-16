<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { isAxiosError, isCancel } from 'axios'
import { AlertTriangle, CheckCircle2, Download, FileArchive, FileImage } from 'lucide-vue-next'
import { discardPdfJob, downloadPdfJob, getPdfConverter, getPdfJob, startPdfJob, type PdfJob } from '../lib/pdfConverterApi'
import { formatBytes } from '../lib/storageApi'
import { formatNumber, intlLocale, locale, t } from '../i18n'
import { apiErrorMessage, localizeMessage } from '../i18n/systemMessages'

/**
 * ZIP PDF → JPG: upload a ZIP → the server converts its PDFs → download a new
 * ZIP. The job runs on the server, so leaving or reloading the page is fine:
 * the current job is loaded again when the page opens.
 */
const POLL_MS = 1000

const maxBytes = ref(100 * 1024 * 1024)
const file = ref<File | null>(null)
const job = ref<PdfJob | null>(null)
const uploadPct = ref<number | null>(null)
const dragging = ref(false)
const error = ref('')
const notice = ref('')
const input = ref<HTMLInputElement | null>(null)
let upload: AbortController | null = null
let timer = 0
let alive = true

const maxMb = computed(() => Math.round(maxBytes.value / 1048576))
const working = computed(() => uploadPct.value !== null || job.value?.status === 'queued' || job.value?.status === 'running')
const pct = computed(() => {
  if (uploadPct.value !== null) return uploadPct.value
  const p = job.value?.progress
  return p?.total ? Math.round((p.done / p.total) * 100) : 0
})
const statusText = computed(() => {
  if (uploadPct.value !== null) return t('pdfConverter.uploading', { pct: uploadPct.value })
  if (!job.value || job.value.status === 'queued') return t('pdfConverter.queued')
  const p = job.value.progress
  return t('pdfConverter.running', { done: formatNumber(Math.min(p.done + 1, p.total)), total: formatNumber(p.total), pages: formatNumber(p.pages) })
})
const jobError = computed(() => (job.value?.status === 'failed' && job.value.error ? localizeMessage(job.value.error.message) : ''))
const expiresTime = computed(() =>
  job.value?.expiresAt ? new Date(job.value.expiresAt).toLocaleTimeString(intlLocale(), { hour: '2-digit', minute: '2-digit' }) : ''
)

/** Follows the job while it runs, and while a download may still be going on. */
function poll(): void {
  window.clearTimeout(timer)
  if (!alive || !job.value || !['queued', 'running', 'done'].includes(job.value.status)) return
  timer = window.setTimeout(async () => {
    const id = job.value?.id
    if (!id) return
    try {
      const next = await getPdfJob(id)
      if (job.value?.id === id) job.value = next
      if (error.value === t('pdfConverter.loadFailed')) error.value = ''
    } catch (err) {
      if (job.value?.id !== id) return
      if (isAxiosError(err) && err.response?.status === 404) {
        job.value = null // the server was restarted
        error.value = apiErrorMessage(err, 'pdfConverter.failed')
        return
      }
      error.value = t('pdfConverter.loadFailed')
    }
    poll()
  }, job.value.status === 'done' ? POLL_MS * 3 : POLL_MS)
}

onMounted(async () => {
  try {
    const state = await getPdfConverter()
    maxBytes.value = state.maxUploadBytes
    if (!job.value && !working.value) job.value = state.job
    poll()
  } catch (err) {
    error.value = apiErrorMessage(err, 'pdfConverter.loadFailed')
  }
})
onBeforeUnmount(() => {
  alive = false
  window.clearTimeout(timer)
  upload?.abort()
})

function choose(f: File | undefined): void {
  if (!f || working.value) return
  error.value = ''
  notice.value = ''
  file.value = null
  if (!/\.zip$/i.test(f.name)) error.value = t('pdfConverter.onlyZip')
  else if (f.size > maxBytes.value) error.value = t('pdfConverter.tooLarge', { mb: maxMb.value })
  else file.value = f
}
function onPick(e: Event): void {
  const el = e.target as HTMLInputElement
  choose(el.files?.[0])
  el.value = ''
}
function onDrop(e: DragEvent): void {
  dragging.value = false
  choose(e.dataTransfer?.files?.[0])
}

async function convert(): Promise<void> {
  if (!file.value || working.value) return
  error.value = ''
  notice.value = ''
  job.value = null
  uploadPct.value = 0
  upload = new AbortController()
  try {
    job.value = await startPdfJob(file.value, locale.value, (p) => { uploadPct.value = p }, upload.signal)
    file.value = null
    poll()
  } catch (err) {
    if (isCancel(err)) notice.value = t('pdfConverter.cancelled')
    else error.value = apiErrorMessage(err, 'pdfConverter.failed')
  } finally {
    uploadPct.value = null
    upload = null
  }
}
async function cancel(): Promise<void> {
  if (upload) return upload.abort()
  if (await discard()) notice.value = t('pdfConverter.cancelled')
}
async function discard(): Promise<boolean> {
  const current = job.value
  if (!current) return false
  window.clearTimeout(timer)
  job.value = null
  error.value = ''
  try {
    await discardPdfJob(current.id)
    return true
  } catch (err) {
    if (isAxiosError(err) && err.response?.status === 404) return true
    job.value = current
    error.value = apiErrorMessage(err, 'pdfConverter.loadFailed')
    poll()
    return false
  }
}
function download(): void {
  if (!job.value) return
  downloadPdfJob(job.value)
  poll()
}
</script>

<template>
  <div class="mx-auto max-w-3xl space-y-5">
    <header>
      <h1 class="text-2xl font-bold text-slate-900">{{ t('pdfConverter.title') }}</h1>
      <p class="mt-1 text-sm text-slate-500">{{ t('pdfConverter.subtitle') }}</p>
    </header>

    <section class="card space-y-4 p-5">
      <!-- Upload / conversion running -->
      <div v-if="working" class="space-y-3 py-4" data-testid="pdf-progress">
        <p class="text-sm font-medium text-slate-800" role="status">{{ statusText }}</p>
        <div class="h-2 overflow-hidden rounded-full bg-slate-100" role="progressbar" :aria-valuenow="pct" aria-valuemin="0" aria-valuemax="100" :aria-label="statusText">
          <div class="h-full rounded-full bg-indigo-500 transition-all" :style="{ width: `${pct}%` }" />
        </div>
        <button type="button" class="btn btn-secondary" data-testid="pdf-cancel" @click="cancel">{{ t('pdfConverter.cancel') }}</button>
      </div>

      <!-- Result -->
      <div v-else-if="job && job.status === 'done' && job.result" class="space-y-4" data-testid="pdf-result">
        <div class="flex items-start gap-3">
          <CheckCircle2 :size="22" class="mt-0.5 shrink-0 text-emerald-600" />
          <div class="min-w-0">
            <p class="font-semibold text-slate-900">{{ t('pdfConverter.doneTitle') }}</p>
            <p class="truncate text-sm text-slate-700" :title="job.outputName">{{ job.outputName }}</p>
            <p class="text-sm text-slate-500">
              {{ t('pdfConverter.doneBody', { converted: formatNumber(job.result.converted), pdfs: formatNumber(job.result.pdfs), pages: formatNumber(job.result.pages), size: formatBytes(job.result.bytes) }) }}
            </p>
          </div>
        </div>
        <div v-if="job.result.failed.length" class="rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-900" data-testid="pdf-failed-files">
          <p class="flex items-center gap-2 font-medium"><AlertTriangle :size="16" /> {{ t('pdfConverter.failedTitle', { count: formatNumber(job.result.failed.length) }) }}</p>
          <p class="mt-0.5 text-xs">{{ t('pdfConverter.failedBody') }}</p>
          <ul class="mt-2 max-h-40 space-y-0.5 overflow-y-auto text-xs">
            <li v-for="f in job.result.failed" :key="f.name" class="break-all">
              {{ f.name }} — {{ t(f.reason === 'password' ? 'pdfConverter.reasonPassword' : 'pdfConverter.reasonDamaged') }}
            </li>
          </ul>
        </div>
        <div class="flex flex-wrap gap-3">
          <button type="button" class="btn btn-primary" data-testid="pdf-download" @click="download"><Download :size="16" /> {{ t('pdfConverter.download') }}</button>
          <button type="button" class="btn btn-secondary" data-testid="pdf-another" @click="discard">{{ t('pdfConverter.another') }}</button>
        </div>
        <p class="text-xs text-slate-500">{{ t('pdfConverter.expires', { time: expiresTime }) }}</p>
      </div>

      <!-- Choose a file -->
      <template v-else>
        <p v-if="job?.status === 'downloaded'" class="rounded-xl bg-emerald-50 px-3 py-2 text-sm text-emerald-800" role="status" data-testid="pdf-downloaded">{{ t('pdfConverter.downloaded') }}</p>
        <p v-else-if="job?.status === 'expired'" class="rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-900" role="status">{{ t('pdfConverter.expired') }}</p>
        <button
          type="button"
          class="flex w-full flex-col items-center gap-2 rounded-2xl border-2 border-dashed px-4 py-10 text-center transition"
          :class="dragging ? 'border-indigo-500 bg-indigo-50' : 'border-slate-300 bg-slate-50 hover:bg-slate-100'"
          data-testid="pdf-drop"
          @click="input?.click()"
          @dragover.prevent="dragging = true"
          @dragleave.prevent="dragging = false"
          @drop.prevent="onDrop"
        >
          <FileArchive :size="28" class="text-indigo-500" />
          <span class="max-w-full truncate text-sm font-medium text-slate-800" data-testid="pdf-file-name">{{ file ? file.name : t('pdfConverter.choose') }}</span>
          <span class="text-xs text-slate-500">{{ file ? formatBytes(file.size) : t('pdfConverter.drop', { mb: maxMb }) }}</span>
        </button>
        <input ref="input" type="file" accept=".zip,application/zip,application/x-zip-compressed" class="hidden" data-testid="pdf-file" @change="onPick" />
        <div class="flex flex-wrap items-center gap-3">
          <button type="button" class="btn btn-primary" :disabled="!file" data-testid="pdf-convert" @click="convert"><FileImage :size="16" /> {{ t('pdfConverter.convert') }}</button>
          <p class="min-w-0 flex-1 text-xs text-slate-500">{{ t('pdfConverter.naming') }}</p>
        </div>
      </template>

      <p v-if="error || jobError" class="rounded-xl bg-rose-50 px-3 py-2 text-sm text-rose-700" role="alert" data-testid="pdf-error">{{ error || jobError }}</p>
      <p v-else-if="notice" class="rounded-xl bg-slate-100 px-3 py-2 text-sm text-slate-700" role="status">{{ notice }}</p>
    </section>
  </div>
</template>
