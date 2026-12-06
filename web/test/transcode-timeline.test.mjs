import assert from 'node:assert/strict'
import test from 'node:test'
import {
  clampTime,
  computeGlobalTime,
  computeLoadedRange,
  formatClock,
  localStartPosition,
  planTranscodeSeek,
  resolveEpisodeDuration,
} from '../src/transcodeTimeline.js'

test('formatClock formats mm:ss and h:mm:ss and handles invalid inputs', () => {
  assert.equal(formatClock(0), '00:00')
  assert.equal(formatClock(5.9), '00:05')
  assert.equal(formatClock(65), '01:05')
  assert.equal(formatClock(1440), '24:00')
  assert.equal(formatClock(3661), '1:01:01')
  assert.equal(formatClock(-10), '00:00')
  assert.equal(formatClock(Number.NaN), '00:00')
  assert.equal(formatClock(Number.POSITIVE_INFINITY), '00:00')
})

test('resolveEpisodeDuration prefers probed episode duration over growing HLS video duration', () => {
  assert.equal(resolveEpisodeDuration(1440, 15), 1440)
  assert.equal(resolveEpisodeDuration(1440, 0), 1440)
  assert.equal(resolveEpisodeDuration(0, 32.5), 32.5)
  assert.equal(resolveEpisodeDuration(null, Number.POSITIVE_INFINITY), 0)
  assert.equal(resolveEpisodeDuration(undefined, undefined), 0)
})

test('clampTime and localStartPosition normalize edge values', () => {
  assert.equal(clampTime(-5, 1440), 0)
  assert.equal(clampTime(500, 1440), 500)
  assert.equal(clampTime(2000, 1440), 1440)
  assert.equal(clampTime(2000, 0), 2000)

  assert.equal(localStartPosition(600, 600), 0)
  assert.equal(localStartPosition(602.5, 600), 2.5)
  assert.equal(localStartPosition(500, 600), 0)
  assert.equal(localStartPosition(Number.NaN, 600), 0)
})

test('computeGlobalTime maps transcode local time and pending seek onto full episode timeline', () => {
  assert.equal(
    computeGlobalTime({ mode: 'direct', sessionStart: 600, videoTime: 42, totalDuration: 1440 }),
    42,
  )
  assert.equal(
    computeGlobalTime({ mode: 'transcode', sessionStart: 0, videoTime: 18.5, totalDuration: 1440 }),
    18.5,
  )
  assert.equal(
    computeGlobalTime({ mode: 'transcode', sessionStart: 600, videoTime: 25, totalDuration: 1440 }),
    625,
  )
  assert.equal(
    computeGlobalTime({ mode: 'transcode', sessionStart: 600, videoTime: 25, totalDuration: 1440, pendingSeek: 900 }),
    900,
  )
  assert.equal(
    computeGlobalTime({ mode: 'transcode', sessionStart: 1400, videoTime: 80, totalDuration: 1440 }),
    1440,
  )
})

test('computeLoadedRange renders transcoded frontier within fixed episode duration', () => {
  const early = computeLoadedRange({
    mode: 'transcode',
    sessionStart: 0,
    videoBufferedEnd: 10,
    frontier: 15,
    totalDuration: 1500,
  })
  assert.equal(early.startRatio, 0)
  assert.equal(early.endRatio, 15 / 1500)

  const resumed = computeLoadedRange({
    mode: 'transcode',
    sessionStart: 600,
    videoBufferedEnd: 40,
    frontier: 660,
    totalDuration: 1200,
  })
  assert.equal(resumed.startRatio, 0.5)
  assert.equal(resumed.endRatio, 0.55)

  const bufferAhead = computeLoadedRange({
    mode: 'transcode',
    sessionStart: 600,
    videoBufferedEnd: 90,
    frontier: 640,
    totalDuration: 1200,
  })
  assert.equal(bufferAhead.startRatio, 0.5)
  assert.equal(bufferAhead.endRatio, 690 / 1200)

  const direct = computeLoadedRange({
    mode: 'direct',
    sessionStart: 600,
    videoBufferedEnd: 300,
    frontier: 0,
    totalDuration: 1200,
  })
  assert.equal(direct.startRatio, 0)
  assert.equal(direct.endRatio, 0.25)

  assert.deepEqual(
    computeLoadedRange({ mode: 'transcode', sessionStart: 0, videoBufferedEnd: 10, frontier: 20, totalDuration: 0 }),
    { startRatio: 0, endRatio: 0 },
  )
})

test('planTranscodeSeek chooses local seek inside loaded playlist and session restart outside it', () => {
  // Inside [sessionStart, sessionStart + videoDuration - 1]
  assert.deepEqual(
    planTranscodeSeek({
      targetTime: 645,
      sessionStart: 600,
      sessionEnded: false,
      videoDuration: 80,
      totalDuration: 1440,
    }),
    { action: 'local', localTime: 45, globalTime: 645 },
  )

  // Past loaded transcoded window → restart at target
  assert.deepEqual(
    planTranscodeSeek({
      targetTime: 900.7,
      sessionStart: 600,
      sessionEnded: false,
      videoDuration: 80,
      totalDuration: 1440,
    }),
    { action: 'restart', startAt: 900, globalTime: 900.7 },
  )

  // Before current session start → restart at target
  assert.deepEqual(
    planTranscodeSeek({
      targetTime: 300,
      sessionStart: 600,
      sessionEnded: false,
      videoDuration: 80,
      totalDuration: 1440,
    }),
    { action: 'restart', startAt: 300, globalTime: 300 },
  )

  // Near episode end once transcoding finished → local seek without restarting ffmpeg
  assert.deepEqual(
    planTranscodeSeek({
      targetTime: 1439.8,
      sessionStart: 0,
      sessionEnded: true,
      videoDuration: 1439.2,
      totalDuration: 1440,
    }),
    { action: 'local', localTime: 1438.95, globalTime: 1439.5 },
  )

  // Playlist not yet loaded (videoDuration = 0) → restart at target
  assert.deepEqual(
    planTranscodeSeek({
      targetTime: 120,
      sessionStart: 0,
      sessionEnded: false,
      videoDuration: 0,
      totalDuration: 1440,
    }),
    { action: 'restart', startAt: 120, globalTime: 120 },
  )
})
