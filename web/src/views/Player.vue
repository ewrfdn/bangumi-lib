<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useRouter } from 'vue-router'
import Hls from 'hlsjs'
import Artplayer from 'artplayer'
import { api, codecLabel, fmtSize, fmtTime, langLabel, loadCachedEpisodeDanmaku, parseEpisode, prettyTitle, syncEpisodeDanmaku } from '../api'
import { createDanmakuOverlay } from '../danmakuOverlay.js'
import {
  DANMAKU_DEFAULTS,
  DANMAKU_LIMITS,
  formatDanmakuFontScale,
  formatDanmakuOpacity,
  formatDanmakuSpeed,
  isDefaultDanmakuSettings,
  loadDanmakuSettings,
  normalizeDanmakuSettings,
  saveDanmakuSettings,
} from '../danmakuSettings.js'
import { getProgress, saveProgress } from '../progress'
import {
  clampTime,
  computeGlobalTime,
  computeLoadedRange,
  formatClock,
  localStartPosition,
  planTranscodeSeek,
  resolveEpisodeDuration,
} from '../transcodeTimeline.js'
import { useGamepad, useGamepadContext } from '../gamepad/useGamepad.js'
import PlayerPad from '../gamepad/PlayerPad.vue'

const props = defineProps({
  path: { type: String, default: '' },
  library: { type: String, default: '' },
  t: { type: Number, default: 0 },
})
const router = useRouter()
const { gamepad, openOverlay, closeOverlay } = useGamepad()

const loading = ref(true)
const error = ref('')
const info = ref(null)
const mode = ref('direct') // direct | transcode
const hlsReady = ref(false)
const statusText = ref('')
const busy = ref('') // 转码等待提示（只在卡住/换会话时出现）
const notice = ref('')
const theater = ref(false)
const episodeKeyword = ref('')
const currentTime = ref(0)
const hasStarted = ref(false)
let generation = 0
let disposed = false
let userPaused = false
let bufferPaused = false

const art = shallowRef(null)
const hls = shallowRef(null)
const hlsSession = ref(null)
const playerEl = ref(null)

const subs = computed(() => info.value?.subs || [])
const streams = computed(() => (info.value?.streams || []).filter((s) => s.text))
const episodes = computed(() => info.value?.episodes || [])
const visibleEpisodes = computed(() => episodes.value.map((item, index) => ({ ...item, number: parseEpisode(item.name).episode || index + 1 })).filter((item) => prettyTitle(item.name).toLowerCase().includes(episodeKeyword.value.trim().toLowerCase()) || String(item.number).includes(episodeKeyword.value.trim())))
const currentIndex = computed(() => episodes.value.findIndex((e) => e.current))
const prevEp = computed(() => (currentIndex.value > 0 ? episodes.value[currentIndex.value - 1] : null))
const nextEp = computed(() =>
  currentIndex.value >= 0 && currentIndex.value < episodes.value.length - 1 ? episodes.value[currentIndex.value + 1] : null,
)

const title = computed(() => (info.value ? prettyTitle(info.value.name) : ''))
const ep = computed(() => parseEpisode(info.value?.name || ''))
const v = computed(() => info.value?.probe?.video)
const playKey = computed(() => info.value?.playKey || props.path)
const activeLibrary = computed(() => info.value?.libraryId || props.library)
const watchTarget = (path) => ({ name: 'watch', query: { path, library: activeLibrary.value } })

const DANMAKU_PREFERENCE = 'anishare:danmaku-enabled'
const danmakuEnabled = ref(true)
try { danmakuEnabled.value = localStorage.getItem(DANMAKU_PREFERENCE) !== 'false' } catch {}
const danmakuSettings = ref(loadDanmakuSettings())
const danmakuItems = shallowRef([])
const danmakuStatus = ref('')
const danmakuAvailable = computed(() => Boolean(info.value?.episodeId && info.value.hasDanmaku))
let danmakuRequest = null
let danmakuOverlay = null
let danmakuControl = null
let danmakuUiSync = null
let danmakuPopoverCleanup = () => {}

function toggleDanmaku() {
  if (!danmakuAvailable.value) return
  danmakuEnabled.value = !danmakuEnabled.value
  try { localStorage.setItem(DANMAKU_PREFERENCE, String(danmakuEnabled.value)) } catch {}
}

function patchDanmakuSettings(patch) {
  const next = saveDanmakuSettings({ ...danmakuSettings.value, ...patch })
  danmakuSettings.value = next
  danmakuOverlay?.setSettings(next)
  danmakuUiSync?.()
}

function resetDanmakuSettings() {
  patchDanmakuSettings({ ...DANMAKU_DEFAULTS })
}

function danmakuSettingsSummary() {
  if (!danmakuEnabled.value) return '已关闭'
  const s = danmakuSettings.value
  return `${formatDanmakuOpacity(s.opacity)} · ${formatDanmakuFontScale(s.fontScale)} · ${formatDanmakuSpeed(s.speed)}`
}

function updateDanmaku() {
  // The HLS playlist starts at zero for every session. Its source start is
  // needed only by the overlay to compare comments with the original video.
  danmakuOverlay?.update(danmakuItems.value, danmakuEnabled.value, hlsSession.value?.start || 0, danmakuSettings.value)
  danmakuUiSync?.()
  if (!danmakuControl) return
  const state = danmakuEnabled.value ? '开启' : '关闭'
  danmakuControl.setAttribute('aria-pressed', String(danmakuEnabled.value))
  danmakuControl.title = `弹幕${state}（D） · ${danmakuStatus.value}`
}

watch([danmakuItems, danmakuEnabled, hlsSession, danmakuStatus], updateDanmaku)

function showDanmakuRefreshFailure() {
  danmakuStatus.value = danmakuItems.value.length ? `${danmakuItems.value.length} 条 · 已使用缓存 · 刷新失败` : '弹幕来源获取失败'
}

async function refreshDanmaku(episodeId, controller) {
  try {
    const data = await syncEpisodeDanmaku(episodeId, { signal: controller.signal })
    if (controller.signal.aborted) return
    const sources = data.sources || []
    if (sources.length && sources.every(source => source.status === 'unavailable')) showDanmakuRefreshFailure()
    else {
      danmakuItems.value = data.items
      const messages = [data.items.length ? `${data.items.length} 条` : '暂无弹幕']
      if (sources.some(source => source.status === 'cached')) messages.push('已使用缓存')
      if (sources.some(source => source.status === 'unavailable')) messages.push('部分来源获取失败')
      danmakuStatus.value = messages.join(' · ')
    }
  } catch {
    if (!controller.signal.aborted) showDanmakuRefreshFailure()
  } finally {
    if (danmakuRequest === controller) danmakuRequest = null
  }
}

async function loadDanmaku(episodeId) {
  const controller = new AbortController()
  danmakuRequest = controller
  danmakuStatus.value = '正在读取缓存'
  try {
    const cached = await loadCachedEpisodeDanmaku(episodeId, { signal: controller.signal })
    if (controller.signal.aborted) return
    danmakuItems.value = cached.items
  } catch {
    if (controller.signal.aborted) return
  }
  danmakuStatus.value = danmakuItems.value.length ? `${danmakuItems.value.length} 条 · 正在刷新` : '正在同步'
  void refreshDanmaku(episodeId, controller)
}

async function waitForInitialDanmaku(cache) {
  let timer
  try {
    await Promise.race([cache, new Promise(resolve => { timer = setTimeout(resolve, 250) })])
  } finally {
    clearTimeout(timer)
  }
}

/* ---------------- 手柄（Gamepad） ---------------- */
const subtitleIndex = ref(0) // 0 = 关闭字幕，其余对应 subtitleTracks 下标
const playbackRate = ref(1)
const volume = ref(0.9)
const playing = ref(false)
const padMenuOpen = computed(() => gamepad.overlay?.kind === 'player')
const subtitleTracks = computed(() => {
  const tracks = [{ id: 'off', label: '关闭字幕', url: '' }]
  for (const [index, sub] of subs.value.entries()) {
    if (sub.image) continue
    const label = `外挂 · ${langLabel(sub.lang) || sub.ext.slice(1).toUpperCase()}${sub.name.includes('chs') ? ' 简体' : ''}`
    tracks.push({ id: `ext-${index}`, label, url: api.subtitleUrl(sub.path, activeLibrary.value) })
  }
  for (const [index, stream] of streams.value.entries()) {
    const label = `内挂 · ${langLabel(stream.language) || codecLabel(stream.codec)}${stream.title ? ' ' + stream.title : ''}`
    tracks.push({ id: `emb-${index}`, label, url: embeddedSubtitleUrl(stream) })
  }
  return tracks
})
const padSubtitles = computed(() => subtitleTracks.value.map((track, index) => ({ id: track.id, label: track.label, active: index === subtitleIndex.value })))
const padEpisodes = computed(() => episodes.value.map((item, index) => {
  const number = parseEpisode(item.name).episode || index + 1
  return { path: item.path, name: prettyTitle(item.name), number: String(number).padStart(2, '0'), current: Boolean(item.current) }
}))
const padLinks = computed(() => {
  if (!info.value) return []
  const links = []
  if (info.value.dir) links.push({ label: '返回番剧目录', to: { name: 'browse', query: { path: info.value.dir, library: activeLibrary.value } } })
  links.push({ label: '媒体库', to: { name: 'library', query: { library: activeLibrary.value } } })
  links.push({ label: '首页', to: { name: 'home' } })
  return links
})

/* ---------------- 播放进度 ---------------- */
let lastSaved = 0

/* ---------------- 播放器核心 ---------------- */

const dbg = () => {}

// 转码流状态
let resumeAt = 0 // 本会话期望的播放起点（源文件时间轴）
let pendingSeekGlobal = null // 转码切换/跳转期间锁定显示的目标剧集时间
let seekDebounceTimer = null
let seekSerial = 0
let restartSerial = 0
let activeRestarts = 0
let recoverTimer = null
let watchdogTimer = null
let hlsInfo = null // 当前会话进度 { start, frontier, ended }
let transcodeTimelineSync = null
let transcodeTimelineCleanup = () => {}

function destroyHlsInstance() {
  clearTimeout(recoverTimer)
  if (hls.value) {
    try {
      hls.value.destroy()
    } catch {}
    hls.value = null
  }
}

function stopHls() {
  clearInterval(watchdogTimer)
  clearTimeout(seekDebounceTimer)
  destroyHlsInstance()
}

