<script setup lang="ts">
import { ref } from 'vue'
import { UserCheck, X } from 'lucide-vue-next'
import LoadingButton from '../LoadingButton.vue'
import RecipientPicker from './RecipientPicker.vue'
import { saveDefaultRecipients, type AssetMeta, type Recipients } from '../../lib/assetsApi'
import { useAsyncAction } from '../../composables/useAsyncAction'
import { t } from '../../i18n'
import { apiErrorMessage } from '../../i18n/systemMessages'

/** Global default lease-reminder recipients (assets set to "Default recipients"). */
const props = defineProps<{ meta: AssetMeta }>()
const emit = defineEmits<{ (e: 'close'): void; (e: 'saved', r: Recipients): void }>()

const value = ref({
  roles: props.meta.defaultRecipients.roles.map((r) => r.name),
  users: props.meta.defaultRecipients.users.map((u) => u.id),
})
const error = ref('')

const save = useAsyncAction(async () => {
  error.value = ''
  try {
    emit('saved', await saveDefaultRecipients(value.value))
  } catch (err) {
    error.value = apiErrorMessage(err, 'assets.saveFailed')
  }
})
</script>

<template>
  <div class="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4" @click.self="emit('close')">
    <div class="flex max-h-[90vh] w-full max-w-xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl" role="dialog" :aria-label="t('assets.defaultRecipients')" data-testid="default-recipients-dialog">
      <div class="flex items-center gap-3 border-b border-slate-200 px-5 py-3.5">
        <UserCheck :size="18" class="text-amber-600" />
        <p class="flex-1 font-semibold text-slate-900">{{ t('assets.defaultRecipients') }}</p>
        <button type="button" class="rounded-lg p-2 text-slate-400 hover:bg-slate-100" :aria-label="t('common.close')" @click="emit('close')">
          <X :size="18" />
        </button>
      </div>
      <div class="space-y-3 overflow-auto p-5">
        <p class="text-sm text-slate-600">{{ t('assets.defaultRecipientsHint') }}</p>
        <RecipientPicker v-model="value" :roles="meta.options.roles" :users="meta.options.users" id-prefix="default-rcp" />
        <p v-if="error" class="rounded-xl bg-rose-50 px-3 py-2 text-sm text-rose-700">{{ error }}</p>
      </div>
      <div class="flex justify-end gap-2 border-t border-slate-200 px-5 py-3">
        <button type="button" class="btn btn-ghost" @click="emit('close')">{{ t('common.cancel') }}</button>
        <LoadingButton class="btn btn-primary" :loading-text="t('common.saving')" :loading="save.pending" data-testid="default-recipients-save" @click="save.run()">{{ t('common.save') }}</LoadingButton>
      </div>
    </div>
  </div>
</template>
