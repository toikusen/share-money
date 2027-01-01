/**
 * Called the moment it is certain that a form somebody sent is recorded (lib/submission.ts),
 * before the page shows it. `id`: the number of the form, the same each time it is sent.
 * Nothing on the website; the app vibrates (ios-app/src/stand-ins/recorded.ts).
 */
export const recorded: (storageKey: string, id: string) => void = () => {}
