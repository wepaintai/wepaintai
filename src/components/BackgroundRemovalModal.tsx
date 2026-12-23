import React, { useState } from 'react'
import { X, Scissors, Loader2, Coins, Layers as LayersIcon } from 'lucide-react'
import { useAction, useQuery } from 'convex/react'
import { api } from '../../convex/_generated/api'
import type { Id } from '../../convex/_generated/dataModel'
import type { Layer } from './ToolPanel'
import { getErrorMessage } from '../utils/errorMessage'
import { getEditKey, getGuestKey } from '../utils/guestKey'
import { Modal } from './Modal'

interface BackgroundRemovalModalProps {
  isOpen: boolean
  onClose: () => void
  sessionId: Id<'paintingSessions'>
  canvasDataUrl: string
  captureError?: string | null
  onRetryCapture?: () => void
  layers: Layer[]
  activeLayerId?: string
  onRemovalComplete: (imageUrl: string, storageId: Id<'_storage'>) => void
  onBuyTokens?: () => void
  onSignIn?: () => void
}

export function BackgroundRemovalModal({
  isOpen,
  onClose,
  sessionId,
  canvasDataUrl,
  captureError,
  onRetryCapture,
  layers,
  activeLayerId,
  onRemovalComplete,
  onBuyTokens,
  onSignIn,
}: BackgroundRemovalModalProps) {
  const [isRemoving, setIsRemoving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Filter layers to only show image and AI image layers
  const selectableLayers = layers.filter(
    (layer) => layer.type === 'image' || layer.type === 'ai-image',
  )

  // Pre-select the active image/AI layer when opening if one is selected
  const [selectedLayerId, setSelectedLayerId] = useState<string | undefined>(() => {
    if (
      activeLayerId &&
      layers.some((l) => l.id === activeLayerId && (l.type === 'image' || l.type === 'ai-image'))
    ) {
      return activeLayerId
    }
    return undefined
  })

  const removeBackground = useAction(api.backgroundRemoval.removeBackground)
  const tokenBalance = useQuery(api.tokens.getTokenBalance)
  const hasNoTokens = tokenBalance != null && tokenBalance.tokens < 1

  // Preview the selected layer's image when one is chosen, otherwise the full canvas
  const selectedLayer =
    selectedLayerId && selectedLayerId !== 'canvas'
      ? selectableLayers.find((l) => l.id === selectedLayerId)
      : undefined
  const usingCanvas = !selectedLayer
  const previewUrl = selectedLayer?.thumbnailUrl || canvasDataUrl

  const openBuyTokens = () => {
    onClose()
    onBuyTokens?.()
  }

  const openSignIn = () => {
    onClose()
    if (onSignIn) {
      onSignIn()
    } else {
      window.location.href = '/login'
    }
  }

  const handleRemoveBackground = async () => {
    if (usingCanvas && !canvasDataUrl) {
      setError('Still preparing canvas preview. Please wait a moment.')
      return
    }

    setIsRemoving(true)
    setError(null)

    try {
      let imageData: string

      if (selectedLayer) {
        if (!selectedLayer.thumbnailUrl) {
          throw new Error('Selected layer has no image URL')
        }

        try {
          // Fetch the layer's image and convert to base64
          const response = await fetch(selectedLayer.thumbnailUrl)
          if (!response.ok) {
            throw new Error(`Failed to fetch image: ${response.statusText}`)
          }

          const blob = await response.blob()
          const reader = new FileReader()
          imageData = await new Promise<string>((resolve, reject) => {
            reader.onloadend = () => resolve(reader.result as string)
            reader.onerror = reject
            reader.readAsDataURL(blob)
          })
        } catch (fetchError) {
          if (import.meta.env.DEV) {
            console.error('Error fetching layer image:', fetchError)
          }
          throw new Error('Failed to load layer image', { cause: fetchError })
        }
      } else {
        // Use the full canvas
        imageData = canvasDataUrl
      }

      const result = await removeBackground({
        sessionId,
        imageData,
        targetLayerId: selectedLayer?.id,
        guestKey: getGuestKey(sessionId) || undefined,
        editKey: getEditKey(sessionId) || undefined,
      })

      if (result.success && result.imageUrl) {
        onRemovalComplete(result.imageUrl, result.storageId)
        onClose()
      } else {
        setError('Background removal failed')
      }
    } catch (err) {
      setError(getErrorMessage(err, 'Failed to remove background. Please try again.'))
      if (import.meta.env.DEV) {
        console.error('Background removal error:', err)
      }
    } finally {
      setIsRemoving(false)
    }
  }

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      dismissible={!isRemoving}
      titleId="bg-removal-modal-title"
      zIndexClassName="z-50"
      panelClassName="bg-black/90 backdrop-blur-md border border-white/20 rounded-lg shadow-xl max-w-md w-full max-h-[90vh] flex flex-col overflow-hidden"
    >
      {/* Close button */}
      <button
        type="button"
        onClick={onClose}
        disabled={isRemoving}
        className="absolute top-2.5 right-2.5 text-white/70 hover:text-white transition-colors z-10 bg-black/50 rounded-full p-2.5 disabled:opacity-50"
        aria-label="Close modal"
      >
        <X className="w-5 h-5" />
      </button>

      {/* Header */}
      <div className="p-6 pb-4 border-b border-white/10 shrink-0">
        <h2
          id="bg-removal-modal-title"
          className="text-xl font-semibold text-white flex items-center gap-2"
        >
          <Scissors className="w-5 h-5 text-purple-400" aria-hidden="true" />
          Remove Background
        </h2>
        <p className="text-sm text-white/60 mt-1">
          Remove background from canvas or selected layer
        </p>
      </div>

      {/* Scrollable content */}
      <div className="p-6 space-y-4 overflow-y-auto flex-1">
        {/* Layer selection */}
        <fieldset>
          <legend className="block text-sm font-medium text-white/80 mb-2">
            Select source
          </legend>
          <div className="space-y-2">
            <label className="flex items-center gap-3 p-3 rounded-lg bg-white/5 hover:bg-white/10 cursor-pointer transition-colors">
              <input
                type="radio"
                name="bg-removal-layer"
                value="canvas"
                checked={usingCanvas}
                disabled={isRemoving}
                onChange={() => setSelectedLayerId(undefined)}
                className="w-4 h-4 text-purple-500 focus:ring-purple-500"
              />
              <span className="text-white/90 flex-1">Entire Canvas</span>
            </label>

            {selectableLayers.map((layer) => (
              <label
                key={layer.id}
                className="flex items-center gap-3 p-3 rounded-lg bg-white/5 hover:bg-white/10 cursor-pointer transition-colors"
              >
                <input
                  type="radio"
                  name="bg-removal-layer"
                  value={layer.id}
                  checked={selectedLayer?.id === layer.id}
                  disabled={isRemoving}
                  onChange={() => setSelectedLayerId(layer.id)}
                  className="w-4 h-4 text-purple-500 focus:ring-purple-500"
                />
                <span className="text-white/90 flex-1 truncate">{layer.name}</span>
                <LayersIcon className="w-4 h-4 text-white/40 shrink-0" aria-hidden="true" />
              </label>
            ))}
          </div>
        </fieldset>

        {/* Preview (uses .bg-checkered from src/styles/app.css) */}
        <div className="border border-white/20 rounded-lg overflow-hidden bg-checkered">
          {previewUrl ? (
            <img
              src={previewUrl}
              alt={selectedLayer ? `${selectedLayer.name} preview` : 'Canvas preview'}
              className="w-full h-48 object-contain"
            />
          ) : usingCanvas && captureError ? (
            <div className="w-full h-48 flex flex-col items-center justify-center gap-2 px-4 text-center bg-black/60 text-red-300">
              <p className="text-sm">{captureError}</p>
              {onRetryCapture && (
                <button
                  type="button"
                  onClick={onRetryCapture}
                  className="px-3 py-1.5 text-xs font-medium text-white bg-white/15 hover:bg-white/25 rounded transition-colors"
                >
                  Retry preview
                </button>
              )}
            </div>
          ) : (
            <div className="w-full h-48 flex items-center justify-center text-white/70 text-sm">
              Loading preview...
            </div>
          )}
        </div>

        {/* Token info */}
        <div className="p-3 bg-white/5 rounded-lg border border-white/10 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-sm text-white/70">Cost:</span>
            <span className="text-sm font-medium text-white flex items-center gap-1">
              <Coins className="w-4 h-4 text-yellow-500" aria-hidden="true" />
              1 token {tokenBalance != null ? `(${tokenBalance.tokens} available)` : ''}
            </span>
          </div>
          {tokenBalance === null ? (
            <button
              type="button"
              onClick={openSignIn}
              disabled={isRemoving}
              className="w-full px-3 py-1.5 text-xs font-medium text-white bg-blue-500 hover:bg-blue-600 rounded transition-colors disabled:opacity-50"
            >
              Sign in to remove backgrounds
            </button>
          ) : (
            onBuyTokens && (
              <button
                type="button"
                onClick={openBuyTokens}
                disabled={isRemoving}
                className="w-full px-3 py-1.5 text-xs font-medium text-black bg-yellow-400 hover:bg-yellow-500 rounded transition-colors disabled:opacity-50"
              >
                Buy more tokens
              </button>
            )
          )}
        </div>

        {hasNoTokens && (
          <div role="alert" className="p-3 bg-red-500/10 border border-red-500/20 rounded-lg">
            <p className="text-sm text-red-400">
              Insufficient tokens. You need at least 1 token.
              {onBuyTokens && (
                <span>
                  {' '}
                  <button
                    type="button"
                    onClick={openBuyTokens}
                    className="underline hover:text-red-300"
                  >
                    Buy more tokens
                  </button>
                </span>
              )}
            </p>
          </div>
        )}

        {error && (
          <div role="alert" className="p-3 bg-red-500/10 border border-red-500/20 rounded-lg">
            <p className="text-sm text-red-400">
              {error}
              {onBuyTokens && error.includes('Insufficient tokens') && (
                <span>
                  {' '}
                  <button
                    type="button"
                    onClick={openBuyTokens}
                    className="underline hover:text-red-300"
                  >
                    Buy more tokens
                  </button>
                </span>
              )}
              {/please sign in|authentication required/i.test(error) && (
                <span>
                  {' '}
                  <button
                    type="button"
                    onClick={openSignIn}
                    className="underline hover:text-red-300"
                  >
                    Sign in
                  </button>
                </span>
              )}
            </p>
          </div>
        )}
      </div>

      {/* Footer */}
      <div className="p-6 pt-4 border-t border-white/10 flex gap-3 shrink-0">
        <button
          type="button"
          onClick={onClose}
          disabled={isRemoving}
          className="flex-1 px-4 py-2 text-white/70 hover:text-white border border-white/20 hover:border-white/30 rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={handleRemoveBackground}
          disabled={isRemoving || (usingCanvas && !canvasDataUrl) || hasNoTokens}
          className="flex-1 px-4 py-2 bg-purple-500 hover:bg-purple-600 disabled:bg-purple-500/50 text-white rounded-lg transition-colors flex items-center justify-center gap-2 disabled:cursor-not-allowed"
        >
          {isRemoving ? (
            <>
              <Loader2 className="w-4 h-4 animate-spin" />
              Removing...
            </>
          ) : (
            <>
              <Scissors className="w-4 h-4" />
              Remove Background
            </>
          )}
        </button>
      </div>
    </Modal>
  )
}
