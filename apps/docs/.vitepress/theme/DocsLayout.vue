<script setup lang="ts">
import type { DefaultTheme as Theme } from 'vitepress'
import { dataSymbol, useData } from 'vitepress'
import DefaultTheme from 'vitepress/theme'
import { computed, provide } from 'vue'

const docs = useData<Theme.Config>()
const isSharedApiPage = computed(() => docs.page.value.relativePath.startsWith('api/'))
const site = computed(() => {
  const current = docs.site.value
  if (!isSharedApiPage.value) {
    return current
  }
  // TypeDoc emits one shared reference. Its language menu leads to the Chinese API guide.
  return {
    ...current,
    locales: { ...current.locales, zh: { ...current.locales.zh, link: '/zh/guide/api-reference' } },
    themeConfig: { ...current.themeConfig, i18nRouting: false },
  }
})
provide(dataSymbol, {
  ...docs,
  site,
  theme: computed(() => site.value.themeConfig),
  // TypeDoc member anchors have no counterpart in the Chinese overview.
  hash: computed(() => isSharedApiPage.value ? '' : docs.hash.value),
})
</script>

<template>
  <DefaultTheme.Layout />
</template>
