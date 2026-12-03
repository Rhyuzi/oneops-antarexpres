<script setup lang="ts">
/**
 * Cabang & departments (employee.manage_master).
 * A cabang = Finance NAMA CABANG → an existing gerai/HUB of Master Data; its
 * wilayah follows the hub's DEST CODE (only hubs without one take a chosen
 * wilayah). Re-pointing a cabang moves its employees along (FK cascade).
 * Departments belong to one cabang; a cabang / department still in use cannot
 * be deleted.
 */
import { computed, reactive, ref, watch } from 'vue'
import { Pencil, Plus, Trash2, X } from 'lucide-vue-next'
import LoadingButton from '../LoadingButton.vue'
import { useAsyncAction, useKeyedActions } from '../../composables/useAsyncAction'
import { formatNumber, t } from '../../i18n'
import { apiErrorMessage } from '../../i18n/systemMessages'
import { addDepartment, deleteBranch, deleteDepartment, saveBranch, type EmployeeBranch, type EmployeeMeta } from '../../lib/employeeApi'

const props = defineProps<{ meta: EmployeeMeta }>()
const emit = defineEmits<{ (e: 'close'): void; (e: 'changed'): void }>()

const error = ref('')
const message = ref('')
const search = ref('')
const ops = useKeyedActions()
const newDept = reactive<Record<number, string>>({})

const branches = computed(() => {
  const q = search.value.trim().toLowerCase()
  return props.meta.branches.filter((b) => !q || `${b.name} ${b.hub} ${b.wilayah}`.toLowerCase().includes(q))
})

// --- cabang form ----------------------------------------------------------------------------
const formOpen = ref(false)
const editing = ref<EmployeeBranch | null>(null)
const form = reactive({ name: '', hubId: '', wilayahId: '' })
const formError = ref('')
const hub = computed(() => props.meta.hubs.find((h) => String(h.id) === form.hubId) ?? null)
const hubWilayah = computed(() => (hub.value?.wilayah_id ? props.meta.wilayah.find((w) => w.id === hub.value?.wilayah_id) ?? null : null))
watch(hub, () => {
  if (hubWilayah.value) form.wilayahId = String(hubWilayah.value.id)
})

function openForm(b: EmployeeBranch | null): void {
  editing.value = b
  form.name = b?.name ?? ''
  form.hubId = b ? String(b.hub_id) : ''
  form.wilayahId = b ? String(b.wilayah_id) : ''
  formError.value = ''
  formOpen.value = true
}

const saveForm = useAsyncAction(async (): Promise<void> => {
  formError.value = ''
  if (!form.name.trim()) return void (formError.value = t('employees.branches.nameRequired'))
  if (!form.hubId) return void (formError.value = t('employees.branches.hubRequired'))
  if (!form.wilayahId) return void (formError.value = t('employees.branches.wilayahRequired'))
  try {
    await saveBranch({ name: form.name, hub_id: Number(form.hubId), wilayah_id: Number(form.wilayahId) }, editing.value?.id)
    message.value = editing.value ? t('employees.branches.updated', { name: form.name.trim() }) : t('employees.branches.created', { name: form.name.trim() })
    formOpen.value = false
    emit('changed')
  } catch (err) {
    formError.value = apiErrorMessage(err, 'employees.branches.saveFailed')
  }
})

async function removeBranch(b: EmployeeBranch): Promise<void> {
  if (!window.confirm(t('employees.branches.confirmDelete', { name: b.name }))) return
  error.value = ''
  message.value = ''
  try {
    await deleteBranch(b.id)
    message.value = t('employees.branches.deleted', { name: b.name })
    emit('changed')
  } catch (err) {
    error.value = apiErrorMessage(err, 'employees.branches.saveFailed')
  }
}

async function addDept(b: EmployeeBranch): Promise<void> {
  const name = String(newDept[b.id] || '').trim()
  if (!name) return
  error.value = ''
  message.value = ''
  try {
    await addDepartment(b.id, name)
    newDept[b.id] = ''
    message.value = t('employees.branches.departmentAdded', { name, branch: b.name })
    emit('changed')
  } catch (err) {
    error.value = apiErrorMessage(err, 'employees.branches.saveFailed')
  }
}