/** 释放当前转码会话（真正停止 ffmpeg 进程） */
function releaseSession() {
  if (hlsSession.value) {
    api.hlsStop(hlsSession.value.id)
    hlsSession.value = null
  }
}

function destroy() {
  transcodeTimelineCleanup()
  transcodeTimelineCleanup = () => {}
  transcodeTimelineSync = null
  danmakuPopoverCleanup()
  danmakuPopoverCleanup = () => {}
  danmakuOverlay?.destroy()
  danmakuOverlay = null
  danmakuControl = null
  danmakuUiSync = null
  pendingSeekGlobal = null
  seekSerial++
  restartSerial++
  activeRestarts = 0
  hlsInfo = null
  stopHls()
  releaseSession()
  if (art.value) {
    try {
      art.value.destroy(false)
    } catch {}
    art.value = null
  }
}

function baseOptions(extra = {}) {
  return {
    container: playerEl.value,
    autoplay: true,
    autoSize: false,
    fullscreen: true,
    fullscreenWeb: true,
    pip: true,
    setting: true,
    playbackRate: true,
    aspectRatio: true,
    hotkey: true,
    theme: '#a78bfa',
    lang: 'zh-cn',
    volume: 0.9,
    playsInline: true,
    moreVideoAttr: { preload: 'auto' },
    subtitle: { escape: true, style: { fontSize: '26px', fontFamily: 'inherit' } },
    ...extra,
  }
}

function episodeTotalDuration(target = art.value) {
  return resolveEpisodeDuration(info.value?.duration, target?.video?.duration)
}

function currentEpisodeTime(target = art.value) {
  return computeGlobalTime({
    mode: mode.value,
    sessionStart: hlsSession.value?.start || 0,
    videoTime: target?.video?.currentTime || 0,
    totalDuration: episodeTotalDuration(target),
    pendingSeek: pendingSeekGlobal,
  })
}

/* ---------- 缓冲区工具 ---------- */

function bufferedNear(v, t, avail = 0.5) {
  for (let i = 0; i < v.buffered.length; i++) {
    const s = v.buffered.start(i)
    const e = v.buffered.end(i)
    if (t >= s - 0.5 && t <= e && e - t > avail) return { start: s, end: e }
  }
  return null
}
function bufferedEnd(v) {
  let end = 0
  for (let i = 0; i < v.buffered.length; i++) end = Math.max(end, v.buffered.end(i))
  return end
}

/* ---------- 转码流：固定剧集时间轴与跳转 ---------- */

/**
 * 统一跳转到剧集全局时间（秒）。
 * - 直链模式：直接移动 `<video>.currentTime`
 * - 转码模式：目标在当前会话已加载范围内时原地局部跳转；超出范围时从目标时间重启转码会话
 */
function seekToEpisodeTime(targetTime, { debounceRestartMs = 0, noticeText = '' } = {}) {
  const a = art.value
  if (!a) return
  const total = episodeTotalDuration(a)
  const maxSeek = total > 0 ? Math.max(0, total - 0.5) : Infinity
  const target = Math.min(Math.max(0, Number(targetTime) || 0), maxSeek)

  if (mode.value !== 'transcode') {
    if (a.video.readyState < 1) return
    a.video.currentTime = target
    currentTime.value = target
    if (noticeText) a.notice.show = noticeText
    return
  }

  const version = generation
  const serial = ++seekSerial
  clearTimeout(seekDebounceTimer)
  pendingSeekGlobal = target
  currentTime.value = target
  transcodeTimelineSync?.()
  if (noticeText) a.notice.show = noticeText

  const plan = planTranscodeSeek({
    targetTime: target,
    sessionStart: hlsSession.value?.start || 0,
    sessionEnded: Boolean(hlsInfo?.ended),
    videoDuration: a.video.duration,
    totalDuration: total,
  })

  if (plan.action === 'local') {
    if (serial !== seekSerial || version !== generation || art.value !== a || disposed) return
    pendingSeekGlobal = null
    try {
      a.video.currentTime = plan.localTime
    } catch {}
    currentTime.value = plan.globalTime
    transcodeTimelineSync?.()
    if (!userPaused) a.video.play().catch(() => {})
    return
  }

  const triggerRestart = () => {
    if (serial !== seekSerial || version !== generation || art.value !== a || disposed) return
    void restartTranscode(plan.startAt, plan.globalTime)
  }
  if (debounceRestartMs > 0) {
    seekDebounceTimer = setTimeout(triggerRestart, debounceRestartMs)
  } else {
    triggerRestart()
  }
}

/**
 * 在转码模式下挂载固定剧集时长的进度条、时间显示和方向键跳转。
 * 这样进度条始终代表完整剧集时长，而不会随 HLS EVENT 转码流不断拉长。
 */
function mountFixedTranscodeTimeline(artplayer) {
  const isTouchOnly = typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches
  const playerRoot = artplayer.template.$player
  const progressHost = artplayer.template.$progress
  let barEl = null
  let hitEl = null
  let hoverEl = null
  let loadedEl = null
  let playedEl = null
  let indicatorEl = null
  let tipEl = null
  let timeEl = null
  let dragging = false
  let dragRatio = 0
  let activePointerId = null
  let hovering = false

  const positionTip = (px, text) => {
    if (!tipEl || !barEl) return
    tipEl.textContent = text
    const barWidth = barEl.clientWidth
    const tipWidth = tipEl.clientWidth
    if (px <= tipWidth / 2) tipEl.style.left = '0px'
    else if (px > barWidth - tipWidth / 2) tipEl.style.left = `${Math.max(0, barWidth - tipWidth)}px`
    else tipEl.style.left = `${px - tipWidth / 2}px`
  }

  const pointerMetrics = (event) => {
    const rect = barEl.getBoundingClientRect()
    const width = Math.max(1, rect.width)
    const px = Math.min(width, Math.max(0, event.clientX - rect.left))
    const ratio = Math.min(1, Math.max(0, px / width))
    const total = episodeTotalDuration(artplayer)
    return { px, ratio, total, second: ratio * total }
  }

  const syncUi = () => {
    if (art.value !== artplayer) return
    const total = episodeTotalDuration(artplayer)
    const displayTime = dragging ? dragRatio * total : currentEpisodeTime(artplayer)
    const playedRatio = total > 0 ? Math.min(1, Math.max(0, displayTime / total)) : 0
    if (!dragging) currentTime.value = displayTime

    if (playedEl) playedEl.style.width = `${playedRatio * 100}%`
    if (indicatorEl) indicatorEl.style.left = `${playedRatio * 100}%`

    if (loadedEl) {
      const loaded = computeLoadedRange({
        mode: 'transcode',
        sessionStart: hlsSession.value?.start || 0,
        videoBufferedEnd: bufferedEnd(artplayer.video),
        frontier: hlsInfo?.frontier || 0,
        totalDuration: total,
      })
      loadedEl.style.left = `${loaded.startRatio * 100}%`
      loadedEl.style.right = 'auto'
      loadedEl.style.width = `${Math.max(0, loaded.endRatio - loaded.startRatio) * 100}%`
    }

    if (timeEl) {
      const text = `${formatClock(displayTime)} / ${formatClock(total)}`
      if (timeEl.textContent !== text) timeEl.textContent = text
    }
  }

  const onBarPointerMove = (event) => {
    if (!barEl || dragging || event.pointerType === 'touch') return
    hovering = true
    const { px, ratio, second } = pointerMetrics(event)
    if (hoverEl) hoverEl.style.width = `${ratio * 100}%`
    positionTip(px, formatClock(second))
    playerRoot.classList.add('art-progress-hover')
  }

  const onBarPointerLeave = () => {
    hovering = false
    if (dragging) return
    if (hoverEl) hoverEl.style.width = '0%'
    playerRoot.classList.remove('art-progress-hover')
  }

  const onBarPointerDown = (event) => {
    if (!barEl) return
    if (event.pointerType === 'mouse' && event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    dragging = true
    activePointerId = event.pointerId
    try { hitEl?.setPointerCapture?.(event.pointerId) } catch {}
    const { px, ratio, second } = pointerMetrics(event)
    dragRatio = ratio
    if (hoverEl) hoverEl.style.width = `${ratio * 100}%`
    positionTip(px, formatClock(second))
    playerRoot.classList.add('art-progress-hover')
    syncUi()
  }

  const onDocPointerMove = (event) => {
    if (!dragging || !barEl) return
    if (activePointerId !== null && event.pointerId !== activePointerId) return
    const { px, ratio, second } = pointerMetrics(event)
    dragRatio = ratio
    if (hoverEl) hoverEl.style.width = `${ratio * 100}%`
    positionTip(px, formatClock(second))
    playerRoot.classList.add('art-progress-hover')
    syncUi()
  }

  const finishDrag = (event, commit) => {
    if (!dragging || !barEl) return
    if (activePointerId !== null && event.pointerId !== activePointerId) return
    const { ratio, second } = pointerMetrics(event)
    if (commit) dragRatio = ratio
    dragging = false
    const pointerId = activePointerId
    activePointerId = null
    try { if (pointerId !== null) hitEl?.releasePointerCapture?.(pointerId) } catch {}
    if (!hovering || event.pointerType !== 'mouse') {
      if (hoverEl) hoverEl.style.width = '0%'
      playerRoot.classList.remove('art-progress-hover')
    }
    if (commit) seekToEpisodeTime(second)
    else syncUi()
  }

  const onDocPointerUp = (event) => finishDrag(event, true)
  const onDocPointerCancel = (event) => finishDrag(event, false)
  const onBarClick = (event) => event.stopPropagation()

  artplayer.controls.add({
    name: 'progress',
    position: 'top',
    index: 10,
    html: `
      <div class="art-control-progress-inner">
        <div class="art-progress-hover"></div>
        <div class="art-progress-loaded"></div>
        <div class="art-progress-played"></div>
        <div class="art-progress-highlight"></div>
        <div class="art-progress-indicator"></div>
        <div class="art-progress-tip">00:00</div>
      </div>
    `,
    mounted(el) {
      barEl = el
      hitEl = progressHost || el
      hitEl.style.touchAction = 'none'
      hoverEl = el.querySelector('.art-progress-hover')
      loadedEl = el.querySelector('.art-progress-loaded')
      playedEl = el.querySelector('.art-progress-played')
      indicatorEl = el.querySelector('.art-progress-indicator')
      tipEl = el.querySelector('.art-progress-tip')
      if (indicatorEl && !artplayer.icons?.indicator) {
        indicatorEl.style.backgroundColor = 'var(--art-theme)'
      }
      hitEl.addEventListener('pointerdown', onBarPointerDown)
      hitEl.addEventListener('pointermove', onBarPointerMove)
      hitEl.addEventListener('pointerleave', onBarPointerLeave)
      hitEl.addEventListener('click', onBarClick)
      document.addEventListener('pointermove', onDocPointerMove)
      document.addEventListener('pointerup', onDocPointerUp)
      document.addEventListener('pointercancel', onDocPointerCancel)
    },
  })

  artplayer.controls.add({
    name: 'time',
    position: 'left',
    index: 30,
    style: isTouchOnly ? { fontSize: '12px', padding: '0 5px' } : { cursor: 'auto', padding: '0 10px' },
    mounted(el) {
      timeEl = el
    },
  })

  const step = Number(Artplayer.SEEK_STEP) || 5
  if (artplayer.hotkey?.keys) {
    artplayer.hotkey.keys.ArrowLeft = [() => {
      const from = currentEpisodeTime(artplayer)
      const to = clampTime(from - step, episodeTotalDuration(artplayer))
      if (Math.abs(to - from) < 0.05) return
      seekToEpisodeTime(to, {
        debounceRestartMs: 250,
        noticeText: `快退 ${Math.max(1, Math.round(from - to))} 秒`,
      })
    }]
    artplayer.hotkey.keys.ArrowRight = [() => {
      const from = currentEpisodeTime(artplayer)
      const total = episodeTotalDuration(artplayer)
      const to = Math.min(from + step, total > 0 ? Math.max(0, total - 0.5) : from + step)
      if (Math.abs(to - from) < 0.05) return
      seekToEpisodeTime(to, {
        debounceRestartMs: 250,
        noticeText: `快进 ${Math.max(1, Math.round(to - from))} 秒`,
      })
    }]
  }

  for (const name of ['video:loadedmetadata', 'video:loadeddata', 'video:timeupdate', 'video:progress', 'video:seeked', 'video:ended', 'video:playing']) {
    artplayer.on(name, syncUi)
  }

  transcodeTimelineSync = syncUi
  transcodeTimelineCleanup = () => {
    hitEl?.removeEventListener('pointerdown', onBarPointerDown)
    hitEl?.removeEventListener('pointermove', onBarPointerMove)
    hitEl?.removeEventListener('pointerleave', onBarPointerLeave)
    hitEl?.removeEventListener('click', onBarClick)
    document.removeEventListener('pointermove', onDocPointerMove)
    document.removeEventListener('pointerup', onDocPointerUp)
    document.removeEventListener('pointercancel', onDocPointerCancel)
  }

  syncUi()
}

async function refreshInfo() {
  const s = hlsSession.value
  if (!s) return null
  try {
    const next = await api.hlsInfo(s.id)
    if (hlsSession.value?.id === s.id) {
      hlsInfo = next
      transcodeTimelineSync?.()
    }
  } catch {}
  return hlsInfo
}

/**
 * 播放转码流。
 * 后端每个转码会话的 m3u8 均从局部时间 0 开始，由 localStart 指定在当前会话内的起点偏移。
 */
function startHls(hlsUrl, artplayer, localStart = 0) {
  destroyHlsInstance()
  hlsReady.value = false
  const video = artplayer.video
  const h = new Hls({
    startPosition: Math.max(0, Number(localStart) || 0),
    startOnSegmentBoundary: true,
    maxBufferLength: 20,
    maxMaxBufferLength: 30,
    backBufferLength: 60,
    enableWorker: true,
    lowLatencyMode: false,
    manifestLoadingTimeOut: 30_000,
    manifestLoadingMaxRetry: 4,
    fragLoadingTimeOut: 60_000,
    fragLoadingMaxRetry: 4,
  })
  hls.value = h
  dbg('startHls', hlsUrl, 'localStart', localStart)
  h.on(Hls.Events.MANIFEST_PARSED, () => {
    if (hls.value !== h || disposed) return
    hlsReady.value = true
    if (!userPaused) video.play().catch(() => {})
    void refreshInfo()
    transcodeTimelineSync?.()
  })
  h.on(Hls.Events.LEVEL_LOADED, () => {
    if (hls.value !== h || disposed) return
    void refreshInfo()
  })
  h.on(Hls.Events.FRAG_BUFFERED, () => {
    if (hls.value !== h || disposed) return
    if (activeRestarts === 0) {
      if (pendingSeekGlobal !== null) pendingSeekGlobal = null
      busy.value = ''
    }
    transcodeTimelineSync?.()
  })
  h.on(Hls.Events.ERROR, (_e, data) => {
    if (hls.value !== h || disposed) return
    dbg('hls error', data.type, data.details, 'fatal', data.fatal, 'code', data.response?.code || '')
    if (!data.fatal) return
    if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
      h.recoverMediaError()
    } else if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
      clearTimeout(recoverTimer)
      recoverTimer = setTimeout(() => { if (hls.value === h && !disposed) h.startLoad() }, 1500)
    } else {
      void restartTranscode(Math.floor(currentEpisodeTime(artplayer)))
    }
  })
  h.attachMedia(video)
  h.loadSource(hlsUrl.split('?')[0])
}

