<script lang="ts">
  import {
    File,
    FileCode2,
    FileCog,
    FileImage,
    FileJson,
    FileText,
    Terminal,
    type LucideIcon,
  } from '@lucide/svelte';
  import { gitFileIconKind } from './git-tab';

  let { path }: { path: string } = $props();

  interface IconStyle {
    icon: LucideIcon;
    className: string;
  }

  const STYLES: Record<ReturnType<typeof gitFileIconKind>, IconStyle> = {
    markdown: { icon: FileText, className: 'text-sky-500' },
    svelte: { icon: FileCode2, className: 'text-[#ff5a1f]' },
    code: { icon: FileCode2, className: 'text-sky-500' },
    json: { icon: FileJson, className: 'text-amber-500' },
    image: { icon: FileImage, className: 'text-violet-500' },
    style: { icon: FileCode2, className: 'text-pink-500' },
    shell: { icon: Terminal, className: 'text-emerald-500' },
    config: { icon: FileCog, className: 'text-muted-foreground' },
    text: { icon: FileText, className: 'text-muted-foreground' },
    file: { icon: File, className: 'text-muted-foreground' },
  };

  const style = $derived(STYLES[gitFileIconKind(path)]);
  const Icon = $derived(style.icon);
</script>

<Icon class="size-4 shrink-0 {style.className}" aria-hidden="true" />
