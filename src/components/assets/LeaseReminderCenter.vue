<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
import LeaseReminderFeed from './LeaseReminderFeed.vue'
import { dismissLeaseReminder, listLeaseReminders, markLeaseRemindersRead, type LeaseReminder } from '../../lib/assetsApi'

/**
 * Lease expiry reminders from "System", shown automatically after sign-in
 * (the list request itself runs the login trigger + scheduled-slot catch-up
 * on the server) and refreshed every few minutes, so the 10:00 / 12:00 /
 * 15:00 WIB reminders appear without reloading. Floating card in the corner;
 * it is hidden when there is nothing to show. No bell icon is added anywhere:
 * the only controls are "read" (click) and close (×) per reminder.
 */
const REFRESH_MS = 5 * 60 * 1000

const reminders = ref<LeaseReminder[]>([])
const busyId = ref<number | null>(null)
let timer: ReturnType<typeof setInterval> | null = null

async function load(): Promise<void> {
  try {
    reminders.value = await listLeaseReminders()
  } catch {
    /* reminders are optional — never disturb the page */
  }
}

async function markRead(id: number): Promise<void> {
  const r = reminders.value.find((x) => x.id === id)
  if (!r || !r.unread) return
  r.unread = false
  try {
    await markLeaseRemindersRead([id])
  } catch {
    r.unread = true
  }
}

/** Close (×): optimistic removal; restored if the server refuses. */
async function dismiss(id: number): Promise<void> {
  const idx = reminders.value.findIndex((x) => x.id === id)
  if (idx < 0) return
  const [removed] = reminders.value.splice(idx, 1)
  busyId.value = id
  try {
    await dismissLeaseReminder(id)
  } catch {
    reminders.value.splice(Math.min(idx, reminders.value.length), 0, removed)
  } finally {
    busyId.value = null
  }
}

function onVisible(): void {
  if (document.visibilityState === 'visible') void load()
}

onMounted(() => {
  void load()
  timer = setInterval(() => void load(), REFRESH_MS)
  document.addEventListener('visibilitychange', onVisible)
})
onUnmounted(() => {
  if (timer) clearInterval(timer)
  document.removeEventListener('visibilitychange', onVisible)
})
</script>

<template>
  <aside
    v-if="reminders.length"
    class="fixed inset-x-4 bottom-4 z-40 overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl sm:inset-x-auto sm:right-6 sm:w-[26rem]"
    role="region"
    aria-live="polite"
    data-testid="lease-reminders"
  >
    <LeaseReminderFeed :reminders="reminders" :busy-id="busyId" @read="markRead" @dismiss="dismiss" />
  </aside>
</template>
