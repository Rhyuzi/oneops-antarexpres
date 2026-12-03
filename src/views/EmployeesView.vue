<script setup lang="ts">
/**
 * Data Karyawan — employees linked by FK to the existing gerai/HUB
 * (loader_hub_kota) and wilayah (master_wilayah) through their cabang;
 * departments belong to one cabang. Create one employee, bulk upload the
 * Finance file (.xlsx/.csv) with a per-row preview, edit (employee.edit) /
 * delete (employee.delete) an employee, and (employee.manage_master)
 * map cabang → hub and manage their departments. Server: /api/employees.
 * Self-service detail form (migration 021): fill-status badge + filter +
 * summary per row (employee.view), the public form link, and the submitted
 * details / KTP / KK (employee.view_detail).
 * Hold Pembayaran (migration 022): red HOLD badge + filter + count for everyone
 * with employee.view, place / release (employee.payment_hold), payment recap
 * for Finance (employee.payment_recap) where held employees are never payable.
 */
import { computed, onMounted, ref, watch } from 'vue'
import { Building2, Eye, Link2, Pencil, Plus, Search, ShieldAlert, Trash2, Upload, Wallet } from 'lucide-vue-next'
import LoadingButton from '../components/LoadingButton.vue'
import { useKeyedActions } from '../composables/useAsyncAction'
import EmployeeCreateDialog from '../components/employees/EmployeeCreateDialog.vue'
import EmployeeBulkDialog from '../components/employees/EmployeeBulkDialog.vue'
import EmployeeBranchesDialog from '../components/employees/EmployeeBranchesDialog.vue'
import EmployeeDetailDialog from '../components/employees/EmployeeDetailDialog.vue'
import EmployeePaymentHoldDialog from '../components/employees/EmployeePaymentHoldDialog.vue'
import EmployeePaymentRecapDialog from '../components/employees/EmployeePaymentRecapDialog.vue'
import { formatDateTime, formatNumber, t, type MessageKey } from '../i18n'
import { apiErrorMessage } from '../i18n/systemMessages'
import { deleteEmployee, getEmployeeMeta, listEmployees, type DetailSummary, type Employee, type EmployeeMeta } from '../lib/employeeApi'

const meta = ref<EmployeeMeta | null>(null)
const rows = ref<Employee[]>([])
const total = ref(0)
const page = ref(1)
const PAGE_SIZE = 25
const loading = ref(true)
const error = ref('')
const message = ref('')
const searchInput = ref('')
const search = ref('')
const wilayahId = ref('')
const branchId = ref('')
const detailStatus = ref('')
const holdFilter = ref('')
const holdId = ref(0)
const summary = ref<DetailSummary | null>(null)
const dialog = ref<'' | 'create' | 'edit' | 'bulk' | 'branches' | 'detail' | 'hold' | 'recap'>('')
const editing = ref<Employee | null>(null)
const detailId = ref(0)
const rowOps = useKeyedActions()
// Every viewer can open the hold info of a HELD employee; placing a hold needs employee.payment_hold.
const hasActions = computed(() => true)
const colspan = computed(() => (hasActions.value ? 9 : 8))
const formLink = `${window.location.origin}/form-karyawan`
const STATUS_BADGE: Record<string, string> = {
  filled: 'bg-emerald-100 text-emerald-700',
  reopened: 'bg-amber-100 text-amber-800',
  empty: 'bg-slate-100 text-slate-600',
}

function openHold(r: Employee): void {
  holdId.value = r.id
  dialog.value = 'hold'
}

function openDetail(r: Employee): void {
  detailId.value = r.id
  dialog.value = 'detail'
}

async function copyLink(): Promise<void> {
  try {
    await navigator.clipboard.writeText(formLink)
    message.value = t('employees.formLinkCopied', { url: formLink })
  } catch {
    window.prompt(t('employees.formLink'), formLink)
  }
}

