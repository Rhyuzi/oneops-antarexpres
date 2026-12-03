<script setup lang="ts">
/**
 * Submitted self-service details of one employee (employee.view_detail):
 * address, contact, marital status, dependants, bank account, the Data Warrior
 * folder and the KTP / KK photos (opened through a short-lived preview URL).
 * "Reopen form" (employee.edit) lets the employee submit again.
 */
import { onMounted, ref } from 'vue'
import { ExternalLink, RotateCcw, X } from 'lucide-vue-next'
import LoadingButton from '../LoadingButton.vue'
import { useAsyncAction } from '../../composables/useAsyncAction'
import { formatDateTime, t, type MessageKey } from '../../i18n'
import { apiErrorMessage } from '../../i18n/systemMessages'
import { getDocumentUrl, getEmployeeDetail, reopenDetail, type AdminDetail } from '../../lib/employeeDetailApi'

const props = defineProps<{ employeeId: number }>()
const emit = defineEmits<{ (e: 'close'): void; (e: 'changed', message: string): void }>()

const data = ref<AdminDetail | null>(null)
const error = ref('')

async function load(): Promise<void> {
  try {
    data.value = await getEmployeeDetail(props.employeeId)
  } catch (err) {
    error.value = apiErrorMessage(err, 'employees.detail.loadFailed')
  }
}

const open = useAsyncAction(async (kind: 'ktp' | 'kk'): Promise<void> => {
  error.value = ''
  // Open the tab synchronously (popup blockers), then point it at the signed URL.
  const win = window.open('about:blank', '_blank')
  try {
    const url = await getDocumentUrl(props.employeeId, kind)
    if (win) win.location.href = url
    else window.location.href = url
  } catch (err) {
    win?.close()
    error.value = apiErrorMessage(err, 'employees.detail.openFailed')
  }
})

const reopen = useAsyncAction(async (): Promise<void> => {
  if (!data.value || !window.confirm(t('employees.detail.confirmReopen', { name: data.value.employee.name }))) return
  error.value = ''
  try {
    await reopenDetail(props.employeeId)
    emit('changed', t('employees.detail.reopened', { nik: data.value.employee.nik }))
    await load()
  } catch (err) {
    error.value = apiErrorMessage(err, 'employees.detail.loadFailed')
  }
})

const rows = (d: NonNullable<AdminDetail['detail']>): Array<[MessageKey, string]> => [
  ['employeeForm.f.alamat', d.alamat],
  ['employeeForm.f.kecamatan', d.kecamatan],
  ['employeeForm.f.kabupaten', d.kabupaten],
  ['employeeForm.f.email', d.email],
  ['employeeForm.f.nomor_wa', `+${d.nomor_wa}`],
  ['employeeForm.f.status_perkawinan', t(`employeeForm.marital.${d.status_perkawinan}` as MessageKey)],
  ['employeeForm.f.jumlah_tanggungan', String(d.jumlah_tanggungan)],
  ['employeeForm.f.bank', d.bank],
  ['employeeForm.f.no_rekening', d.no_rekening],
]

onMounted(load)
</script>

<template>
  <div class="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4" @click.self="emit('close')">
    <div class="flex max-h-[92vh] w-full max-w-2xl flex-col rounded-2xl bg-white shadow-2xl" role="dialog" :aria-label="t('employees.detail.title')" data-testid="employee-detail-dialog">
      <div class="flex items-center justify-between border-b border-slate-100 px-5 py-4">
        <div class="min-w-0">
          <h3 class="text-base font-semibold text-slate-900">{{ t('employees.detail.title') }}</h3>
          <p v-if="data" class="truncate text-xs text-slate-500">{{ data.employee.name }} · {{ data.employee.nik }}</p>
        </div>
        <button type="button" class="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100" :aria-label="t('common.close')" @click="emit('close')"><X :size="18" /></button>
      </div>
      <div class="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
        <p v-if="error" class="rounded-xl bg-rose-50 px-3 py-2 text-sm text-rose-700">{{ error }}</p>
        <p v-if="!data && !error" class="text-sm text-slate-400">{{ t('common.loading') }}</p>
        <template v-if="data">
          <p v-if="!data.detail" class="rounded-xl bg-slate-50 px-3 py-3 text-sm text-slate-500">{{ t('employees.detail.notYet') }}</p>
          <template v-else>
            <p class="text-xs text-slate-500" data-testid="detail-submitted">
              {{ t('employees.detail.submittedAt', { date: formatDateTime(data.detail.submitted_at), count: data.detail.submit_count }) }}
              <span v-if="data.detail.reopened_at" class="ml-1 rounded-full bg-amber-100 px-2 py-0.5 text-amber-800">{{ t('employees.detail.reopenedBadge', { date: formatDateTime(data.detail.reopened_at) }) }}</span>
            </p>
            <dl class="grid grid-cols-1 gap-x-4 gap-y-2 text-sm sm:grid-cols-[10rem_1fr]" data-testid="detail-fields">
              <template v-for="[label, value] in rows(data.detail)" :key="label">
                <dt class="text-xs font-medium uppercase text-slate-500">{{ t(label) }}</dt>
                <dd class="break-words text-slate-800">{{ value }}</dd>
              </template>
            </dl>
            <div class="rounded-xl border border-slate-200 p-3">
              <p class="text-xs font-medium uppercase text-slate-500">{{ t('employees.detail.folder') }}</p>
              <p class="mt-1 break-all font-mono text-xs text-slate-700" data-testid="detail-folder">{{ data.folder ? data.folder.path : t('common.dash') }}</p>
              <div class="mt-3 flex flex-wrap gap-2">
                <LoadingButton v-for="k in (['ktp', 'kk'] as const)" :key="k" class="btn btn-secondary px-3 py-1.5 text-sm" :disabled="!data.documents[k]" :loading="open.pending" :data-testid="`detail-open-${k}`" @click="open.run(k)">
                  <ExternalLink :size="14" /> {{ t(`employees.detail.open.${k}` as MessageKey) }}
                </LoadingButton>
              </div>
              <p v-if="!data.documents.ktp || !data.documents.kk" class="mt-2 text-xs text-amber-700">{{ t('employees.detail.documentMissing') }}</p>
            </div>
          </template>
        </template>
      </div>
      <div class="flex justify-end gap-2 border-t border-slate-100 px-5 py-3">
        <LoadingButton v-if="data?.canReopen && data.status === 'filled'" class="btn btn-secondary" :loading="reopen.pending" data-testid="detail-reopen" @click="reopen.run()"><RotateCcw :size="15" /> {{ t('employees.detail.reopen') }}</LoadingButton>
        <button type="button" class="btn btn-ghost" @click="emit('close')">{{ t('common.close') }}</button>
      </div>
    </div>
  </div>
</template>
