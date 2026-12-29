const { describe, test, expect } = require('@jest/globals')
const { createDrawDetector } = require('./boiler-draw')

const MIN = 60 * 1000

const create = () => {
  const detector = createDrawDetector({
    sensors: ['top', 'bottom'],
    startK: 3,
    startWindowMs: 10 * MIN,
    fallK: 0.3,
    endMs: 3 * MIN,
    maxGapMs: 10 * MIN
  })
  return {
    // Both readings at a minute; returns the flag after them
    at: (minute, top, bottom) => {
      detector.seen('bottom', bottom, minute * MIN)
      detector.seen('top', top, minute * MIN)
      return detector.isRunning()
    },
    detector
  }
}

describe('boiler draw detector (#2109)', () => {
  test('a fall of 3 K within 10 minutes starts it, less does not', () => {
    const d = create()
    expect(d.at(0, 55, 47.6)).toBe(false)
    expect(d.at(1, 55, 44.7)).toBe(false)
    expect(d.at(2, 55, 44.6)).toBe(true)
  })

  test('a slow fall is no draw', () => {
    const d = create()
    for (let m = 0; m <= 120; m++) expect(d.at(m, 55, 50 - m * 0.2)).toBe(false)
  })

  test('ends 3 minutes after the last fall', () => {
    const d = create()
    d.at(0, 55, 50)
    expect(d.at(1, 55, 46)).toBe(true)
    expect(d.at(2, 55, 45)).toBe(true)
    expect(d.at(3, 55, 45)).toBe(true)
    expect(d.at(4, 55, 45.1)).toBe(true) // noise
    expect(d.at(4.9, 55, 45)).toBe(true)
    expect(d.at(5, 55, 45)).toBe(false)
  })

  test('goes on while only the top still falls', () => {
    const d = create()
    d.at(0, 55, 20)
    d.at(1, 55, 14)
    for (let m = 2; m <= 12; m++) expect(d.at(m, 55 - m, 14)).toBe(true)
    expect(d.at(14, 43, 14)).toBe(true)
    expect(d.at(15, 43, 14)).toBe(false)
  })

  test('a fall of the top alone starts it', () => {
    const d = create()
    d.at(0, 50, 14)
    expect(d.at(2, 47, 14)).toBe(true)
  })

  test('the fall of a draw that ended does not start a new one, a new fall does', () => {
    const d = create()
    d.at(0, 55, 50)
    expect(d.at(1, 55, 40)).toBe(true)
    for (let m = 4; m <= 12; m++) expect(d.at(m, 55, 40)).toBe(false)
    expect(d.at(13, 55, 37.1)).toBe(false)
    expect(d.at(14, 55, 37)).toBe(true)
  })

  test('a silence of the reader shorter than the gap does not end it', () => {
    const d = create()
    d.at(0, 55, 50)
    d.at(1, 55, 40)
    expect(d.at(6, 55, 35)).toBe(true)
  })

  test('one silent sensor does not end it', () => {
    const d = create()
    d.at(0, 55, 50)
    d.at(1, 55, 40)
    d.detector.seen('bottom', 40, 5 * MIN)
    expect(d.detector.isRunning()).toBe(true)
    d.detector.seen('top', 55, 5 * MIN)
    expect(d.detector.isRunning()).toBe(false)
  })

  test('a long gap ends it, and the fall over the gap starts nothing', () => {
    const d = create()
    d.at(0, 55, 50)
    d.at(1, 55, 40)
    expect(d.at(12, 45, 20)).toBe(false)
    expect(d.at(13, 45, 20)).toBe(false)
  })

  test('a clock set back ends it, and draws are seen again after it', () => {
    const d = create()
    d.at(100, 55, 50)
    expect(d.at(101, 55, 40)).toBe(true)
    expect(d.at(41, 55, 40)).toBe(false)
    expect(d.at(42, 55, 36)).toBe(true)
  })

  test('a reading that comes late does not end a draw', () => {
    const d = create()
    d.at(0, 55, 50)
    expect(d.at(2, 55, 40)).toBe(true)
    d.detector.seen('top', 55, 0.75 * MIN, 2 * MIN) // 75 s late
    expect(d.detector.isRunning()).toBe(true)
    expect(d.at(3, 55, 35)).toBe(true)
  })

  test('goes on while a reading falls slowly, and ends 3 minutes after the last step', () => {
    const d = create()
    d.at(0, 55, 50)
    expect(d.at(1, 55, 45)).toBe(true)
    for (let i = 1; i <= 10; i++) {
      expect(d.at(1 + i * 65 / 60, 55, (450 - i) / 10)).toBe(true)
    }
    const last = 1 + 650 / 60
    expect(d.at(last + 2.9, 55, 44)).toBe(true)
    expect(d.at(last + 3.01, 55, 44)).toBe(false)
  })

  test('noise around the lowest reading does not keep it going', () => {
    const d = create()
    d.at(0, 55, 50)
    d.at(1, 55, 45)
    d.at(2, 55, 45.1)
    d.at(3, 55, 45)
    d.at(3.5, 55, 45.1)
    expect(d.at(4, 55, 45)).toBe(false)
  })

  test('a reading a little older than the last one is ignored', () => {
    const d = create()
    d.at(5, 55, 50)
    expect(d.at(4.5, 55, 40)).toBe(false)
    expect(d.at(6, 55, 50)).toBe(false)
  })
})
