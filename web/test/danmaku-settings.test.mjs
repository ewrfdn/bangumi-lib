import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DANMAKU_DEFAULTS,
  DANMAKU_SETTINGS_KEY,
  formatDanmakuFontScale,
  formatDanmakuOpacity,
  formatDanmakuSpeed,
  isDefaultDanmakuSettings,
  loadDanmakuSettings,
  normalizeDanmakuSettings,
  saveDanmakuSettings,
} from '../src/danmakuSettings.js'
import { createDanmakuOverlay } from '../src/danmakuOverlay.js'

test('normalizeDanmakuSettings clamps bounds, aligns steps, and recovers from invalid inputs', () => {
  assert.deepEqual(normalizeDanmakuSettings(null), { ...DANMAKU_DEFAULTS })
  assert.deepEqual(normalizeDanmakuSettings({ opacity: 'bad', fontScale: NaN, speed: undefined }), { ...DANMAKU_DEFAULTS })
  assert.deepEqual(normalizeDanmakuSettings({ opacity: 0.01, fontScale: 9, speed: 0.1 }), {
    opacity: 0.1,
    fontScale: 1.6,
    speed: 0.5,
  })
  assert.deepEqual(normalizeDanmakuSettings({ opacity: 0.73, fontScale: 1.24, speed: 1.46 }), {
    opacity: 0.75,
    fontScale: 1.2,
    speed: 1.5,
  })
  assert.equal(isDefaultDanmakuSettings(DANMAKU_DEFAULTS), true)
  assert.equal(isDefaultDanmakuSettings({ opacity: 0.7, fontScale: 1, speed: 1 }), false)
  assert.equal(formatDanmakuOpacity(0.65), '65%')
  assert.equal(formatDanmakuFontScale(1.3), '130%')
  assert.equal(formatDanmakuSpeed(1.5), '1.5x')
})

test('loadDanmakuSettings and saveDanmakuSettings persist cleanly and survive storage errors', () => {
  const data = new Map()
  const storage = {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, value),
  }
  assert.deepEqual(loadDanmakuSettings(storage), { ...DANMAKU_DEFAULTS })
  const saved = saveDanmakuSettings({ opacity: 0.6, fontScale: 1.3, speed: 1.4 }, storage)
  assert.deepEqual(saved, { opacity: 0.6, fontScale: 1.3, speed: 1.4 })
  assert.deepEqual(loadDanmakuSettings(storage), { opacity: 0.6, fontScale: 1.3, speed: 1.4 })

  data.set(DANMAKU_SETTINGS_KEY, '{corrupt')
  assert.deepEqual(loadDanmakuSettings(storage), { ...DANMAKU_DEFAULTS })

  const broken = {
    getItem() { throw new Error('blocked') },
    setItem() { throw new Error('quota') },
  }
  assert.deepEqual(loadDanmakuSettings(broken), { ...DANMAKU_DEFAULTS })
  assert.deepEqual(saveDanmakuSettings({ opacity: 0.5, fontScale: 0.8, speed: 0.7 }, broken), {
    opacity: 0.5, fontScale: 0.8, speed: 0.7,
  })
})

