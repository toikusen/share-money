/** Fields somebody typed into and has not sent, so that a reload does not throw them away. */
const edited = new Set<Element>()
let submitting: HTMLFormElement | null = null

/** Follows what is typed anywhere on the page; returns how to stop. */
export function watchUnsent(): () => void {
  const onInput = ({ target }: Event) => {
    if (target instanceof Element && !target.matches('[type="file"], [readonly]')) edited.add(target)
  }
  // Runs before the form's own handler, which starts the write in the same moment.
  const onSubmit = ({ target }: Event) => {
    submitting = target instanceof HTMLFormElement ? target : null
    setTimeout(() => { submitting = null })
  }
  document.addEventListener('input', onInput, true)
  document.addEventListener('submit', onSubmit, true)
  return () => {
    document.removeEventListener('input', onInput, true)
    document.removeEventListener('submit', onSubmit, true)
  }
}

/** Call when a write starts: what is in its form is on its way. Returns how to take that back. */
export function sendingForm(): () => void {
  const fields = [...edited].filter(field => submitting?.contains(field))
  submitting = null
  fields.forEach(field => edited.delete(field))
  return () => fields.forEach(field => edited.add(field))
}

export function hasUnsent(): boolean {
  for (const field of edited) if (!field.isConnected) edited.delete(field)
  return edited.size > 0
}
