export function buildExportFilename(sessionName?: string | null): string {
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  const slug = sessionName
    ?.toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
  return slug
    ? `${slug}-${date}`
    : `wepaintai-${date}-${pad(now.getHours())}${pad(now.getMinutes())}`
}
