type Props = {
  /** Already formatted, e.g. "約 NT$1,234.50" */
  children: string
  rem?: number
  /** Percent of the container's width (@container) it may take */
  share?: number
  className?: string
}

/**
 * An amount on one line. Half a number on the next line reads as another
 * number, so one that is too long for its place, or for very large text,
 * gets smaller instead; short ones keep their full size.
 */
export function Amount({ children, rem = 1.0625, share = 85, className = '' }: Props) {
  const ems = children.length * 0.62 + (children.startsWith('約') ? 0.5 : 0)
  return (
    <span
      className={`whitespace-nowrap font-mono font-semibold tabular-nums ${className}`}
      style={{ fontSize: `min(${rem}rem, ${(share / ems).toFixed(1)}cqi)` }}
    >
      {children}
    </span>
  )
}
