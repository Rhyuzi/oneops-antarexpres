<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { UserCheck, Car, Warehouse, X } from 'lucide-vue-next'
import LoadingButton from '../LoadingButton.vue'
import RecipientPicker from './RecipientPicker.vue'
import { createAsset, getAsset, updateAsset, type Asset, type AssetInput, type AssetMeta, type AssetType, type Ownership } from '../../lib/assetsApi'
import { assetLabel } from '../../lib/leaseReminder'
import { useAsyncAction } from '../../composables/useAsyncAction'
import { formatNumber, t } from '../../i18n'
import { apiErrorMessage } from '../../i18n/systemMessages'

/**
 * Create / edit an asset (Mobil or Gudang): vendor, type, No Pol (Mobil
 * only), location, Sewa / Milik, lease dates (required for Sewa) and the
 * reminder recipients (global default or custom roles / users).
 */
const props = defineProps<{ asset: Asset | null; meta: AssetMeta }>()
const emit = defineEmits<{ (e: 'close'): void; (e: 'saved', asset: Asset): void }>()

const form = reactive<AssetInput>({
  vendor_name: '',
  asset_type: 'mobil',
  plate_no: '',
  location: '',
  ownership: 'sewa',
  start_date: '',
  end_date: '',
  notes: '',
  recipient_mode: 'default',
  recipients: { roles: [], users: [] },
})
const error = ref('')
const loadingRecipients = ref(false)

const TYPES: Array<{ value: AssetType; label: 'assets.typeMobil' | 'assets.typeGudang'; icon: unknown }> = [
  { value: 'mobil', label: 'assets.typeMobil', icon: Car },
  { value: 'gudang', label: 'assets.typeGudang', icon: Warehouse },
]
const OWNERSHIP: Array<{ value: Ownership; label: 'assets.ownSewa' | 'assets.ownMilik' }> = [
  { value: 'sewa', label: 'assets.ownSewa' },
  { value: 'milik', label: 'assets.ownMilik' },
]

const preview = computed(() => (form.vendor_name.trim() ? assetLabel(form.vendor_name.trim(), form.asset_type) : ''))
const isSewa = computed(() => form.ownership === 'sewa')
const defaultSummary = computed(() =>
  t('assets.recipientsSummary', {
    roles: formatNumber(props.meta.defaultRecipients.roles.length),
    users: formatNumber(props.meta.defaultRecipients.users.length),
  })
)

onMounted(async () => {
  const a = props.asset
  if (!a) return
  Object.assign(form, {
    vendor_name: a.vendor_name,
    asset_type: a.asset_type,
    plate_no: a.plate_no || '',
    location: a.location,
    ownership: a.ownership,
    start_date: a.start_date || '',
    end_date: a.end_date || '',
    notes: a.notes || '',
    recipient_mode: a.recipient_mode,
  })
  if (a.recipient_mode === 'custom') {
    loadingRecipients.value = true
    try {
      const full = await getAsset(a.id)
      form.recipients = { roles: (full.recipients?.roles || []).map((r) => r.name), users: (full.recipients?.users || []).map((u) => u.id) }
    } catch (err) {
      error.value = apiErrorMessage(err, 'assets.loadFailed')
    } finally {
      loadingRecipients.value = false
    }
  }
})

const save = useAsyncAction(async () => {
  error.value = ''
  const payload: AssetInput = {
    ...form,
    plate_no: form.asset_type === 'mobil' ? form.plate_no : '',
    recipients: form.recipient_mode === 'custom' ? form.recipients : { roles: [], users: [] },
  }
  try {
    const saved = props.asset ? await updateAsset(props.asset.id, payload) : await createAsset(payload)
    emit('saved', saved)
  } catch (err) {
    error.value = apiErrorMessage(err, 'assets.saveFailed')
  }
})
</script>

