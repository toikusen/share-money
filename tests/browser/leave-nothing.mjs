/**
 * Whatever way a test ends (an error, Ctrl-C, a time limit that sends SIGTERM),
 * the server it started ends with it. Playwright does the same for its browsers.
 */
export function endWithMe(child) {
  const end = () => child.kill('SIGKILL')
  process.once('exit', end)
  child.once('exit', () => process.off('exit', end))
  return child
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => process.exit(1))
for (const problem of ['uncaughtException', 'unhandledRejection']) process.once(problem, error => { console.error(error); process.exit(1) })
