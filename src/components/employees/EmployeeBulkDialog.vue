<script setup lang="ts">
/**
 * Bulk upload of the Finance employee file (.xlsx / .xls / .csv).
 * 1. Validate: the server reads the file (note rows above the header are fine),
 *    maps NAMA CABANG → existing hub/wilayah, checks NAMA DEPARTEMEN against
 *    that cabang and NIK duplicates; every row comes back valid / invalid with
 *    its reasons. Nothing is saved.
 * 2. Save: the server validates again and inserts only the valid rows; the
 *    invalid ones stay listed and can be downloaded (CSV with ALASAN), fixed
 *    and uploaded again.
 * "Create missing cabang & departments" (employee.manage_master) registers a
 * cabang matched to a hub and departments the cabang does not have yet.
 */
import { computed, ref, watch } from 'vue'
import { Download, FileSpreadsheet, X } from 'lucide-vue-next'
import LoadingButton from '../LoadingButton.vue'
import { useAsyncAction } from '../../composables/useAsyncAction'
import { formatNumber, t, type MessageKey } from '../../i18n'
import { apiErrorMessage } from '../../i18n/systemMessages'
import type { UploadPayload } from '../../lib/loaderApi'
import { toUploadPayload, type PickedFile } from '../../lib/dataWarriorSource'
import FileSourceButton from '../upload/FileSourceButton.vue'
import FileSourceSummary from '../upload/FileSourceSummary.vue'
import { commitBulk, invalidRowsCsv, previewBulk, type BulkPreview, type BulkRow, type EmployeeMeta, type RowError } from '../../lib/employeeApi'

const props = defineProps<{ meta: EmployeeMeta }>()
const emit = defineEmits<{ (e: 'close'): void; (e: 'saved', message: string): void }>()

const MAX_SHOWN = 1000
const sourceButton = ref<InstanceType<typeof FileSourceButton> | null>(null)
const picked = ref<PickedFile | null>(null)
const payload = ref<UploadPayload | null>(null)
const createMissing = ref(false)
const preview = ref<BulkPreview | null>(null)
const filter = ref<'all' | 'valid' | 'invalid'>('all')
const error = ref('')
const result = ref('')

const shown = computed(() => {
  const rows = preview.value?.rows ?? []
  return filter.value === 'all' ? rows : rows.filter((r) => r.status === filter.value)
})
const invalidRows = computed(() => (preview.value?.rows ?? []).filter((r) => r.status === 'invalid'))

function reasonText(e: RowError): string {
  return t(`employees.err.${e.code}` as MessageKey, e.params)
}
const reasons = (r: BulkRow): string => r.errors.map(reasonText).join('; ')

const validate = useAsyncAction(async (): Promise<void> => {
  if (!payload.value) return
  error.value = ''
  try {
    preview.value = await previewBulk(payload.value, createMissing.value)
    filter.value = preview.value.summary.invalid ? 'invalid' : 'all'
  } catch (err) {
    preview.value = null
    error.value = apiErrorMessage(err, 'employees.bulk.failed')
  }
})

/** A file from the computer or from Data Warrior (the server reads a Data Warrior file itself). */
async function pick(file: PickedFile): Promise<void> {
  result.value = ''
  error.value = ''
  picked.value = file
  payload.value = await toUploadPayload(file)
  await validate.run()
}

// The option changes which rows are valid → validate again.
watch(createMissing, () => {
  if (payload.value) void validate.run()
})

const save = useAsyncAction(async (): Promise<void> => {
  if (!payload.value || !preview.value?.summary.valid) return
  error.value = ''
  try {
    const r = await commitBulk(payload.value, createMissing.value)
    result.value = t('employees.bulk.saved', {
      inserted: formatNumber(r.inserted),
      invalid: formatNumber(r.rows.length),
      branches: formatNumber(r.createdBranches.length),
      departments: formatNumber(r.createdDepartments.length),
    })
    // What is left: only the rows that were not saved.
    preview.value = { sheetName: r.sheetName, headerRow: preview.value.headerRow, summary: { ...r.summary, valid: 0, newBranches: [], newDepartments: [] }, rows: r.rows }
    filter.value = 'invalid'
    emit('saved', result.value)
  } catch (err) {
    error.value = apiErrorMessage(err, 'employees.bulk.failed')
  }
})

