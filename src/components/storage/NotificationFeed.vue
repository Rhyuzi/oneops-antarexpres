<script setup lang="ts">
import { computed } from 'vue'
import { Bell, CheckCheck, Check, Trash2, X } from 'lucide-vue-next'
import type { StorageNotification } from '../../lib/storageApi'
import { NOTIFICATION_META, avatarTone, initials, notificationParts, relativeAge } from '../../lib/notificationFeed'
import { formatDate } from '../../lib/storageApi'
import { formatNumber, t } from '../../i18n'

/**
 * Social-feed style notifications (Instagram / Facebook look): avatar with
 * the actor's initials + a coloured action icon, actor and target in bold,
 * unread items highlighted with a dot, relative time ("5 min ago").
 * Clicking an unread item marks it read; "Mark all as read" marks everything.
 */
const props = defineProps<{ notifications: StorageNotification[] }>()
const emit = defineEmits<{ (e: 'read', id: number): void; (e: 'read-all'): void }>()

const unreadCount = computed(() => props.notifications.filter((n) => !n.read_at).length)
const ICONS = { request: Trash2, approved: Check, rejected: X } as const
const metaOf = (n: StorageNotification) => NOTIFICATION_META[n.type] || NOTIFICATION_META.delete_requested
</script>

<template>
  <section class="mb-5" data-testid="dr-notifications">
    <div class="mb-2 flex items-center justify-between gap-3">
      <h4 class="flex items-center gap-2 text-sm font-semibold text-slate-800">
        <Bell :size="15" class="text-indigo-600" /> {{ t('storage.drNotifications') }}
        <span v-if="unreadCount" class="rounded-full bg-rose-600 px-2 py-0.5 text-[11px] font-bold text-white" data-testid="dr-unread-count">{{ formatNumber(unreadCount) }}</span>
      </h4>
      <button
        v-if="unreadCount"
        type="button"
        class="flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-semibold text-indigo-700 hover:bg-indigo-50"
        data-testid="dr-mark-all"
        @click="emit('read-all')"
      >
        <CheckCheck :size="14" /> {{ t('storage.feedMarkAllRead') }}
      </button>
    </div>

    <ul class="max-h-72 divide-y divide-slate-100 overflow-auto rounded-xl border border-slate-200">
      <li
        v-for="n in notifications"
        :key="n.id"
        class="relative flex items-start gap-3 px-3.5 py-3 transition"
        :class="n.read_at ? 'bg-white' : 'cursor-pointer bg-indigo-50/70 hover:bg-indigo-50'"
        data-testid="dr-notification"
        :data-type="n.type"
        :data-unread="n.read_at ? undefined : 'true'"
        :role="n.read_at ? undefined : 'button'"
        :tabindex="n.read_at ? undefined : 0"
        :aria-label="n.read_at ? undefined : t('storage.feedMarkRead')"
        @click="!n.read_at && emit('read', n.id)"
        @keydown.enter="!n.read_at && emit('read', n.id)"
      >
        <!-- Avatar + action icon -->
        <div class="relative shrink-0">
          <span
            class="flex h-10 w-10 items-center justify-center rounded-full text-sm font-bold text-white"
            :class="avatarTone(n.payload?.actor)"
            data-testid="dr-avatar"
          >{{ initials(n.payload?.actor) }}</span>
          <span
            class="absolute -bottom-1 -right-1 flex h-5 w-5 items-center justify-center rounded-full ring-2 ring-white"
            :class="metaOf(n).badge"
            data-testid="dr-action-icon"
            :data-icon="metaOf(n).icon"
          >
            <component :is="ICONS[metaOf(n).icon]" :size="11" :stroke-width="3" />
          </span>
        </div>

        <!-- Text + time -->
        <div class="min-w-0 flex-1">
          <p class="text-sm leading-snug" :class="n.read_at ? 'text-slate-600' : 'text-slate-800'" data-testid="dr-notification-text">
            <template v-for="(part, i) in notificationParts(n.type, n.payload)" :key="i">
              <strong v-if="part.role" class="font-semibold text-slate-900" :data-role="part.role">{{ part.text }}</strong>
              <template v-else>{{ part.text }}</template>
            </template>
          </p>
          <p v-if="n.payload?.note" class="mt-1 rounded-lg bg-white/80 px-2 py-1 text-xs italic text-slate-500 ring-1 ring-slate-100">
            {{ n.payload.note }}
          </p>
          <p class="mt-1 text-xs" :class="n.read_at ? 'text-slate-400' : 'font-semibold text-indigo-600'" :title="formatDate(n.created_at)" data-testid="dr-notification-time">
            {{ relativeAge(n.age_seconds) }}
          </p>
        </div>

        <!-- Unread dot -->
        <span v-if="!n.read_at" class="mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full bg-indigo-600" data-testid="dr-unread-dot" />
      </li>
    </ul>
  </section>
</template>
