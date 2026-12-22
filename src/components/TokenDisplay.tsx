import React, { memo, useState } from 'react'
import { useQuery, useAction } from 'convex/react'
import { api } from '../../convex/_generated/api'
import { Coins, Loader2 } from 'lucide-react'
import { usePaintingEditor } from '../context/PaintingEditorContext'
import { rememberCheckout } from '../hooks/useCheckoutReturn'
import { useAuthState } from '../lib/auth-client'
import { resumeUnloadGuard, suppressUnloadGuard } from '../lib/unsavedChanges'
import { getErrorMessage } from '../utils/errorMessage'
import { Modal } from './Modal'

interface TokenDisplayProps {
  className?: string
  /** Optional controlled open state lifted to PaintingView. */
  isPurchaseOpen?: boolean
  onPurchaseOpenChange?: (open: boolean) => void
  onSignIn?: () => void
}

export const TokenDisplay = memo(function TokenDisplay({
  className = '',
  isPurchaseOpen,
  onPurchaseOpenChange,
  onSignIn,
}: TokenDisplayProps) {
  const { validSessionId } = usePaintingEditor()
  const { userId } = useAuthState()
  const [internalShowPurchase, setInternalShowPurchase] = useState(false)
  const [purchasing, setPurchasing] = useState(false)
  const [purchaseError, setPurchaseError] = useState<string | null>(null)
  const [selectedPackageKey, setSelectedPackageKey] = useState<'50_tokens' | '125_tokens'>(
    '125_tokens',
  )

  const showPurchaseModal = isPurchaseOpen ?? internalShowPurchase
  const setShowPurchaseModal = (open: boolean) => {
    setPurchaseError(null)
    onPurchaseOpenChange?.(open)
    if (isPurchaseOpen === undefined) {
      setInternalShowPurchase(open)
    }
  }

  // Always call hooks in the same order - this is a React requirement
  const tokenBalance = useQuery(api.tokens.getTokenBalance)
  // Only subscribe to token packages when the purchase modal is open
  const tokenPackages = useQuery(api.polar.getTokenPackages, showPurchaseModal ? {} : 'skip')
  const createCheckout = useAction(api.polar.createCheckout)

  const handlePurchase = async () => {
    if (!createCheckout) {
      setPurchaseError('Purchase feature is not available at the moment.')
      return
    }

    setPurchasing(true)
    setPurchaseError(null)
    try {
      const { checkoutUrl, checkoutId } = await createCheckout({
        packageKey: selectedPackageKey,
      })

      // Capture the session from the purchase click, even if the editor
      // switches paintings while the checkout request is in flight.
      rememberCheckout(validSessionId, checkoutId, userId)
      // Intentional redirect to Polar checkout; don't trigger "Leave site?" prompt
      suppressUnloadGuard()
      window.location.href = checkoutUrl
    } catch (error) {
      resumeUnloadGuard()
      if (import.meta.env.DEV) {
        console.error('Error creating checkout:', error)
      }
      setPurchaseError(getErrorMessage(error, 'Failed to create checkout. Please try again.'))
    } finally {
      setPurchasing(false)
    }
  }

  // Only hide the entire component when neither the badge nor the controlled modal should show.
  if (!tokenBalance && !showPurchaseModal) return null

  return (
    <>
      {tokenBalance && (
        <div className={`flex items-center gap-2 ${className}`}>
          <Coins className="w-4 h-4 text-yellow-500" aria-hidden="true" />
          <span className="text-sm font-medium">{tokenBalance.tokens} tokens</span>
          <button
            type="button"
            onClick={() => setShowPurchaseModal(true)}
            className="text-xs text-blue-600 hover:text-blue-700 underline py-2.5 -my-2.5 px-1 -mx-1"
            data-token-buy-more
          >
            Buy more
          </button>
        </div>
      )}

      <Modal
        isOpen={showPurchaseModal}
        onClose={() => setShowPurchaseModal(false)}
        dismissible={!purchasing}
        titleId="purchase-tokens-modal-title"
        zIndexClassName="z-50"
        panelClassName="bg-black/90 backdrop-blur-md border border-white/20 rounded-lg shadow-lg p-6 max-w-md w-full max-h-[90vh] overflow-y-auto"
      >
        <h2
          id="purchase-tokens-modal-title"
          className="text-xl font-semibold text-white mb-4"
        >
          Purchase Tokens
        </h2>

        {tokenBalance === undefined ? (
          <div className="flex flex-col items-center justify-center py-8 gap-3">
            <Loader2 className="w-6 h-6 animate-spin text-blue-400" />
            <p className="text-sm text-white/70">Loading token balance...</p>
            <button
              type="button"
              onClick={() => setShowPurchaseModal(false)}
              className="mt-2 px-4 py-2 border border-white/20 text-white/70 hover:text-white rounded-lg text-sm"
            >
              Cancel
            </button>
          </div>
        ) : tokenBalance === null ? (
          <div className="space-y-4">
            <p className="text-sm text-white/80">
              Sign in to purchase tokens for AI image generation, merging, and background removal.
            </p>
            <div className="flex gap-3">
              <button
                type="button"
                onClick={() => setShowPurchaseModal(false)}
                className="flex-1 px-4 py-2 border border-white/20 text-white/70 hover:text-white hover:border-white/30 rounded-lg transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowPurchaseModal(false)
                  if (onSignIn) {
                    onSignIn()
                  } else {
                    window.location.href = '/login'
                  }
                }}
                className="flex-1 px-4 py-2 bg-blue-500 text-white rounded-lg hover:bg-blue-600 transition-colors"
              >
                Sign in
              </button>
            </div>
          </div>
        ) : (
        <div className="space-y-4">
          <div className="bg-white/5 border border-white/10 p-4 rounded-lg">
            <div className="flex justify-between items-center mb-2">
              <span className="font-medium text-white/90">Current Balance</span>
              <span className="text-lg font-bold text-white">{tokenBalance.tokens} tokens</span>
            </div>
            <div className="text-sm text-white/60">
              Lifetime used: {tokenBalance.lifetimeUsed} tokens
            </div>
          </div>

          <div className="space-y-3">
            {tokenPackages?.map((tokenPackage) => (
              <button
                type="button"
                key={tokenPackage.id}
                disabled={purchasing}
                onClick={() => setSelectedPackageKey(tokenPackage.id)}
                className={`w-full border-2 rounded-lg p-4 transition-all disabled:opacity-60 ${
                  selectedPackageKey === tokenPackage.id
                    ? 'border-blue-500 bg-blue-500/20'
                    : 'border-white/20 bg-white/5 hover:border-white/40'
                }`}
              >
                <div className="flex justify-between items-center">
                  <div className="text-left">
                    <h3 className="font-semibold text-white">{tokenPackage.name}</h3>
                    {tokenPackage.id === '125_tokens' && (
                      <p className="text-sm text-green-400 font-medium">Best Value</p>
                    )}
                  </div>
                  <div className="text-right">
                    <div className="text-2xl font-bold text-blue-400">
                      {new Intl.NumberFormat(undefined, {
                        style: 'currency',
                        currency: tokenPackage.currency,
                      }).format(tokenPackage.price / 100)}
                    </div>
                    <div className="text-xs text-white/60">
                      {new Intl.NumberFormat(undefined, {
                        style: 'currency',
                        currency: tokenPackage.currency,
                      }).format(tokenPackage.pricePerToken)}{' '}
                      per token
                    </div>
                  </div>
                </div>
              </button>
            ))}
            {!tokenPackages && (
              <div className="flex justify-center py-6">
                <Loader2 className="w-5 h-5 animate-spin text-blue-400" />
              </div>
            )}
          </div>

          {purchaseError && (
            <div
              role="alert"
              className="p-3 bg-red-500/20 border border-red-500/40 rounded-lg text-sm text-red-300"
            >
              {purchaseError}
            </div>
          )}

          <div className="flex gap-3">
            <button
              type="button"
              onClick={() => setShowPurchaseModal(false)}
              disabled={purchasing}
              className="flex-1 px-4 py-2 border border-white/20 text-white/70 hover:text-white hover:border-white/30 rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handlePurchase}
              disabled={purchasing || !tokenPackages}
              className="flex-1 px-4 py-2 bg-blue-500 text-white rounded-lg hover:bg-blue-600 disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2 transition-colors"
            >
              {purchasing ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  Processing...
                </>
              ) : (
                'Purchase'
              )}
            </button>
          </div>
        </div>
        )}
      </Modal>
    </>
  )
})