function openEdit(r: Employee): void {
  editing.value = r
  dialog.value = 'edit'
}

async function remove(r: Employee): Promise<void> {
  if (!window.confirm(t('employees.confirmDelete', { nik: r.nik, name: r.name }))) return
  error.value = ''
  message.value = ''
  try {
    await deleteEmployee(r.id)
    if (rows.value.length === 1 && page.value > 1) page.value--
    await refreshAll(t('employees.deleted', { nik: r.nik }))
  } catch (err) {
    error.value = apiErrorMessage(err, 'employees.deleteFailed')
  }
}

const totalPages = computed(() => Math.max(1, Math.ceil(total.value / PAGE_SIZE)))
const branchOptions = computed(() => (meta.value?.branches ?? []).filter((b) => !wilayahId.value || String(b.wilayah_id) === wilayahId.value))

let seq = 0
async function load(): Promise<void> {
  const mine = ++seq
  loading.value = true
  error.value = ''
  try {
    const r = await listEmployees({
      page: page.value,
      pageSize: PAGE_SIZE,
      search: search.value || undefined,
      wilayahId: wilayahId.value || undefined,
      branchId: branchId.value || undefined,
      detailStatus: detailStatus.value || undefined,
      hold: holdFilter.value || undefined,
    })
    if (mine !== seq) return
    rows.value = r.rows
    total.value = r.total
    summary.value = r.detailSummary
  } catch (err) {
    if (mine === seq) error.value = apiErrorMessage(err, 'employees.loadFailed')
  } finally {
    if (mine === seq) loading.value = false
  }
}

async function loadMeta(): Promise<void> {
  try {
    meta.value = await getEmployeeMeta()
  } catch (err) {
    error.value = apiErrorMessage(err, 'employees.loadFailed')
  }
}

let timer = 0
watch(searchInput, (v) => {
  window.clearTimeout(timer)
  timer = window.setTimeout(() => {
    search.value = v.trim()
    page.value = 1
    void load()
  }, 300)
})
watch(wilayahId, () => {
  if (branchId.value && !branchOptions.value.some((b) => String(b.id) === branchId.value)) branchId.value = ''
})
watch([wilayahId, branchId, detailStatus, holdFilter], () => {
  page.value = 1
  void load()
})

function goPage(p: number): void {
  page.value = Math.min(Math.max(1, p), totalPages.value)
  void load()
}

async function refreshAll(msg?: string): Promise<void> {
  if (msg) message.value = msg
  await Promise.all([load(), loadMeta()])
}

onMounted(() => {
  void load()
  void loadMeta()
})
</script>

