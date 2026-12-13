import React, { useState } from 'react'
import { X, Scissors, Loader2, Coins, Layers as LayersIcon } from 'lucide-react'
import { apiFetch, emitTopic, useApiQuery } from '../lib/api'
import { useAuthState } from '../lib/auth'
import type { Id, TokenBalance } from '../lib/types'
import type { Layer } from './ToolPanel'
import { getErrorMessage } from '../utils/errorMessage'
import { getEditKey, getGuestKey } from '../utils/guestKey'

interface BackgroundRemovalModalProps {
  isOpen: boolean
  onClose: () => void
  sessionId: Id<'paintingSessions'>
  canvasDataUrl: string
  layers: Layer[]
  activeLayerId?: string
  onRemovalComplete: (imageUrl: string, storageId: Id<'_storage'>) => void
}

export function BackgroundRemovalModal({
  isOpen,
  onClose,
  sessionId,
  canvasDataUrl,
  layers,
  activeLayerId,
  onRemovalComplete
}: BackgroundRemovalModalProps) {
  const [isRemoving, setIsRemoving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [selectedLayerId, setSelectedLayerId] = useState<string | undefined>(undefined)
  
  const { isAuthenticated } = useAuthState()
  const { data: tokenBalance } = useApiQuery<TokenBalance | null>(
    isOpen && isAuthenticated ? '/app/tokens/balance' : null,
    { scope: 'global', topics: ['tokens'] },
  )

  // Filter layers to only show image and AI image layers
  const selectableLayers = layers.filter(layer => layer.type === 'image' || layer.type === 'ai-image')

  // Preview the selected layer's image when one is chosen, otherwise the full canvas
  const selectedLayer = selectedLayerId && selectedLayerId !== 'canvas'
    ? layers.find(l => l.id === selectedLayerId)
    : undefined
  const previewUrl = selectedLayer?.thumbnailUrl || canvasDataUrl
  
  // Debug: Log available layers
  console.log('BackgroundRemovalModal - All layers:', layers)
  console.log('BackgroundRemovalModal - Selectable layers:', selectableLayers)

  const handleRemoveBackground = async () => {
    setIsRemoving(true)
    setError(null)

    try {
      let imageData: string
      
      if (selectedLayerId && selectedLayerId !== 'canvas') {
        // Get the specific layer's image data
        const selectedLayer = layers.find(l => l.id === selectedLayerId)
        if (!selectedLayer) {
          throw new Error('Selected layer not found')
        }
        
        // Check if layer has an image URL
        if (!selectedLayer.thumbnailUrl) {
          console.error('Selected layer has no thumbnailUrl:', selectedLayer)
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
          console.error('Error fetching layer image:', fetchError)
          throw new Error('Failed to load layer image')
        }
      } else {
        // Use the full canvas
        imageData = canvasDataUrl
      }
      
      const guestKey = getGuestKey(sessionId) || undefined
      const editKey = getEditKey(sessionId) || undefined
      const result = await apiFetch<{
        success: boolean
        imageUrl?: string
        storageId?: Id<'_storage'>
        error?: string
      }>(`/app/sessions/${sessionId}/ai/remove-background`, {
        method: 'POST',
        body: {
          imageData,
          targetLayerId: selectedLayerId,
          guestKey,
          editKey,
        },
        guestKey,
        editKey,
      })

      emitTopic('global', 'tokens')
      if (result.success && result.imageUrl && result.storageId) {
        onRemovalComplete(result.imageUrl, result.storageId)
        onClose()
      } else {
        setError(result.error || 'Background removal failed')
      }
    } catch (err) {
      setError(getErrorMessage(err, 'Failed to remove background. Please try again.'))
      console.error('Background removal error:', err)
    } finally {
      setIsRemoving(false)
    }
  }

  if (!isOpen) return null

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      {/* Backdrop */}
      <div 
        className="fixed inset-0 bg-black/50 backdrop-blur-sm"
        onClick={() => {
          if (!isRemoving) onClose()
        }}
      />
      
      {/* Modal */}
      <div className="relative bg-black/90 backdrop-blur-md border border-white/20 rounded-lg shadow-xl max-w-md w-full">
        {/* Close button */}
        <button
          onClick={onClose}
          disabled={isRemoving}
          className="absolute top-2.5 right-2.5 text-white/70 hover:text-white transition-colors z-10 bg-black/50 rounded-full p-2.5 disabled:opacity-50"
          aria-label="Close modal"
        >
          <X className="w-5 h-5" />
        </button>
        
        {/* Header */}
        <div className="p-6 pb-4 border-b border-white/10">
          <h2 className="text-xl font-semibold text-white flex items-center gap-2">
            <Scissors className="w-5 h-5 text-purple-400" />
            Remove Background
          </h2>
          <p className="text-sm text-white/60 mt-1">Remove background from canvas or selected layer</p>
        </div>
        
        {/* Content */}
        <div className="p-6 space-y-4">
          {/* Layer selection */}
          <div>
            <label className="block text-sm font-medium text-white/80 mb-2">
              Select source
            </label>
            <div className="space-y-2">
              <label className="flex items-center gap-3 p-3 rounded-lg bg-white/5 hover:bg-white/10 cursor-pointer transition-colors">
                <input
                  type="radio"
                  name="layer"
                  value="canvas"
                  checked={!selectedLayerId || selectedLayerId === 'canvas'}
                  onChange={() => setSelectedLayerId(undefined)}
                  className="w-4 h-4 text-purple-500 focus:ring-purple-500"
                />
                <span className="text-white/90 flex-1">Entire Canvas</span>
              </label>
              
              {selectableLayers.map(layer => (
                <label key={layer.id} className="flex items-center gap-3 p-3 rounded-lg bg-white/5 hover:bg-white/10 cursor-pointer transition-colors">
                  <input
                    type="radio"
                    name="layer"
                    value={layer.id}
                    checked={selectedLayerId === layer.id}
                    onChange={() => setSelectedLayerId(layer.id)}
                    className="w-4 h-4 text-purple-500 focus:ring-purple-500"
                  />
                  <span className="text-white/90 flex-1">{layer.name}</span>
                  <LayersIcon className="w-4 h-4 text-white/40" />
                </label>
              ))}
            </div>
          </div>

          {/* Preview */}
          <div className="border border-white/20 rounded-lg overflow-hidden bg-checkered">
            <img
              src={previewUrl}
              alt={selectedLayer ? `${selectedLayer.name} preview` : 'Canvas preview'}
              className="w-full h-48 object-contain"
            />
          </div>
          
          {/* Token info */}
          <div className="flex items-center justify-between p-3 bg-white/5 rounded-lg">
            <span className="text-sm text-white/70">Cost:</span>
            <span className="text-sm font-medium text-white flex items-center gap-1">
              <Coins className="w-4 h-4 text-yellow-500" />
              1 token
            </span>
          </div>
          
          {tokenBalance != null && tokenBalance.tokens < 1 && (
            <div className="p-3 bg-red-500/10 border border-red-500/20 rounded-lg">
              <p className="text-sm text-red-400">Insufficient tokens. You need at least 1 token.</p>
            </div>
          )}
          
          {error && (
            <div className="p-3 bg-red-500/10 border border-red-500/20 rounded-lg">
              <p className="text-sm text-red-400">
                {error}
                {error.includes('Insufficient tokens') && (
                  <span>
                    {' '}
                    <button
                      onClick={() => {
                        onClose()
                        const buyMoreBtn = document.querySelector('[data-token-buy-more]') as HTMLButtonElement
                        if (buyMoreBtn) buyMoreBtn.click()
                      }}
                      className="underline hover:text-red-300"
                    >
                      Buy more tokens
                    </button>
                  </span>
                )}
                {(error.includes('Please sign in') || error.includes('Authentication required')) && (
                  <span>
                    {' '}
                    <button
                      onClick={() => {
                        onClose()
                        const signInBtn = document.querySelector('[data-auth-sign-in]') as HTMLButtonElement
                        if (signInBtn) signInBtn.click()
                        else window.location.href = '/login'
                      }}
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
        <div className="p-6 pt-4 border-t border-white/10 flex gap-3">
          <button
            onClick={onClose}
            disabled={isRemoving}
            className="flex-1 px-4 py-2 text-white/70 hover:text-white border border-white/20 hover:border-white/30 rounded-lg transition-colors disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            onClick={handleRemoveBackground}
            disabled={isRemoving || (tokenBalance != null && tokenBalance.tokens < 1)}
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
      </div>
      
      {/* Add checkered background pattern styles */}
      <style>{`
        .bg-checkered {
          background-image: 
            linear-gradient(45deg, #333 25%, transparent 25%),
            linear-gradient(-45deg, #333 25%, transparent 25%),
            linear-gradient(45deg, transparent 75%, #333 75%),
            linear-gradient(-45deg, transparent 75%, #333 75%);
          background-size: 20px 20px;
          background-position: 0 0, 0 10px, 10px -10px, -10px 0px;
        }
      `}</style>
    </div>
  )
}