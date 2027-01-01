const big = 'mx-auto mt-4 flex min-h-12 items-center rounded-xl bg-accent px-6 text-base font-semibold text-white disabled:opacity-50'

/** Instead of a page: what is going on, and the one thing that can be done about it */
export function Message({ children, action, label = '再試一次' }: { children: React.ReactNode; action?: () => void; label?: string }) {
  return (
    <main className="px-6 pt-[30vh] text-center text-[1.0625rem] text-ink-2 text-pretty">
      <p role="status">{children}</p>
      {action && <button type="button" onClick={action} className={big}>{label}</button>}
    </main>
  )
}
