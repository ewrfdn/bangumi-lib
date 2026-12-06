const SCROLL_SECONDS = 6
const FIXED_SECONDS = 4
const REPLAY_WINDOW = SCROLL_SECONDS * 2

function firstCueAtOrAfter(cues, time) {
  let start = 0
  let end = cues.length
  while (start < end) {
    const middle = Math.floor((start + end) / 2)
    if (cues[middle].time < time) start = middle + 1
    else end = middle
  }
  return start
}

// Use the media clock for both cue timing and the rolling position. Pausing,
// buffering and changing speed then require no independent animation clock.
export function createDanmakuOverlay(layer, video) {
  const canvas = document.createElement('canvas')
  canvas.style.cssText = 'display:block;width:100%;height:100%;pointer-events:none'
  canvas.setAttribute('aria-hidden', 'true')
  const context = canvas.getContext('2d')
  if (!context) return null
  layer.appendChild(canvas)

  let cues = []
  let sourceItems = null
  let enabled = false
  let offset = 0
  let frame = 0
  let width = 0
  let height = 0
  let scale = 1
  let regions = {}
  let lastTime = NaN
  let nextCue = 0
  let active = []

  function reset(time) {
    active = []
    nextCue = firstCueAtOrAfter(cues, time - REPLAY_WINDOW)
    for (const region of Object.values(regions)) region.availableAt.fill(-Infinity)
  }

  function addCue(cue) {
    const region = regions[cue.mode]
    if (!region) return
    const lane = region.availableAt.findIndex(availableAt => availableAt <= cue.time)
    if (lane === -1) return

    const size = Math.round(Math.min(32, Math.max(14, cue.size || 25)) * scale)
    const font = `600 ${size}px system-ui, sans-serif`
    context.font = font
    const textWidth = Math.min(context.measureText(cue.text).width, width * 0.9)
    const rolling = cue.mode === 1
    const speed = width / SCROLL_SECONDS
    const duration = rolling ? (width + textWidth) / speed : FIXED_SECONDS
    region.availableAt[lane] = cue.time + (rolling ? (textWidth + 20 * scale) / speed : duration)
    active.push({ cue, textWidth, font, rolling, speed, end: cue.time + duration, y: region.start + lane * region.step })
  }

  function paint() {
    if (!enabled) return
    const time = video.currentTime + offset
    if (video.seeking || video.readyState < 2 || !width || !height) {
      context.clearRect(0, 0, width, height)
      lastTime = NaN
      return
    }
    if (time === lastTime) return
    if (!Number.isFinite(lastTime) || time < lastTime || time - lastTime > 0.75) reset(time)
    lastTime = time
    while (nextCue < cues.length && cues[nextCue].time <= time) addCue(cues[nextCue++])
    active = active.filter(item => item.end > time)

    context.clearRect(0, 0, width, height)
    for (const item of active) {
      const { cue, textWidth, rolling, font, y, speed } = item
      const x = rolling ? width - (time - cue.time) * speed : (width - textWidth) / 2
      context.font = font
      context.fillStyle = `#${(cue.color ?? 0xffffff).toString(16).padStart(6, '0')}`
      context.strokeText(cue.text, x, y, textWidth)
      context.fillText(cue.text, x, y, textWidth)
    }
  }

  function stop() {
    cancelAnimationFrame(frame)
    frame = 0
  }

  function drawFrame() {
    frame = 0
    refresh()
  }

  function refresh() {
    paint()
    if (enabled && !frame && !video.paused && !video.ended && !video.seeking && video.readyState >= 3) {
      frame = requestAnimationFrame(drawFrame)
    }
  }

  function resize() {
    width = layer.clientWidth
    height = layer.clientHeight
    scale = Math.min(1.4, Math.max(0.6, width / 920))
    const pixelRatio = Math.min(window.devicePixelRatio || 1, 2)
    canvas.width = Math.round(width * pixelRatio)
    canvas.height = Math.round(height * pixelRatio)
    context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0)
    context.textBaseline = 'middle'
    context.strokeStyle = '#000e'
    context.lineWidth = 2.5 * scale
    context.lineJoin = 'round'

    const laneHeight = Math.ceil(36 * scale)
    const margin = Math.round(10 * scale)
    const bottomInset = Math.min(96, Math.max(32, height * 0.16))
    const fixedLanes = Math.min(3, Math.max(1, Math.floor(height * 0.16 / laneHeight)))
    const rollingTop = margin + fixedLanes * laneHeight
    const rollingBottom = height - bottomInset - fixedLanes * laneHeight
    const rollingLanes = Math.max(0, Math.floor((rollingBottom - rollingTop) / laneHeight))
    regions = {
      1: { start: rollingTop + laneHeight / 2, step: laneHeight, availableAt: Array(rollingLanes) },
      4: { start: height - bottomInset - laneHeight / 2, step: -laneHeight, availableAt: Array(fixedLanes) },
      5: { start: margin + laneHeight / 2, step: laneHeight, availableAt: Array(fixedLanes) },
    }
    lastTime = NaN
    refresh()
  }

  function settle() {
    stop()
    paint()
  }

  const refreshEvents = ['loadeddata', 'playing', 'seeked', 'timeupdate']
  const settleEvents = ['pause', 'waiting', 'seeking', 'emptied', 'ended']
  for (const event of refreshEvents) video.addEventListener(event, refresh)
  for (const event of settleEvents) video.addEventListener(event, settle)
  const resizeObserver = new ResizeObserver(resize)
  resizeObserver.observe(layer)

  return {
    update(items, visible, timeOffset) {
      if (items !== sourceItems) {
        sourceItems = items
        cues = items
          .filter(cue => Number.isFinite(cue.time) && cue.time >= 0 && typeof cue.text === 'string' && cue.text.trim() && [1, 4, 5].includes(cue.mode))
          .sort((a, b) => a.time - b.time)
      }
      enabled = visible && cues.length > 0
      offset = timeOffset
      lastTime = NaN
      if (!enabled) {
        stop()
        context.clearRect(0, 0, width, height)
      }
      refresh()
    },
    destroy() {
      stop()
      resizeObserver.disconnect()
      for (const event of refreshEvents) video.removeEventListener(event, refresh)
      for (const event of settleEvents) video.removeEventListener(event, settle)
      canvas.remove()
    },
  }
}
