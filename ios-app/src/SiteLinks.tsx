const NAMES = { contact: '聯絡我們', terms: '服務條款', privacy: '隱私政策' }

/** Pages of the website, in the browser. The address to write to is on 「聯絡我們」 (lib/site.ts). */
export function SiteLinks({ pages }: { pages: (keyof typeof NAMES)[] }) {
  return (
    <p className="flex flex-wrap justify-center gap-x-5 text-base">
      {pages.map(page => (
        <a key={page} href={`${__SITE__}/${page}`} target="_blank" rel="noreferrer" className="inline-flex min-h-11 items-center text-accent-deep underline underline-offset-2">{NAMES[page]}</a>
      ))}
    </p>
  )
}
