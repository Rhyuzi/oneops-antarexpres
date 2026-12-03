<script setup lang="ts">
/**
 * PUBLIC employee self-service detail form (no login) — /form-karyawan.
 * 1. Search your name (≥ 3 characters) or NIK in the employee master.
 * 2. Confirm it is you by typing your full NIK (the result list shows it masked).
 * 3. Fill the details + KTP / KK photo (camera or file, phone or laptop).
 * 4. Done — the form locks; changes go through the admin ("reopen").
 * Somebody who already submitted sees "already filled in" right after choosing
 * their name (no NIK step, no form); the server issues no token for them either.
 * KTP / KK: photo or PDF, max 2 MB each — checked when the file is chosen
 * (after the automatic reduction of large photos) and again by the server.
 * Responsive: one column on phones, two on laptops. Server: /api/public/employee-detail.
 */
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { Camera, CheckCircle2, FileImage, IdCard, Search, ShieldCheck, Upload } from 'lucide-vue-next'
import LanguageSwitcher from '../components/LanguageSwitcher.vue'
import LoadingButton from '../components/LoadingButton.vue'
import { useAsyncAction } from '../composables/useAsyncAction'
import { formatDateTime, t, type MessageKey } from '../i18n'
import { apiErrorMessage } from '../i18n/systemMessages'
import type { FilePayload } from '../lib/loaderApi'
import {
  BANK_ACCOUNT_LENGTH,
  STATUS_PERKAWINAN,
  photoToPayload,
  searchEmployees,
  submitDetail,
  verifyEmployee,
  type DetailField,
  type DetailForm,
  type SearchResult,
  type VerifiedEmployee,
} from '../lib/employeeDetailApi'

type Step = 'search' | 'confirm' | 'blocked' | 'form' | 'done'
const step = ref<Step>('search')
const error = ref('')

// --- 1. search ---------------------------------------------------------------------------
const q = ref('')
const results = ref<SearchResult[] | null>(null)
const search = useAsyncAction(async (): Promise<void> => {
  error.value = ''
  if (q.value.trim().length < 3) return void (error.value = t('employeeForm.searchTooShort'))
  try {
    results.value = await searchEmployees(q.value.trim())
  } catch (err) {
    results.value = null
    error.value = apiErrorMessage(err, 'employeeForm.failed')
  }
})

// --- 2. confirm with the full NIK -----------------------------------------------------------
const chosen = ref<SearchResult | null>(null)
const nik = ref('')
const verified = ref<VerifiedEmployee | null>(null)
function choose(r: SearchResult): void {
  chosen.value = r
  nik.value = ''
  error.value = ''
  // Already submitted: nothing to fill in — say so straight away.
  step.value = r.status === 'filled' ? 'blocked' : 'confirm'
}
const verify = useAsyncAction(async (): Promise<void> => {
  if (!chosen.value) return
  error.value = ''
  if (!nik.value.trim()) return void (error.value = t('employeeForm.nikRequired'))
  try {
    verified.value = await verifyEmployee(chosen.value.id, nik.value.trim())
    step.value = 'form'
  } catch (err) {
    error.value = apiErrorMessage(err, 'employeeForm.failed')
  }
})
function restart(): void {
  step.value = 'search'
  chosen.value = null
  verified.value = null
  nik.value = ''
  error.value = ''
  Object.assign(form, emptyForm())
  for (const k of ['ktp', 'kk'] as const) setPhoto(k, null)
  Object.keys(fieldErrors).forEach((k) => delete fieldErrors[k as DetailField])
}

// --- 3. form -------------------------------------------------------------------------------
const emptyForm = (): DetailForm => ({ alamat: '', kecamatan: '', kabupaten: '', email: '', nomor_wa: '', status_perkawinan: '', jumlah_tanggungan: '', bank: '', no_rekening: '' })
const form = reactive<DetailForm>(emptyForm())
const fieldErrors = reactive<Partial<Record<DetailField, string>>>({})
const locked = computed(() => verified.value?.status === 'filled')
const accountLength = computed(() => (form.bank ? BANK_ACCOUNT_LENGTH[form.bank] : 0))
// A new bank means a new account number.
watch(() => form.bank, () => { form.no_rekening = '' })
// Editing a field clears its error message (and the banner once nothing is left).
watch(
  () => ({ ...form }),
  (now, before) => {
    for (const k of Object.keys(now) as Array<keyof DetailForm>) if (now[k] !== before[k]) delete fieldErrors[k]
    if (error.value && !Object.keys(fieldErrors).length) error.value = ''
  }
)