<template>
  <div class="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4" @click.self="emit('close')">
    <form
      class="flex max-h-[92vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl"
      role="dialog"
      :aria-label="asset ? t('assets.editTitle') : t('assets.addTitle')"
      data-testid="asset-form"
      @submit.prevent="save.run()"
    >
      <div class="flex items-center gap-3 border-b border-slate-200 px-5 py-3.5">
        <div class="min-w-0 flex-1">
          <h3 class="font-semibold text-slate-900">{{ asset ? t('assets.editTitle') : t('assets.addTitle') }}</h3>
          <p v-if="preview" class="truncate text-xs text-slate-500" data-testid="asset-label-preview">{{ preview }}</p>
        </div>
        <button type="button" class="rounded-lg p-2 text-slate-400 hover:bg-slate-100" :aria-label="t('common.close')" @click="emit('close')">
          <X :size="18" />
        </button>
      </div>

      <div class="space-y-4 overflow-auto p-5">
        <div class="grid gap-4 sm:grid-cols-2">
          <div class="sm:col-span-2">
            <label class="label" for="asset-vendor">{{ t('assets.vendor') }}<span class="text-rose-500"> *</span></label>
            <input id="asset-vendor" v-model="form.vendor_name" class="input" maxlength="150" required data-testid="asset-vendor" />
          </div>

          <div>
            <span class="label">{{ t('assets.type') }}<span class="text-rose-500"> *</span></span>
            <div class="grid grid-cols-2 gap-2" role="radiogroup" :aria-label="t('assets.type')">
              <button
                v-for="o in TYPES"
                :key="o.value"
                type="button"
                role="radio"
                :aria-checked="form.asset_type === o.value"
                class="flex items-center justify-center gap-2 rounded-xl border px-3 py-2 text-sm font-medium"
                :class="form.asset_type === o.value ? 'border-indigo-400 bg-indigo-50 text-indigo-800' : 'border-slate-200 text-slate-600 hover:bg-slate-50'"
                :data-testid="`asset-type-${o.value}`"
                @click="form.asset_type = o.value"
              >
                <component :is="o.icon" :size="16" /> {{ t(o.label) }}
              </button>
            </div>
          </div>

          <div>
            <label class="label" for="asset-plate">{{ t('assets.plate') }}<span v-if="form.asset_type === 'mobil'" class="text-rose-500"> *</span></label>
            <input
              v-if="form.asset_type === 'mobil'"
              id="asset-plate"
              v-model="form.plate_no"
              class="input uppercase"
              maxlength="20"
              required
              :placeholder="t('assets.platePlaceholder')"
              data-testid="asset-plate"
            />
            <input v-else id="asset-plate" class="input bg-slate-50 text-slate-400" disabled :value="t('common.dash')" :title="t('assets.plateGudang')" />
          </div>

          <div class="sm:col-span-2">
            <label class="label" for="asset-location">{{ t('assets.location') }}<span class="text-rose-500"> *</span></label>
            <input id="asset-location" v-model="form.location" class="input" maxlength="200" required data-testid="asset-location" />
          </div>

          <div class="sm:col-span-2">
            <span class="label">{{ t('assets.ownership') }}<span class="text-rose-500"> *</span></span>
            <div class="grid grid-cols-2 gap-2" role="radiogroup" :aria-label="t('assets.ownership')">
              <button
                v-for="o in OWNERSHIP"
                :key="o.value"
                type="button"
                role="radio"
                :aria-checked="form.ownership === o.value"
                class="rounded-xl border px-3 py-2 text-sm font-medium"
                :class="form.ownership === o.value ? 'border-indigo-400 bg-indigo-50 text-indigo-800' : 'border-slate-200 text-slate-600 hover:bg-slate-50'"
                :data-testid="`asset-own-${o.value}`"
                @click="form.ownership = o.value"
              >
                {{ t(o.label) }}
              </button>
            </div>
            <p class="mt-1 text-xs text-slate-400">{{ t('assets.reminderOnlySewa') }}</p>
          </div>

          <div>
            <label class="label" for="asset-start">{{ t('assets.startDate') }}<span v-if="isSewa" class="text-rose-500"> *</span></label>
            <input id="asset-start" v-model="form.start_date" type="date" class="input" :required="isSewa" data-testid="asset-start" />
          </div>
          <div>
            <label class="label" for="asset-end">{{ t('assets.endDate') }}<span v-if="isSewa" class="text-rose-500"> *</span></label>
            <input id="asset-end" v-model="form.end_date" type="date" class="input" :required="isSewa" :min="form.start_date || undefined" data-testid="asset-end" />
          </div>

          <div class="sm:col-span-2">
            <label class="label" for="asset-notes">{{ t('assets.notes') }}</label>
            <textarea id="asset-notes" v-model="form.notes" class="input min-h-[60px]" maxlength="500" />
          </div>
        </div>

        <!-- Reminder recipients -->
        <fieldset class="rounded-xl border border-slate-200 p-4">
          <legend class="flex items-center gap-2 px-1 text-sm font-semibold text-slate-800"><UserCheck :size="15" class="text-amber-600" /> {{ t('assets.recipients') }}</legend>
          <div class="mb-3 grid gap-2 sm:grid-cols-2">
            <label class="flex cursor-pointer items-start gap-2 rounded-xl border px-3 py-2 text-sm" :class="form.recipient_mode === 'default' ? 'border-indigo-400 bg-indigo-50' : 'border-slate-200'">
              <input v-model="form.recipient_mode" type="radio" value="default" class="mt-0.5" data-testid="asset-rcp-default" />
              <span>
                <span class="block font-medium text-slate-800">{{ t('assets.recipientsDefault') }}</span>
                <span class="block text-xs text-slate-500">{{ defaultSummary }}</span>
              </span>
            </label>
            <label class="flex cursor-pointer items-start gap-2 rounded-xl border px-3 py-2 text-sm" :class="form.recipient_mode === 'custom' ? 'border-indigo-400 bg-indigo-50' : 'border-slate-200'">
              <input v-model="form.recipient_mode" type="radio" value="custom" class="mt-0.5" data-testid="asset-rcp-custom" />
              <span>
                <span class="block font-medium text-slate-800">{{ t('assets.recipientsCustom') }}</span>
                <span class="block text-xs text-slate-500">{{ t('assets.recipientsCustomHint') }}</span>
              </span>
            </label>
          </div>
          <p v-if="loadingRecipients" class="text-xs text-slate-400">{{ t('common.loading') }}</p>
          <RecipientPicker
            v-else-if="form.recipient_mode === 'custom'"
            v-model="form.recipients"
            :roles="meta.options.roles"
            :users="meta.options.users"
            id-prefix="asset-rcp"
          />
        </fieldset>

        <p v-if="error" class="rounded-xl bg-rose-50 px-3 py-2 text-sm text-rose-700" data-testid="asset-form-error">{{ error }}</p>
      </div>

      <div class="flex justify-end gap-2 border-t border-slate-200 px-5 py-3">
        <button type="button" class="btn btn-ghost" @click="emit('close')">{{ t('common.cancel') }}</button>
        <LoadingButton type="submit" class="btn btn-primary" :loading-text="t('common.saving')" :loading="save.pending" data-testid="asset-save">{{ t('common.save') }}</LoadingButton>
      </div>
    </form>
  </div>
</template>
