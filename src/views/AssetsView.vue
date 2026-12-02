<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { Car, Pencil, Plus, Search, Trash2, UserCheck, Warehouse } from 'lucide-vue-next'
import LoadingButton from '../components/LoadingButton.vue'
import AssetFormDialog from '../components/assets/AssetFormDialog.vue'
import DefaultRecipientsDialog from '../components/assets/DefaultRecipientsDialog.vue'
import {
  assetMeta,
  deleteAsset,
  listAssets,
  type Asset,
  type AssetList,
  type AssetMeta,
  type AssetType,
  type DueFilter,
  type Ownership,
} from '../lib/assetsApi'
import { DUE_BADGE, assetLabel, dueLabel, dueStatusLabel, ownershipLabel } from '../lib/leaseReminder'
import { useKeyedActions } from '../composables/useAsyncAction'
import { formatDate, formatNumber, t, type MessageKey } from '../i18n'
import { apiErrorMessage } from '../i18n/systemMessages'

/**
 * Asset Management — cars (Mobil) and warehouses (Gudang): Sewa / Milik,
 * lease period and due status (reminders H-10 … H-7 for Sewa), filters,
 * search, create / edit / delete (asset_management.manage) and the default
 * reminder recipients.
 */
const meta = ref<AssetMeta | null>(null)
const data = ref<AssetList | null>(null)
const loading = ref(true)
const error = ref('')
const message = ref('')

const due = ref<DueFilter | ''>('')
const type = ref<AssetType | ''>('')
const ownership = ref<Ownership | ''>('')
const searchInput = ref('')
const search = ref('')
const page = ref(1)

const formOpen = ref(false)
const editing = ref<Asset | null>(null)
const defaultsOpen = ref(false)
const deleteTarget = ref<Asset | null>(null)
const rowOps = useKeyedActions()

const canManage = computed(() => Boolean(meta.value?.canManage))
const DUE_CHIPS: Array<{ value: DueFilter | ''; label: MessageKey }> = [
  { value: '', label: 'assets.due.all' },
  { value: 'reminder', label: 'assets.due.reminder' },
  { value: 'critical', label: 'assets.due.critical' },
  { value: 'expired', label: 'assets.due.expired' },
  { value: 'active', label: 'assets.due.active' },
]

let seq = 0
async function load(): Promise<void> {
  const mine = ++seq
  loading.value = true
  error.value = ''
  try {
    const out = await listAssets({ due: due.value, type: type.value, ownership: ownership.value, search: search.value, page: page.value, pageSize: 25 })
    if (mine !== seq) return
    data.value = out
    page.value = out.page
  } catch (err) {
    if (mine === seq) error.value = apiErrorMessage(err, 'assets.loadFailed')
  } finally {
    if (mine === seq) loading.value = false
  }
}

async function loadMeta(): Promise<void> {
  try {
    meta.value = await assetMeta()
  } catch (err) {
    error.value = apiErrorMessage(err, 'assets.loadFailed')
  }
}

let debounce: ReturnType<typeof setTimeout> | null = null
watch(searchInput, (v) => {
  if (debounce) clearTimeout(debounce)
  debounce = setTimeout(() => {
    search.value = v.trim()
  }, 300)
})
watch([due, type, ownership, search], () => {
  page.value = 1
  void load()
})
onMounted(() => {
  void loadMeta()
  void load()
})
onUnmounted(() => {
  if (debounce) clearTimeout(debounce)
})

function openForm(a: Asset | null): void {
  editing.value = a
  formOpen.value = true
}
function onSaved(): void {
  formOpen.value = false
  message.value = t('assets.saved')
  void load()
}
function onDefaultsSaved(r: AssetMeta['defaultRecipients']): void {
  defaultsOpen.value = false
  if (meta.value) meta.value.defaultRecipients = r
  message.value = t('assets.defaultSaved')
}
async function confirmDelete(a: Asset): Promise<void> {
  try {
    await deleteAsset(a.id)
    deleteTarget.value = null
    message.value = t('assets.deleted')
    await load()
  } catch (err) {
    deleteTarget.value = null
    error.value = apiErrorMessage(err, 'assets.saveFailed')
  }
}
function goPage(p: number): void {
  page.value = p
  void load()
}
function period(a: Asset): string {
  if (!a.start_date && !a.end_date) return t('common.dash')
  return `${a.start_date ? formatDate(`${a.start_date}T00:00:00`) : t('common.dash')} – ${a.end_date ? formatDate(`${a.end_date}T00:00:00`) : t('common.dash')}`
}
</script>

