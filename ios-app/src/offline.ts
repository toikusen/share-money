const listeners = new Set<() => void>()
let open = 0

/** Whether the page shows what was kept instead of what the server says now. Nobody may send anything from there. */
export const offline = {
  isOpen: () => open > 0,
  subscribe(listener: () => void) {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  },
  /** Ends with what it gives back. */
  enter() {
    open++
    listeners.forEach(listener => listener())
    return () => { open--; listeners.forEach(listener => listener()) }
  },
}