const photos = reactive<Record<'ktp' | 'kk', { file: File | null; preview: string; payload: FilePayload | null }>>({
  ktp: { file: null, preview: '', payload: null },
  kk: { file: null, preview: '', payload: null },
})
function setPhoto(kind: 'ktp' | 'kk', file: File | null): void {
  if (photos[kind].preview) URL.revokeObjectURL(photos[kind].preview)
  photos[kind] = { file, preview: file && file.type.startsWith('image/') && !/heic|heif/i.test(file.type) ? URL.createObjectURL(file) : '', payload: null }
}
const MAX_BYTES = 2 * 1024 * 1024 // 2 MB per photo (the server refuses more)
const ACCEPTED = /^(image\/(jpeg|png|webp|heic|heif)|application\/pdf)$/
const payloadBytes = (p: FilePayload): number => Math.floor((p.data.length * 3) / 4) - (p.data.endsWith('==') ? 2 : p.data.endsWith('=') ? 1 : 0)

/** Checks type + size when the file is chosen (after reducing large photos); a refused file is not kept. */
async function pickPhoto(kind: 'ktp' | 'kk', e: Event): Promise<void> {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  const field = kind === 'ktp' ? 'foto_ktp' : 'foto_kk'
  delete fieldErrors[field]
  if (file.type && !ACCEPTED.test(file.type) && !/\.(jpe?g|png|webp|heic|heif|pdf)$/i.test(file.name)) {
    setPhoto(kind, null)
    fieldErrors[field] = fieldMessage(field, 'FILE_TYPE')
    return
  }
  const payload = await photoToPayload(file)
  if (payloadBytes(payload) > MAX_BYTES) {
    setPhoto(kind, null)
    fieldErrors[field] = fieldMessage(field, 'FILE_TOO_LARGE')
    return
  }
  if (error.value && !Object.keys(fieldErrors).length) error.value = ''
  setPhoto(kind, file)
  photos[kind].payload = payload
}
onBeforeUnmount(() => { for (const k of ['ktp', 'kk'] as const) if (photos[k].preview) URL.revokeObjectURL(photos[k].preview) })

const fieldMessage = (field: DetailField, code: string): string =>
  t(`employeeForm.err.${code}` as MessageKey, { field: t(`employeeForm.f.${field}` as MessageKey), length: accountLength.value })

/** Client-side checks mirror the server (which validates again). */
function validate(): boolean {
  Object.keys(fieldErrors).forEach((k) => delete fieldErrors[k as DetailField])
  const req = (f: DetailField, v: string) => { if (!v.trim()) fieldErrors[f] = fieldMessage(f, 'REQUIRED') }
  for (const f of ['alamat', 'kecamatan', 'kabupaten', 'email', 'nomor_wa', 'status_perkawinan'] as const) req(f, String(form[f]))
  if (form.alamat.trim() && form.alamat.trim().length < 10) fieldErrors.alamat = fieldMessage('alamat', 'TOO_SHORT')
  if (form.email.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(form.email.trim())) fieldErrors.email = fieldMessage('email', 'INVALID')
  if (!String(form.jumlah_tanggungan).trim()) fieldErrors.jumlah_tanggungan = fieldMessage('jumlah_tanggungan', 'REQUIRED')
  else if (!/^\d+$/.test(String(form.jumlah_tanggungan).trim())) fieldErrors.jumlah_tanggungan = fieldMessage('jumlah_tanggungan', 'NOT_INTEGER')
  else if (Number(form.jumlah_tanggungan) > 20) fieldErrors.jumlah_tanggungan = fieldMessage('jumlah_tanggungan', 'TOO_MANY')
  if (!form.bank) fieldErrors.bank = fieldMessage('bank', 'REQUIRED')
  const rek = form.no_rekening.replace(/[\s.-]/g, '')
  if (form.bank) {
    if (!rek) fieldErrors.no_rekening = fieldMessage('no_rekening', 'REQUIRED')
    else if (!/^\d+$/.test(rek)) fieldErrors.no_rekening = fieldMessage('no_rekening', 'DIGITS_ONLY')
    else if (rek.length !== accountLength.value) fieldErrors.no_rekening = fieldMessage('no_rekening', form.bank === 'BCA' ? 'LENGTH_BCA' : 'LENGTH_BRI')
  }
  if (!photos.ktp.file) fieldErrors.foto_ktp = fieldMessage('foto_ktp', 'REQUIRED')
  if (!photos.kk.file) fieldErrors.foto_kk = fieldMessage('foto_kk', 'REQUIRED')
  return !Object.keys(fieldErrors).length
}

