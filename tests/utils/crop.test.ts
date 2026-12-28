import { describe, expect, it } from 'vitest'
import { cropRect, INITIAL_CROP, MAX_ZOOM, moveCrop } from '@/lib/utils/crop'

describe('crop', () => {
  it('starts with the largest centred square', () => {
    expect(cropRect(900, 600, INITIAL_CROP)).toEqual({ left: 150, top: 0, size: 600 })
    expect(cropRect(600, 900, INITIAL_CROP)).toEqual({ left: 0, top: 150, size: 600 })
  })
  it('moves by a share of the square', () => {
    expect(cropRect(900, 600, moveCrop(900, 600, INITIAL_CROP, { dx: 0.1 })).left).toBeCloseTo(210)
  })
  it('stops at every edge, also when zooming back out in a corner', () => {
    const corner = moveCrop(900, 600, moveCrop(900, 600, INITIAL_CROP, { zoom: 3 }), { dx: 99, dy: 99 })
    expect(cropRect(900, 600, corner)).toEqual({ left: 700, top: 400, size: 200 })
    expect(cropRect(900, 600, moveCrop(900, 600, corner, { zoom: 1 })).left).toBeCloseTo(300)
    expect(cropRect(900, 600, moveCrop(900, 600, INITIAL_CROP, { dx: -99, dy: -99 }))).toEqual({ left: 0, top: 0, size: 600 })
  })
  it('keeps the zoom in range', () => {
    expect(moveCrop(900, 600, INITIAL_CROP, { zoom: 0 }).zoom).toBe(1)
    expect(moveCrop(900, 600, INITIAL_CROP, { zoom: 99 }).zoom).toBe(MAX_ZOOM)
  })
})
