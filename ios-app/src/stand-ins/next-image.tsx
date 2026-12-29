import { useEffect, useState } from 'react'
import { siteFetch } from './site-fetch'

type Props = { src: string; alt: string; className?: string; fill?: boolean; unoptimized?: boolean; draggable?: boolean; referrerPolicy?: React.HTMLAttributeReferrerPolicy; onError?: () => void }

/** An address never changes its picture (lib/avatars.ts). Kept until the app is closed or somebody signs out. */
const pictures = new Map<string, Promise<string>>()
export function forgetPictures() {
  pictures.forEach(picture => void picture.then(URL.revokeObjectURL, () => {}))
  pictures.clear()
}

async function load(src: string): Promise<string> {
  const response = await siteFetch(src, { signal: AbortSignal.timeout(15_000) })
  if (!response.ok) throw new Error(`No picture: ${response.status}`)
  return URL.createObjectURL(await response.blob())
}

/** Our own pictures want the token, which an <img> cannot send. */
function useOwn(src: string, onError?: () => void) {
  const [ready, setReady] = useState<{ src: string; url: string } | null>(null)
  useEffect(() => {
    if (!src.startsWith('/')) return
    let gone = false
    const picture = pictures.get(src) ?? load(src)
    pictures.set(src, picture)
    picture.then(url => { if (!gone) setReady({ src, url }) }, () => { pictures.delete(src); if (!gone) onError?.() })
    return () => { gone = true }
    // onError is a new function with every render of the avatar
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src])
  return src.startsWith('/') ? (ready?.src === src ? ready.url : null) : src
}

export default function Image({ src, alt, className = '', fill, draggable, referrerPolicy, onError }: Props) {
  const url = useOwn(src, onError)
  // eslint-disable-next-line @next/next/no-img-element
  return url && <img src={url} alt={alt} draggable={draggable} referrerPolicy={referrerPolicy} onError={onError} className={`${fill ? 'absolute inset-0 size-full' : ''} ${className}`} />
}
