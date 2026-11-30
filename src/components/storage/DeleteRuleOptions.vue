<script setup lang="ts">
import { ShieldAlert } from 'lucide-vue-next'
import { t } from '../../i18n'

/**
 * Delete approval rule of a folder / file (Super Admin): inherit from the
 * parent folder, required, or not required. v-model: null | 1 | 0.
 * `inherited` = the parent's effective rule (shown on the "inherit" option).
 */
const props = defineProps<{ modelValue: number | null; inherited: boolean; kind: 'folder' | 'file'; name?: string }>()
const emit = defineEmits<{ (e: 'update:modelValue', v: number | null): void }>()

const OPTIONS: Array<{ value: number | null; key: 'inherit' | 'required' | 'none' }> = [
  { value: null, key: 'inherit' },
  { value: 1, key: 'required' },
  { value: 0, key: 'none' },
]
const groupName = `delete-rule-${Math.random().toString(36).slice(2)}`
</script>

<template>
  <fieldset class="rounded-xl border border-slate-200 p-3" data-testid="delete-rule-options">
    <legend class="flex items-center gap-1.5 px-1 text-sm font-semibold text-slate-800">
      <ShieldAlert :size="15" class="text-amber-600" /> {{ t('storage.deleteRule') }}
    </legend>
    <p class="mb-2 text-xs text-slate-500">{{ kind === 'folder' ? t('storage.deleteRuleHintFolder') : t('storage.deleteRuleHintFile') }}</p>
    <label v-for="o in OPTIONS" :key="String(o.value)" class="flex cursor-pointer items-start gap-2.5 rounded-lg px-2 py-1.5 text-sm hover:bg-slate-50">
      <input
        type="radio"
        class="mt-0.5 h-4 w-4 text-indigo-600"
        :name="groupName"
        :checked="props.modelValue === o.value"
        :data-testid="`delete-rule-${o.key}`"
        @change="emit('update:modelValue', o.value)"
      />
      <span>
        <span class="font-medium text-slate-800">
          {{ o.key === 'inherit' ? t('storage.deleteRuleInherit') : o.key === 'required' ? t('storage.deleteRuleRequired') : t('storage.deleteRuleNone') }}
        </span>
        <span v-if="o.key === 'inherit'" class="block text-xs text-slate-500">{{ inherited ? t('storage.deleteRuleStateOn') : t('storage.deleteRuleStateOff') }}</span>
      </span>
    </label>
  </fieldset>
</template>
