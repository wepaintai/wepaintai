import { createFileRoute, redirect } from '@tanstack/react-router'

// Sign-up and sign-in are the same Google OAuth flow; keep the old URL working
// and forward any query parameters (e.g. `?redirect=...`).
export const Route = createFileRoute('/sign-up')({
  validateSearch: (search: Record<string, unknown>): { redirect?: string } => ({
    redirect: typeof search.redirect === 'string' ? search.redirect : undefined,
  }),
  beforeLoad: ({ search }) => {
    throw redirect({ to: '/login', search })
  },
})
