<script lang="ts">
  import { createEventDispatcher } from 'svelte';
  import StepButton from './StepButton.svelte';

  export function increment(n: number): number {
    return n + 1;
  }
</script>

<StepButton on:click={() => increment(1)} />
