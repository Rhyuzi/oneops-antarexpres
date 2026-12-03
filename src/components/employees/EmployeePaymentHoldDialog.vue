<script setup lang="ts">
/**
 * Hold Pembayaran of one employee: current status, history, and (with
 * employee.payment_hold) place a hold (category + reason) or release it (note).
 * A held employee is blocked from EVERY payment (payment recap: never on
 * "Siap Dibayar"; server guard assertPayable()).
 */
import { onMounted, reactive, ref } from 'vue'
import { ShieldAlert, ShieldCheck, X } from 'lucide-vue-next'
import LoadingButton from '../LoadingButton.vue'
import { useAsyncAction } from '../../composables/useAsyncAction'
import { formatDateTime, t, type MessageKey } from '../../i18n'
import { apiErrorMessage } from '../../i18n/systemMessages'
import { HOLD_CATEGORIES, getPaymentHold, placePaymentHold, releasePaymentHold, type HoldInfo } from '../../lib/employeeApi'

const props = defineProps<{ employeeId: number }>()
const emit = defineEmits<{ (e: 'close'): void; (e: 'changed', message: string): void }>()

const info = ref<HoldInfo | null>(null)
const error = ref('')
const form = reactive({ category: '', reason: '', note: '' })
const fieldErrors = reactive<Record<string, string>>({})

async function load(): Promise<void> {
  try {
    info.value = await getPaymentHold(props.employeeId)
  } catch (err) {
    error.value = apiErrorMessage(err, 'employees.hold.loadFailed')
  }
}

function showFieldErrors(err: unknown): void {
  const fields = (err as { response?: { data?: { fields?: Record<string, string> } } }).response?.data?.fields
  Object.keys(fieldErrors).forEach((k) => delete fieldErrors[k])
  if (fields) for (const [k, code] of Object.entries(fields)) fieldErrors[k] = t(`employees.hold.err.${code}` as MessageKey)
}

const place = useAsyncAction(async (): Promise<void> => {
  if (!info.value) return
  error.value = ''
  try {
    await placePaymentHold(props.employeeId, { category: form.category, reason: form.reason })
    emit('changed', t('employees.hold.placed', { nik: info.value.employee.nik }))
    form.reason = ''
    await load()
  } catch (err) {
    showFieldErrors(err)
    error.value = apiErrorMessage(err, 'employees.hold.saveFailed')
  }
})

const release = useAsyncAction(async (): Promise<void> => {
  if (!info.value || !window.confirm(t('employees.hold.confirmRelease', { name: info.value.employee.name }))) return
  error.value = ''
  try {
    await releasePaymentHold(props.employeeId, form.note)
    emit('changed', t('employees.hold.released', { nik: info.value.employee.nik }))
    form.note = ''
    await load()
  } catch (err) {
    showFieldErrors(err)
    error.value = apiErrorMessage(err, 'employees.hold.saveFailed')
  }
})

onMounted(load)
</script>