/**
 * 换转码会话：从目标剧集位置新开 ffmpeg 转码，并在首片就绪前保持进度条停在目标时间。
 */
async function restartTranscode(from, displayGlobal = from) {
  const a = art.value
  const version = generation
  if (!a || disposed) return
  const target = Math.max(0, Math.floor(Number(from) || 0))
  const displayAt = clampTime(Number(displayGlobal), episodeTotalDuration(a))
  const myRestart = ++restartSerial
  activeRestarts++
  pendingSeekGlobal = displayAt
  currentTime.value = displayAt
  busy.value = target > 0 ? `正在从 ${fmtTime(target)} 开始转码…` : '正在从头开始转码…'
  clearTimeout(recoverTimer)
  clearInterval(watchdogTimer)
  destroyHlsInstance()
  hlsReady.value = false
  bufferPaused = true
  a.video.pause()
  transcodeTimelineSync?.()
  dbg('restartTranscode →', target)
  try {
    const s = await api.hlsStart(props.path, target, activeLibrary.value)
    if (art.value !== a || version !== generation || myRestart !== restartSerial || disposed) {
      if (hlsSession.value?.id !== s.id) api.hlsStop(s.id)
      return
    }
    if (hlsSession.value && hlsSession.value.id !== s.id) releaseSession()
    hlsSession.value = s
    hlsInfo = { start: s.start, frontier: s.start, ended: false }
    resumeAt = displayAt
    pendingSeekGlobal = displayAt
    transcodeTimelineSync?.()
    startHls(s.m3u8, a, localStartPosition(displayAt, s.start))
    startWatchdog(displayAt)
  } catch (e) {
    if (version !== generation || myRestart !== restartSerial || disposed) return
    pendingSeekGlobal = null
    error.value = e.message
    busy.value = ''
    transcodeTimelineSync?.()
  } finally {
    activeRestarts = Math.max(0, activeRestarts - 1)
  }
}

/**
 * 看门狗：每秒检查一次转码流缓冲状态，并定时刷新服务端转码进度以驱动已加载条。
 */
function startWatchdog(target) {
  clearInterval(watchdogTimer)
  let stuck = 0
  let ticks = 0
  watchdogTimer = setInterval(() => {
    const a = art.value
    if (!a || disposed || mode.value !== 'transcode') return clearInterval(watchdogTimer)
    ticks++
    if (!hlsInfo?.ended && ticks % 2 === 0) void refreshInfo()
    if (activeRestarts > 0) return
    const v = a.video
    if (v.ended || (userPaused && !bufferPaused)) {
      busy.value = ''
      stuck = 0
      return
    }
    const localTime = Number.isFinite(v.currentTime) ? v.currentTime : 0
    const globalTime = currentEpisodeTime(a)
    if (!hlsReady.value) {
      busy.value = target > 0 ? `正在从 ${fmtTime(target)} 开始转码…` : '正在等待转码首片…'
      return
    }
    const ready = bufferedNear(v, localTime, 0.3)
    if (!ready) {
      if (hlsInfo?.ended && Number.isFinite(v.duration) && v.duration > 0 && localTime >= v.duration - 0.5) {
        busy.value = ''
        stuck = 0
        return
      }
      busy.value = '正在等待转码追赶…'
      stuck++
      if (!v.paused && stuck >= 2) {
        bufferPaused = true
        v.pause()
      }
      if (stuck > 10) {
        stuck = 0
        void restartTranscode(Math.floor(globalTime))
      }
      return
    }
    stuck = 0
    busy.value = ''
    if (v.paused && bufferPaused && !userPaused) v.play().catch(() => {})
    bufferPaused = false
  }, 1000)
}

/** 记录实际播放位置（用于续播） */
function rememberProgress(options = {}) {
  const a = art.value
  if (!a || !info.value || !hasStarted.value) return
  const time = currentEpisodeTime(a)
  const duration = episodeTotalDuration(a)
  if (!duration || !Number.isFinite(time)) return
  saveProgress({ libraryId: activeLibrary.value, path: playKey.value, time, duration, at: Date.now(), title: title.value, hevc: Boolean(v.value?.hevc), poster: info.value.poster, seriesPath: info.value.seriesPath, seriesTitle: info.value.seriesTitle }, options).catch(() => {})
}

function onPageHide() {
  rememberProgress({ keepalive: true })
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char])
}

