<script lang="ts">
  /** Stands in for the reader where only its mounting is of interest. */
  let { opened = false }: { opened?: boolean } = $props();
</script>

<div data-testid="reader" data-opened={opened}></div>
