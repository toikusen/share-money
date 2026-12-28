import { avatarBg, avatarChar, avatarFg } from '@/lib/utils/avatar'

type Props = {
  id: string
  name: string
  /** Offline member without an account: dashed ring */
  guest?: boolean
  /** The signed-in user: blue ring */
  self?: boolean
  /** Font size sets the size: the circle is 2em wide */
  className?: string
}

/**
 * A member's face. Decorative: always put the name next to it.
 * The rings sit on the outer span and the inner one clips to a circle, so a
 * photo can later go inside the inner span without touching any caller.
 */
export function MemberAvatar({ id, name, guest = false, self = false, className = 'text-base' }: Props) {
  return (
    <span
      aria-hidden="true"
      className={`inline-block size-[2em] shrink-0 select-none rounded-full leading-none ${
        guest ? 'outline-[1.5px] outline-dashed outline-ink-2 -outline-offset-[1.5px]' : ''
      } ${self ? 'ring-2 ring-accent ring-offset-2 ring-offset-white' : ''} ${className}`}
    >
      <span
        className="flex size-full items-center justify-center overflow-hidden rounded-full font-semibold"
        style={{ background: avatarBg(id), color: avatarFg(id) }}
      >
        {avatarChar(name)}
      </span>
    </span>
  )
}