function addSettings(artplayer) {
  // 字幕菜单（外挂 + 内挂）
  const list = []
  for (const s of subs.value) {
    if (s.image) continue
    list.push({
      html: escapeHtml(`外挂 · ${langLabel(s.lang) || s.ext.slice(1).toUpperCase()}${s.name.includes('chs') ? ' 简体' : ''}`),
      url: api.subtitleUrl(s.path, activeLibrary.value),
      type: 'vtt',
    })
  }
  for (const s of streams.value) {
    list.push({
      html: escapeHtml(`内挂 · ${langLabel(s.language) || codecLabel(s.codec)}${s.title ? ' ' + s.title : ''}`),
      url: embeddedSubtitleUrl(s),
      type: 'vtt',
    })
  }
  if (list.length) {
    artplayer.setting.add({
      html: '字幕',
      selector: [
        { html: '关闭', value: '' },
        ...list.map((s, i) => ({ html: s.html, url: s.url, value: 'sub' + i })),
      ],
      onSelect(item) {
        const selected = list.findIndex((entry) => entry.url === item.url)
        switchSubtitle(artplayer, selected >= 0 ? list[selected] : null)
        subtitleIndex.value = item.value && selected >= 0 ? selected + 1 : 0
        return item.html
      },
    })
  }
  if (danmakuAvailable.value) {
    const opacitySetting = {
      name: 'danmaku-opacity',
      html: '不透明度',
      tooltip: formatDanmakuOpacity(danmakuSettings.value.opacity),
      range: [
        Math.round(danmakuSettings.value.opacity * 100),
        Math.round(DANMAKU_LIMITS.opacity.min * 100),
        Math.round(DANMAKU_LIMITS.opacity.max * 100),
        Math.round(DANMAKU_LIMITS.opacity.step * 100),
      ],
      onChange(item) {
        const next = normalizeDanmakuSettings({ ...danmakuSettings.value, opacity: item.range[0] / 100 }).opacity
        patchDanmakuSettings({ opacity: next })
        return formatDanmakuOpacity(next)
      },
      onRange(item) {
        const next = normalizeDanmakuSettings({ ...danmakuSettings.value, opacity: item.range[0] / 100 }).opacity
        patchDanmakuSettings({ opacity: next })
        return formatDanmakuOpacity(next)
      },
    }
    const fontSetting = {
      name: 'danmaku-font',
      html: '字体大小',
      tooltip: formatDanmakuFontScale(danmakuSettings.value.fontScale),
      range: [
        Math.round(danmakuSettings.value.fontScale * 100),
        Math.round(DANMAKU_LIMITS.fontScale.min * 100),
        Math.round(DANMAKU_LIMITS.fontScale.max * 100),
        Math.round(DANMAKU_LIMITS.fontScale.step * 100),
      ],
      onChange(item) {
        const next = normalizeDanmakuSettings({ ...danmakuSettings.value, fontScale: item.range[0] / 100 }).fontScale
        patchDanmakuSettings({ fontScale: next })
        return formatDanmakuFontScale(next)
      },
      onRange(item) {
        const next = normalizeDanmakuSettings({ ...danmakuSettings.value, fontScale: item.range[0] / 100 }).fontScale
        patchDanmakuSettings({ fontScale: next })
        return formatDanmakuFontScale(next)
      },
    }
    const speedSetting = {
      name: 'danmaku-speed',
      html: '滚动速度',
      tooltip: formatDanmakuSpeed(danmakuSettings.value.speed),
      range: [
        danmakuSettings.value.speed,
        DANMAKU_LIMITS.speed.min,
        DANMAKU_LIMITS.speed.max,
        DANMAKU_LIMITS.speed.step,
      ],
      onChange(item) {
        const next = normalizeDanmakuSettings({ ...danmakuSettings.value, speed: item.range[0] }).speed
        patchDanmakuSettings({ speed: next })
        return formatDanmakuSpeed(next)
      },
      onRange(item) {
        const next = normalizeDanmakuSettings({ ...danmakuSettings.value, speed: item.range[0] }).speed
        patchDanmakuSettings({ speed: next })
        return formatDanmakuSpeed(next)
      },
    }
    const switchSetting = {
      name: 'danmaku-switch',
      html: '显示弹幕',
      switch: danmakuEnabled.value,
      onSwitch(item) {
        const next = !item.switch
        if (next !== danmakuEnabled.value) toggleDanmaku()
        return danmakuEnabled.value
      },
    }
    const resetSetting = {
      name: 'danmaku-reset',
      html: '恢复默认',
      tooltip: isDefaultDanmakuSettings(danmakuSettings.value) ? '默认' : '重置',
      onClick() {
        resetDanmakuSettings()
        return '默认'
      },
    }
    const rootSetting = {
      name: 'danmaku-settings',
      html: '弹幕设置',
      tooltip: danmakuSettingsSummary(),
      selector: [switchSetting, opacitySetting, fontSetting, speedSetting, resetSetting],
    }
    artplayer.setting.add(rootSetting)

    const prevSync = danmakuUiSync
    danmakuUiSync = () => {
      prevSync?.()
      const current = danmakuSettings.value
      rootSetting.tooltip = danmakuSettingsSummary()
      if (switchSetting.switch !== danmakuEnabled.value) switchSetting.switch = danmakuEnabled.value
      const opacityPct = Math.round(current.opacity * 100)
      opacitySetting.tooltip = formatDanmakuOpacity(current.opacity)
      opacitySetting.range[0] = opacityPct
      if (opacitySetting.$range) opacitySetting.$range.value = String(opacityPct)
      const fontPct = Math.round(current.fontScale * 100)
      fontSetting.tooltip = formatDanmakuFontScale(current.fontScale)
      fontSetting.range[0] = fontPct
      if (fontSetting.$range) fontSetting.$range.value = String(fontPct)
      speedSetting.tooltip = formatDanmakuSpeed(current.speed)
      speedSetting.range[0] = current.speed
      if (speedSetting.$range) speedSetting.$range.value = String(current.speed)
      resetSetting.tooltip = isDefaultDanmakuSettings(current) ? '默认' : '重置'
    }
  }
  artplayer.setting.add({
    html: '播放方式',
    tooltip: mode.value === 'direct' ? '直链（浏览器原生解码）' : `实时转码 · ${info.value?.probe?.video ? codecLabel(info.value.probe.video.codec) + ' → H.264' : 'H.264'}`,
  })
  artplayer.setting.add({
    html: '编码',
    tooltip: fmtCodec(),
  })
}

function fmtCodec() {
  const p = info.value?.probe
  if (!p?.video) return '未知'
  return `${codecLabel(p.video.codec)} ${p.video.width}×${p.video.height} · ${codecLabel(p.audio?.[0]?.codec || '')} ${p.audio?.[0]?.channels || ''}ch`
}

function mountDanmakuPopover(artplayer) {
  const trigger = document.createElement('button')
  trigger.type = 'button'
  trigger.className = 'danmaku-settings-btn'
  trigger.setAttribute('aria-label', '弹幕设置')
  trigger.setAttribute('aria-expanded', 'false')
  trigger.title = '弹幕设置（不透明度 / 字号 / 速度）'
  trigger.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M4 17h16M4 12h16"/><circle cx="9" cy="7" r="2" fill="currentColor"/><circle cx="15" cy="12" r="2" fill="currentColor"/><circle cx="10" cy="17" r="2" fill="currentColor"/></svg>'

  const panel = document.createElement('div')
  panel.className = 'danmaku-popover'
  panel.hidden = true
  panel.setAttribute('role', 'dialog')
  panel.setAttribute('aria-label', '弹幕设置')

  const head = document.createElement('div')
  head.className = 'danmaku-popover-head'
  const heading = document.createElement('strong')
  heading.textContent = '弹幕设置'
  const resetBtn = document.createElement('button')
  resetBtn.type = 'button'
  resetBtn.className = 'danmaku-popover-reset'
  resetBtn.textContent = '恢复默认'
  resetBtn.addEventListener('click', resetDanmakuSettings)
  head.append(heading, resetBtn)
  panel.appendChild(head)

  const makeRow = ({ label, min, max, step, onInput }) => {
    const row = document.createElement('label')
    row.className = 'danmaku-popover-row'
    const meta = document.createElement('span')
    meta.className = 'danmaku-popover-meta'
    const name = document.createElement('span')
    name.textContent = label
    const value = document.createElement('span')
    value.className = 'danmaku-popover-val'
    meta.append(name, value)
    const input = document.createElement('input')
    input.type = 'range'
    input.className = 'danmaku-popover-range'
    input.min = String(min)
    input.max = String(max)
    input.step = String(step)
    input.addEventListener('input', () => onInput(input.valueAsNumber))
    row.append(meta, input)
    panel.appendChild(row)
    return { input, value }
  }

  const opacityRow = makeRow({
    label: '不透明度',
    min: Math.round(DANMAKU_LIMITS.opacity.min * 100),
    max: Math.round(DANMAKU_LIMITS.opacity.max * 100),
    step: Math.round(DANMAKU_LIMITS.opacity.step * 100),
    onInput: (val) => patchDanmakuSettings({ opacity: val / 100 }),
  })
  const fontRow = makeRow({
    label: '字体大小',
    min: Math.round(DANMAKU_LIMITS.fontScale.min * 100),
    max: Math.round(DANMAKU_LIMITS.fontScale.max * 100),
    step: Math.round(DANMAKU_LIMITS.fontScale.step * 100),
    onInput: (val) => patchDanmakuSettings({ fontScale: val / 100 }),
  })
  const speedRow = makeRow({
    label: '滚动速度',
    min: DANMAKU_LIMITS.speed.min,
    max: DANMAKU_LIMITS.speed.max,
    step: DANMAKU_LIMITS.speed.step,
    onInput: (val) => patchDanmakuSettings({ speed: val }),
  })

  const syncPopover = () => {
    const s = danmakuSettings.value
    opacityRow.input.value = String(Math.round(s.opacity * 100))
    opacityRow.value.textContent = formatDanmakuOpacity(s.opacity)
    fontRow.input.value = String(Math.round(s.fontScale * 100))
    fontRow.value.textContent = formatDanmakuFontScale(s.fontScale)
    speedRow.input.value = String(s.speed)
    speedRow.value.textContent = formatDanmakuSpeed(s.speed)
    resetBtn.disabled = isDefaultDanmakuSettings(s)
  }

  let open = false
  const setOpen = (next) => {
    open = Boolean(next)
    panel.hidden = !open
    trigger.setAttribute('aria-expanded', String(open))
    if (open) syncPopover()
  }

  const stopBubble = (event) => event.stopPropagation()
  for (const name of ['click', 'mousedown', 'pointerdown', 'touchstart', 'dblclick']) {
    panel.addEventListener(name, stopBubble)
  }
  trigger.addEventListener('click', (event) => {
    event.stopPropagation()
    setOpen(!open)
  })

  const onOutside = (event) => {
    if (!open) return
    if (panel.contains(event.target) || trigger.contains(event.target)) return
    setOpen(false)
  }
  const onKeyDown = (event) => {
    if (open && event.key === 'Escape') {
      event.stopPropagation()
      setOpen(false)
    }
  }
  document.addEventListener('pointerdown', onOutside, true)
  document.addEventListener('keydown', onKeyDown, true)

  artplayer.controls.add({ name: 'danmaku-settings', position: 'right', index: 11, html: trigger })
  artplayer.template.$player.appendChild(panel)
  syncPopover()

  const prevSync = danmakuUiSync
  danmakuUiSync = () => {
    prevSync?.()
    syncPopover()
  }

  danmakuPopoverCleanup = () => {
    document.removeEventListener('pointerdown', onOutside, true)
    document.removeEventListener('keydown', onKeyDown, true)
    panel.remove()
  }
}

