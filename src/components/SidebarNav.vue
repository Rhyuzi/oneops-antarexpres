<script setup lang="ts">
/**
 * OPS sidebar links (structure: lib/navigation.ts). Sections are light
 * sub-labels — never collapsed, so every module stays one click away. With the
 * sidebar collapsed (icons only) the labels give way to a thin divider.
 */
import { t } from '../i18n'
import type { NavSection } from '../lib/navigation'

defineProps<{
  sections: NavSection[]
  /** Route name of the current page. */
  activeName: string | null
  /** Icon-only sidebar (desktop collapse). */
  compact?: boolean
}>()
</script>

<template>
  <nav class="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-3" data-testid="sidebar-nav">
    <div
      v-for="(section, i) in sections"
      :key="section.key"
      :class="i > 0 ? (compact ? 'mt-2 border-t border-slate-100 pt-2' : 'mt-4') : ''"
      :data-section="section.key"
      data-testid="nav-section"
    >
      <p
        v-if="section.label && !compact"
        class="mb-1 px-3 text-[11px] font-bold uppercase tracking-wider text-slate-400"
        data-testid="nav-section-label"
      >
        {{ t(section.label) }}
      </p>
      <ul class="space-y-0.5">
        <li v-for="item in section.items" :key="item.name">
          <router-link
            :to="{ name: item.name }"
            class="flex items-center gap-3 rounded-lg px-3 py-1.5 text-sm font-medium transition"
            :class="activeName === item.name ? 'bg-indigo-50 text-indigo-700' : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'"
            :title="compact ? t(item.label) : undefined"
            :aria-current="activeName === item.name ? 'page' : undefined"
            :data-nav="item.name"
          >
            <component :is="item.icon" :size="18" class="shrink-0" />
            <span v-if="!compact" class="truncate">{{ t(item.label) }}</span>
          </router-link>
        </li>
      </ul>
    </div>
  </nav>
</template>
