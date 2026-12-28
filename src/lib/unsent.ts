/** What somebody typed into or chose and has not sent, so that a reload does not throw them away. */
const edited = new Set<Element>()
let submitting: Element | null = null
/** Choices made with buttons, which fire no input event */
const CHOICE = 'button:is([aria-pressed], [role="radio"], [role="switch"], [data-edits])'

/** For what no event tells, like dragging a picture. */
export function markUnsent(element: Element) { edited.add(element) }

/** Call right before the write, when `container` is sent by a button instead of a form. */
export function sendsFrom(container: Element | null) { submitting = container }

/** Follows what is typed or chosen anywhere on the page; returns how to stop. */
export function watchUnsent(): () => void {
  const onInput = ({ target }: Event) => {
    if (target instanceof Element && !target.matches('[type="file"], [readonly]')) edited.add(target)
  }
  const onClick = ({ target }: Event) => {
    // The form, not the button: some of these leave once pressed.
    const form = target instanceof Element ? target.closest(CHOICE)?.closest('form') : null
    if (form) edited.add(form)
  }
  // Runs before the form's own handler, which starts the write in the same moment.
  const onSubmit = ({ target }: Event) => {
    submitting = target instanceof HTMLFormElement ? target : null
    setTimeout(() => { submitting = null })
  }
  document.addEventListener('input', onInput, true)
  document.addEventListener('click', onClick, true)
  document.addEventListener('submit', onSubmit, true)
  return () => {
    document.removeEventListener('input', onInput, true)
    document.removeEventListener('click', onClick, true)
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
