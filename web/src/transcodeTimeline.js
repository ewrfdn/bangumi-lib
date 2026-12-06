/**
 * 转码播放固定剧集时间轴计算工具。
 *
 * 后端实时转码生成的是 HLS EVENT 流，每个会话从局部时间 0 开始输出分片，
 * 因此 `<video>.duration` 会随转码进度不断增长。这里把「会话起点 + 局部播放位置」
 * 统一映射到完整剧集时长 `0 .. totalDuration` 上，供进度条、时间显示、跳转与续播共用。
 */

/**
 * 格式化播放器时间显示（与 ArtPlayer 原生格式一致：MM:SS 或 H:MM:SS）。
 * @param {number} seconds
 */
export function formatClock(seconds) {
  const value = Number(seconds)
  if (!Number.isFinite(value) || value <= 0) return '00:00'
  const total = Math.floor(value)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const secs = total % 60
  const mm = String(minutes).padStart(2, '0')
  const ss = String(secs).padStart(2, '0')
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`
}

/**
 * 优先使用服务端探测到的完整剧集时长，缺失时再回退到 video 元素时长。
 * @param {number} sourceDuration
 * @param {number} videoDuration
 */
export function resolveEpisodeDuration(sourceDuration, videoDuration) {
  const src = Number(sourceDuration)
  if (Number.isFinite(src) && src > 0) return src
  const vid = Number(videoDuration)
  if (Number.isFinite(vid) && vid > 0) return vid
  return 0
}

/**
 * 把时间裁剪到合法剧集区间 `[0, totalDuration]`。
 * @param {number} value
 * @param {number} totalDuration
 */
export function clampTime(value, totalDuration) {
  const num = Number(value)
  if (!Number.isFinite(num) || num <= 0) return 0
  const dur = Number(totalDuration)
  if (Number.isFinite(dur) && dur > 0) return Math.min(num, dur)
  return num
}

/**
 * 计算目标时间在当前 HLS 会话（局部 0 起点）中的起始偏移。
 * @param {number} targetTime
 * @param {number} sessionStart
 */
export function localStartPosition(targetTime, sessionStart) {
  const target = Number(targetTime)
  const start = Number(sessionStart)
  if (!Number.isFinite(target) || !Number.isFinite(start)) return 0
  return Math.max(0, target - start)
}

/**
 * 计算当前应显示的剧集全局时间（秒）。
 * @param {{
 *   mode?: string,
 *   sessionStart?: number,
 *   videoTime?: number,
 *   totalDuration?: number,
 *   pendingSeek?: number | null,
 * }} state
 */
export function computeGlobalTime({
  mode = 'direct',
  sessionStart = 0,
  videoTime = 0,
  totalDuration = 0,
  pendingSeek = null,
} = {}) {
  const local = Number.isFinite(Number(videoTime)) && Number(videoTime) > 0 ? Number(videoTime) : 0
  if (mode !== 'transcode') return clampTime(local, totalDuration)
  if (pendingSeek !== null && pendingSeek !== undefined && Number.isFinite(Number(pendingSeek))) {
    return clampTime(Number(pendingSeek), totalDuration)
  }
  const start = Number.isFinite(Number(sessionStart)) && Number(sessionStart) > 0 ? Number(sessionStart) : 0
  return clampTime(start + local, totalDuration)
}

/**
 * 计算进度条上已加载/已转码区间 `[startRatio, endRatio]`（相对于完整剧集时长）。
 * @param {{
 *   mode?: string,
 *   sessionStart?: number,
 *   videoBufferedEnd?: number,
 *   frontier?: number,
 *   totalDuration?: number,
 * }} state
 */
export function computeLoadedRange({
  mode = 'direct',
  sessionStart = 0,
  videoBufferedEnd = 0,
  frontier = 0,
  totalDuration = 0,
} = {}) {
  const dur = Number(totalDuration)
  if (!Number.isFinite(dur) || dur <= 0) return { startRatio: 0, endRatio: 0 }
  const localBufEnd = Number.isFinite(Number(videoBufferedEnd)) && Number(videoBufferedEnd) > 0
    ? Number(videoBufferedEnd)
    : 0
  if (mode !== 'transcode') {
    return { startRatio: 0, endRatio: Math.min(1, localBufEnd / dur) }
  }
  const start = clampTime(sessionStart, dur)
  const fr = Number.isFinite(Number(frontier)) && Number(frontier) > 0 ? Number(frontier) : 0
  const end = Math.max(start, clampTime(Math.max(start + localBufEnd, fr), dur))
  return { startRatio: start / dur, endRatio: end / dur }
}

/**
 * 决策转码模式下的跳转方式：
 * - 目标落在当前会话已加载播放列表范围内 → 直接局部 seek（秒级响应，无需重启 ffmpeg）
 * - 目标早于当前会话起点或超出已加载范围 → 从目标位置重启转码会话
 *
 * @param {{
 *   targetTime: number,
 *   sessionStart?: number,
 *   frontier?: number,
 *   sessionEnded?: boolean,
 *   videoDuration?: number,
 *   totalDuration?: number,
 * }} params
 * @returns {{ action: 'local', localTime: number, globalTime: number } | { action: 'restart', startAt: number, globalTime: number }}
 */
export function planTranscodeSeek({
  targetTime,
  sessionStart = 0,
  sessionEnded = false,
  videoDuration = 0,
  totalDuration = 0,
} = {}) {
  const dur = Number(totalDuration)
  const maxTarget = Number.isFinite(dur) && dur > 0 ? Math.max(0, dur - 0.5) : Infinity
  const raw = Number.isFinite(Number(targetTime)) ? Number(targetTime) : 0
  const globalTime = Math.min(Math.max(0, raw), maxTarget)

  const start = Number.isFinite(Number(sessionStart)) && Number(sessionStart) > 0 ? Number(sessionStart) : 0
  const localDur = Number.isFinite(Number(videoDuration)) && Number(videoDuration) > 0 ? Number(videoDuration) : 0

  if (localDur > 0 && globalTime >= start) {
    if (sessionEnded && globalTime <= start + localDur + 1.5) {
      const localTime = Math.min(Math.max(0, globalTime - start), Math.max(0, localDur - 0.25))
      return { action: 'local', localTime, globalTime }
    }
    if (!sessionEnded && globalTime <= start + localDur - 1) {
      return { action: 'local', localTime: Math.max(0, globalTime - start), globalTime }
    }
  }

  return {
    action: 'restart',
    startAt: Math.floor(globalTime),
    globalTime,
  }
}