async function removeDept(b: EmployeeBranch, id: number, name: string): Promise<void> {
  if (!window.confirm(t('employees.branches.confirmDeleteDepartment', { name, branch: b.name }))) return
  error.value = ''
  message.value = ''
  try {
    await deleteDepartment(id)
    message.value = t('employees.branches.departmentDeleted', { name })
    emit('changed')
  } catch (err) {
    error.value = apiErrorMessage(err, 'employees.branches.saveFailed')
  }
}
</script>

<template>
  <div class="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4" @click.self="emit('close')">
    <div class="flex max-h-[92vh] w-full max-w-5xl flex-col rounded-2xl bg-white shadow-2xl" role="dialog" :aria-label="t('employees.branches.title')" data-testid="employee-branches-dialog">
      <div class="flex items-center justify-between border-b border-slate-100 px-5 py-4">
        <div class="min-w-0">
          <h3 class="text-base font-semibold text-slate-900">{{ t('employees.branches.title') }}</h3>
          <p class="text-xs text-slate-500">{{ t('employees.branches.hint') }}</p>
        </div>
        <button type="button" class="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100" :aria-label="t('common.close')" @click="emit('close')"><X :size="18" /></button>
      </div>

      <div class="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
        <div class="flex flex-wrap items-center gap-3">
          <input v-model="search" type="text" class="input min-w-[220px] flex-1 py-2" :placeholder="t('employees.branches.search')" :aria-label="t('employees.branches.search')" />
          <button type="button" class="btn btn-primary px-3 py-1.5 text-sm" data-testid="branch-add" @click="openForm(null)"><Plus :size="15" /> {{ t('employees.branches.add') }}</button>
        </div>
        <p v-if="error" class="rounded-xl bg-rose-50 px-3 py-2 text-sm text-rose-700" data-testid="branches-error">{{ error }}</p>
        <p v-if="message" class="rounded-xl bg-emerald-50 px-3 py-2 text-sm text-emerald-800" data-testid="branches-message">{{ message }}</p>

        <div class="overflow-auto rounded-xl border border-slate-200">
          <table class="w-full text-left text-sm" data-testid="branches-table">
            <thead class="bg-slate-50 text-xs uppercase text-slate-500">
              <tr>
                <th class="px-3 py-2">{{ t('employees.branch') }}</th>
                <th class="px-3 py-2">{{ t('employees.hub') }} · {{ t('employees.wilayah') }}</th>
                <th class="px-3 py-2">{{ t('employees.branches.departments') }}</th>
                <th class="px-3 py-2 text-right">{{ t('employees.branches.employees') }}</th>
                <th class="px-3 py-2 text-right">{{ t('masterData.actions') }}</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-100">
              <tr v-for="b in branches" :key="b.id" class="align-top" :data-testid="`branch-${b.id}`">
                <td class="px-3 py-2 font-medium text-slate-800">{{ b.name }}</td>
                <td class="px-3 py-2 text-xs text-slate-600">{{ b.hub }}<span class="block text-slate-400">{{ b.wilayah }}</span></td>
                <td class="px-3 py-2">
                  <div class="flex flex-wrap gap-1">
                    <span v-for="d in b.departments" :key="d.id" class="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2 py-0.5 text-xs text-slate-700">
                      {{ d.name }}<span class="text-slate-400">({{ formatNumber(d.employees) }})</span>
                      <button v-if="!d.employees" type="button" class="text-slate-400 hover:text-rose-600" :aria-label="`${t('common.delete')} — ${d.name}`" @click="ops.run(`d${d.id}`, 'delete', () => removeDept(b, d.id, d.name))"><X :size="12" /></button>
                    </span>
                    <span v-if="!b.departments.length" class="text-xs italic text-amber-700">{{ t('employees.branches.noDepartments') }}</span>
                  </div>
                  <form class="mt-2 flex gap-2" @submit.prevent="ops.run(`b${b.id}`, 'dept', () => addDept(b))">
                    <input v-model="newDept[b.id]" type="text" maxlength="150" class="input py-1 text-xs" :placeholder="t('employees.branches.newDepartment')" :data-testid="`dept-input-${b.id}`" />
                    <LoadingButton type="submit" class="btn btn-secondary px-2 py-1 text-xs" :loading="ops.isPending(`b${b.id}`, 'dept')" :data-testid="`dept-add-${b.id}`"><Plus :size="13" /></LoadingButton>
                  </form>
                </td>
                <td class="px-3 py-2 text-right text-slate-700">{{ formatNumber(b.employees) }}</td>
                <td class="whitespace-nowrap px-3 py-2 text-right">
                  <button type="button" class="rounded p-1.5 text-slate-400 hover:text-indigo-600" :aria-label="`${t('common.edit')} — ${b.name}`" @click="openForm(b)"><Pencil :size="15" /></button>
                  <button v-if="!b.employees && !b.departments.length" type="button" class="rounded p-1.5 text-slate-400 hover:text-rose-600" :aria-label="`${t('common.delete')} — ${b.name}`" @click="ops.run(`b${b.id}`, 'delete', () => removeBranch(b))"><Trash2 :size="15" /></button>
                </td>
              </tr>
              <tr v-if="!branches.length">
                <td colspan="5" class="px-3 py-6 text-center text-sm text-slate-400">{{ t('employees.branches.empty') }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <div v-if="formOpen" class="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/40 p-4" @click.self="formOpen = false">
      <form class="w-full max-w-md space-y-4 rounded-2xl bg-white p-5 shadow-2xl" role="dialog" :aria-label="editing ? t('employees.branches.edit') : t('employees.branches.add')" data-testid="branch-form" @submit.prevent="saveForm.run()">
        <div class="flex items-center justify-between">
          <h3 class="text-base font-semibold text-slate-900">{{ editing ? t('employees.branches.edit') : t('employees.branches.add') }}</h3>
          <button type="button" class="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100" :aria-label="t('common.close')" @click="formOpen = false"><X :size="18" /></button>
        </div>
        <div>
          <label class="label" for="br-name">{{ t('employees.branches.name') }}<span class="text-rose-500"> *</span></label>
          <input id="br-name" v-model="form.name" class="input" maxlength="150" :placeholder="t('employees.branches.namePlaceholder')" data-testid="branch-name" />
        </div>
        <div>
          <label class="label" for="br-hub">{{ t('employees.hub') }}<span class="text-rose-500"> *</span></label>
          <select id="br-hub" v-model="form.hubId" class="input" data-testid="branch-hub">
            <option value="" disabled>{{ t('employees.branches.chooseHub') }}</option>
            <option v-for="h in meta.hubs" :key="h.id" :value="String(h.id)">{{ h.hub }}{{ h.dest_code ? ` (${h.dest_code})` : '' }}</option>
          </select>
        </div>
        <div>
          <label class="label" for="br-wilayah">{{ t('employees.wilayah') }}<span class="text-rose-500"> *</span></label>
          <select id="br-wilayah" v-model="form.wilayahId" class="input" :disabled="Boolean(hubWilayah)" data-testid="branch-wilayah">
            <option value="" disabled>{{ t('employees.branches.chooseWilayah') }}</option>
            <option v-for="w in meta.wilayah" :key="w.id" :value="String(w.id)">{{ w.name }}</option>
          </select>
          <p v-if="hubWilayah" class="mt-1 text-xs text-slate-500">{{ t('employees.branches.wilayahFromHub', { code: hub?.dest_code ?? '' }) }}</p>
          <p v-if="editing && editing.employees" class="mt-1 text-xs text-amber-700">{{ t('employees.branches.moveNote', { count: formatNumber(editing.employees) }) }}</p>
        </div>
        <p v-if="formError" class="rounded-xl bg-rose-50 px-3 py-2 text-sm text-rose-700" data-testid="branch-form-error">{{ formError }}</p>
        <div class="flex justify-end gap-2">
          <button type="button" class="btn btn-ghost" @click="formOpen = false">{{ t('common.cancel') }}</button>
          <LoadingButton type="submit" class="btn btn-primary" :loading-text="t('common.saving')" :loading="saveForm.pending" data-testid="branch-save">{{ t('common.save') }}</LoadingButton>
        </div>
      </form>
    </div>
  </div>
</template>