<template>
  <div class="mx-auto max-w-7xl space-y-5">
    <header class="flex flex-wrap items-start justify-between gap-3">
      <div class="min-w-0">
        <h1 class="text-2xl font-bold text-slate-900">{{ t('assets.title') }}</h1>
        <p class="mt-1 text-sm text-slate-500">{{ t('assets.subtitle') }}</p>
      </div>
      <div v-if="canManage" class="flex flex-wrap gap-2">
        <button type="button" class="btn btn-secondary px-3 py-1.5 text-sm" data-testid="default-recipients-btn" @click="defaultsOpen = true">
          <UserCheck :size="15" /> {{ t('assets.defaultRecipients') }}
        </button>
        <button type="button" class="btn btn-primary px-3 py-1.5 text-sm" data-testid="asset-add" @click="openForm(null)">
          <Plus :size="15" /> {{ t('assets.add') }}
        </button>
      </div>
    </header>

    <section class="card space-y-4 p-5">
      <p v-if="meta && !canManage" class="rounded-xl bg-slate-50 px-3 py-2 text-xs text-slate-500">{{ t('assets.readOnly') }}</p>

      <!-- Due status chips -->
      <div class="flex flex-wrap gap-2" role="tablist">
        <button
          v-for="c in DUE_CHIPS"
          :key="c.value || 'all'"
          type="button"
          role="tab"
          class="rounded-full border px-3 py-1 text-sm"
          :class="due === c.value ? 'border-indigo-400 bg-indigo-50 font-semibold text-indigo-800' : 'border-slate-200 text-slate-600 hover:bg-slate-50'"
          :aria-selected="due === c.value"
          :data-testid="`asset-due-${c.value || 'all'}`"
          @click="due = c.value"
        >
          {{ t(c.label) }}
          <span class="ml-1 text-xs text-slate-400">{{ formatNumber(data ? data.counts[c.value || 'all'] : 0) }}</span>
        </button>
      </div>

      <div class="flex flex-wrap items-center gap-3">
        <div class="relative min-w-[220px] flex-1">
          <Search class="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" :size="15" />
          <input v-model="searchInput" type="text" class="input py-2 pl-9" :placeholder="t('assets.searchPlaceholder')" :aria-label="t('assets.searchPlaceholder')" data-testid="asset-search" />
        </div>
        <select v-model="type" class="input w-40 py-2" :aria-label="t('assets.type')" data-testid="asset-filter-type">
          <option value="">{{ t('assets.allTypes') }}</option>
          <option value="mobil">{{ t('assets.typeMobil') }}</option>
          <option value="gudang">{{ t('assets.typeGudang') }}</option>
        </select>
        <select v-model="ownership" class="input w-40 py-2" :aria-label="t('assets.ownership')" data-testid="asset-filter-ownership">
          <option value="">{{ t('assets.allOwnership') }}</option>
          <option value="sewa">{{ t('assets.ownSewa') }}</option>
          <option value="milik">{{ t('assets.ownMilik') }}</option>
        </select>
        <span class="text-xs text-slate-500">{{ t('assets.total', { count: formatNumber(data?.total ?? 0) }) }}</span>
      </div>

      <p v-if="error" class="rounded-xl bg-rose-50 px-3 py-2 text-sm text-rose-700">{{ error }}</p>
      <p v-if="message" class="rounded-xl bg-emerald-50 px-3 py-2 text-sm text-emerald-800" data-testid="asset-message">{{ message }}</p>

      <div class="overflow-auto rounded-xl border border-slate-200">
        <table class="w-full text-left text-sm">
          <thead class="bg-slate-50 text-xs uppercase text-slate-500">
            <tr>
              <th class="px-3 py-2">{{ t('assets.identity') }}</th>
              <th class="px-3 py-2">{{ t('assets.plate') }}</th>
              <th class="px-3 py-2">{{ t('assets.period') }}</th>
              <th class="px-3 py-2">{{ t('assets.dueStatus') }}</th>
              <th class="px-3 py-2">{{ t('assets.recipients') }}</th>
              <th v-if="canManage" class="px-3 py-2 text-right">{{ t('assets.actions') }}</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-100">
            <tr v-for="a in data?.rows || []" :key="a.id" data-testid="asset-row" :data-due="a.due_status">
              <td class="px-3 py-2">
                <div class="flex items-center gap-2">
                  <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg" :class="a.asset_type === 'mobil' ? 'bg-sky-50 text-sky-600' : 'bg-violet-50 text-violet-600'">
                    <Car v-if="a.asset_type === 'mobil'" :size="16" />
                    <Warehouse v-else :size="16" />
                  </span>
                  <div class="min-w-0">
                    <p class="truncate font-medium text-slate-900" data-testid="asset-label">{{ assetLabel(a.vendor_name, a.asset_type) }}</p>
                    <p class="truncate text-xs text-slate-500" data-testid="asset-sub">
                      <span>{{ a.location }}</span> · <span :class="a.ownership === 'sewa' ? 'text-amber-700' : 'text-sky-700'">{{ ownershipLabel(a.ownership) }}</span>
                    </p>
                    <p v-if="a.notes" class="truncate text-xs text-slate-400">{{ a.notes }}</p>
                  </div>
                </div>
              </td>
              <td class="whitespace-nowrap px-3 py-2 font-mono text-xs text-slate-700" data-testid="asset-plate-cell">{{ a.plate_no || t('common.dash') }}</td>
              <td class="whitespace-nowrap px-3 py-2 text-xs text-slate-600">{{ period(a) }}</td>
              <td class="whitespace-nowrap px-3 py-2">
                <span class="rounded-full px-2 py-0.5 text-xs font-semibold ring-1" :class="DUE_BADGE[a.due_status]" data-testid="asset-due">{{ dueStatusLabel(a.due_status) }}</span>
                <span v-if="a.ownership === 'sewa' && a.days_left !== null" class="ml-1.5 text-xs text-slate-500">{{ dueLabel(a.days_left) }}</span>
              </td>
              <td class="whitespace-nowrap px-3 py-2 text-xs text-slate-500">
                {{ a.recipient_mode === 'custom' ? t('assets.recipientsCustom') : t('assets.recipientsDefault') }}
              </td>
              <td v-if="canManage" class="whitespace-nowrap px-3 py-2 text-right">
                <button type="button" class="rounded p-1.5 text-slate-400 hover:text-indigo-600" :aria-label="`${t('common.edit')} — ${assetLabel(a.vendor_name, a.asset_type)}`" data-testid="asset-edit" @click="openForm(a)">
                  <Pencil :size="15" />
                </button>
                <button type="button" class="rounded p-1.5 text-slate-400 hover:text-rose-600" :aria-label="`${t('common.delete')} — ${assetLabel(a.vendor_name, a.asset_type)}`" data-testid="asset-delete" @click="deleteTarget = a">
                  <Trash2 :size="15" />
                </button>
              </td>
            </tr>
            <tr v-if="!loading && !(data?.rows || []).length">
              <td :colspan="canManage ? 6 : 5" class="px-3 py-6 text-center text-sm text-slate-400" data-testid="asset-empty">{{ t('assets.empty') }}</td>
            </tr>
            <tr v-if="loading && !(data?.rows || []).length">
              <td :colspan="canManage ? 6 : 5" class="px-3 py-6 text-center text-sm text-slate-400">{{ t('common.loading') }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-if="data && data.pages > 1" class="flex items-center justify-between text-sm text-slate-600">
        <span>{{ t('assets.pageOf', { page: formatNumber(data.page), pages: formatNumber(data.pages) }) }}</span>
        <div class="flex gap-2">
          <button class="btn btn-secondary px-3 py-1.5" :disabled="data.page <= 1 || loading" @click="goPage(data.page - 1)">{{ t('common.prev') }}</button>
          <button class="btn btn-secondary px-3 py-1.5" :disabled="data.page >= data.pages || loading" @click="goPage(data.page + 1)">{{ t('common.next') }}</button>
        </div>
      </div>
    </section>

    <AssetFormDialog v-if="formOpen && meta" :asset="editing" :meta="meta" @close="formOpen = false" @saved="onSaved" />
    <DefaultRecipientsDialog v-if="defaultsOpen && meta" :meta="meta" @close="defaultsOpen = false" @saved="onDefaultsSaved" />

    <!-- Delete confirm -->
    <div v-if="deleteTarget" class="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4" @click.self="deleteTarget = null">
      <div class="w-full max-w-md rounded-2xl bg-white p-6 shadow-2xl" role="dialog" :aria-label="t('assets.deleteTitle')" data-testid="asset-delete-dialog">
        <h3 class="mb-2 text-base font-semibold text-rose-700">{{ t('assets.deleteTitle') }}</h3>
        <p class="text-sm text-slate-600">{{ t('assets.deleteBody', { name: assetLabel(deleteTarget.vendor_name, deleteTarget.asset_type) }) }}</p>
        <div class="mt-5 flex justify-end gap-3">
          <button class="btn btn-secondary" @click="deleteTarget = null">{{ t('common.cancel') }}</button>
          <LoadingButton
            class="btn btn-danger"
            :loading-text="t('common.deleting')"
            :loading="rowOps.isPending(deleteTarget.id, 'delete')"
            data-testid="asset-delete-confirm"
            @click="rowOps.run(deleteTarget.id, 'delete', () => confirmDelete(deleteTarget!))"
          >
            {{ t('common.delete') }}
          </LoadingButton>
        </div>
      </div>
    </div>
  </div>
</template>
