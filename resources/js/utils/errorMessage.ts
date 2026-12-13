/**
 * Extract a user-presentable message from an error thrown by an API request or
 * server action, stripping any transport framing or stack trailer when present.
 */
export function getErrorMessage(err: unknown, fallback: string): string {
  const data = (err as { data?: unknown } | null)?.data
  if (typeof data === 'string' && data.trim()) return data.trim()
  if (!(err instanceof Error) || !err.message) return fallback

  let message = err.message
  const uncaught = message.match(/Uncaught (?:\w+)?Error: (.*)/s)
  if (uncaught) {
    message = uncaught[1]
  } else {
    message = message.replace(/^(\[[^\]]*\]\s*)+/, '')
  }
  message = message.split(/\n\s*at /)[0].trim()

  if (!message || /^server error$/i.test(message)) return fallback
  return message
}