function bindEvents(artplayer) {
  if (danmakuAvailable.value) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'danmaku-toggle'
    button.textContent = '弹幕'
    button.addEventListener('click', toggleDanmaku)
    artplayer.controls.add({ name: 'danmaku', position: 'right', index: 10, html: button })
    mountDanmakuPopover(artplayer)
    artplayer.hotkey.add('KeyD', (event) => {
      if (!event.repeat && !gamepad.overlay) toggleDanmaku()
    })
    danmakuControl = button
    danmakuOverlay = createDanmakuOverlay(artplayer.template.$danmuku, artplayer.video, danmakuSettings.value)
    updateDanmaku()
  }
  artplayer.on('video:loadedmetadata', () => {
    // 直链续播（转码流由会话起点 + localStart 负责）
    if (mode.value === 'direct' && resumeAt > 1 && artplayer.video.currentTime < 0.5) {
      artplayer.video.currentTime = resumeAt
      artplayer.notice.show = `已从 ${fmtTime(resumeAt)} 继续播放`
    }
  })
  artplayer.on('video:loadeddata', () => {
    if (mode.value === 'transcode' && hlsReady.value && activeRestarts === 0 && pendingSeekGlobal !== null) {
      pendingSeekGlobal = null
      transcodeTimelineSync?.()
    }
  })
  artplayer.on('video:playing', () => {
    busy.value = ''
    hasStarted.value = true
    playing.value = true
    userPaused = false
    bufferPaused = false
    if (mode.value === 'transcode' && hlsReady.value && activeRestarts === 0 && pendingSeekGlobal !== null) {
      pendingSeekGlobal = null
      transcodeTimelineSync?.()
    }
  })
  artplayer.on('video:pause', () => {
    playing.value = false
    if (!bufferPaused && activeRestarts === 0) userPaused = true
    rememberProgress()
  })
  artplayer.on('video:timeupdate', () => {
    const a = art.value
    if (!a) return
    currentTime.value = currentEpisodeTime(a)
    if (Date.now() - lastSaved >= 5000) {
      lastSaved = Date.now()
      rememberProgress()
    }
  })
  artplayer.on('video:ended', () => {
    playing.value = false
    rememberProgress()
    if (nextEp.value) router.replace(watchTarget(nextEp.value.path))
  })
  artplayer.on('video:ratechange', () => { playbackRate.value = Number(artplayer.video.playbackRate) || 1 })
  artplayer.on('video:volumechange', () => { volume.value = Number(artplayer.video.volume) || 0 })
}

/* ---------------- 手柄控制（媒体控制模式 + 播放设置浮层） ---------------- */

/** 焦点不在页面控件上时（刚进入播放器 / 从浮层返回），方向键作为媒体控制 */
function padControlsActive() {
  const active = document.activeElement
  if (!active || active === document.body) return true
  return Boolean(playerEl.value && (active === playerEl.value || playerEl.value.contains(active)))
}

function syncPadState(target = art.value) {
  if (!target) return
  try { volume.value = Number(target.volume) || 0 } catch {}
  try { playbackRate.value = Number(target.playbackRate) || 1 } catch {}
  playing.value = !target.video?.paused
}

function padTogglePlay() {
  const target = art.value
  if (!target) return
  if (target.video.paused) target.play().catch(() => {})
  else target.pause()
}

/** 手柄快进/快退：走统一的剧集时间轴跳转通道，兼容转码流换会话 */
function padSeek(delta) {
  const target = art.value
  if (!target || !info.value) {
    if (info.value) notice.value = '视频还在准备中，请稍候…'
    return
  }
  const readyToSeek = mode.value === 'direct'
    ? target.video.readyState >= 1
    : (episodeTotalDuration(target) > 0 || (hlsReady.value && target.video.readyState >= 1))
  if (!readyToSeek) {
    notice.value = '视频还在准备中，请稍候…'
    return
  }
  const duration = episodeTotalDuration(target)
  const from = currentEpisodeTime(target)
  const to = Math.max(0, Math.min(from + delta, duration > 0 ? Math.max(0, duration - 1) : from + delta))
  if (Math.abs(to - from) < 0.05) return
  notice.value = ''
  seekToEpisodeTime(to, {
    debounceRestartMs: 250,
    noticeText: `${delta > 0 ? '快进' : '快退'} ${Math.abs(Math.round(to - from))} 秒`,
  })
}

function padNudgeVolume(delta) {
  const target = art.value
  if (!target) return
  const next = Math.min(1, Math.max(0, (Number(target.volume) || 0) + delta))
  target.volume = next
  volume.value = next
  target.notice.show = `音量 ${Math.round(next * 100)}%`
}

/** 浮层里「音量 −/+」给出的是绝对值 */
function padSetVolume(value) {
  const target = art.value
  const next = Math.min(1, Math.max(0, Number(value) || 0))
  if (target) {
    target.volume = next
    target.notice.show = `音量 ${Math.round(next * 100)}%`
  }
  volume.value = next
}

/** 内挂字幕地址：优先用后端确认过的规范路径，避免路由里路径编码不一致。 */
function embeddedSubtitleUrl(stream) {
  return api.streamSubtitleUrl(info.value?.path || props.path, stream.index, activeLibrary.value)
}

/**
 * 关闭字幕：停用并移除 artplayer 当前的字幕 <track>，再补回一个已挂载的占位 track。
 * artplayer 的 createTrack() 会先 remove(template.$track)，占位元素必须始终挂在 video 上，
 * 否则「关闭后再选字幕」会在 removeChild 处抛错，新 track 不会被创建、也不发字幕请求。
 */
function removeSubtitleTrack(artplayer) {
  const template = artplayer?.template
  if (!template) return
  const track = template.$track
  if (track) {
    try { if (track.track) track.track.mode = 'disabled' } catch {}
    try { track.remove() } catch {}
  }
  if (template.$video) {
    const placeholder = document.createElement('track')
    template.$video.appendChild(placeholder)
    template.$track = placeholder
  }
  if (template?.$subtitle) template.$subtitle.innerHTML = ''
  if (artplayer?.subtitle) artplayer.subtitle.option = { ...(artplayer.option.subtitle || {}), url: '' }
}

/**
 * 字幕统一入口（设置菜单 / 手柄共用）。
 * 不用 artplayer.subtitle.switch：它会先 fetch 完整 VTT 再创建 track，
 * 而内挂字幕首次提取要顺序读整个视频（慢速存储上 1-3 分钟），必须让原生 <track>
 * 直接连服务端，边提取边解析显示。
 */
function switchSubtitle(artplayer, track) {
  if (!artplayer) return
  if (!track || !track.url) {
    removeSubtitleTrack(artplayer)
    return
  }
  const subtitleStyle = artplayer.option?.subtitle?.style
  if (subtitleStyle) artplayer.subtitle.style(subtitleStyle)
  artplayer.subtitle.createTrack('metadata', track.url)
  const trackEl = artplayer.template?.$track
  if (trackEl) trackEl.addEventListener('error', () => { artplayer.notice.show = '字幕加载失败' }, { once: true })
  artplayer.notice.show = '字幕加载中…'
}

function applySubtitle(index) {
  const track = subtitleTracks.value[index]
  if (!art.value) return
  subtitleIndex.value = index
  switchSubtitle(art.value, track)
  art.value.notice.show = track?.url ? `字幕：${track.label}（加载中…）` : '字幕：关闭'
}

function padCycleSubtitle() {
  if (subtitleTracks.value.length <= 1) {
    if (art.value) art.value.notice.show = '没有可用字幕'
    return
  }
  applySubtitle((subtitleIndex.value + 1) % subtitleTracks.value.length)
}

function padSelectSubtitle(id) {
  const index = subtitleTracks.value.findIndex((track) => track.id === id)
  if (index >= 0) applySubtitle(index)
}

function padSetRate(rate) {
  const target = art.value
  const next = Math.min(2, Math.max(0.5, Number(rate) || 1))
  if (target) target.playbackRate = next
  playbackRate.value = next
  if (target) target.notice.show = `播放速度 ${next}×`
}

function padSelectEpisode(path) {
  if (!path) return
  closeOverlay()
  router.replace(watchTarget(path))
}

function padPrevEpisode() {
  if (prevEp.value) router.replace(watchTarget(prevEp.value.path))
}

function padNextEpisode() {
  if (nextEp.value) router.replace(watchTarget(nextEp.value.path))
}

function padToggleFullscreen() {
  const target = art.value
  if (!target) return
  const nativeActive = Boolean(target.fullscreen) || Boolean(typeof document !== 'undefined' && document.fullscreenElement)
  const webActive = Boolean(target.fullscreenWeb)
  if (nativeActive || webActive) {
    // 退出：原生全屏和网页全屏都清掉，避免状态不一致
    if (nativeActive) {
      try { target.fullscreen = false } catch { try { document.exitFullscreen?.() } catch { /* ignore */ } }
    }
    if (webActive) {
      try { target.fullscreenWeb = false } catch { /* ignore */ }
    }
    return
  }
  // 手柄按键不是浏览器用户手势，原生 requestFullscreen 可能被拒绝；
  // 先尝试原生全屏，短时间内没生效就退化为网页全屏（CSS 铺满，不需要用户手势）。
  try { target.fullscreen = true } catch { /* fall through */ }
  if (typeof window !== 'undefined') {
    window.setTimeout(() => {
      if (art.value !== target || target.fullscreen) return
      try { target.fullscreenWeb = true } catch { /* ignore */ }
      try { target.notice.show = '浏览器限制直接全屏，已切换为网页全屏' } catch { /* ignore */ }
    }, 350)
  }
}

function openPadMenu() {
  if (!info.value) return
  // 原生全屏时页面内浮层不可见，先退出全屏
  if (typeof document !== 'undefined' && document.fullscreenElement) document.exitFullscreen?.().catch(() => {})
  try { if (art.value?.fullscreen) art.value.fullscreen = false } catch {}
  try { if (art.value?.fullscreenWeb) art.value.fullscreenWeb = false } catch {}
  syncPadState()
  openOverlay({ kind: 'player' })
}

