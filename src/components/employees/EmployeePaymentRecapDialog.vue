<script setup lang="ts">
/**
 * Payment recap for Finance (employee.payment_recap): how many employees are
 * payable (details + bank account, no hold), held (HOLD — never paid
 * automatically) or incomplete; the held ones are listed with their reason.
 * Download = workbook with the sheets Siap Dibayar / HOLD (Tertahan) / Belum Lengkap;
 * a held employee never appears on "Siap Dibayar". Uses the page's wilayah / cabang filter.
 */
import { onMounted, ref } from 'vue'
import { Download, ShieldAlert, X } from 'lucide-vue-next'
import LoadingButton from '../LoadingButton.vue'
import { useAsyncAction } from '../../composables/useAsyncAction'
import { formatDateTime, formatNumber, t, type MessageKey } from '../../i18n'
import { apiErrorMessage } from '../../i18n/systemMessages'
import { downloadPaymentRecap, getPaymentRecap, type PaymentRecap } from '../../lib/employeeApi'

const props = defineProps<{ wilayahId?: string; branchId?: string }>()
const emit = defineEmits<{ (e: 'close'): void }>()

const recap = ref<PaymentRecap | null>(null)
const error = ref('')
const params = () => ({ wilayahId: props.wilayahId || undefined, branchId: props.branchId || undefined })

const download = useAsyncAction(async (): Promise<void> => {
  error.value = ''
  try {
    await downloadPaymentRecap(params())
  } catch (err) {
    error.value = apiErrorMessage(err, 'employees.recap.failed')
  }
})

onMounted(async () => {
  try {
    recap.value = await getPaymentRecap(params())
  } catch (err) {
    error.value = apiErrorMessage(err, 'employees.recap.failed')
  }
})
</script>

<template>
  <div class="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4" @click.self="emit('close')">
    <div class="flex max-h-[92vh] w-full max-w-3xl flex-col rounded-2xl bg-white shadow-2xl" role="dialog" :aria-label="t('employees.recap.title')" data-testid="employee-recap-dialog">
      <div class="flex items-center justify-between border-b border-slate-100 px-5 py-4">
        <div class="min-w-0">
          <h3 class="text-base font-semibold text-slate-900">{{ t('employees.recap.title') }}</h3>
          <p class="text-xs text-slate-500">{{ t('employees.recap.hint') }}</p>
        </div>
        <button type="button" class="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100" :aria-label="t('common.close')" @click="emit('close')"><X :size="18" /></button>
      </div>
      <div class="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
        <p v-if="error" class="rounded-xl bg-rose-50 px-3 py-2 text-sm text-rose-700">{{ error }}</p>
        <p v-if="!recap && !error" class="text-sm text-slate-400">{{ t('common.loading') }}</p>
        <template v-if="recap">
          <div class="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div class="rounded-xl border border-slate-200 p-3"><p class="text-xs text-slate-500">{{ t('employees.recap.total') }}</p><p class="text-lg font-semibold text-slate-900">{{ formatNumber(recap.summary.total) }}</p></div>
            <div class="rounded-xl border border-emerald-200 bg-emerald-50 p-3"><p class="text-xs text-emerald-700">{{ t('employees.recap.payable') }}</p><p class="text-lg font-semibold text-emerald-800" data-testid="recap-payable">{{ formatNumber(recap.summary.payable) }}</p></div>
            <div class="rounded-xl border-2 border-rose-300 bg-rose-50 p-3"><p class="text-xs font-semibold text-rose-700">{{ t('employees.recap.held') }}</p><p class="text-lg font-semibold text-rose-800" data-testid="recap-held">{{ formatNumber(recap.summary.held) }}</p></div>
            <div class="rounded-xl border border-amber-200 bg-amber-50 p-3"><p class="text-xs text-amber-700">{{ t('employees.recap.incomplete') }}</p><p class="text-lg font-semibold text-amber-800" data-testid="recap-incomplete">{{ formatNumber(recap.summary.incomplete) }}</p></div>
          </div>
          <div v-if="recap.held.length" class="rounded-xl border-2 border-rose-300 p-3" data-testid="recap-held-list">
            <p class="flex items-center gap-2 text-sm font-semibold text-rose-700"><ShieldAlert :size="16" /> {{ t('employees.recap.heldTitle') }}</p>
            <table class="mt-2 w-full text-left text-xs">
              <thead class="text-slate-500"><tr><th class="py-1 pr-2">{{ t('employees.nik') }}</th><th class="py-1 pr-2">{{ t('employees.name') }}</th><th class="py-1 pr-2">{{ t('employees.branch') }}</th><th class="py-1 pr-2">{{ t('employees.hold.categoryLabel') }}</th><th class="py-1">{{ t('employees.hold.reason') }}</th></tr></thead>
              <tbody class="divide-y divide-rose-100">
                <tr v-for="h in recap.held" :key="h.id">
                  <td class="py-1 pr-2 font-mono">{{ h.nik }}</td>
                  <td class="py-1 pr-2">{{ h.name }}</td>
                  <td class="py-1 pr-2">{{ h.branch }}</td>
                  <td class="py-1 pr-2 font-medium text-rose-700">{{ t(`employees.hold.category.${h.category}` as MessageKey) }}</td>
                  <td class="py-1" :title="formatDateTime(h.held_at)">{{ h.reason }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p class="text-xs text-slate-500">{{ t('employees.recap.ruleNote') }}</p>
        </template>
      </div>
      <div class="flex justify-end gap-2 border-t border-slate-100 px-5 py-3">
        <button type="button" class="btn btn-ghost" @click="emit('close')">{{ t('common.close') }}</button>
        <LoadingButton class="btn btn-primary" :disabled="!recap" :loading="download.pending" data-testid="recap-download" @click="download.run()"><Download :size="15" /> {{ t('employees.recap.download') }}</LoadingButton>
      </div>
    </div>
  </div>
</template>