function downloadInvalid(): void {
  const blob = new Blob([invalidRowsCsv(invalidRows.value, reasons)], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `karyawan-invalid-${new Date().toISOString().slice(0, 10)}.csv`
  document.body.appendChild(a)
  a.click()
  a.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
</script>

<template>
  <div class="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4" @click.self="emit('close')">
    <div class="flex max-h-[92vh] w-full max-w-6xl flex-col rounded-2xl bg-white shadow-2xl" role="dialog" :aria-label="t('employees.bulk.title')" data-testid="employee-bulk-dialog">
      <div class="flex items-center justify-between border-b border-slate-100 px-5 py-4">
        <div class="min-w-0">
          <h3 class="text-base font-semibold text-slate-900">{{ t('employees.bulk.title') }}</h3>
          <p class="text-xs text-slate-500">{{ t('employees.bulk.hint') }}</p>
        </div>
        <button type="button" class="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100" :aria-label="t('common.close')" @click="emit('close')"><X :size="18" /></button>
      </div>

      <div class="min-h-0 flex-1 space-y-4 overflow-y-auto p-5" data-testid="bulk-body">
        <div class="flex flex-wrap items-center gap-3">
          <FileSourceButton
            ref="sourceButton"
            accept=".xlsx,.xls,.csv"
            :max-mb="10"
            :loading="validate.pending"
            :loading-text="t('employees.bulk.validating')"
            :disabled="save.pending"
            input-testid="bulk-file"
            testid="bulk-choose"
            @pick="pick"
            @problem="(m) => (error = m)"
          >
            <FileSpreadsheet :size="16" /> {{ payload ? t('employees.bulk.otherFile') : t('employees.bulk.chooseFile') }}
          </FileSourceButton>
          <div v-if="picked" class="min-w-0 max-w-md flex-1" data-testid="bulk-file-name">
            <FileSourceSummary :picked="picked" :busy="validate.pending || save.pending" @switch-local="sourceButton?.openLocal()" @switch-dw="sourceButton?.openDataWarrior()" />
          </div>
          <label v-if="props.meta.canManageMaster" class="flex items-center gap-2 text-sm text-slate-700">
            <input v-model="createMissing" type="checkbox" class="rounded border-slate-300" :disabled="validate.pending || save.pending" data-testid="bulk-create-missing" />
            {{ t('employees.bulk.createMissing') }}
          </label>
        </div>
        <p class="text-xs text-slate-500">{{ t('employees.bulk.formatHint') }}</p>

        <p v-if="error" class="rounded-xl bg-rose-50 px-3 py-2 text-sm text-rose-700" data-testid="bulk-error">{{ error }}</p>
        <p v-if="result" class="rounded-xl bg-emerald-50 px-3 py-2 text-sm text-emerald-800" data-testid="bulk-result">{{ result }}</p>

        <template v-if="preview">
          <div class="grid grid-cols-2 gap-3 sm:grid-cols-5">
            <div class="rounded-xl border border-slate-200 p-3"><p class="text-xs text-slate-500">{{ t('employees.bulk.total') }}</p><p class="text-lg font-semibold text-slate-900" data-testid="bulk-total">{{ formatNumber(preview.summary.total) }}</p></div>
            <div class="rounded-xl border border-emerald-200 bg-emerald-50 p-3"><p class="text-xs text-emerald-700">{{ t('employees.bulk.valid') }}</p><p class="text-lg font-semibold text-emerald-800" data-testid="bulk-valid">{{ formatNumber(preview.summary.valid) }}</p></div>
            <div class="rounded-xl border border-rose-200 bg-rose-50 p-3"><p class="text-xs text-rose-700">{{ t('employees.bulk.invalid') }}</p><p class="text-lg font-semibold text-rose-800" data-testid="bulk-invalid">{{ formatNumber(preview.summary.invalid) }}</p></div>
            <div class="rounded-xl border border-slate-200 p-3"><p class="text-xs text-slate-500">{{ t('employees.bulk.newBranches') }}</p><p class="text-lg font-semibold text-slate-900" data-testid="bulk-new-branches">{{ formatNumber(preview.summary.newBranches.length) }}</p></div>
            <div class="rounded-xl border border-slate-200 p-3"><p class="text-xs text-slate-500">{{ t('employees.bulk.newDepartments') }}</p><p class="text-lg font-semibold text-slate-900" data-testid="bulk-new-departments">{{ formatNumber(preview.summary.newDepartments.length) }}</p></div>
          </div>

          <details v-if="preview.summary.newBranches.length" class="rounded-xl border border-slate-200 p-3 text-sm" open>
            <summary class="cursor-pointer font-medium text-slate-700">{{ t('employees.bulk.branchMapping') }}</summary>
            <p class="mt-1 text-xs text-slate-500">{{ createMissing ? t('employees.bulk.branchMappingHintCreate') : t('employees.bulk.branchMappingHint') }}</p>
            <table class="mt-2 w-full text-left text-xs" data-testid="bulk-branch-mapping">
              <thead class="text-slate-500"><tr><th class="py-1 pr-3">{{ t('employees.branch') }}</th><th class="py-1 pr-3">{{ t('employees.hub') }}</th><th class="py-1 pr-3">{{ t('employees.wilayah') }}</th><th class="py-1 text-right">{{ t('employees.bulk.rows') }}</th></tr></thead>
              <tbody class="divide-y divide-slate-100">
                <tr v-for="b in preview.summary.newBranches" :key="b.name"><td class="py-1 pr-3 text-slate-800">{{ b.name }}</td><td class="py-1 pr-3">{{ b.hub }}</td><td class="py-1 pr-3">{{ b.wilayah }}</td><td class="py-1 text-right">{{ formatNumber(b.rows) }}</td></tr>
              </tbody>
            </table>
          </details>

          <div class="flex flex-wrap items-center gap-2">
            <button v-for="f in (['all', 'valid', 'invalid'] as const)" :key="f" type="button" class="rounded-full border px-3 py-1 text-xs font-medium" :class="filter === f ? 'border-brand-200 bg-brand-50 text-brand-700' : 'border-slate-200 text-slate-600 hover:bg-slate-50'" :data-testid="`bulk-filter-${f}`" @click="filter = f">
              {{ t(`employees.bulk.filter.${f}` as MessageKey) }}
            </button>
            <button v-if="invalidRows.length" type="button" class="btn btn-ghost ml-auto px-3 py-1 text-xs" data-testid="bulk-download-invalid" @click="downloadInvalid">
              <Download :size="14" /> {{ t('employees.bulk.downloadInvalid') }}
            </button>
          </div>

          <div class="overflow-auto rounded-xl border border-slate-200">
            <table class="w-full text-left text-xs" data-testid="bulk-rows">
              <thead class="sticky top-0 bg-slate-50 uppercase text-slate-500">
                <tr>
                  <th class="px-2 py-2">{{ t('employees.bulk.row') }}</th>
                  <th class="px-2 py-2">{{ t('employees.nik') }}</th>
                  <th class="px-2 py-2">{{ t('employees.name') }}</th>
                  <th class="px-2 py-2">{{ t('employees.branch') }}</th>
                  <th class="px-2 py-2">{{ t('employees.department') }}</th>
                  <th class="px-2 py-2">{{ t('employees.bulk.status') }}</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100">
                <tr v-for="r in shown.slice(0, MAX_SHOWN)" :key="r.row" :class="r.status === 'invalid' ? 'bg-rose-50/40' : ''" :data-testid="`bulk-row-${r.row}`">
                  <td class="px-2 py-1.5 text-slate-500">{{ r.row }}</td>
                  <td class="whitespace-nowrap px-2 py-1.5 font-mono text-slate-700">{{ r.nik }}</td>
                  <td class="px-2 py-1.5 text-slate-800">{{ r.name }}</td>
                  <td class="px-2 py-1.5">
                    <span class="text-slate-800">{{ r.branch }}</span>
                    <span v-if="r.hub" class="block text-slate-400">{{ r.hub }} · {{ r.wilayah }}</span>
                  </td>
                  <td class="px-2 py-1.5 text-slate-700">
                    {{ r.department }}
                    <span v-if="r.newDepartment && r.status === 'valid'" class="ml-1 rounded bg-sky-100 px-1 text-[10px] text-sky-700">{{ t('employees.bulk.newBadge') }}</span>
                  </td>
                  <td class="px-2 py-1.5">
                    <span v-if="r.status === 'valid'" class="rounded-full bg-emerald-100 px-2 py-0.5 font-medium text-emerald-700">{{ t('employees.bulk.statusValid') }}</span>
                    <template v-else>
                      <span class="rounded-full bg-rose-100 px-2 py-0.5 font-medium text-rose-700">{{ t('employees.bulk.statusInvalid') }}</span>
                      <ul class="mt-1 list-disc pl-4 text-rose-700" :data-testid="`bulk-reasons-${r.row}`">
                        <li v-for="(e, i) in r.errors" :key="i">{{ reasonText(e) }}</li>
                      </ul>
                    </template>
                  </td>
                </tr>
                <tr v-if="!shown.length">
                  <td colspan="6" class="px-3 py-6 text-center text-slate-400">{{ t('employees.bulk.noRows') }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p v-if="shown.length > MAX_SHOWN" class="text-xs text-slate-500">{{ t('employees.bulk.truncated', { shown: formatNumber(MAX_SHOWN), total: formatNumber(shown.length) }) }}</p>
        </template>
      </div>

      <div class="flex flex-wrap items-center justify-end gap-2 border-t border-slate-100 px-5 py-3">
        <span v-if="preview && preview.summary.valid && preview.summary.invalid" class="mr-auto text-xs text-amber-700">{{ t('employees.bulk.partialNote', { invalid: formatNumber(preview.summary.invalid) }) }}</span>
        <button type="button" class="btn btn-ghost" @click="emit('close')">{{ t('common.close') }}</button>
        <LoadingButton class="btn btn-primary" :disabled="!preview || !preview.summary.valid || validate.pending" :loading="save.pending" :loading-text="t('common.saving')" data-testid="bulk-save" @click="save.run()">
          {{ t('employees.bulk.save', { count: formatNumber(preview?.summary.valid ?? 0) }) }}
        </LoadingButton>
      </div>
    </div>
  </div>
</template>
