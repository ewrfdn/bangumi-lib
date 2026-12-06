export const DANMAKU_SETTINGS_KEY = 'anishare:danmaku-settings'

export const DANMAKU_DEFAULTS = Object.freeze({
  opacity: 1,
  fontScale: 1,
  speed: 1,
})

export const DANMAKU_LIMITS = Object.freeze({
  opacity: Object.freeze({ min: 0.1, max: 1, step: 0.05 }),
  fontScale: Object.freeze({ min: 0.6, max: 1.6, step: 0.1 }),
  speed: Object.freeze({ min: 0.5, max: 2, step: 0.1 }),
})

function clampStepped(value, { min, max, step }, fallback) {
  const num = Number(value)
  if (!Number.isFinite(num)) return fallback
  const clamped = Math.min(max, Math.max(min, num))
  const stepped = Math.round((clamped - min) / step) * step + min
  return Number(Math.min(max, Math.max(min, stepped)).toFixed(2))
}

export function normalizeDanmakuSettings(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  return {
    opacity: clampStepped(source.opacity, DANMAKU_LIMITS.opacity, DANMAKU_DEFAULTS.opacity),
    fontScale: clampStepped(source.fontScale, DANMAKU_LIMITS.fontScale, DANMAKU_DEFAULTS.fontScale),
    speed: clampStepped(source.speed, DANMAKU_LIMITS.speed, DANMAKU_DEFAULTS.speed),
  }
}

export function isDefaultDanmakuSettings(settings) {
  const current = normalizeDanmakuSettings(settings)
  return current.opacity === DANMAKU_DEFAULTS.opacity
    && current.fontScale === DANMAKU_DEFAULTS.fontScale
    && current.speed === DANMAKU_DEFAULTS.speed
}

export function formatDanmakuOpacity(opacity) {
  return `${Math.round(clampStepped(opacity, DANMAKU_LIMITS.opacity, DANMAKU_DEFAULTS.opacity) * 100)}%`
}

export function formatDanmakuFontScale(fontScale) {
  return `${Math.round(clampStepped(fontScale, DANMAKU_LIMITS.fontScale, DANMAKU_DEFAULTS.fontScale) * 100)}%`
}

export function formatDanmakuSpeed(speed) {
  return `${clampStepped(speed, DANMAKU_LIMITS.speed, DANMAKU_DEFAULTS.speed).toFixed(1)}x`
}

export function loadDanmakuSettings(storage) {
  const target = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null)
  if (!target) return { ...DANMAKU_DEFAULTS }
  try {
    const raw = target.getItem(DANMAKU_SETTINGS_KEY)
    return raw ? normalizeDanmakuSettings(JSON.parse(raw)) : { ...DANMAKU_DEFAULTS }
  } catch {
    return { ...DANMAKU_DEFAULTS }
  }
}

export function saveDanmakuSettings(settings, storage) {
  const normalized = normalizeDanmakuSettings(settings)
  const target = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null)
  if (!target) return normalized
  try {
    target.setItem(DANMAKU_SETTINGS_KEY, JSON.stringify(normalized))
  } catch {
    /* 存储不可用时退化为内存生效 */
  }
  return normalized
}
