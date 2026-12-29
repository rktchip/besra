<template>
  <div class="card">
    <AvatarBadge :user="user" />
    <span>{{ formatName(user) }}</span>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import AvatarBadge from './AvatarBadge.vue';

export interface User {
  firstName: string;
  lastName: string;
}

export function formatName(u: User): string {
  return `${u.firstName} ${u.lastName}`;
}
</script>