test('createDanmakuOverlay applies opacity, fontScale, and scroll speed live (including while paused)', (t) => {
  const draws = []
  const fakeContext = {
    font: '',
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineJoin: '',
    textBaseline: '',
    globalAlpha: 1,
    setTransform() {},
    clearRect() {},
    measureText(text) {
      const sizeMatch = /(\d+)px/.exec(this.font)
      const px = sizeMatch ? Number(sizeMatch[1]) : 25
      return { width: text.length * px * 0.6 }
    },
    strokeText() {},
    fillText(text, x, y) {
      draws.push({ text, x, y, font: this.font, alpha: this.globalAlpha, lineWidth: this.lineWidth })
    },
  }
  const fakeCanvas = {
    style: { cssText: '' },
    width: 0,
    height: 0,
    setAttribute() {},
    getContext: () => fakeContext,
    remove() {},
  }
  const layer = {
    clientWidth: 920,
    clientHeight: 540,
    appendChild() {},
  }
  const listeners = new Map()
  const video = {
    currentTime: 10,
    paused: true,
    ended: false,
    seeking: false,
    readyState: 4,
    addEventListener(name, fn) { listeners.set(name, fn) },
    removeEventListener(name) { listeners.delete(name) },
  }

  let resizeCallback = null
  const origDocument = globalThis.document
  const origWindow = globalThis.window
  const origResizeObserver = globalThis.ResizeObserver
  const origRaf = globalThis.requestAnimationFrame
  const origCancelRaf = globalThis.cancelAnimationFrame
  globalThis.document = { createElement: () => fakeCanvas }
  globalThis.window = { devicePixelRatio: 1 }
  globalThis.ResizeObserver = class {
    constructor(cb) { resizeCallback = cb }
    observe() {}
    disconnect() {}
  }
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}
  t.after(() => {
    globalThis.document = origDocument
    globalThis.window = origWindow
    globalThis.ResizeObserver = origResizeObserver
    globalThis.requestAnimationFrame = origRaf
    globalThis.cancelAnimationFrame = origCancelRaf
  })

  const overlay = createDanmakuOverlay(layer, video, { opacity: 0.7, fontScale: 1, speed: 1 })
  resizeCallback()
  const cues = [
    { time: 8, mode: 1, size: 25, color: 0xffffff, text: 'hello' },
    { time: 8, mode: 1, size: 25, color: 0xffffff, text: 'world' },
    { time: 8, mode: 1, size: 25, color: 0xffffff, text: 'L'.repeat(40) },
    { time: 9, mode: 5, size: 25, color: 0xffffff, text: 'top-cue' },
  ]
  overlay.update(cues, true, 0)

  const initialRoll = draws.findLast((d) => d.text === 'hello')
  const initialSecond = draws.findLast((d) => d.text === 'world')
  const initialTop = draws.findLast((d) => d.text === 'top-cue')
  assert.ok(initialRoll && initialSecond && initialTop)
  assert.equal(initialRoll.alpha, 0.7)
  assert.equal(initialRoll.font, '600 25px system-ui, sans-serif')
  const initialLaneGap = initialSecond.y - initialRoll.y
  assert.equal(initialLaneGap, 36)
  // 2s elapsed at 1x speed (920/6 px/s) -> x = 920 - 2 * 920/6
  assert.ok(Math.abs(initialRoll.x - (920 - (2 * 920) / 6)) < 0.01)

  // Live opacity update while paused: repaints immediately with new globalAlpha, same x/y.
  draws.length = 0
  overlay.setSettings({ opacity: 0.35, fontScale: 1, speed: 1 })
  const fadedRoll = draws.findLast((d) => d.text === 'hello')
  assert.equal(fadedRoll.alpha, 0.35)
  assert.ok(Math.abs(fadedRoll.x - initialRoll.x) < 0.01)

  // Live fontScale update: scales font size, stroke width, and lane spacing so larger text never overlaps.
  draws.length = 0
  overlay.setSettings({ opacity: 0.35, fontScale: 1.4, speed: 1 })
  const biggerRoll = draws.findLast((d) => d.text === 'hello')
  const biggerSecond = draws.findLast((d) => d.text === 'world')
  assert.equal(biggerRoll.font, '600 35px system-ui, sans-serif')
  assert.ok(biggerRoll.lineWidth > initialRoll.lineWidth)
  assert.ok(biggerSecond.y - biggerRoll.y > initialLaneGap)

  // Live speed update (2x faster): rolling cue travels twice as far in 2s; top cue stays centered.
  draws.length = 0
  overlay.setSettings({ opacity: 0.35, fontScale: 1, speed: 2 })
  const fastRoll = draws.findLast((d) => d.text === 'hello')
  const fastTop = draws.findLast((d) => d.text === 'top-cue')
  assert.ok(Math.abs(fastRoll.x - (920 - (2 * 920 * 2) / 6)) < 0.01)
  assert.ok(Math.abs(fastTop.x - initialTop.x) < 0.01)

  // Slow speed (0.5x): a long cue from 14s ago (> legacy 12s replay window) is still inside the dynamic replay window.
  video.currentTime = 22
  draws.length = 0
  overlay.setSettings({ opacity: 1, fontScale: 1, speed: 0.5 })
  const slowLong = draws.findLast((d) => d.text === 'L'.repeat(40))
  assert.ok(slowLong, '0.5x 慢速下 14 秒前发出的长滚动弹幕仍应可见')

  overlay.destroy()
})
