<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import LoadingButton from '../LoadingButton.vue'
import { getDropReferensi, setDropReferensiEnabled, type DropReferensiStatus } from '../../lib/storageApi'
import { useAsyncAction } from '../../composables/useAsyncAction'
import { t } from '../../i18n'
import { apiErrorMessage } from '../../i18n/systemMessages'

/** Super Admin: switch the reference number mode for dropped folders on / off. */
const emit = defineEmits<{ (e: 'close'): void; (e: 'saved', status: DropReferensiStatus): void }>()

const status = ref<DropReferensiStatus | null>(null)
const draft = ref(false)
const error = ref('')

const save = useAsyncAction(async (): Promise<void> => {
  error.value = ''
  try {
    emit('saved', await setDropReferensiEnabled(draft.value))
    emit('close')
  } catch (err) {
    error.value = apiErrorMessage(err, 'storage.referensiSettingsFailed')
  }
})
function onKey(e: KeyboardEvent): void {
  if (e.key === 'Escape') emit('close')
}
onMounted(async () => {
  window.addEventListener('keydown', onKey)
  try {
    status.value = await getDropReferensi()
    draft.value = status.value.enabled
  } catch (err) {
    error.value = apiErrorMessage(err, 'storage.referensiSettingsLoadFailed')
  }
})
onBeforeUnmount(() => window.removeEventListener('keydown', onKey))
</script>

<template>
  <Teleport to="body">
    <div class="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4" @click.self="emit('close')">
      <div class="w-full max-w-md rounded-2xl bg-white p-6 shadow-2xl" role="dialog" aria-modal="true" aria-labelledby="referensi-settings-title" data-testid="referensi-settings-dialog">
        <h3 id="referensi-settings-title" class="section-title mb-1">{{ t('storage.referensiSettingsTitle') }}</h3>
        <p class="mb-4 text-sm text-slate-500">{{ t('storage.referensiSettingsBody') }}</p>

        <template v-if="status">
          <label class="flex cursor-pointer items-start gap-3 rounded-xl border border-slate-200 px-4 py-3">
            <input v-model="draft" type="checkbox" class="mt-0.5 h-4 w-4 rounded border-slate-300 text-indigo-600" data-testid="referensi-toggle" />
            <span>
              <span class="block text-sm font-medium text-slate-800">{{ t('storage.referensiToggle') }}</span>
              <span class="block text-xs text-slate-500">{{ draft ? t('storage.referensiToggleOn') : t('storage.referensiToggleOff') }}</span>
            </span>
          </label>
          <div class="mt-4 text-sm text-slate-700">
            <p class="font-medium">{{ t('storage.referensiRoles') }}</p>
            <div class="mt-1.5 flex flex-wrap gap-1.5" data-testid="referensi-roles">
              <span class="chip bg-indigo-50 text-indigo-700">super_admin</span>
              <span v-for="r in status.roles" :key="r.id" class="chip bg-slate-100 text-slate-700">{{ r.name }}</span>
            </div>
            <router-link to="/ops/access-management/roles" class="mt-2 inline-block text-sm font-medium text-indigo-600 hover:text-indigo-800">
              {{ t('storage.referensiRolesLink') }}
            </router-link>
          </div>
        </template>
        <p v-else-if="!error" class="text-sm text-slate-500">{{ t('common.loading') }}</p>
        <p v-if="error" class="mt-3 rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-700" role="alert">{{ error }}</p>

        <div class="mt-5 flex justify-end gap-3">
          <button type="button" class="btn btn-secondary" @click="emit('close')">{{ t('common.cancel') }}</button>
          <LoadingButton
            class="btn btn-primary"
            data-testid="referensi-settings-save"
            :loading-text="t('common.saving')"
            :loading="save.pending"
            :disabled="!status || draft === status.enabled"
            @click="save.run()"
          >
            {{ t('common.save') }}
          </LoadingButton>
        </div>
      </div>
    </div>
  </Teleport>
</template>
