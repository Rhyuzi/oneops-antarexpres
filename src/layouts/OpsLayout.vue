<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch, computed } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { LogOut, Menu, PanelLeftClose, PanelLeftOpen, UserCog, X } from 'lucide-vue-next'
import { authStore } from '../stores/auth'
import LoadingButton from '../components/LoadingButton.vue'
import AccountMenu from '../components/account/AccountMenu.vue'
import { roleName, useRoleSwitch } from '../composables/useRoleSwitch'
import LanguageSwitcher from '../components/LanguageSwitcher.vue'
import SidebarNav from '../components/SidebarNav.vue'
import { buildNavSections } from '../lib/navigation'
import { BRAND_MARK_URL } from '../lib/brand'
import { t } from '../i18n'
import { useAsyncAction } from '../composables/useAsyncAction'

const route = useRoute()
const router = useRouter()
const roleSwitch = useRoleSwitch()

// Sidebar state: desktop collapse + mobile off-canvas.
const collapsed = ref(false)
const mobileOpen = ref(false)
const isDesktop = ref(true)

function checkWidth(): void {
  isDesktop.value = window.innerWidth >= 1024
  if (isDesktop.value) mobileOpen.value = false
}

onMounted(() => {
  checkWidth()
  window.addEventListener('resize', checkWidth)
})
onUnmounted(() => window.removeEventListener('resize', checkWidth))

// Close the mobile sidebar after navigation (per spec §11).
watch(
  () => route.fullPath,
  () => {
    mobileOpen.value = false
  }
)

// Sidebar: Data Warrior on its own at the top, then light domain sub-labels
// (lib/navigation.ts). Recomputed when the (active) role changes.
const navSections = computed(() =>
  buildNavSections({ can: (k) => authStore.can(k), isSuperAdmin: authStore.isSuperAdmin })
)
const activeName = computed(() => (typeof route.name === 'string' ? route.name : null))

const logoutAction = useAsyncAction(async (): Promise<void> => {
  await authStore.logout()
  await router.push('/login')
})
</script>

