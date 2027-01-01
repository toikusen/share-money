'use client'

import { useRef, useState } from 'react'
import { MemberAvatar } from '@/components/MemberAvatar'
import { AvatarCropper } from '@/components/avatar/AvatarCropper'
import { TroubleNote } from '@/components/TroubleNote'
import { useWrite } from '@/lib/use-write'
import { inWords } from '@/lib/words'
import { write } from '@/lib/write'

type Props = {
  id: string
  name: string
  photo: string | null
  /** 臨時成員 (only the trip creator gets to see this); otherwise it is my own */
  guest?: boolean
  /** I have a Google photo and am not using it */
  offerGoogle?: boolean
}

const buttonClass =
  'min-h-11 rounded-[10px] bg-fill px-3.5 py-2 text-sm font-medium text-ink transition-colors hover:bg-line disabled:opacity-50'

/** Rejects when the browser can't show the file. */
function readImage(file: File): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(file)
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image()
    image.onload = () => (image.naturalWidth > 0 && image.naturalHeight > 0 ? resolve(image) : reject(new Error('no size')))
    image.onerror = reject
    image.src = url
  }).finally(() => URL.revokeObjectURL(url))
}

/** The current face and the ways to change it: upload, Google photo, letters. */
export function AvatarEditor({ id, name, photo, guest = false, offerGoogle = false }: Props) {
  const input = useRef<HTMLInputElement>(null)
  const [image, setImage] = useState<HTMLImageElement | null>(null)
  const [error, setError] = useState<string | null>(null)
  const { run, busy: isPending, trouble, setTrouble } = useWrite()
  const memberId = guest ? id : null

  async function pick(file: File | undefined) {
    if (!file) return
    setError(null)
    try {
      setImage(await readImage(file))
    } catch {
      setError('這個瀏覽器打不開這張照片（例如 iPhone 的 HEIC 格式）。請改選 JPG 或 PNG，或先把照片截圖再選截圖。')
    }
  }

  function switchTo(mode: 'google' | 'text') {
    setError(null)
    void run(() => write('switchAvatar', memberId, mode))
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        <MemberAvatar id={id} name={name} photo={photo} guest={guest} className="text-[2rem]" />
        <div className="flex min-w-0 flex-1 basis-40 flex-wrap gap-2">
          <button type="button" disabled={isPending} onClick={() => input.current?.click()} className={buttonClass}>
            {photo ? '換照片' : guest ? '放照片' : '上傳照片'}
          </button>
          {offerGoogle && (
            <button type="button" disabled={isPending} onClick={() => switchTo('google')} className={buttonClass}>用 Google 照片</button>
          )}
          {photo && (
            <button type="button" disabled={isPending} onClick={() => switchTo('text')} className={buttonClass}>改用文字</button>
          )}
        </div>
      </div>
      <input
        ref={input}
        type="file"
        accept="image/*"
        hidden
        aria-label="選擇照片"
        onChange={e => {
          void pick(e.target.files?.[0])
          e.target.value = '' // so the same file can be picked again
        }}
      />
      {error && <p role="alert" className="rounded-lg bg-owe/5 px-3 py-2 text-sm text-owe">{inWords(error)}</p>}
      <TroubleNote trouble={trouble} onChange={setTrouble} />
      <p className="text-xs text-ink-4">只有同一本帳的成員看得到。改用別的之後，原本上傳的照片會刪除。</p>
      {image && <AvatarCropper image={image} memberId={memberId} onClose={() => setImage(null)} />}
    </div>
  )
}
