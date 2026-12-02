<script setup lang="ts">
// App shell — routing takes over from here (login guard in src/router).
import { useRoute } from 'vue-router'
import LeaseReminderCenter from './components/assets/LeaseReminderCenter.vue'
import { authStore } from './stores/auth'

const route = useRoute()
</script>

<template>
  <router-view />
  <!-- Lease expiry reminders from "System" on every signed-in page (also
       /no-access: a recipient may have no module at all). No bell icon. -->
  <LeaseReminderCenter v-if="authStore.state.user && !route.meta.public" :key="`lr-${authStore.state.user.id}`" />
</template>