const submit = useAsyncAction(async (): Promise<void> => {
  if (!verified.value) return
  error.value = ''
  if (!validate()) return void (error.value = t('employeeForm.fixFields'))
  try {
    for (const k of ['ktp', 'kk'] as const) {
      const p = photos[k]
      if (p.file && !p.payload) p.payload = await photoToPayload(p.file)
      if (p.payload && payloadBytes(p.payload) > MAX_BYTES) fieldErrors[k === 'ktp' ? 'foto_ktp' : 'foto_kk'] = fieldMessage(k === 'ktp' ? 'foto_ktp' : 'foto_kk', 'FILE_TOO_LARGE')
    }
    if (Object.keys(fieldErrors).length) return void (error.value = t('employeeForm.fixFields'))
    if (!verified.value.token) return
    await submitDetail(verified.value.token, { ...form, no_rekening: form.no_rekening.replace(/[\s.-]/g, '') }, photos.ktp.payload as FilePayload, photos.kk.payload as FilePayload)
    step.value = 'done'
  } catch (err) {
    const data = (err as { response?: { data?: { code?: string; fields?: Record<string, string> } } }).response?.data
    if (data?.fields) for (const [f, code] of Object.entries(data.fields)) fieldErrors[f as DetailField] = fieldMessage(f as DetailField, code)
    if (data?.code === 'TOKEN_INVALID') step.value = 'search'
    if (data?.code === 'ALREADY_SUBMITTED' && verified.value) verified.value = { ...verified.value, status: 'filled', token: null }
    error.value = data?.fields ? t('employeeForm.fixFields') : apiErrorMessage(err, 'employeeForm.failed')
  }
})

const statusBadge = (s: string): string => (s === 'filled' ? 'bg-emerald-100 text-emerald-700' : s === 'reopened' ? 'bg-amber-100 text-amber-800' : 'bg-slate-100 text-slate-600')
</script>

