import { Suspense, lazy } from 'react'
import { createFileRoute } from '@tanstack/react-router'
import { PaintingView } from '../components/PaintingView'
import { ErrorBoundary } from '../components/ErrorBoundary'

const SHOW_AUTH_DEBUG =
  !import.meta.env.PROD && import.meta.env.VITE_AUTH_DISABLED !== 'true'

const AuthDebug = SHOW_AUTH_DEBUG
  ? lazy(() => import('../components/AuthDebug').then((m) => ({ default: m.AuthDebug })))
  : null

export const Route = createFileRoute('/')({
  component: RouteComponent,
})

function RouteComponent() {
  return (
    <>
      <PaintingView />
      {AuthDebug && (
        <ErrorBoundary fallback={null} label="AuthDebug">
          <Suspense fallback={null}>
            <AuthDebug />
          </Suspense>
        </ErrorBoundary>
      )}
    </>
  )
}
