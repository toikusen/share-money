'use client'

import { useEffect, useRef, useState, useTransition } from 'react'
import { createPortal } from 'react-dom'
import { uploadAvatarAction } from '@/lib/actions/avatars'
import { AVATAR_SIZE } from '@/lib/utils/avatar'
import { cropRect, INITIAL_CROP, MAX_ZOOM, moveCrop } from '@/lib/utils/crop'

const ARROWS: Record<string, { dx?: number; dy?: number }> = {
  ArrowLeft: { dx: -0.05 }, ArrowRight: { dx: 0.05 }, ArrowUp: { dy: -0.05 }, ArrowDown: { dy: 0.05 },
}

type Props = {
  image: HTMLImageElement
  /** 臨時成員 whose photo this is; null = my own */
  memberId: string | null
  onClose: () => void
}

/**
 * Pick the square to keep, then save. The canvas on screen is the picture that
 * gets uploaded, so what you see is what is saved. Drawing it anew also drops
 * whatever the file carried along (place, camera, time).
 */
export function AvatarCropper({ image, memberId, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const drag = useRef<{ x: number; y: number } | null>(null)
  const [view, setView] = useState(INITIAL_CROP)
  const [error, setError] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()
  const { naturalWidth: width, naturalHeight: height } = image

  const move = (by: Parameters<typeof moveCrop>[3]) => setView(current => moveCrop(width, height, current, by))

  useEffect(() => { if (!dialog.current?.open) dialog.current?.showModal() }, [])

  useEffect(() => {
    const context = canvas.current?.getContext('2d')
    if (!context) return
    const { left, top, size } = cropRect(width, height, view)
    context.fillStyle = '#fff' // JPEG has no transparency
    context.fillRect(0, 0, AVATAR_SIZE, AVATAR_SIZE)
    context.imageSmoothingQuality = 'high'
    context.drawImage(image, left, top, size, size, 0, 0, AVATAR_SIZE, AVATAR_SIZE)
  }, [image, width, height, view])

  function save() {
    setError(null)
    startTransition(async () => {
      try {
        const blob = await new Promise<Blob | null>(resolve => canvas.current!.toBlob(resolve, 'image/jpeg', 0.85))
        if (!blob) { setError('照片處理失敗，請換一張試試'); return }
        const data = new FormData()
        data.set('image', blob, 'avatar.jpg')
        const result = await uploadAvatarAction(memberId, data)
        if ('error' in result) { setError(result.error); return }
        onClose()
      } catch {
        setError('儲存失敗，請檢查網路後再試')
      }
    })
  }

  // Portal: this opens from inside another dialog's form, which it must not submit.
  return createPortal(
    <dialog
      ref={dialog}
      aria-labelledby="crop-title"
      onClose={onClose}
      onCancel={e => { if (isPending) e.preventDefault() }}
      className="m-auto max-h-[96dvh] w-[min(24rem,calc(100vw-1.5rem))] overflow-y-auto rounded-2xl bg-white p-5 text-ink backdrop:bg-ink/40"
    >
      <div className="flex flex-col gap-4">
        <h2 id="crop-title" className="text-[17px] font-bold">調整照片</h2>
        <canvas
          ref={canvas}
          width={AVATAR_SIZE}
          height={AVATAR_SIZE}
          role="img"
          tabIndex={0}
          aria-label="照片預覽，拖曳或按方向鍵調整位置"
          className="mx-auto aspect-square w-full max-w-64 cursor-move touch-none rounded-full bg-fill ring-1 ring-edge focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-accent"
          onPointerDown={e => { e.currentTarget.setPointerCapture(e.pointerId); drag.current = { x: e.clientX, y: e.clientY } }}
          onPointerMove={e => {
            if (!drag.current) return
            const side = e.currentTarget.clientWidth
            move({ dx: (drag.current.x - e.clientX) / side, dy: (drag.current.y - e.clientY) / side })
            drag.current = { x: e.clientX, y: e.clientY }
          }}
          onPointerUp={() => { drag.current = null }}
          onPointerCancel={() => { drag.current = null }}
          onKeyDown={e => {
            if (!ARROWS[e.key]) return
            e.preventDefault()
            move(ARROWS[e.key])
          }}
        />
        <p className="text-center text-xs text-ink-3">拖曳照片可以調整位置</p>
        <label className="flex items-center gap-3 text-sm text-ink-2">
          <span className="shrink-0">放大</span>
          <input
            type="range"
            min={1}
            max={MAX_ZOOM}
            step={0.05}
            value={view.zoom}
            onChange={e => move({ zoom: Number(e.target.value) })}
            className="h-11 min-w-0 flex-1 accent-accent"
          />
        </label>
        {error && <p role="alert" className="rounded-lg bg-owe/5 px-3 py-2 text-sm text-owe">{error}</p>}
        <div className="flex gap-2">
          <button
            type="button"
            disabled={isPending}
            onClick={onClose}
            className="min-h-11 flex-1 rounded-xl bg-fill text-sm font-medium text-ink-2 transition-colors hover:bg-line disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="button"
            disabled={isPending}
            onClick={save}
            className="min-h-11 flex-1 rounded-xl bg-accent text-sm font-semibold text-white transition-colors hover:bg-accent-deep disabled:opacity-50"
          >
            {isPending ? '儲存中…' : '儲存'}
          </button>
        </div>
      </div>
    </dialog>,
    document.body,
  )
}
