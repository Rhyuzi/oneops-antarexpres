<script setup lang="ts">
import { computed } from 'vue'
import { CalendarClock, Car, Cpu, Warehouse, X } from 'lucide-vue-next'
import type { LeaseReminder } from '../../lib/assetsApi'
import { relativeAge } from '../../lib/notificationFeed'
import { reminderParts, slotLabel } from '../../lib/leaseReminder'
import { formatDate } from '../../lib/storageApi'
import { formatNumber, t } from '../../i18n'

/**
 * Lease expiry reminders as a social-feed list, same look as the Delete
 * requests notifications: "System" avatar + coloured asset icon (car /
 * warehouse), asset details in bold, unread highlight + dot, tidy relative
 * time. Each item has a close button (×) → emits 'dismiss'; clicking an
 * unread item → 'read'. No bell icon: this is not a navbar control.
 */
const props = defineProps<{ reminders: LeaseReminder[]; busyId?: number | null }>()
const emit = defineEmits<{ (e: 'read', id: number): void; (e: 'dismiss', id: number): void }>()

const unreadCount = computed(() => props.reminders.filter((r) => r.unread).length)
</script>

<template>
  <section data-testid="lr-feed">
    <div class="flex items-center justify-between gap-3 border-b border-slate-200 px-4 py-3">
      <div class="flex min-w-0 items-center gap-2">
        <CalendarClock :size="17" class="shrink-0 text-amber-600" />
        <div class="min-w-0">
          <p class="truncate text-sm font-semibold text-slate-900">{{ t('assets.reminder.title') }}</p>
          <p class="truncate text-xs text-slate-500">{{ t('assets.reminder.from') }}</p>
        </div>
      </div>
      <span v-if="unreadCount" class="shrink-0 rounded-full bg-rose-600 px-2 py-0.5 text-[11px] font-bold text-white" data-testid="lr-unread-count">{{ formatNumber(unreadCount) }}</span>
    </div>

    <ul class="max-h-[45vh] divide-y divide-slate-100 overflow-auto sm:max-h-[60vh]">
      <li
        v-for="r in reminders"
        :key="r.id"
        class="relative flex items-start gap-3 py-3 pl-4 pr-10 transition"
        :class="r.unread ? 'cursor-pointer bg-amber-50/70 hover:bg-amber-50' : 'bg-white'"
        data-testid="lr-item"
        :data-asset-type="r.asset_type"
        :data-unread="r.unread ? 'true' : undefined"
        :role="r.unread ? 'button' : undefined"
        :tabindex="r.unread ? 0 : undefined"
        :aria-label="r.unread ? t('assets.reminder.markRead') : undefined"
        @click="r.unread && emit('read', r.id)"
        @keydown.enter="r.unread && emit('read', r.id)"
      >
        <!-- "System" avatar + asset icon -->
        <div class="relative shrink-0">
          <span class="flex h-10 w-10 items-center justify-center rounded-full bg-slate-800 text-white" data-testid="lr-avatar" :title="t('assets.reminder.system')">
            <Cpu :size="18" />
          </span>
          <span
            class="absolute -bottom-1 -right-1 flex h-5 w-5 items-center justify-center rounded-full bg-amber-500 text-white ring-2 ring-white"
            data-testid="lr-type-icon"
            :data-icon="r.asset_type"
          >
            <Car v-if="r.asset_type === 'mobil'" :size="11" :stroke-width="3" />
            <Warehouse v-else :size="11" :stroke-width="3" />
          </span>
        </div>

        <div class="min-w-0 flex-1">
          <p class="text-sm leading-snug" :class="r.unread ? 'text-slate-800' : 'text-slate-600'" data-testid="lr-text">
            <template v-for="(part, i) in reminderParts(r)" :key="i">
              <strong v-if="part.role" class="font-semibold text-slate-900" :data-role="part.role">{{ part.text }}</strong>
              <template v-else>{{ part.text }}</template>
            </template>
          </p>
          <p class="mt-1 flex flex-wrap items-center gap-x-1.5 text-xs" :class="r.unread ? 'font-semibold text-amber-700' : 'text-slate-400'" data-testid="lr-time">
            <span>{{ slotLabel(r.slot) }}</span>
            <span aria-hidden="true">·</span>
            <span :title="formatDate(r.created_at)">{{ relativeAge(r.age_seconds) }}</span>
          </p>
        </div>

        <span v-if="r.unread" class="mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full bg-amber-500" data-testid="lr-unread-dot" />

        <!-- Close (×): hides this reminder for the current user only -->
        <button
          type="button"
          class="absolute right-2 top-2 rounded-lg p-1.5 text-slate-400 hover:bg-slate-200/70 hover:text-slate-700 disabled:opacity-50"
          :aria-label="t('assets.reminder.close')"
          :title="t('assets.reminder.close')"
          :disabled="busyId === r.id"
          data-testid="lr-close"
          @click.stop="emit('dismiss', r.id)"
        >
          <X :size="15" />
        </button>
      </li>
    </ul>
  </section>
</template>
