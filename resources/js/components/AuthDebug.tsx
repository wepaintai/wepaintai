import { useAuthState } from '../lib/auth'

export function AuthDebug() {
  const { isSignedIn, isLoaded, user, userId, isAuthDisabled } = useAuthState()
  const shouldHide = import.meta.env.PROD || isAuthDisabled

  if (shouldHide) return null

  return (
    <div className="fixed bottom-4 left-4 bg-black/90 text-white p-4 rounded-lg text-xs font-mono max-w-sm z-50">
      <h3 className="font-bold mb-2">🔐 Auth Debug</h3>

      <div className="space-y-2">
        <div>
          <strong>Laravel Session Status:</strong>
          <div className="ml-2">
            - Loaded: {isLoaded ? '✅' : '⏳'}
            - Signed In: {isSignedIn ? '✅' : '❌'}
            - User ID: {userId || 'none'}
            - Email: {user?.email || 'none'}
            - Tokens: {user ? user.tokens : 'none'}
          </div>
        </div>
      </div>
    </div>
  )
}