useGamepadContext({
  id: 'player',
  keepFocusless: true, // 播放器默认使用「媒体控制模式」，不自动聚焦页面元素
  hints: {
    confirm: '播放 / 暂停',
    context: '切换字幕',
    fullscreen: '全屏 / 退出全屏',
    menu: '播放设置',
    'prev-tab': '上一集',
    'next-tab': '下一集',
    up: '音量 +',
    down: '音量 −',
    left: '快退',
    right: '快进',
  },
  handle(action, meta) {
    if (gamepad.overlay) return false
    if (action === 'menu') { openPadMenu(); return true }
    if (action === 'fullscreen') { padToggleFullscreen(); return true }
    if (action === 'prev-tab') {
      if (!prevEp.value) return false
      padPrevEpisode()
      return true
    }
    if (action === 'next-tab') {
      if (!nextEp.value) return false
      padNextEpisode()
      return true
    }
    if (!padControlsActive()) return false
    if (action === 'confirm') { padTogglePlay(); return true }
    if (action === 'left') { padSeek(meta?.repeat ? -30 : -10); return true }
    if (action === 'right') { padSeek(meta?.repeat ? 30 : 10); return true }
    if (action === 'up') { padNudgeVolume(0.05); return true }
    if (action === 'down') { padNudgeVolume(-0.05); return true }
    if (action === 'context') { padCycleSubtitle(); return true }
    return false
  },
})

async function setupDirect(startAt) {
  const version = generation
  mode.value = 'direct'
  const a = new Artplayer(baseOptions({ url: api.streamUrl(props.path, activeLibrary.value), type: detectType(info.value?.name) }))
  art.value = a
  syncPadState(a)
  addSettings(a)
  bindEvents(a)
  let fallenBack = false
  a.on('error', async () => {
    if (fallenBack || version !== generation || disposed || art.value !== a) return
    fallenBack = true
    const at = a.video.currentTime || startAt || 0
    destroy()
    notice.value = '已自动切换为兼容播放，正在准备视频。'
    resumeAt = at
    try {
      await setupTranscode(at, version)
    } catch (e) {
      if (version !== generation || disposed) return
      error.value = e.message
      loading.value = false
    }
  })
  a.once('video:loadedmetadata', () => {
    if (startAt > 2) a.video.currentTime = startAt
  })
}

async function setupTranscode(startAt, version = generation) {
  mode.value = 'transcode'
  resumeAt = Math.max(0, Number(startAt) || 0)
  loading.value = true
  statusText.value = '正在启动转码…'
  const session = await api.hlsStart(props.path, Math.floor(resumeAt), activeLibrary.value)
  if (version !== generation || disposed) { api.hlsStop(session.id); return }
  hlsSession.value = session
  hlsInfo = { start: session.start, frontier: session.start, ended: false }
  pendingSeekGlobal = resumeAt > 0 ? resumeAt : null
  currentTime.value = resumeAt
  const fixedTimeline = Number(info.value?.duration) > 0
  const a = new Artplayer(
    baseOptions({
      url: session.m3u8,
      type: 'm3u8',
      // 有完整剧集时长时禁用 ArtPlayer 绑定到 video.duration 的默认进度条与时间，
      // 改为挂载固定剧集长度的自定义进度条与时间控件
      isLive: fixedTimeline,
      customType: {
        m3u8: (video, url, artplayer) => {
          if (art.value !== artplayer || version !== generation || disposed || hlsSession.value?.id !== session.id) return
          startHls(url, artplayer, localStartPosition(resumeAt, session.start))
        },
      },
    }),
  )
  art.value = a
  syncPadState(a)
  if (fixedTimeline) mountFixedTranscodeTimeline(a)
  addSettings(a)
  bindEvents(a)
  busy.value = resumeAt > 0 ? `正在从 ${fmtTime(resumeAt)} 开始转码…` : '正在等待转码首片…'
  loading.value = false
  startWatchdog(resumeAt)
}

