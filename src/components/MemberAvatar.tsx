'use client'

import Image from 'next/image'
import { useState } from 'react'
import { avatarBg, avatarChar, avatarFg } from '@/lib/utils/avatar'

type Props = {
  id: string
  name: string
  /** Photo address (see loadTripPhotos); without one, or when it won't load, the letter shows */
  photo?: string | null
  /** Offline member without an account: dashed ring */
  guest?: boolean
  /** The signed-in user: blue ring */
  self?: boolean
  /** Font size sets the size: the circle is 2em wide */
  className?: string
}

/**
 * A member's face. Decorative: always put the name next to it.
 * The rings sit on the outer span and the inner one clips to a circle. The
 * letter is always there and the photo covers it, so loading or failing never
 * moves anything. `isolate` and `-z-10` keep the dashed ring painted above the
 * photo; a white rim under it keeps the dashes visible on dark photos.
 */
export function MemberAvatar({ id, name, photo, guest = false, self = false, className = 'text-base' }: Props) {
  const [failed, setFailed] = useState<string | null>(null)
  return (
    <span
      aria-hidden="true"
      className={`isolate inline-block size-[2em] shrink-0 select-none rounded-full leading-none ${
        guest ? 'outline-[1.5px] outline-dashed outline-ink-2 -outline-offset-[1.5px]' : ''
      } ${self ? 'ring-2 ring-accent ring-offset-2 ring-offset-white' : ''} ${className}`}
    >
      <span
        className="relative -z-10 flex size-full items-center justify-center overflow-hidden rounded-full font-semibold"
        style={{ background: avatarBg(id), color: avatarFg(id) }}
      >
        {avatarChar(name)}
        {photo && photo !== failed && (
          // unoptimized: the browser asks for it directly, so our server's image
          // cache never holds a private photo. no-referrer: Google is not told the page.
          <Image src={photo} alt="" fill unoptimized referrerPolicy="no-referrer" draggable={false} className={`object-cover ${guest ? 'rounded-full border-2 border-white' : ''}`} onError={() => setFailed(photo)} />
        )}
      </span>
    </span>
  )
}
