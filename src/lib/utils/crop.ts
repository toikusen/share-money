/** Square cut out of a photo: its centre as a fraction of the photo, and how far zoomed in (1 = as much as fits). */
export type CropView = { x: number; y: number; zoom: number }

export const MAX_ZOOM = 4
export const INITIAL_CROP: CropView = { x: 0.5, y: 0.5, zoom: 1 }

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max)

/** Side of the square in photo pixels. */
const cropSize = (width: number, height: number, zoom: number) => Math.min(width, height) / zoom

/** Moves by a fraction of the square and/or zooms, never past the photo's edges. */
export function moveCrop(width: number, height: number, view: CropView, by: { dx?: number; dy?: number; zoom?: number }): CropView {
  const zoom = clamp(by.zoom ?? view.zoom, 1, MAX_ZOOM)
  const size = cropSize(width, height, zoom)
  const halfX = size / width / 2
  const halfY = size / height / 2
  return {
    zoom,
    x: clamp(view.x + (by.dx ?? 0) * size / width, halfX, 1 - halfX),
    y: clamp(view.y + (by.dy ?? 0) * size / height, halfY, 1 - halfY),
  }
}

/** The square in photo pixels, for drawImage. */
export function cropRect(width: number, height: number, view: CropView) {
  const size = cropSize(width, height, view.zoom)
  return { left: view.x * width - size / 2, top: view.y * height - size / 2, size }
}
