<script setup lang="ts">
import { computed, ref } from 'vue'
import { Search, ShieldCheck, User, Users } from 'lucide-vue-next'
import type { RecipientRole, RecipientUser } from '../../lib/assetsApi'
import { roleName } from '../../composables/useRoleSwitch'
import { formatNumber, t } from '../../i18n'

/**
 * Reminder recipients "like permissions": roles and/or specific users.
 * super_admin is never offered — Super Admins always receive reminders.
 */
const props = defineProps<{
  roles: RecipientRole[]
  users: RecipientUser[]
  modelValue: { roles: string[]; users: number[] }
  idPrefix?: string
}>()
const emit = defineEmits<{ (e: 'update:modelValue', v: { roles: string[]; users: number[] }): void }>()

const q = ref('')
const prefix = computed(() => props.idPrefix || 'rcp')
const visibleUsers = computed(() => {
  const s = q.value.trim().toLowerCase()
  const list = props.users.filter((u) => !(u.roles || []).includes('super_admin'))
  if (!s) return list
  return list.filter((u) => `${u.full_name || ''} ${u.username} ${(u.roles || []).join(' ')}`.toLowerCase().includes(s))
})
const roleChoices = computed(() => props.roles.filter((r) => r.name !== 'super_admin'))

function toggleRole(name: string): void {
  const set = new Set(props.modelValue.roles)
  if (set.has(name)) set.delete(name)
  else set.add(name)
  emit('update:modelValue', { roles: [...set], users: props.modelValue.users })
}
function toggleUser(id: number): void {
  const set = new Set(props.modelValue.users)
  if (set.has(id)) set.delete(id)
  else set.add(id)
  emit('update:modelValue', { roles: props.modelValue.roles, users: [...set] })
}
</script>

<template>
  <div class="space-y-3" data-testid="recipient-picker">
    <p class="flex items-center gap-2 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-500">
      <ShieldCheck :size="14" class="shrink-0 text-indigo-500" /> {{ t('assets.recipientsSuperNote') }}
    </p>

    <div>
      <p class="mb-1.5 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-slate-500">
        <Users :size="13" /> {{ t('assets.recipientsRoles') }}
        <span class="font-normal normal-case text-slate-400">{{ formatNumber(modelValue.roles.length) }}</span>
      </p>
      <div class="flex flex-wrap gap-2">
        <label
          v-for="r in roleChoices"
          :key="r.id"
          class="flex cursor-pointer items-center gap-2 rounded-full border px-3 py-1 text-sm capitalize"
          :class="modelValue.roles.includes(r.name) ? 'border-indigo-400 bg-indigo-50 text-indigo-800' : 'border-slate-200 text-slate-600 hover:bg-slate-50'"
          :data-testid="`${prefix}-role-${r.name}`"
        >
          <input type="checkbox" class="rounded border-slate-300" :checked="modelValue.roles.includes(r.name)" @change="toggleRole(r.name)" />
          {{ roleName(r.name) }}
        </label>
      </div>
    </div>

    <div>
      <p class="mb-1.5 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-slate-500">
        <User :size="13" /> {{ t('assets.recipientsUsers') }}
        <span class="font-normal normal-case text-slate-400">{{ formatNumber(modelValue.users.length) }}</span>
      </p>
      <div class="relative mb-2">
        <Search class="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" :size="14" />
        <input v-model="q" type="text" class="input py-1.5 pl-8 text-sm" :placeholder="t('assets.recipientsSearch')" :aria-label="t('assets.recipientsSearch')" />
      </div>
      <ul class="max-h-40 divide-y divide-slate-100 overflow-auto rounded-xl border border-slate-200">
        <li v-for="u in visibleUsers" :key="u.id">
          <label class="flex cursor-pointer items-center gap-3 px-3 py-2 text-sm hover:bg-slate-50" :data-testid="`${prefix}-user-${u.username}`">
            <input type="checkbox" class="rounded border-slate-300" :checked="modelValue.users.includes(u.id)" @change="toggleUser(u.id)" />
            <span class="min-w-0 flex-1 truncate text-slate-800">{{ u.full_name || u.username }}</span>
            <span class="shrink-0 truncate text-xs capitalize text-slate-400">{{ (u.roles || []).map(roleName).join(', ') }}</span>
          </label>
        </li>
        <li v-if="!visibleUsers.length" class="px-3 py-3 text-center text-xs text-slate-400">{{ t('assets.recipientsNoUsers') }}</li>
      </ul>
    </div>
  </div>
</template>
