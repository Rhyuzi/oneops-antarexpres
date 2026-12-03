<script setup lang="ts">
/**
 * Create one employee, or edit one (prop employee). The cabang decides the hub + wilayah (shown read-only)
 * and the department choices: only departments of that cabang are offered,
 * and the server / FK refuse any other combination.
 */
import { computed, ref, watch } from 'vue'
import { X } from 'lucide-vue-next'
import LoadingButton from '../LoadingButton.vue'
import { useAsyncAction } from '../../composables/useAsyncAction'
import { t } from '../../i18n'
import { apiErrorMessage } from '../../i18n/systemMessages'
import { createEmployee, updateEmployee, type Employee, type EmployeeMeta } from '../../lib/employeeApi'

const props = defineProps<{ meta: EmployeeMeta; employee?: Employee | null }>()
const emit = defineEmits<{ (e: 'close'): void; (e: 'saved', nik: string): void; (e: 'open-branches'): void }>()

const editing = props.employee ?? null
const nik = ref(editing?.nik ?? '')
const name = ref(editing?.name ?? '')
// Editing starts with every cabang listed, so an employee can move to another wilayah.
const wilayahId = ref('')
const branchId = ref(editing ? String(editing.branch_id) : '')
const departmentId = ref(editing ? String(editing.department_id) : '')
const title = editing ? t('employees.form.editTitle') : t('employees.form.title')
const error = ref('')

const branches = computed(() => props.meta.branches.filter((b) => !wilayahId.value || String(b.wilayah_id) === wilayahId.value))
const branch = computed(() => props.meta.branches.find((b) => String(b.id) === branchId.value) ?? null)
const departments = computed(() => branch.value?.departments ?? [])

watch(wilayahId, () => {
  if (branchId.value && !branches.value.some((b) => String(b.id) === branchId.value)) branchId.value = ''
})
// Departments differ per cabang: a new cabang always resets the department.
watch(branchId, () => {
  departmentId.value = ''
})

const save = useAsyncAction(async (): Promise<void> => {
  error.value = ''
  if (!nik.value.trim()) return void (error.value = t('employees.form.nikRequired'))
  if (!name.value.trim()) return void (error.value = t('employees.form.nameRequired'))
  if (!branchId.value) return void (error.value = t('employees.form.branchRequired'))
  if (!departmentId.value) return void (error.value = t('employees.form.departmentRequired'))
  try {
    const body = { nik: nik.value, name: name.value, branch_id: Number(branchId.value), department_id: Number(departmentId.value) }
    const e = editing ? await updateEmployee(editing.id, body) : await createEmployee(body)
    emit('saved', e.nik)
  } catch (err) {
    error.value = apiErrorMessage(err, 'employees.form.saveFailed')
  }
})
</script>

<template>
  <div class="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4" @click.self="emit('close')">
    <form class="flex max-h-[92vh] w-full max-w-lg flex-col rounded-2xl bg-white shadow-2xl" role="dialog" :aria-label="title" data-testid="employee-create-dialog" @submit.prevent="save.run()">
      <div class="flex items-center justify-between border-b border-slate-100 px-5 py-4">
        <h3 class="text-base font-semibold text-slate-900">{{ title }}</h3>
        <button type="button" class="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100" :aria-label="t('common.close')" @click="emit('close')"><X :size="18" /></button>
      </div>
      <div class="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
        <div>
          <label class="label" for="emp-nik">{{ t('employees.nik') }}<span class="text-rose-500"> *</span></label>
          <input id="emp-nik" v-model="nik" class="input font-mono" maxlength="30" autocomplete="off" :placeholder="t('employees.form.nikPlaceholder')" data-testid="emp-nik" />
        </div>
        <div>
          <label class="label" for="emp-name">{{ t('employees.name') }}<span class="text-rose-500"> *</span></label>
          <input id="emp-name" v-model="name" class="input" maxlength="150" autocomplete="off" data-testid="emp-name" />
        </div>
        <div>
          <label class="label" for="emp-wilayah">{{ t('employees.wilayah') }}</label>
          <select id="emp-wilayah" v-model="wilayahId" class="input" data-testid="emp-wilayah">
            <option value="">{{ t('employees.allWilayah') }}</option>
            <option v-for="w in meta.wilayah" :key="w.id" :value="String(w.id)">{{ w.name }}</option>
          </select>
        </div>
        <div>
          <label class="label" for="emp-branch">{{ t('employees.branch') }}<span class="text-rose-500"> *</span></label>
          <select id="emp-branch" v-model="branchId" class="input" data-testid="emp-branch">
            <option value="" disabled>{{ t('employees.form.chooseBranch') }}</option>
            <option v-for="b in branches" :key="b.id" :value="String(b.id)">{{ b.name }}</option>
          </select>
          <p v-if="branch" class="mt-1 text-xs text-slate-500" data-testid="emp-branch-ref">{{ t('employees.form.branchRef', { hub: branch.hub, wilayah: branch.wilayah }) }}</p>
          <p v-if="!meta.branches.length" class="mt-1 text-xs text-amber-700">
            {{ t('employees.form.noBranches') }}
            <button v-if="meta.canManageMaster" type="button" class="font-medium underline" @click="emit('open-branches')">{{ t('employees.branchesButton') }}</button>
          </p>
        </div>
        <div>
          <label class="label" for="emp-dept">{{ t('employees.department') }}<span class="text-rose-500"> *</span></label>
          <select id="emp-dept" v-model="departmentId" class="input" :disabled="!branch" data-testid="emp-department">
            <option value="" disabled>{{ branch ? t('employees.form.chooseDepartment') : t('employees.form.chooseBranchFirst') }}</option>
            <option v-for="d in departments" :key="d.id" :value="String(d.id)">{{ d.name }}</option>
          </select>
          <p v-if="branch && !departments.length" class="mt-1 text-xs text-amber-700" data-testid="emp-no-departments">
            {{ t('employees.form.noDepartments') }}
            <button v-if="meta.canManageMaster" type="button" class="font-medium underline" @click="emit('open-branches')">{{ t('employees.branchesButton') }}</button>
          </p>
        </div>
        <p v-if="error" class="rounded-xl bg-rose-50 px-3 py-2 text-sm text-rose-700" data-testid="emp-error">{{ error }}</p>
      </div>
      <div class="flex justify-end gap-2 border-t border-slate-100 px-5 py-3">
        <button type="button" class="btn btn-ghost" @click="emit('close')">{{ t('common.cancel') }}</button>
        <LoadingButton type="submit" class="btn btn-primary" :loading-text="t('common.saving')" :loading="save.pending" data-testid="emp-save">{{ t('common.save') }}</LoadingButton>
      </div>
    </form>
  </div>
</template>
