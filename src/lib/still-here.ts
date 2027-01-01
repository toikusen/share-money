/**
 * Remembers the page a write is sent from. The answer may come long after the
 * user went somewhere else; then it must not take them away from there.
 *
 * By address and not by whether the component is still there: a ledger that was
 * just deleted can lose its button to a refresh before the answer arrives.
 */
export function stillHere(): () => boolean {
  const at = window.location.href
  return () => window.location.href === at
}
