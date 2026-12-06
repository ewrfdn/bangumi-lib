<script setup>
import { ref, watch } from 'vue'
import { api, syncEpisodeDanmaku } from '../api.js'

const props = defineProps({ episodes: { type: Array, required: true } })
const expanded = ref(false)
const episodeId = ref(null)
const sources = ref([])
const loading = ref(false)
const syncing = ref(false)
const error = ref('')
const status = ref('')
const revision = ref(0)
const dateTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' })

watch(() => props.episodes, (episodes) => {
  if (!episodes.some((episode) => episode.id === episodeId.value)) episodeId.value = episodes[0]?.id ?? null
}, { immediate: true })

watch(episodeId, () => {
  sources.value = []
  error.value = ''
  status.value = ''
})

watch([expanded, episodeId, revision], async ([open, selected], previous, onCleanup) => {
  if (!open || !selected) { loading.value = false; return }
  const request = new AbortController()
  onCleanup(() => request.abort())
  loading.value = true
  try {
    const result = await api.danmakuSources(selected, { signal: request.signal })
    if (!request.signal.aborted) sources.value = result.items
  } catch (failure) {
    if (!request.signal.aborted) error.value = failure.message
  } finally {
    if (!request.signal.aborted) loading.value = false
  }
})

async function syncSources() {
  if (!episodeId.value || syncing.value || !sources.value.length) return
  syncing.value = true
  error.value = ''
  status.value = ''
  try {
    const result = await syncEpisodeDanmaku(episodeId.value)
    const updated = result.sources.filter((source) => source.status === 'updated').length
    const cached = result.sources.filter((source) => source.status === 'cached').length
    const unavailable = result.sources.filter((source) => source.status === 'unavailable').length
    const counts = [
      updated && `${updated} 个来源已同步`,
      cached && `${cached} 个来源使用缓存`,
      unavailable && `${unavailable} 个来源获取失败`,
    ].filter(Boolean)
    status.value = [...counts, `可播放弹幕 ${result.items.length} 条`].join('，')
    revision.value += 1
  } catch (failure) {
    error.value = failure.message
  } finally {
    syncing.value = false
  }
}
</script>

<template>
  <details class="source-panel" @toggle="expanded = $event.currentTarget.open">
    <summary>弹幕来源</summary>
    <div v-if="expanded" class="source-content">
      <p v-if="!episodeId" class="hint">作品和剧集入库后，扫描 Agent 会查找可关联的弹幕。</p>
      <template v-else>
        <label class="field">
          <span>剧集</span>
          <select v-model="episodeId" :disabled="syncing">
            <option v-for="episode in episodes" :key="episode.id" :value="episode.id">{{ episode.label }}</option>
          </select>
        </label>
        <div class="list-header">
          <p v-if="loading" class="hint" role="status">正在读取来源…</p>
          <p v-else-if="!sources.length" class="hint">这集还没有弹幕来源。</p>
          <button v-if="sources.length" class="btn small" type="button" :disabled="syncing || loading" @click="syncSources">
            {{ syncing ? '正在同步…' : '立即同步' }}
          </button>
        </div>
        <ul v-if="sources.length" class="source-list">
          <li v-for="source in sources" :key="source.id">
            <div class="source-details">
              <a :href="source.originalUrl" target="_blank" rel="noopener noreferrer" :title="source.originalUrl">{{ source.originalUrl }}</a>
              <span class="hint">{{ source.sourceSite === 'tucao' ? 'C 站' : source.sourceSite }} · {{ source.type.toUpperCase() }} · {{ source.updatedAt ? `同步于 ${dateTime.format(source.updatedAt)}` : '尚未同步' }}</span>
            </div>
            <a v-if="source.downloadUrl" class="btn small" :href="source.downloadUrl" download>下载原文件</a>
          </li>
        </ul>
        <p v-if="error" class="message error" role="alert">{{ error }}</p>
        <p v-else-if="status" class="message" role="status">{{ status }}</p>
      </template>
    </div>
  </details>
</template>

<style scoped>
.source-panel { margin: 0 0 16px; border: 1px solid var(--line); border-radius: 7px; background: var(--bg-elev); }
summary { padding: 9px 13px; color: var(--text-dim); cursor: pointer; font-size: 12px; }
summary:hover, .source-details a:hover { color: var(--accent); }
.source-content { display: grid; gap: 8px; padding: 4px 13px 13px; }
.field { display: grid; gap: 5px; min-width: 0; color: var(--text-dim); font-size: 12px; }
.field select { min-width: 0; width: 100%; min-height: 32px; padding: 0 8px; border: 1px solid var(--line-strong); border-radius: 5px; background: var(--bg); color: var(--text); font: inherit; }
.hint, .message { margin: 0; color: var(--text-faint); font-size: 11px; }
.list-header { display: flex; align-items: center; justify-content: flex-end; margin-top: 2px; }
.list-header p { margin-right: auto; }
.source-list { display: grid; margin: 0; padding: 0; list-style: none; }
.source-list li { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 7px; min-width: 0; padding: 7px 0; border-top: 1px solid var(--line); }
.source-details { display: grid; flex: 1 1 210px; gap: 3px; min-width: 0; }
.source-details a { overflow: hidden; color: var(--text-dim); font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }
.message { color: var(--text-dim); }
.message.error { color: #efb0b9; }
</style>