<template>
  <div class="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4" @click.self="emit('close')">
    <div class="flex max-h-[92vh] w-full max-w-xl flex-col rounded-2xl bg-white shadow-2xl" role="dialog" :aria-label="t('employees.hold.title')" data-testid="employee-hold-dialog">
      <div class="flex items-center justify-between border-b border-slate-100 px-5 py-4">
        <div class="min-w-0">
          <h3 class="text-base font-semibold text-slate-900">{{ t('employees.hold.title') }}</h3>
          <p v-if="info" class="truncate text-xs text-slate-500">{{ info.employee.name }} · {{ info.employee.nik }}</p>
        </div>
        <button type="button" class="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100" :aria-label="t('common.close')" @click="emit('close')"><X :size="18" /></button>
      </div>
      <div class="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
        <p v-if="error" class="rounded-xl bg-rose-50 px-3 py-2 text-sm text-rose-700" data-testid="hold-error">{{ error }}</p>
        <p v-if="!info && !error" class="text-sm text-slate-400">{{ t('common.loading') }}</p>
        <template v-if="info">
          <div v-if="info.active" class="rounded-xl border-2 border-rose-300 bg-rose-50 p-3" data-testid="hold-active">
            <p class="flex items-center gap-2 font-semibold text-rose-700"><ShieldAlert :size="18" /> {{ t('employees.hold.activeTitle') }}</p>
            <p class="mt-1 text-sm text-rose-800">
              <span class="font-medium">{{ t(`employees.hold.category.${info.active.category}` as MessageKey) }}</span> — {{ info.active.reason }}
            </p>
            <p class="mt-1 text-xs text-rose-700">{{ t('employees.hold.since', { date: formatDateTime(info.active.held_at), user: info.active.held_by || t('common.dash') }) }}</p>
            <p class="mt-2 text-xs text-rose-700">{{ t('employees.hold.blockedNote') }}</p>
          </div>
          <p v-else class="flex items-center gap-2 rounded-xl bg-emerald-50 px-3 py-2 text-sm text-emerald-800" data-testid="hold-none"><ShieldCheck :size="16" /> {{ t('employees.hold.none') }}</p>

          <form v-if="info.canHold && !info.active" class="space-y-3 rounded-xl border border-slate-200 p-3" @submit.prevent="place.run()">
            <p class="text-sm font-medium text-slate-800">{{ t('employees.hold.placeTitle') }}</p>
            <div>
              <label class="label" for="hold-category">{{ t('employees.hold.categoryLabel') }} <span class="text-rose-500">*</span></label>
              <select id="hold-category" v-model="form.category" class="input" data-testid="hold-category">
                <option value="" disabled>{{ t('employees.hold.chooseCategory') }}</option>
                <option v-for="c in HOLD_CATEGORIES" :key="c" :value="c">{{ t(`employees.hold.category.${c}` as MessageKey) }}</option>
              </select>
              <p v-if="fieldErrors.category" class="mt-1 text-xs text-rose-600">{{ fieldErrors.category }}</p>
            </div>
            <div>
              <label class="label" for="hold-reason">{{ t('employees.hold.reason') }} <span class="text-rose-500">*</span></label>
              <textarea id="hold-reason" v-model="form.reason" rows="3" maxlength="1000" class="input" :placeholder="t('employees.hold.reasonPlaceholder')" data-testid="hold-reason" />
              <p v-if="fieldErrors.reason" class="mt-1 text-xs text-rose-600">{{ fieldErrors.reason }}</p>
            </div>
            <div class="flex justify-end">
              <LoadingButton type="submit" class="btn bg-rose-600 text-white hover:bg-rose-700" :loading="place.pending" data-testid="hold-place"><ShieldAlert :size="15" /> {{ t('employees.hold.placeButton') }}</LoadingButton>
            </div>
          </form>

          <form v-if="info.canHold && info.active" class="space-y-3 rounded-xl border border-slate-200 p-3" @submit.prevent="release.run()">
            <p class="text-sm font-medium text-slate-800">{{ t('employees.hold.releaseTitle') }}</p>
            <div>
              <label class="label" for="hold-note">{{ t('employees.hold.releaseNote') }} <span class="text-rose-500">*</span></label>
              <textarea id="hold-note" v-model="form.note" rows="2" maxlength="1000" class="input" :placeholder="t('employees.hold.releasePlaceholder')" data-testid="hold-note" />
              <p v-if="fieldErrors.note" class="mt-1 text-xs text-rose-600">{{ fieldErrors.note }}</p>
            </div>
            <div class="flex justify-end">
              <LoadingButton type="submit" class="btn btn-secondary" :loading="release.pending" data-testid="hold-release"><ShieldCheck :size="15" /> {{ t('employees.hold.releaseButton') }}</LoadingButton>
            </div>
          </form>
          <p v-if="!info.canHold" class="text-xs text-slate-500">{{ t('employees.hold.noPermission') }}</p>

          <div v-if="info.history.length">
            <p class="mb-2 text-xs font-medium uppercase text-slate-500">{{ t('employees.hold.history') }}</p>
            <ul class="space-y-2" data-testid="hold-history">
              <li v-for="h in info.history" :key="h.id" class="rounded-lg border border-slate-100 px-3 py-2 text-xs">
                <p class="font-medium text-slate-800">{{ t(`employees.hold.category.${h.category}` as MessageKey) }} — {{ h.reason }}</p>
                <p class="text-slate-500">{{ t('employees.hold.since', { date: formatDateTime(h.held_at), user: h.held_by || t('common.dash') }) }}</p>
                <p v-if="h.released_at" class="text-emerald-700">{{ t('employees.hold.releasedLine', { date: formatDateTime(h.released_at), user: h.released_by || t('common.dash'), note: h.release_note || '' }) }}</p>
              </li>
            </ul>
          </div>
        </template>
      </div>
    </div>
  </div>
</template>
