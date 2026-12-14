<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import LoadingButton from '../LoadingButton.vue'
import { getDropSerial, setDropSerialEnabled, type DropSerialStatus } from '../../lib/storageApi'
import { useAsyncAction } from '../../composables/useAsyncAction'
import { t } from '../../i18n'
import { apiErrorMessage } from '../../i18n/systemMessages'

/** Super Admin: switch the serial number mode for dropped folders on / off. */
const emit = defineEmits<{ (e: 'close'): void; (e: 'saved', status: DropSerialStatus): void }>()

const status = ref<DropSerialStatus | null>(null)
const draft = ref(false)
const error = ref('')

const save = useAsyncAction(async (): Promise<void> => {
  error.value = ''
  try {
    emit('saved', await setDropSerialEnabled(draft.value))
    emit('close')
  } catch (err) {
    error.value = apiErrorMessage(err, 'storage.serialSettingsFailed')
  }
})
function onKey(e: KeyboardEvent): void {
  if (e.key === 'Escape') emit('close')
}
onMounted(async () => {
  window.addEventListener('keydown', onKey)
  try {
    status.value = await getDropSerial()
    draft.value = status.value.enabled
  } catch (err) {
    error.value = apiErrorMessage(err, 'storage.serialSettingsLoadFailed')
  }
})
onBeforeUnmount(() => window.removeEventListener('keydown', onKey))
</script>

<template>
  <Teleport to="body">
    <div class="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4" @click.self="emit('close')">
      <div class="w-full max-w-md rounded-2xl bg-white p-6 shadow-2xl" role="dialog" aria-modal="true" aria-labelledby="serial-settings-title" data-testid="serial-settings-dialog">
        <h3 id="serial-settings-title" class="section-title mb-1">{{ t('storage.serialSettingsTitle') }}</h3>
        <p class="mb-4 text-sm text-slate-500">{{ t('storage.serialSettingsBody') }}</p>

        <template v-if="status">
          <label class="flex cursor-pointer items-start gap-3 rounded-xl border border-slate-200 px-4 py-3">
            <input v-model="draft" type="checkbox" class="mt-0.5 h-4 w-4 rounded border-slate-300 text-indigo-600" data-testid="serial-toggle" />
            <span>
              <span class="block text-sm font-medium text-slate-800">{{ t('storage.serialToggle') }}</span>
              <span class="block text-xs text-slate-500">{{ draft ? t('storage.serialToggleOn') : t('storage.serialToggleOff') }}</span>
            </span>
          </label>
          <div class="mt-4 text-sm text-slate-700">
            <p class="font-medium">{{ t('storage.serialRoles') }}</p>
            <div class="mt-1.5 flex flex-wrap gap-1.5" data-testid="serial-roles">
              <span class="chip bg-indigo-50 text-indigo-700">super_admin</span>
              <span v-for="r in status.roles" :key="r.id" class="chip bg-slate-100 text-slate-700">{{ r.name }}</span>
            </div>
            <router-link to="/ops/access-management/roles" class="mt-2 inline-block text-sm font-medium text-indigo-600 hover:text-indigo-800">
              {{ t('storage.serialRolesLink') }}
            </router-link>
          </div>
        </template>
        <p v-else-if="!error" class="text-sm text-slate-500">{{ t('common.loading') }}</p>
        <p v-if="error" class="mt-3 rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-700" role="alert">{{ error }}</p>

        <div class="mt-5 flex justify-end gap-3">
          <button type="button" class="btn btn-secondary" @click="emit('close')">{{ t('common.cancel') }}</button>
          <LoadingButton
            class="btn btn-primary"
            data-testid="serial-settings-save"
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