function detectType(name) {
  const ext = (name || '').toLowerCase().split('.').pop()
  return { mkv: 'video', mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/mp4', webm: 'video/webm', ts: 'video/mp2t', m2ts: 'video/mp2t' }[ext] || 'video/mp4'
}

/* ---------------- 生命周期 ---------------- */

async function load() {
  rememberProgress({ keepalive: true })
  const version = ++generation
  danmakuRequest?.abort()
  danmakuRequest = null
  danmakuItems.value = []
  danmakuStatus.value = ''
  destroy()
  loading.value = true
  error.value = ''
  notice.value = ''
  busy.value = ''
  hasStarted.value = false
  userPaused = false
  bufferPaused = false
  currentTime.value = 0
  info.value = null
  hlsReady.value = false
  lastSaved = 0
  statusText.value = '正在分析媒体…'
  try {
    if (!props.path) throw new Error('请先从番剧库选择一集视频。')
    const [data, progress] = await Promise.all([api.video(props.path, props.library), getProgress().catch(() => [])])
    if (version !== generation || disposed) return
    info.value = data
    const danmakuCache = danmakuAvailable.value ? loadDanmaku(data.episodeId) : null
    const saved = progress.find((item) => item.libraryId === data.libraryId && item.path === (data.playKey || props.path))
    const fromQuery = Number.isFinite(props.t) ? Math.max(0, props.t) : 0
    const wanted = fromQuery > 0 ? fromQuery : saved && saved.time > 10 && saved.time < (data.duration || Infinity) - 30 ? saved.time : 0
    const startAt = Math.min(wanted, data.duration > 0 ? Math.max(0, data.duration - 1) : wanted)
    resumeAt = startAt
    if (danmakuCache) await waitForInitialDanmaku(danmakuCache)
    await nextTick()
    if (version !== generation || disposed) return
    if (data.playback.directPlay) {
      await setupDirect(startAt)
      if (version === generation && !disposed) loading.value = false
    } else {
      await setupTranscode(Math.floor(startAt), version)
    }
  } catch (e) {
    if (version !== generation || disposed) return
    error.value = e.message
    loading.value = false
  }
}

onMounted(() => {
  window.addEventListener('pagehide', onPageHide)
  load()
})
watch(() => [props.path, props.library], load)
onBeforeUnmount(() => {
  if (gamepad.overlay?.kind === 'player') closeOverlay()
  rememberProgress({ keepalive: true })
  disposed = true
  generation++
  danmakuRequest?.abort()
  window.removeEventListener('pagehide', onPageHide)
  destroy()
})

function back() {
  if (window.history.length > 1) router.back()
  else if (info.value?.dir) router.push({ name: 'browse', query: { path: info.value.dir, library: activeLibrary.value } })
  else router.push('/')
}
</script>

<template>
  <div class="player-page" :class="{ 'theater-mode': theater }">
    <header class="watch-header">
      <router-link to="/" class="watch-brand" aria-label="返回首页">
        <span class="watch-logo"><svg viewBox="0 0 24 24" width="20" height="20" fill="none"><rect x="3" y="4" width="18" height="16" rx="5" stroke="currentColor" stroke-width="1.7"/><path d="m10 8 6 4-6 4Z" fill="currentColor"/></svg></span>
        AniShare
      </router-link>
      <button class="return-link" @click="back"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="m14 6-6 6 6 6"/></svg>返回番剧</button>
    </header>

    <main class="watch-main">
      <div class="watch-breadcrumb">
        <router-link :to="{ name: 'library', query: { library: activeLibrary } }">{{ info?.libraryName || '媒体库' }}</router-link><span>/</span>
        <router-link v-if="info" :to="{ name: 'browse', query: { path: info.dir, library: activeLibrary } }">{{ info.dirName }}</router-link>
        <span v-else>正在载入</span>
        <span>/</span><span class="breadcrumb-current">{{ ep.episode ? `第 ${ep.episode} 集` : '正在播放' }}</span>
      </div>

      <div class="watch-layout">
        <section class="screen-column" aria-label="视频播放器">
          <div v-if="error" class="playback-error" role="alert">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="12" cy="12" r="9"/><path d="M12 7v6m0 3h.01"/></svg>
            <span>{{ error }}</span><button @click="load">重新加载</button>
          </div>
          <div class="player-shell">
            <div ref="playerEl" class="player-host" />
            <transition name="fade">
              <div v-if="loading || busy" class="loading-overlay" role="status" aria-live="polite">
                <span class="screen-spinner" />
                <strong>{{ busy || statusText || '加载中…' }}</strong>
              </div>
            </transition>
            <div v-if="error && !art && !loading" class="screen-empty" aria-hidden="true"><svg viewBox="0 0 24 24" width="42" height="42" fill="none" stroke="currentColor" stroke-width="1"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="m10 8 6 4-6 4Z"/></svg><span>暂时无法播放</span></div>
          </div>
          <div class="screen-toolbar">
            <div class="playback-state"><span class="state-dot"/><span>{{ loading ? '准备中' : mode === 'direct' ? '原画播放' : '兼容播放' }}</span><span v-if="v?.height" class="quality-label">{{ v.height >= 2160 ? '4K' : `${v.height}P` }}</span></div>
            <button class="screen-menu-button" @click="openPadMenu" title="播放设置（手柄 Y）"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M4 6h16M4 12h16M4 18h16"/><circle cx="9" cy="6" r="2"/><circle cx="15" cy="12" r="2"/><circle cx="8" cy="18" r="2"/></svg>播放设置</button>
            <button class="theater-button" :aria-pressed="theater" @click="theater = !theater" :title="theater ? '退出剧场模式' : '剧场模式'"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 9h10v6H7z"/></svg>{{ theater ? '常规视图' : '剧场模式' }}</button>
          </div>

          <div class="watch-title-block">
            <h1>{{ title || (loading ? '加载中…' : '未选择视频') }}</h1>
            <div class="title-meta"><span v-if="info?.duration">{{ fmtTime(info.duration) }}</span><span v-if="v">{{ codecLabel(v.codec) }}</span><span v-if="info?.size">{{ fmtSize(info.size) }}</span><span v-if="subs.length + streams.length">{{ subs.length + streams.length }} 条字幕</span></div>
            <p v-if="notice" class="playback-notice" role="status">{{ notice }}</p>
          </div>

          <div class="episode-navigation">
            <button :disabled="!prevEp" @click="prevEp && router.replace(watchTarget(prevEp.path))"><svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M6 5h2v14H6zM20 5v14L9 12z"/></svg><span><strong>上一集</strong></span></button>
            <span class="episode-position">{{ currentIndex >= 0 ? String(currentIndex + 1).padStart(2, '0') : '—' }}<span>/ {{ episodes.length || '—' }}</span></span>
            <button class="next-episode" :disabled="!nextEp" @click="nextEp && router.replace(watchTarget(nextEp.path))"><span><strong>下一集</strong></span><svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M16 5h2v14h-2zM4 5v14l11-7z"/></svg></button>
          </div>

          <details v-if="info" class="media-details">
            <summary><span>视频与字幕信息</span><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m6 9 6 6 6-6"/></svg></summary>
            <div class="details-content">
              <p class="file-name">{{ info.name }}</p>
              <p class="playback-reason">{{ info.playback.reason }}</p>
              <div class="detail-chips"><span v-if="v">{{ v.width }} × {{ v.height }}</span><span v-if="v?.fps">{{ v.fps }} fps</span><span v-if="info.probe?.audio?.[0]">{{ codecLabel(info.probe.audio[0].codec) }} · {{ info.probe.audio[0].channels }}ch</span><span>{{ info.name.split('.').pop().toUpperCase() }}</span></div>
              <h2>字幕轨道 <small>在播放器设置中切换</small></h2>
              <div class="subtitle-tracks"><span v-for="s in subs" :key="s.path" :class="{ 'image-subtitle': s.image }">{{ langLabel(s.lang) || '外挂' }} · {{ s.ext.slice(1).toUpperCase() }}{{ s.image ? '（图形字幕）' : '' }}</span><span v-for="s in streams" :key="s.index">内挂 · {{ langLabel(s.language) || codecLabel(s.codec) }}{{ s.title ? ` ${s.title}` : '' }}</span><p v-if="!subs.length && !streams.length">暂无字幕。可将同名 .ass / .srt 字幕放在视频旁。</p></div>
            </div>
          </details>
          <p class="keyboard-hint"><kbd>Space</kbd> 播放 / 暂停 <span>·</span><kbd>←</kbd><kbd>→</kbd> 快退 / 快进 <span>·</span><kbd>F</kbd> 全屏 <template v-if="danmakuAvailable"><span>·</span><kbd>D</kbd> 开关弹幕</template></p>
          <p class="keyboard-hint gamepad-hint"><kbd>手柄</kbd> A 播放 / 暂停 <span>·</span><kbd>←</kbd><kbd>→</kbd> 快退 / 快进 <span>·</span><kbd>↑</kbd><kbd>↓</kbd> 音量 <span>·</span><kbd>Y</kbd> 播放设置 <span>·</span><kbd>B</kbd> 返回</p>
        </section>

        <aside class="episodes-panel" aria-label="剧集列表">
          <div class="episodes-heading"><div><h2>剧集列表<span>{{ episodes.length }} 集</span></h2></div><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/></svg></div>
          <p v-if="info?.dirName" class="collection-name">{{ info.dirName }}</p>
          <label v-if="episodes.length > 8" class="episode-search"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/></svg><input v-model="episodeKeyword" type="search" placeholder="搜索集数或名称" aria-label="搜索剧集"/></label>
          <div class="episode-list">
            <div v-if="loading && !episodes.length" class="episode-list-empty">正在载入剧集…</div>
            <div v-else-if="!visibleEpisodes.length" class="episode-list-empty">{{ episodeKeyword ? '没有找到匹配的剧集' : '暂无剧集' }}</div>
            <router-link v-for="e in visibleEpisodes" :key="e.path" :to="watchTarget(e.path)" class="episode-item" :class="{ current: e.current }" :aria-current="e.current ? 'true' : undefined" :title="e.name">
              <span class="episode-number">{{ String(e.number).padStart(2, '0') }}</span>
              <span class="episode-copy"><strong>{{ prettyTitle(e.name) }}</strong><small v-if="e.current">正在播放</small></span>
              <span v-if="e.current" class="equalizer" aria-hidden="true"><i/><i/><i/></span>
              <svg v-else class="episode-play" viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="m9 6 9 6-9 6z"/></svg>
              <span v-if="e.current && info?.duration" class="episode-progress" :style="{ width: `${Math.min(100, currentTime / info.duration * 100)}%` }"/>
            </router-link>
          </div>
        </aside>
      </div>
    </main>

    <PlayerPad
      v-if="padMenuOpen"
      :title="title"
      :episodes="padEpisodes"
      :episode-total="episodes.length"
      :current-index="currentIndex"
      :subtitles="padSubtitles"
      :rate="playbackRate"
      :volume="volume"
      :playing="playing"
      :danmaku-enabled="danmakuEnabled"
      :danmaku-available="danmakuAvailable"
      :danmaku-settings="danmakuSettings"
      :has-prev="Boolean(prevEp)"
      :has-next="Boolean(nextEp)"
      :links="padLinks"
      @close="closeOverlay"
      @play-pause="padTogglePlay"
      @prev="padPrevEpisode"
      @next="padNextEpisode"
      @select-episode="padSelectEpisode"
      @select-subtitle="padSelectSubtitle"
      @set-rate="padSetRate"
      @set-volume="padSetVolume"
      @toggle-fullscreen="padToggleFullscreen"
      @toggle-danmaku="toggleDanmaku"
      @update-danmaku-settings="patchDanmakuSettings"
      @reset-danmaku-settings="resetDanmakuSettings"
    />
  </div>
</template>

<style scoped>
.player-page { --watch-accent: var(--accent, #a78bfa); min-height: 100vh; background: #09090b; color: #ededf1; padding-bottom: 28px; }
.watch-header { min-height: 60px; padding: 0 max(24px, calc((100vw - 1536px) / 2)); display: flex; align-items: center; justify-content: space-between; gap: 20px; border-bottom: 1px solid #ffffff0c; }
.watch-brand { display: flex; align-items: center; gap: 10px; font-size: 16px; font-weight: 650; }
.watch-logo { width: 29px; height: 29px; display: grid; place-items: center; border: 1px solid #a78bfa30; border-radius: 7px; color: var(--watch-accent); }
.return-link { display: flex; align-items: center; gap: 5px; color: #a1a1aa; background: none; border: 0; padding: 7px 0 7px 8px; font-size: 12px; }
.return-link:hover { color: #ededf1; }
.watch-main { max-width: 1536px; margin: 0 auto; padding: 18px 24px 0; }
.watch-breadcrumb { display: flex; align-items: center; gap: 10px; color: #52525b; font-size: 12px; margin-bottom: 16px; min-width: 0; }
.watch-breadcrumb a { max-width: 45%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #92929c; }
.watch-breadcrumb a:hover { color: #ededf1; }
.breadcrumb-current { color: #c1c1ca; flex-shrink: 0; }
.watch-layout { display: grid; grid-template-columns: minmax(0, 1fr) 280px; gap: 20px; align-items: start; }
.screen-column { min-width: 0; }
.player-shell { width: 100%; aspect-ratio: 16 / 9; position: relative; overflow: hidden; border: 1px solid #ffffff12; border-radius: 8px 8px 0 0; background: #000; }
.player-host { width: 100%; height: 100%; }
.loading-overlay, .screen-empty { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 14px; color: #a1a1aa; background: #070709ed; font-size: 12px; z-index: 10; pointer-events: none; }
.loading-overlay strong { font-size: 13px; font-weight: 450; }
.screen-empty { z-index: 1; color: #71717a; }
.screen-spinner { width: 26px; height: 26px; border: 2px solid #a78bfa20; border-top-color: var(--watch-accent); border-radius: 50%; animation: screen-spin 1s linear infinite; }
@keyframes screen-spin { to { transform: rotate(360deg); } }
.screen-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 39px; padding: 0 13px; background: #111114; border: 1px solid #ffffff0c; border-top: 0; border-radius: 0 0 8px 8px; }
.playback-state { display: flex; align-items: center; gap: 7px; color: #9999a3; font-size: 11px; }
.state-dot { width: 4px; height: 4px; background: var(--watch-accent); display: inline-block; border-radius: 50%; }
.quality-label { margin-left: 4px; font-size: 9px; color: #b9b9c2; border: 1px solid #ffffff15; border-radius: 3px; padding: 1px 5px; }
.theater-button { display: flex; align-items: center; gap: 6px; border: 0; background: none; color: #9999a3; font-size: 11px; padding: 5px 0 5px 10px; }
.theater-button:hover { color: #ededf1; }
.screen-menu-button { display: flex; align-items: center; gap: 6px; border: 0; background: none; color: #9999a3; font-size: 11px; padding: 5px 10px 5px 0; margin-left: auto; }
.screen-menu-button:hover { color: #c9b7fb; }
.watch-title-block { padding: 18px 0; }
h1 { font-size: clamp(18px, 1.7vw, 23px); font-weight: 550; line-height: 1.5; margin: 0 0 8px; overflow-wrap: anywhere; }
.title-meta { display: flex; align-items: center; flex-wrap: wrap; color: #85858f; font-size: 11px; }
.title-meta span + span:before { content: '·'; margin: 0 9px; color: #52525b; }
.playback-notice { color: #b9a7e9; padding: 8px 0 0; margin: 0; font-size: 12px; }
.playback-error { display: flex; align-items: center; gap: 10px; margin: 0 0 12px; padding: 12px; border: 1px solid #fb718530; border-radius: 8px; background: #fb718508; color: #f5acb7; font-size: 12px; }
.playback-error svg { flex-shrink: 0; }
.playback-error span { flex: 1; overflow-wrap: anywhere; }
.playback-error button { flex-shrink: 0; background: none; color: #f5c5cd; border: 1px solid #fb718540; padding: 5px 8px; border-radius: 5px; font-size: 11px; }
.episode-navigation { border-top: 1px solid #ffffff10; border-bottom: 1px solid #ffffff10; padding: 10px 0; display: flex; align-items: center; justify-content: space-between; gap: 15px; }
.episode-navigation button { display: flex; align-items: center; gap: 9px; border: 0; padding: 5px 0; background: none; color: #c5c5ce; }
.episode-navigation button:hover:not(:disabled) { color: var(--watch-accent); }
.episode-navigation button:disabled { opacity: .25; cursor: default; }
.episode-navigation strong { font-size: 12px; font-weight: 450; }
.episode-position { font-family: ui-monospace, monospace; font-size: 13px; color: #bebec8; }
.episode-position > span { margin-left: 6px; font-size: 11px; color: #64646e; }
.media-details { margin-top: 14px; border: 1px solid #ffffff0e; border-radius: 7px; background: #ffffff02; }
.media-details summary { list-style: none; display: flex; align-items: center; justify-content: space-between; cursor: pointer; padding: 12px 14px; font-size: 12px; color: #9999a3; }
.media-details summary::-webkit-details-marker { display: none; }
.media-details[open] summary svg { transform: rotate(180deg); }
.details-content { border-top: 1px solid #ffffff0b; padding: 13px 14px 15px; }
.file-name { margin: 0; font-family: ui-monospace, monospace; color: #a1a1aa; font-size: 11px; line-height: 1.8; word-break: break-all; }
.playback-reason { color: #85858f; font-size: 11px; line-height: 1.7; margin: 8px 0 10px; }
.detail-chips, .subtitle-tracks { display: flex; flex-wrap: wrap; gap: 6px; }
.detail-chips span, .subtitle-tracks > span { color: #a1a1aa; font-size: 10px; padding: 4px 7px; background: #ffffff03; border: 1px solid #ffffff0a; border-radius: 4px; overflow-wrap: anywhere; }
.details-content h2 { margin: 16px 0 9px; font-size: 12px; color: #b1b1bb; font-weight: 450; }
.details-content h2 small { color: #71717a; margin-left: 8px; font-size: 10px; font-weight: 400; }
.subtitle-tracks .image-subtitle { color: #c7ac8d; }
.subtitle-tracks p { font-size: 11px; color: #85858f; margin: 0; }
.keyboard-hint { display: flex; align-items: center; justify-content: center; gap: 6px; color: #64646e; font-size: 10px; margin: 15px 0 0; }
.keyboard-hint > span { padding: 0 5px; }
.gamepad-hint { margin-top: 7px; color: #7d6b9a; }
kbd { font-family: inherit; font-size: 9px; color: #85858f; border: 1px solid #ffffff12; padding: 1px 4px; border-radius: 3px; }
.episodes-panel { min-width: 0; padding: 17px 0 0; border: 1px solid #ffffff0e; border-radius: 8px; background: #101013; overflow: hidden; }
.episodes-heading { padding: 0 16px; display: flex; align-items: center; justify-content: space-between; color: #64646e; }
.episodes-heading h2 { font-size: 14px; font-weight: 550; color: #d5d5dd; margin: 0; }
.episodes-heading h2 span { margin-left: 9px; font-size: 10px; color: #85858f; font-weight: 400; }
.collection-name { font-size: 11px; color: #85858f; line-height: 1.6; margin: 10px 16px 13px; overflow-wrap: anywhere; }
.episode-search { display: flex; align-items: center; gap: 7px; color: #71717a; background: #09090b; border: 1px solid #ffffff0a; border-radius: 5px; height: 32px; padding: 0 9px; margin: 0 12px 9px; }
.episode-search:focus-within { border-color: #a78bfa50; }
.episode-search input { border: 0; background: none; width: 100%; outline: 0; color: #c1c1ca; font-size: 11px; min-width: 0; }
.episode-search input::placeholder { color: #64646e; }
.episode-list { max-height: 555px; overflow: auto; padding: 0 8px 8px; scrollbar-width: thin; scrollbar-color: #33333b transparent; }
.episode-list-empty { text-align: center; padding: 28px 10px; color: #85858f; font-size: 12px; }
.episode-item { display: flex; align-items: center; gap: 10px; position: relative; padding: 11px 10px; border: 1px solid transparent; border-radius: 5px; overflow: hidden; margin: 2px 0; }
.episode-item:hover { background: #ffffff04; }
.episode-item.current { background: #a78bfa0a; border-color: #a78bfa21; }
.episode-number { width: 24px; flex-shrink: 0; font-family: ui-monospace, monospace; font-size: 12px; color: #71717a; }
.current .episode-number { color: var(--watch-accent); }
.episode-copy { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.episode-copy strong { display: block; font-weight: 450; font-size: 11px; color: #a1a1aa; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.current .episode-copy strong { color: #d5d1e0; }
.episode-copy small { color: #a99aca; font-size: 9px; }
.episode-play { color: #85858f; opacity: 0; flex-shrink: 0; }
.episode-item:hover .episode-play { opacity: 1; }
.episode-progress { position: absolute; bottom: 0; left: 0; height: 2px; background: #a78bfa70; }
.equalizer { height: 14px; display: flex; align-items: center; gap: 2px; padding-right: 2px; }
.equalizer i { display: block; width: 2px; border-radius: 1px; background: var(--watch-accent); height: 6px; }
.equalizer i:nth-child(2) { height: 13px; }
.equalizer i:nth-child(3) { height: 9px; }
.theater-mode .watch-layout { grid-template-columns: minmax(0, 1fr); }
.theater-mode .episodes-panel { display: none; }
.theater-mode .player-shell { max-height: 77vh; aspect-ratio: 16 / 8; }
.theater-mode .watch-title-block, .theater-mode .episode-navigation, .theater-mode .media-details { max-width: 1100px; margin-left: auto; margin-right: auto; }
button:focus-visible, a:focus-visible, summary:focus-visible { outline: 2px solid var(--watch-accent); outline-offset: 3px; }
@media (max-width: 1080px) { .watch-layout { grid-template-columns: minmax(0, 1fr) 245px; gap: 16px; } .watch-main { padding: 17px 20px 0; } .watch-header { padding: 0 20px; } }
@media (max-width: 850px) { .watch-layout { grid-template-columns: minmax(0, 1fr); } .episodes-panel { margin-top: 4px; } .episode-list { max-height: 300px; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 6px; } .episode-copy strong { font-size: 12px; } .theater-button { display: none; } }
@media (max-width: 540px) { .watch-header { min-height: 54px; padding: 0 14px; } .watch-brand { font-size: 15px; gap: 8px; } .return-link { font-size: 11px; } .watch-main { padding: 14px 12px 0; } .watch-breadcrumb { font-size: 10px; margin-bottom: 13px; gap: 7px; } .player-shell { border-radius: 6px 6px 0 0; } .screen-toolbar { min-height: 35px; padding: 0 11px; } .watch-title-block { padding: 16px 0; } h1 { font-size: 18px; } .episode-navigation { padding: 8px 0; gap: 10px; } .episode-list { display: block; } .keyboard-hint { display: none; } .details-content h2 small { display: block; margin: 7px 0 0; } .playback-error { flex-wrap: wrap; } .loading-overlay { gap: 10px; } .loading-overlay strong { font-size: 12px; } .screen-spinner { width: 22px; height: 22px; } }
@media (prefers-reduced-motion: reduce) { .screen-spinner { animation-duration: 2s; } }
</style>

<style>
.player-page .art-video-player.artplayer-app { background: #000; font-family: inherit; }
.player-page .art-video-player .art-bottom { padding: 0 16px 6px; background: linear-gradient(transparent, #000e); }
.player-page .art-video-player .art-bottom .art-progress .art-progress-played { background: var(--accent, #a78bfa); }
.player-page .art-video-player .art-progress .art-progress-indicator { background: #d3c5f4; box-shadow: 0 0 0 4px #a78bfa15; }
.player-page .art-video-player .art-setting-panel { background: #141417f5; backdrop-filter: blur(16px); border-radius: 8px; border: 1px solid #ffffff14; color: #dedee5; }
.player-page .art-video-player .art-setting-panel .art-setting-item:hover { background: #a78bfa0b; }
.player-page .art-video-player .art-subtitle { bottom: 64px; text-shadow: 0 2px 4px #000, 0 0 3px #000; }
.player-page .danmaku-toggle { border: 1px solid #ffffff35; border-radius: 4px; background: #0b0b10b0; color: #dddde5; font-family: inherit; font-size: 12px; font-weight: 600; line-height: 1; margin: 0 3px 0 7px; padding: 5px 7px; }
.player-page .danmaku-toggle[aria-pressed="true"] { border-color: #a78bfa85; color: #e2d3ff; background: #503a7566; }
.player-page .danmaku-toggle:hover:not(:disabled), .player-page .danmaku-toggle:focus-visible { border-color: #c4b5fd; }
.player-page .danmaku-settings-btn { display: inline-flex; align-items: center; justify-content: center; border: 1px solid #ffffff28; border-radius: 4px; background: #0b0b10b0; color: #cfcfe0; margin: 0 7px 0 2px; padding: 4px 5px; line-height: 1; cursor: pointer; }
.player-page .danmaku-settings-btn[aria-expanded="true"] { border-color: #a78bfa95; color: #e9dfff; background: #503a7580; }
.player-page .danmaku-settings-btn:hover, .player-page .danmaku-settings-btn:focus-visible { border-color: #c4b5fd; color: #fff; }
.player-page .danmaku-popover { position: absolute; right: 16px; bottom: 56px; z-index: 75; width: 248px; padding: 13px 14px 12px; border-radius: 9px; border: 1px solid #ffffff1a; background: #141418f2; backdrop-filter: blur(16px); color: #e4e4ec; box-shadow: 0 12px 32px #00000080; display: flex; flex-direction: column; gap: 11px; text-align: left; }
.player-page .danmaku-popover[hidden] { display: none; }
.player-page .danmaku-popover-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding-bottom: 6px; border-bottom: 1px solid #ffffff10; }
.player-page .danmaku-popover-head strong { font-size: 12px; font-weight: 600; color: #ededf5; }
.player-page .danmaku-popover-reset { border: 0; background: none; padding: 2px 4px; font-family: inherit; font-size: 11px; color: #b9a4f8; cursor: pointer; border-radius: 4px; }
.player-page .danmaku-popover-reset:hover:not(:disabled) { color: #e2d3ff; background: #a78bfa1a; }
.player-page .danmaku-popover-reset:disabled { opacity: 0.38; cursor: default; }
.player-page .danmaku-popover-row { display: flex; flex-direction: column; gap: 5px; }
.player-page .danmaku-popover-meta { display: flex; align-items: center; justify-content: space-between; font-size: 11px; color: #c4c4d0; }
.player-page .danmaku-popover-val { font-family: ui-monospace, Consolas, monospace; font-size: 11px; color: #d6c8ff; }
.player-page .danmaku-popover-range { width: 100%; height: 4px; margin: 2px 0; accent-color: var(--accent, #a78bfa); cursor: pointer; }
.player-page .art-video-player .art-notice { background: #141417ee; border: 1px solid #ffffff14; border-radius: 5px; font-size: 12px; color: #c9c9d2; }
.player-page .art-video-player .art-mask-show .art-state { border-radius: 50%; }
.player-page .art-video-player .art-info { border-radius: 7px; background: #101013f0; }
@media (max-width: 540px) { .player-page .art-video-player .art-bottom { padding: 0 8px 2px; } .player-page .art-video-player .art-subtitle { font-size: 18px !important; bottom: 48px; } .player-page .danmaku-popover { right: 8px; bottom: 48px; width: min(236px, calc(100% - 16px)); } }
</style>
