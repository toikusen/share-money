'use client'

/** Instead of the browser's English error page, when a page could not be shown. */
export default function ErrorPage() {
  return (
    <main className="mx-auto flex min-h-screen max-w-sm flex-col items-center justify-center gap-4 px-5 text-center">
      <h1 className="text-2xl font-bold text-ink">這一頁暫時打不開</h1>
      <p className="text-base text-ink-2 text-pretty">可能是網路不穩。如果剛剛有送出東西，不確定有沒有記到，請先重新整理看看。</p>
      <button type="button" onClick={() => window.location.reload()} className="min-h-12 w-full rounded-xl bg-accent px-4 text-lg font-semibold text-white hover:bg-accent-deep">重新整理</button>
    </main>
  )
}
