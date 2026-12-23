<script lang="ts">
  import { Accordion } from 'flowbite-svelte';
  import StreamingSettings from '../StreamingSettings.svelte';
</script>

<!-- An item needs its accordion, and shows its content only while open. -->
<Accordion multiple>
  <StreamingSettings />
</Accordion>