<template>
  <div class="min-h-screen bg-slate-100 px-4 py-6 sm:py-10">
    <div class="mx-auto w-full max-w-3xl">
      <div class="mb-4 flex items-center justify-between gap-3">
        <div class="flex items-center gap-3">
          <div class="rounded-2xl bg-indigo-600 p-2.5 text-white shadow-lg shadow-indigo-200"><IdCard :size="22" /></div>
          <div class="min-w-0">
            <h1 class="text-lg font-bold text-slate-900 sm:text-xl">{{ t('employeeForm.title') }}</h1>
            <p class="text-xs text-slate-500 sm:text-sm">{{ t('employeeForm.subtitle') }}</p>
          </div>
        </div>
        <LanguageSwitcher :show-label="false" />
      </div>

      <ol class="mb-4 grid grid-cols-3 gap-2 text-center text-[11px] font-medium sm:text-xs" :aria-label="t('employeeForm.title')">
        <li v-for="(s, i) in (['search', 'confirm', 'form'] as const)" :key="s" class="rounded-full px-2 py-1" :class="step === s || (step === 'done' && i === 2) || (step === 'blocked' && i === 1) ? 'bg-indigo-600 text-white' : 'bg-white text-slate-500'">
          {{ i + 1 }}. {{ t(`employeeForm.step.${s}` as MessageKey) }}
        </li>
      </ol>

      <p v-if="error" class="mb-4 rounded-xl bg-rose-50 px-3 py-2 text-sm text-rose-700" role="alert" data-testid="ef-error">{{ error }}</p>

      <!-- 1. search -->
      <section v-if="step === 'search'" class="card space-y-4 p-4 sm:p-6" data-testid="ef-step-search">
        <form class="flex flex-col gap-2 sm:flex-row" @submit.prevent="search.run()">
          <label class="sr-only" for="ef-q">{{ t('employeeForm.searchLabel') }}</label>
          <div class="relative flex-1">
            <Search class="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" :size="16" />
            <input id="ef-q" v-model="q" class="input py-3 pl-9 text-base sm:text-sm" type="search" autocomplete="off" enterkeyhint="search" :placeholder="t('employeeForm.searchPlaceholder')" data-testid="ef-q" />
          </div>
          <LoadingButton type="submit" class="btn btn-primary py-3" :loading="search.pending" :loading-text="t('employeeForm.searching')" data-testid="ef-search">{{ t('employeeForm.search') }}</LoadingButton>
        </form>
        <p class="text-xs text-slate-500">{{ t('employeeForm.searchHint') }}</p>
        <div v-if="results" class="space-y-2" data-testid="ef-results">
          <p v-if="!results.length" class="rounded-xl bg-slate-50 px-3 py-3 text-sm text-slate-500">{{ t('employeeForm.noResults') }}</p>
          <button
            v-for="r in results"
            :key="r.id"
            type="button"
            class="flex w-full items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-3 py-3 text-left transition hover:border-indigo-300 hover:bg-indigo-50"
            :data-testid="`ef-result-${r.id}`"
            @click="choose(r)"
          >
            <span class="min-w-0">
              <span class="block truncate font-medium text-slate-900">{{ r.name }}</span>
              <span class="block truncate text-xs text-slate-500">{{ r.nikMasked }} · {{ r.branch }}</span>
            </span>
            <span class="shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium" :class="statusBadge(r.status)">{{ t(`employeeForm.status.${r.status}` as MessageKey) }}</span>
          </button>
        </div>
      </section>

      <!-- 2. confirm -->
      <section v-else-if="step === 'confirm' && chosen" class="card space-y-4 p-4 sm:p-6" data-testid="ef-step-confirm">
        <div class="rounded-xl bg-slate-50 px-3 py-3">
          <p class="font-medium text-slate-900">{{ chosen.name }}</p>
          <p class="text-xs text-slate-500">{{ chosen.nikMasked }} · {{ chosen.branch }}</p>
        </div>
        <form class="space-y-3" @submit.prevent="verify.run()">
          <div>
            <label class="label" for="ef-nik">{{ t('employeeForm.confirmNik') }}</label>
            <input id="ef-nik" v-model="nik" class="input py-3 font-mono text-base uppercase sm:text-sm" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="30" data-testid="ef-nik" />
            <p class="mt-1 text-xs text-slate-500">{{ t('employeeForm.confirmHint') }}</p>
          </div>
          <div class="flex flex-col-reverse gap-2 sm:flex-row sm:justify-between">
            <button type="button" class="btn btn-ghost" @click="restart">{{ t('employeeForm.notMe') }}</button>
            <LoadingButton type="submit" class="btn btn-primary py-3" :loading="verify.pending" :loading-text="t('employeeForm.checking')" data-testid="ef-verify"><ShieldCheck :size="16" /> {{ t('employeeForm.confirm') }}</LoadingButton>
          </div>
        </form>
      </section>

      <!-- already submitted: no NIK step, no form -->
      <section v-else-if="step === 'blocked' && chosen" class="card space-y-3 p-4 sm:p-6" data-testid="ef-step-blocked">
        <div class="rounded-xl bg-slate-50 px-3 py-3">
          <p class="font-medium text-slate-900">{{ chosen.name }}</p>
          <p class="text-xs text-slate-500">{{ chosen.nikMasked }} · {{ chosen.branch }}</p>
        </div>
        <p class="flex items-center gap-2 font-medium text-emerald-700"><CheckCircle2 :size="18" /> {{ t('employeeForm.alreadyTitle') }}</p>
        <p class="text-sm text-slate-600">{{ t('employeeForm.alreadyContactAdmin') }}</p>
        <button type="button" class="btn btn-ghost" @click="restart">{{ t('employeeForm.backToSearch') }}</button>
      </section>

      <!-- 3. form -->
      <section v-else-if="step === 'form' && verified" class="space-y-4" data-testid="ef-step-form">
        <div class="card p-4 sm:p-5">
          <p class="font-semibold text-slate-900">{{ verified.employee.name }}</p>
          <p class="text-xs text-slate-500">{{ verified.employee.nikMasked }} · {{ verified.employee.branch }} · {{ verified.employee.department }}</p>
          <p class="text-xs text-slate-400">{{ verified.employee.hub }} · {{ verified.employee.wilayah }}</p>
        </div>

        <div v-if="locked" class="card space-y-2 p-4 sm:p-6" data-testid="ef-locked">
          <p class="flex items-center gap-2 font-medium text-emerald-700"><CheckCircle2 :size="18" /> {{ t('employeeForm.alreadyTitle') }}</p>
          <p class="text-sm text-slate-600">{{ t('employeeForm.alreadyBody', { date: verified.submittedAt ? formatDateTime(verified.submittedAt) : '' }) }}</p>
          <button type="button" class="btn btn-ghost" @click="restart">{{ t('employeeForm.backToSearch') }}</button>
        </div>

        <form v-else class="card space-y-5 p-4 sm:p-6" novalidate @submit.prevent="submit.run()">
          <p v-if="verified.status === 'reopened'" class="rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-800">{{ t('employeeForm.reopenedNote') }}</p>
          <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div class="sm:col-span-2">
              <label class="label" for="ef-alamat">{{ t('employeeForm.f.alamat') }} <span class="text-rose-500">*</span></label>
              <textarea id="ef-alamat" v-model="form.alamat" rows="3" maxlength="500" class="input text-base sm:text-sm" autocomplete="street-address" data-testid="ef-alamat" />
              <p v-if="fieldErrors.alamat" class="mt-1 text-xs text-rose-600" data-testid="ef-err-alamat">{{ fieldErrors.alamat }}</p>
            </div>
            <div v-for="f in (['kecamatan', 'kabupaten'] as const)" :key="f">
              <label class="label" :for="`ef-${f}`">{{ t(`employeeForm.f.${f}` as MessageKey) }} <span class="text-rose-500">*</span></label>
              <input :id="`ef-${f}`" v-model="form[f]" maxlength="100" class="input py-2.5 text-base sm:text-sm" :data-testid="`ef-${f}`" />
              <p v-if="fieldErrors[f]" class="mt-1 text-xs text-rose-600">{{ fieldErrors[f] }}</p>
            </div>
            <div>
              <label class="label" for="ef-email">{{ t('employeeForm.f.email') }} <span class="text-rose-500">*</span></label>
              <input id="ef-email" v-model="form.email" type="email" inputmode="email" autocomplete="email" maxlength="150" class="input py-2.5 text-base sm:text-sm" data-testid="ef-email" />
              <p v-if="fieldErrors.email" class="mt-1 text-xs text-rose-600">{{ fieldErrors.email }}</p>
            </div>
            <div>
              <label class="label" for="ef-wa">{{ t('employeeForm.f.nomor_wa') }} <span class="text-rose-500">*</span></label>
              <input id="ef-wa" v-model="form.nomor_wa" type="tel" inputmode="tel" autocomplete="tel" maxlength="20" class="input py-2.5 text-base sm:text-sm" :placeholder="t('employeeForm.waPlaceholder')" data-testid="ef-wa" />
              <p v-if="fieldErrors.nomor_wa" class="mt-1 text-xs text-rose-600">{{ fieldErrors.nomor_wa }}</p>
            </div>
            <div>
              <label class="label" for="ef-status">{{ t('employeeForm.f.status_perkawinan') }} <span class="text-rose-500">*</span></label>
              <select id="ef-status" v-model="form.status_perkawinan" class="input py-2.5 text-base sm:text-sm" data-testid="ef-status">
                <option value="" disabled>{{ t('employeeForm.choose') }}</option>
                <option v-for="s in STATUS_PERKAWINAN" :key="s" :value="s">{{ t(`employeeForm.marital.${s}` as MessageKey) }}</option>
              </select>
              <p v-if="fieldErrors.status_perkawinan" class="mt-1 text-xs text-rose-600">{{ fieldErrors.status_perkawinan }}</p>
            </div>
            <div>
              <label class="label" for="ef-tanggungan">{{ t('employeeForm.f.jumlah_tanggungan') }} <span class="text-rose-500">*</span></label>
              <input id="ef-tanggungan" v-model="form.jumlah_tanggungan" type="number" inputmode="numeric" min="0" max="20" step="1" class="input py-2.5 text-base sm:text-sm" data-testid="ef-tanggungan" />
              <p v-if="fieldErrors.jumlah_tanggungan" class="mt-1 text-xs text-rose-600" data-testid="ef-err-tanggungan">{{ fieldErrors.jumlah_tanggungan }}</p>
            </div>
            <fieldset class="sm:col-span-2">
              <legend class="label">{{ t('employeeForm.f.bank') }} <span class="text-rose-500">*</span></legend>
              <div class="grid grid-cols-2 gap-2 sm:max-w-xs">
                <label v-for="bk in (['BCA', 'BRI'] as const)" :key="bk" class="flex cursor-pointer items-center justify-center gap-2 rounded-xl border px-3 py-2.5 text-sm font-semibold" :class="form.bank === bk ? 'border-indigo-500 bg-indigo-50 text-indigo-700' : 'border-slate-200 text-slate-700'">
                  <input v-model="form.bank" type="radio" name="bank" :value="bk" class="sr-only" :data-testid="`ef-bank-${bk}`" /> {{ bk }}
                </label>
              </div>
              <p v-if="fieldErrors.bank" class="mt-1 text-xs text-rose-600">{{ fieldErrors.bank }}</p>
              <div class="mt-3">
                <label class="label" for="ef-rek">{{ t('employeeForm.f.no_rekening') }} <span class="text-rose-500">*</span></label>
                <input
                  id="ef-rek"
                  v-model="form.no_rekening"
                  inputmode="numeric"
                  autocomplete="off"
                  maxlength="22"
                  class="input py-2.5 font-mono text-base sm:text-sm"
                  :disabled="!form.bank"
                  :placeholder="form.bank ? t('employeeForm.rekPlaceholder', { bank: form.bank, length: accountLength }) : t('employeeForm.bankFirst')"
                  data-testid="ef-rek"
                />
                <p v-if="fieldErrors.no_rekening" class="mt-1 text-xs text-rose-600" data-testid="ef-err-rek">{{ fieldErrors.no_rekening }}</p>
              </div>
            </fieldset>
          </div>

          <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div v-for="k in (['ktp', 'kk'] as const)" :key="k" class="rounded-xl border border-dashed border-slate-300 p-3" :data-testid="`ef-photo-${k}`">
              <p class="label mb-2">{{ t(`employeeForm.f.foto_${k}` as MessageKey) }} <span class="text-rose-500">*</span></p>
              <div class="mb-2 flex aspect-[16/10] items-center justify-center overflow-hidden rounded-lg bg-slate-50">
                <img v-if="photos[k].preview" :src="photos[k].preview" :alt="t(`employeeForm.f.foto_${k}` as MessageKey)" class="h-full w-full object-contain" />
                <span v-else-if="photos[k].file" class="flex items-center gap-2 px-2 text-xs text-slate-600"><FileImage :size="16" /> {{ photos[k].file?.name }}</span>
                <span v-else class="text-xs text-slate-400">{{ t('employeeForm.noPhoto') }}</span>
              </div>
              <div class="grid grid-cols-2 gap-2">
                <label class="btn btn-secondary cursor-pointer justify-center py-2 text-xs sm:text-sm">
                  <Camera :size="15" /> {{ t('employeeForm.takePhoto') }}
                  <input type="file" accept="image/*" capture="environment" class="sr-only" @change="pickPhoto(k, $event)" />
                </label>
                <label class="btn btn-secondary cursor-pointer justify-center py-2 text-xs sm:text-sm">
                  <Upload :size="15" /> {{ t('employeeForm.chooseFile') }}
                  <input type="file" accept="image/jpeg,image/png,image/webp,image/heic,image/heif,application/pdf" class="sr-only" :data-testid="`ef-file-${k}`" @change="pickPhoto(k, $event)" />
                </label>
              </div>
              <p v-if="fieldErrors[k === 'ktp' ? 'foto_ktp' : 'foto_kk']" class="mt-1 text-xs text-rose-600">{{ fieldErrors[k === 'ktp' ? 'foto_ktp' : 'foto_kk'] }}</p>
            </div>
          </div>
          <p class="text-xs text-slate-500">{{ t('employeeForm.photoHint') }}</p>

          <div class="flex flex-col-reverse gap-2 border-t border-slate-100 pt-4 sm:flex-row sm:justify-between">
            <button type="button" class="btn btn-ghost" @click="restart">{{ t('employeeForm.cancel') }}</button>
            <LoadingButton type="submit" class="btn btn-primary py-3" :loading="submit.pending" :loading-text="t('employeeForm.submitting')" data-testid="ef-submit">{{ t('employeeForm.submit') }}</LoadingButton>
          </div>
        </form>
      </section>

      <!-- 4. done -->
      <section v-else-if="step === 'done'" class="card space-y-3 p-6 text-center" data-testid="ef-step-done">
        <CheckCircle2 class="mx-auto text-emerald-600" :size="40" />
        <p class="text-lg font-semibold text-slate-900">{{ t('employeeForm.doneTitle') }}</p>
        <p class="text-sm text-slate-600">{{ t('employeeForm.doneBody') }}</p>
        <button type="button" class="btn btn-ghost" @click="restart(); q = ''; results = null">{{ t('employeeForm.backToSearch') }}</button>
      </section>
    </div>
  </div>
</template>
