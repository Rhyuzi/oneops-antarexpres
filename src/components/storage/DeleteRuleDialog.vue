<script setup lang="ts">
import { ref } from 'vue'
import LoadingButton from '../LoadingButton.vue'
import DeleteRuleOptions from './DeleteRuleOptions.vue'
import { setDeleteApproval } from '../../lib/storageApi'
import { useAsyncAction } from '../../composables/useAsyncAction'
import { t } from '../../i18n'
import { apiErrorMessage } from '../../i18n/systemMessages'

/** Super Admin: "Notify on delete" rule of one folder or file (⋮ menu). */
const props = defineProps<{ kind: 'folder' | 'file'; id: number; name: string; value: number | null; inherited: boolean }>()
const emit = defineEmits<{ (e: 'close'): void; (e: 'saved', effective: boolean): void }>()

const draft = ref<number | null>(props.value)
const error = ref('')
const save = useAsyncAction(async (): Promise<void> => {
  error.value = ''
  try {
    const out = await setDeleteApproval(props.kind, props.id, draft.value === null ? null : draft.value === 1)
    emit('saved', out.delete_approval_effective)
    emit('close')
  } catch (err) {
    error.value = apiErrorMessage(err, 'storage.deleteRuleFailed')
  }
})
</script>

<template>
  <Teleport to="body">
    <div class="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4" @click.self="emit('close')">
      <div class="w-full max-w-md rounded-2xl bg-white p-6 shadow-2xl" role="dialog" data-testid="delete-rule-dialog">
        <h3 class="section-title mb-1">{{ t('storage.deleteRuleTitle') }}</h3>
        <p class="mb-4 truncate text-sm text-slate-500">{{ name }}</p>
        <DeleteRuleOptions v-model="draft" :inherited="inherited" :kind="kind" />
        <p v-if="error" class="mt-3 rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-700">{{ error }}</p>
        <div class="mt-5 flex justify-end gap-3">
          <button class="btn btn-secondary" @click="emit('close')">{{ t('common.cancel') }}</button>
          <LoadingButton class="btn btn-primary" :loading-text="t('common.saving')" :loading="save.pending" :disabled="draft === value" data-testid="delete-rule-save" @click="save.run()">
            {{ t('common.save') }}
          </LoadingButton>
        </div>
      </div>
    </div>
  </Teleport>
</template>