<template>
  <div class="space-y-6">
    <div class="flex flex-wrap items-start justify-between gap-3">
      <div class="min-w-0">
        <h1 class="text-xl font-bold text-slate-900">{{ t('employees.title') }}</h1>
        <p class="text-sm text-slate-500">{{ t('employees.subtitle') }}</p>
      </div>
      <div class="flex flex-wrap gap-2">
        <button v-if="meta?.canPaymentRecap" type="button" class="btn btn-secondary px-3 py-1.5 text-sm" data-testid="employees-recap" @click="dialog = 'recap'">
          <Wallet :size="15" /> {{ t('employees.recap.button') }}
        </button>
        <button type="button" class="btn btn-secondary px-3 py-1.5 text-sm" :title="formLink" data-testid="employees-form-link" @click="copyLink">
          <Link2 :size="15" /> {{ t('employees.formLink') }}
        </button>
        <button v-if="meta?.canManageMaster" type="button" class="btn btn-secondary px-3 py-1.5 text-sm" data-testid="employees-branches" @click="dialog = 'branches'">
          <Building2 :size="15" /> {{ t('employees.branchesButton') }}
        </button>
        <template v-if="meta?.canCreate">
          <button type="button" class="btn btn-secondary px-3 py-1.5 text-sm" data-testid="employees-bulk" @click="dialog = 'bulk'">
            <Upload :size="15" /> {{ t('employees.bulkButton') }}
          </button>
          <button type="button" class="btn btn-primary px-3 py-1.5 text-sm" data-testid="employees-add" @click="dialog = 'create'">
            <Plus :size="15" /> {{ t('employees.addButton') }}
          </button>
        </template>
      </div>
    </div>

    <section class="card space-y-4 p-5">
      <div class="flex flex-wrap items-center gap-3">
        <div class="relative min-w-[220px] flex-1">
          <Search class="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" :size="15" />
          <input v-model="searchInput" type="text" class="input py-2 pl-9" :placeholder="t('employees.searchPlaceholder')" :aria-label="t('employees.searchPlaceholder')" data-testid="employees-search" />
        </div>
        <select v-model="wilayahId" class="input w-44 py-2" :aria-label="t('employees.wilayah')" data-testid="employees-filter-wilayah">
          <option value="">{{ t('employees.allWilayah') }}</option>
          <option v-for="w in meta?.wilayah ?? []" :key="w.id" :value="String(w.id)">{{ w.name }}</option>
        </select>
        <select v-model="branchId" class="input w-60 py-2" :aria-label="t('employees.branch')" data-testid="employees-filter-branch">
          <option value="">{{ t('employees.allBranches') }}</option>
          <option v-for="b in branchOptions" :key="b.id" :value="String(b.id)">{{ b.name }}</option>
        </select>
        <select v-model="detailStatus" class="input w-48 py-2" :aria-label="t('employees.detailStatus.label')" data-testid="employees-filter-detail">
          <option value="">{{ t('employees.detailStatus.all') }}</option>
          <option value="filled">{{ t('employees.detailStatus.filled') }}</option>
          <option value="empty">{{ t('employees.detailStatus.empty') }}</option>
          <option value="reopened">{{ t('employees.detailStatus.reopened') }}</option>
        </select>
        <select v-model="holdFilter" class="input w-44 py-2" :aria-label="t('employees.hold.filterLabel')" data-testid="employees-filter-hold">
          <option value="">{{ t('employees.hold.filterAll') }}</option>
          <option value="held">{{ t('employees.hold.filterHeld') }}</option>
          <option value="not_held">{{ t('employees.hold.filterNotHeld') }}</option>
        </select>
        <span class="text-xs text-slate-500" data-testid="employees-total">{{ t('employees.totalRecords', { count: formatNumber(total) }) }}</span>
      </div>
      <div v-if="summary && summary.total" class="flex flex-wrap items-center gap-2 text-xs" data-testid="employees-detail-summary">
        <span class="text-slate-500">{{ t('employees.detailStatus.summary', { filled: formatNumber(summary.filled), total: formatNumber(summary.total) }) }}</span>
        <div class="h-2 min-w-[120px] flex-1 overflow-hidden rounded-full bg-slate-100 sm:max-w-xs">
          <div class="h-full rounded-full bg-emerald-500" :style="{ width: `${Math.round((summary.filled / summary.total) * 100)}%` }" />
        </div>
        <span class="rounded-full bg-emerald-100 px-2 py-0.5 text-emerald-700">{{ t('employees.detailStatus.filled') }}: {{ formatNumber(summary.filled) }}</span>
        <span class="rounded-full bg-slate-100 px-2 py-0.5 text-slate-600">{{ t('employees.detailStatus.empty') }}: {{ formatNumber(summary.empty) }}</span>
        <span v-if="summary.reopened" class="rounded-full bg-amber-100 px-2 py-0.5 text-amber-800">{{ t('employees.detailStatus.reopened') }}: {{ formatNumber(summary.reopened) }}</span>
        <button v-if="summary.held" type="button" class="inline-flex items-center gap-1 rounded-full bg-rose-600 px-2 py-0.5 font-semibold text-white" data-testid="employees-held-count" @click="holdFilter = 'held'">
          <ShieldAlert :size="12" /> {{ t('employees.hold.count', { count: formatNumber(summary.held) }) }}
        </button>
      </div>

      <p v-if="error" class="rounded-xl bg-rose-50 px-3 py-2 text-sm text-rose-700">{{ error }}</p>
      <p v-if="message" class="rounded-xl bg-emerald-50 px-3 py-2 text-sm text-emerald-800" data-testid="employees-message">{{ message }}</p>

      <div class="overflow-auto rounded-xl border border-slate-200">
        <table class="w-full text-left text-sm" data-testid="employees-table">
          <thead class="bg-slate-50 text-xs uppercase text-slate-500">
            <tr>
              <th class="px-3 py-2">{{ t('employees.nik') }}</th>
              <th class="px-3 py-2">{{ t('employees.name') }}</th>
              <th class="px-3 py-2">{{ t('employees.detailStatus.label') }}</th>
              <th class="px-3 py-2">{{ t('employees.branch') }}</th>
              <th class="px-3 py-2">{{ t('employees.department') }}</th>
              <th class="px-3 py-2">{{ t('employees.hub') }}</th>
              <th class="px-3 py-2">{{ t('employees.wilayah') }}</th>
              <th class="px-3 py-2">{{ t('employees.createdAt') }}</th>
              <th v-if="hasActions" class="px-3 py-2 text-right">{{ t('masterData.actions') }}</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-100">
            <tr v-for="r in rows" :key="r.id" :class="r.hold_id ? 'bg-rose-50/70' : ''" :data-testid="`employee-row-${r.nik}`">
              <td class="whitespace-nowrap px-3 py-2 font-mono text-xs text-slate-600">{{ r.nik }}</td>
              <td class="px-3 py-2 text-slate-800">
                {{ r.name }}
                <button
                  v-if="r.hold_id"
                  type="button"
                  class="ml-1 inline-flex items-center gap-1 rounded-md bg-rose-600 px-1.5 py-0.5 align-middle text-[10px] font-bold uppercase tracking-wide text-white"
                  :title="`${t(`employees.hold.category.${r.hold_category}` as MessageKey)} — ${r.hold_reason}`"
                  :data-testid="`employee-hold-badge-${r.nik}`"
                  @click="openHold(r)"
                >
                  <ShieldAlert :size="11" /> {{ t('employees.hold.badge') }}
                </button>
              </td>
              <td class="whitespace-nowrap px-3 py-2">
                <span class="rounded-full px-2 py-0.5 text-xs font-medium" :class="STATUS_BADGE[r.detail_status]" :title="r.detail_submitted_at ? formatDateTime(r.detail_submitted_at) : undefined" :data-testid="`employee-status-${r.nik}`">
                  {{ t(`employees.detailStatus.${r.detail_status}` as MessageKey) }}
                </span>
              </td>
              <td class="px-3 py-2 text-slate-700">{{ r.branch }}</td>
              <td class="px-3 py-2 text-slate-700">{{ r.department }}</td>
              <td class="px-3 py-2 text-xs text-slate-600">{{ r.hub }}</td>
              <td class="px-3 py-2 text-xs text-slate-600">{{ r.wilayah }}</td>
              <td class="whitespace-nowrap px-3 py-2 text-xs text-slate-500">
                {{ formatDateTime(r.created_at) }}
                <span class="block text-slate-400">{{ r.source === 'bulk' ? t('employees.sourceBulk') : t('employees.sourceManual') }}<template v-if="r.created_by"> · {{ r.created_by }}</template></span>
              </td>
              <td v-if="hasActions" class="whitespace-nowrap px-3 py-2 text-right">
                <button v-if="meta?.canHold || r.hold_id" type="button" class="rounded p-1.5" :class="r.hold_id ? 'text-rose-600 hover:text-rose-700' : 'text-slate-400 hover:text-rose-600'" :aria-label="`${t('employees.hold.title')} — ${r.nik}`" :data-testid="`employee-hold-${r.nik}`" @click="openHold(r)">
                  <ShieldAlert :size="15" />
                </button>
                <button v-if="meta?.canViewDetail" type="button" class="rounded p-1.5 text-slate-400 hover:text-indigo-600" :aria-label="`${t('employees.detail.title')} — ${r.nik}`" :data-testid="`employee-detail-${r.nik}`" @click="openDetail(r)">
                  <Eye :size="15" />
                </button>
                <button v-if="meta?.canEdit" type="button" class="rounded p-1.5 text-slate-400 hover:text-indigo-600" :aria-label="`${t('common.edit')} — ${r.nik}`" :data-testid="`employee-edit-${r.nik}`" :disabled="rowOps.isBusy(r.id)" @click="openEdit(r)">
                  <Pencil :size="15" />
                </button>
                <LoadingButton
                  v-if="meta?.canDelete"
                  class="rounded p-1.5 text-slate-400 hover:text-rose-600"
                  :spinner-size="15"
                  :loading="rowOps.isPending(r.id, 'delete')"
                  :aria-label="`${t('common.delete')} — ${r.nik}`"
                  :data-testid="`employee-delete-${r.nik}`"
                  @click="rowOps.run(r.id, 'delete', () => remove(r))"
                >
                  <Trash2 :size="15" />
                </LoadingButton>
              </td>
            </tr>
            <tr v-if="!rows.length && !loading">
              <td :colspan="colspan" class="px-3 py-6 text-center text-sm text-slate-400">{{ t('employees.empty') }}</td>
            </tr>
            <tr v-if="loading && !rows.length">
              <td :colspan="colspan" class="px-3 py-6 text-center text-sm text-slate-400">{{ t('common.loading') }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div class="flex items-center justify-between text-sm text-slate-600">
        <span>{{ t('employees.pageOf', { page: formatNumber(page), pages: formatNumber(totalPages) }) }}</span>
        <div class="flex gap-2">
          <button class="btn btn-secondary px-3 py-1.5" :disabled="page <= 1 || loading" @click="goPage(page - 1)">{{ t('common.prev') }}</button>
          <button class="btn btn-secondary px-3 py-1.5" :disabled="page >= totalPages || loading" @click="goPage(page + 1)">{{ t('common.next') }}</button>
        </div>
      </div>
    </section>

    <EmployeeCreateDialog
      v-if="dialog === 'create' && meta"
      :meta="meta"
      @close="dialog = ''"
      @open-branches="dialog = 'branches'"
      @saved="(nik: string) => { dialog = ''; void refreshAll(t('employees.created', { nik })) }"
    />
    <EmployeeCreateDialog
      v-if="dialog === 'edit' && meta && editing"
      :meta="meta"
      :employee="editing"
      @close="dialog = ''"
      @open-branches="dialog = 'branches'"
      @saved="(nik: string) => { dialog = ''; editing = null; void refreshAll(t('employees.updated', { nik })) }"
    />
    <EmployeeBulkDialog v-if="dialog === 'bulk' && meta" :meta="meta" @close="dialog = ''" @saved="(msg: string) => void refreshAll(msg)" />
    <EmployeePaymentHoldDialog v-if="dialog === 'hold' && holdId" :employee-id="holdId" @close="dialog = ''" @changed="(msg: string) => void refreshAll(msg)" />
    <EmployeePaymentRecapDialog v-if="dialog === 'recap'" :wilayah-id="wilayahId" :branch-id="branchId" @close="dialog = ''" />
    <EmployeeDetailDialog v-if="dialog === 'detail' && detailId" :employee-id="detailId" @close="dialog = ''" @changed="(msg: string) => void refreshAll(msg)" />
    <EmployeeBranchesDialog v-if="dialog === 'branches' && meta" :meta="meta" @close="dialog = ''" @changed="() => void refreshAll()" />
  </div>
</template>