<template>
  <div class="flex min-h-screen bg-slate-100">
    <!-- Mobile overlay -->
    <div
      v-if="mobileOpen"
      class="fixed inset-0 z-30 bg-slate-900/50 lg:hidden"
      @click="mobileOpen = false"
    />

    <!-- Sidebar: always exactly one viewport tall (100vh fallback, 100dvh where
         supported). Mobile = fixed drawer; desktop = sticky, so it stays in the
         layout flow (width unchanged) but no longer grows with — and scrolls
         away with — the page content. Inside: brand + account are shrink-0,
         only the nav between them scrolls. -->
    <aside
      class="h-viewport fixed left-0 top-0 z-40 flex w-64 flex-col border-r border-slate-200 bg-white transition-transform duration-200 lg:sticky lg:translate-x-0"
      :class="[
        mobileOpen ? 'translate-x-0' : '-translate-x-full',
        collapsed && isDesktop ? 'lg:w-[76px]' : 'lg:w-64',
      ]"
    >
      <!-- Brand: AX Core mark + name / suite (display only; Data Warrior stays the first nav item) -->
      <div class="flex h-16 shrink-0 items-center gap-3 border-b border-slate-200 px-4" data-testid="sidebar-brand">
        <img :src="BRAND_MARK_URL" alt="" width="36" height="36" class="h-9 w-9 shrink-0 rounded-xl shadow-sm shadow-red-200" data-testid="sidebar-brand-mark" />
        <div v-if="!(collapsed && isDesktop)" class="min-w-0">
          <p class="truncate text-sm font-bold text-slate-900" data-testid="sidebar-brand-name">{{ t('common.appName') }}</p>
          <p class="truncate text-xs text-slate-500" data-testid="sidebar-brand-suite">{{ t('common.appSuite') }}</p>
        </div>
        <button
          class="ml-auto rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600 lg:hidden"
          :aria-label="t('nav.closeMenu')"
          @click="mobileOpen = false"
        >
          <X :size="18" />
        </button>
      </div>

      <!-- Navigation -->
      <SidebarNav :sections="navSections" :active-name="activeName" :compact="collapsed && isDesktop" />

      <!-- User + collapse: anchored at the bottom, outside the nav scroll area -->
      <div class="shrink-0 border-t border-slate-200 bg-white p-3">
        <div
          class="flex items-center gap-1"
          :class="{ 'justify-center': collapsed && isDesktop }"
        >
          <!-- Account menu: Account Settings + Switch Role -->
          <AccountMenu :compact="collapsed && isDesktop" />
          <LoadingButton
            v-if="!(collapsed && isDesktop)"
            class="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-rose-600 disabled:cursor-not-allowed"
            :title="t('nav.signOut')"
            :aria-label="t('nav.signOut')"
            :spinner-size="18"
            :loading="logoutAction.pending"
            @click="logoutAction.run()"
          >
            <LogOut :size="18" />
          </LoadingButton>
        </div>

        <!-- Language: segmented control, or a single toggle when collapsed -->
        <div class="mt-1 px-2">
          <LanguageSwitcher v-if="!(collapsed && isDesktop)" />
          <LanguageSwitcher v-else compact />
        </div>

        <button
          class="mt-2 hidden w-full items-center justify-center gap-2 rounded-xl px-3 py-2 text-xs font-semibold text-slate-400 hover:bg-slate-100 hover:text-slate-600 lg:flex"
          :class="{ 'px-2': collapsed && isDesktop }"
          :title="collapsed ? t('nav.expandSidebar') : undefined"
          :aria-label="collapsed ? t('nav.expandSidebar') : t('nav.collapse')"
          @click="collapsed = !collapsed"
        >
          <PanelLeftClose v-if="!collapsed" :size="16" />
          <PanelLeftOpen v-else :size="16" />
          <span v-if="!collapsed">{{ t('nav.collapse') }}</span>
        </button>
      </div>
    </aside>

    <!-- Main -->
    <div class="flex min-w-0 flex-1 flex-col">
      <!-- Mobile top bar -->
      <header class="sticky top-0 z-20 flex h-14 items-center gap-3 border-b border-slate-200 bg-white px-4 lg:hidden">
        <button
          class="rounded-lg p-2 text-slate-500 hover:bg-slate-100"
          :aria-label="t('nav.openMenu')"
          @click="mobileOpen = true"
        >
          <Menu :size="20" />
        </button>
        <img :src="BRAND_MARK_URL" alt="" width="24" height="24" class="h-6 w-6 shrink-0 rounded-md" />
        <p class="font-bold text-slate-900">{{ t('common.appName') }}</p>
        <span class="ml-auto text-xs font-semibold text-slate-400">
          {{ authStore.displayName }}
        </span>
      </header>

      <main class="min-w-0 flex-1 p-4 sm:p-6">
        <div
          v-if="roleSwitch.state.notice !== undefined"
          class="mb-4 flex items-center gap-3 rounded-xl border border-sky-200 bg-sky-50 px-4 py-2.5 text-sm text-sky-800"
          role="status"
        >
          <UserCog :size="16" class="shrink-0" />
          <span class="flex-1">
            {{ roleSwitch.state.notice ? t('account.nowActingAs', { role: roleName(roleSwitch.state.notice) }) : t('account.nowAllRoles') }}
          </span>
          <button type="button" class="rounded p-1 hover:bg-brand-100" :aria-label="t('common.close')" @click="roleSwitch.dismissNotice()">
            <X :size="14" />
          </button>
        </div>
        <!-- Re-mounted after Switch Role so data loaded with the previous
             role's rights is fetched again with the new ones. -->
        <router-view v-slot="{ Component }">
          <component :is="Component" :key="roleSwitch.state.sessionKey" />
        </router-view>
      </main>
    </div>
  </div>
</template>
