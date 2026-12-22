import React, { useState } from 'react'
import { X, Sparkles, Loader2, Palette, Camera, Smile, Grid3X3, Coins, History, Flame } from 'lucide-react'
import { useAction, useQuery, useMutation } from 'convex/react'
import { api } from '../../convex/_generated/api'
import type { Id } from '../../convex/_generated/dataModel'
import { getEditKey, getGuestKey } from '../utils/guestKey'
import { getErrorMessage } from '../utils/errorMessage'
import { MAX_PROMPT_LENGTH } from '../../convex/tokenPolicy'
import { Modal } from './Modal'

const FLAMES_SUFFIX = ' with flames'
const EMPTY_CANVAS_SENTINEL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='

interface AIGenerationModalProps {
  isOpen: boolean
  onClose: () => void
  sessionId: Id<'paintingSessions'>
  canvasDataUrl: string
  captureError?: string | null
  onRetryCapture?: () => void
  canvasWidth?: number
  canvasHeight?: number
  onGenerationComplete: (imageUrl: string, storageId: Id<'_storage'>) => void
  onBuyTokens?: () => void
  onSignIn?: () => void
}

export function AIGenerationModal({
  isOpen,
  onClose,
  sessionId,
  canvasDataUrl,
  captureError,
  onRetryCapture,
  canvasWidth,
  canvasHeight,
  onGenerationComplete,
  onBuyTokens,
  onSignIn,
}: AIGenerationModalProps) {
  const [prompt, setPrompt] = useState('')
  const [weight, setWeight] = useState(0.85)
  const [isGenerating, setIsGenerating] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [withFlames, setWithFlames] = useState(false)
  const [provider, setProvider] = useState<'replicate' | 'gemini'>('gemini')

  const guestKey = getGuestKey(sessionId) || undefined
  const editKey = getEditKey(sessionId) || undefined
  const generateImage = useAction(api.aiGeneration.generateImage)
  const generateImageGemini = useAction(api.geminiGeneration.generateImage)
  const tokenBalance = useQuery(api.tokens.getTokenBalance)
  const recentGenerations = useQuery(api.aiGeneration.getSessionGenerations, {
    sessionId,
    guestKey,
    editKey,
  })
  const hasNoTokens = tokenBalance != null && tokenBalance.tokens < 1
  const previousPrompts = useQuery(api.paintingSessions.getAIPrompts, {
    sessionId,
    guestKey,
    editKey,
  })
  const userPrompts = useQuery(api.userPrompts.getUserPrompts, { limit: 20 })
  const addAIPrompt = useMutation(api.paintingSessions.addAIPrompt)
  const addUserPrompt = useMutation(api.userPrompts.addUserPrompt)

  const effectiveMaxLength = withFlames
    ? MAX_PROMPT_LENGTH - FLAMES_SUFFIX.length
    : MAX_PROMPT_LENGTH
  const trimmedPrompt = prompt.trim()
  const finalPromptLength = trimmedPrompt.length + (withFlames && trimmedPrompt ? FLAMES_SUFFIX.length : 0)
  const isPromptTooLong = finalPromptLength > MAX_PROMPT_LENGTH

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

  const handleGenerate = async () => {
    if (!canvasDataUrl) {
      setError('Still preparing canvas preview. Please wait a moment.')
      return
    }
    if (!trimmedPrompt) {
      setError('Please enter a prompt')
      return
    }
    const promptForRequest = withFlames ? `${trimmedPrompt}${FLAMES_SUFFIX}` : trimmedPrompt
    if (promptForRequest.length > MAX_PROMPT_LENGTH) {
      setError(`Prompt is too long (max ${MAX_PROMPT_LENGTH} characters)`)
      return
    }

    setIsGenerating(true)
    setError(null)

    try {
      const currentGuestKey = getGuestKey(sessionId) || undefined
      const currentEditKey = getEditKey(sessionId) || undefined
      const result =
        provider === 'replicate'
          ? await generateImage({
              sessionId,
              prompt: promptForRequest,
              imageData: canvasDataUrl,
              weight,
              canvasWidth,
              canvasHeight,
              guestKey: currentGuestKey,
              editKey: currentEditKey,
            })
          : await generateImageGemini({
              sessionId,
              prompt: promptForRequest,
              imageData: canvasDataUrl,
              canvasWidth,
              canvasHeight,
              guestKey: currentGuestKey,
              editKey: currentEditKey,
            })

      if (result.success && result.imageUrl && result.storageId) {
        // Save the prompt to both session and user history (best-effort: a
        // history write failure must not hide a successful generation)
        try {
          await addAIPrompt({
            sessionId,
            prompt: trimmedPrompt,
            guestKey: currentGuestKey,
            editKey: currentEditKey,
          })
          await addUserPrompt({ prompt: trimmedPrompt })
        } catch (historyError) {
          if (import.meta.env.DEV) {
            console.warn('Failed to save prompt history:', historyError)
          }
        }
        onGenerationComplete(result.imageUrl, result.storageId)
        onClose()
      } else {
        setError(('error' in result && result.error) || 'Generation failed')
      }
    } catch (err) {
      setError(getErrorMessage(err, 'Failed to generate image. Please try again.'))
      if (import.meta.env.DEV) {
        console.error('AI generation error:', err)
      }
    } finally {
      setIsGenerating(false)
    }
  }

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      dismissible={!isGenerating}
      titleId="ai-generation-modal-title"
      zIndexClassName="z-50"
      panelClassName="bg-black/90 backdrop-blur-md border border-white/20 rounded-lg shadow-xl max-w-md w-full mx-auto my-auto max-h-[90vh] flex flex-col"
    >
      {/* Close button */}
      <button
        type="button"
        onClick={onClose}
        className="absolute top-2.5 right-2.5 text-white/70 hover:text-white transition-colors z-10 bg-black/50 rounded-full p-2.5 disabled:opacity-50"
        disabled={isGenerating}
        aria-label="Close modal"
      >
        <X className="w-5 h-5" />
      </button>

      {/* Header */}
      <div className="flex items-center gap-2 p-6 pb-0">
        <Sparkles className="w-5 h-5 text-blue-400" aria-hidden="true" />
        <h2 id="ai-generation-modal-title" className="text-lg font-semibold text-white">
          AI Generation
        </h2>
      </div>

      {/* Scrollable content */}
      <div className="flex-1 overflow-y-auto px-6 pb-4">
        {/* Provider selector */}
        <div className="mb-3 mt-3">
          <span className="block text-sm font-medium text-white mb-1">Provider:</span>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => setProvider('replicate')}
              disabled={isGenerating}
              aria-pressed={provider === 'replicate'}
              className={`px-3 py-2 rounded-md border transition-colors text-sm ${
                provider === 'replicate'
                  ? 'bg-white/20 border-white/40 text-white'
                  : 'bg-white/10 border-white/20 text-white/70 hover:bg-white/20'
              }`}
              title="Flux Kontext Pro via Replicate"
            >
              Flux Kontext Pro
            </button>
            <button
              type="button"
              onClick={() => setProvider('gemini')}
              disabled={isGenerating}
              aria-pressed={provider === 'gemini'}
              className={`px-3 py-2 rounded-md border transition-colors text-sm ${
                provider === 'gemini'
                  ? 'bg-white/20 border-white/40 text-white'
                  : 'bg-white/10 border-white/20 text-white/70 hover:bg-white/20'
              }`}
              title="Gemini 2.5 Flash Image (preview)"
            >
              Gemini 2.5
            </button>
          </div>
          <p className="text-xs text-white/60 mt-1.5">
            {provider === 'replicate'
              ? 'Best for preserving your drawing — adjustable strength below, but slower.'
              : 'Faster and more creative — may take more liberties with your drawing.'}
          </p>
        </div>

        {/* Canvas strength slider (Flux only — Gemini has no equivalent control) */}
        {provider === 'replicate' && (
          <div className="mb-3">
            <label htmlFor="canvas-strength" className="block text-sm font-medium text-white mb-1">
              How closely to follow your drawing: {Math.round(weight * 100)}%
            </label>
            <input
              id="canvas-strength"
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={weight}
              onChange={(e) => setWeight(parseFloat(e.target.value))}
              disabled={isGenerating}
              className="w-full accent-blue-500"
            />
            <div className="flex justify-between text-xs text-white/70">
              <span>Ignore canvas</span>
              <span>Keep my drawing</span>
            </div>
          </div>
        )}

        {/* Preview */}
        <div className="mb-3 mt-3">
          <p className="text-sm text-white/70 mb-1">Current canvas:</p>
          <div className="relative w-full h-24 sm:h-32 bg-white/10 rounded border border-white/20 overflow-hidden">
            {canvasDataUrl ? (
              canvasDataUrl === EMPTY_CANVAS_SENTINEL ? (
                <div className="w-full h-full flex items-center justify-center text-white/70">
                  <p className="text-sm">Empty canvas - add some content first</p>
                </div>
              ) : (
                <img
                  src={canvasDataUrl}
                  alt="Canvas preview"
                  className="w-full h-full object-contain"
                />
              )
            ) : captureError ? (
              <div className="w-full h-full flex flex-col items-center justify-center gap-1.5 px-3 text-center text-red-300">
                <p className="text-xs">{captureError}</p>
                {onRetryCapture && (
                  <button
                    type="button"
                    onClick={onRetryCapture}
                    className="px-2.5 py-1 text-xs font-medium text-white bg-white/15 hover:bg-white/25 rounded transition-colors"
                  >
                    Retry preview
                  </button>
                )}
              </div>
            ) : (
              <div className="w-full h-full flex items-center justify-center text-white/70">
                <p className="text-sm">Loading canvas...</p>
              </div>
            )}
          </div>
        </div>

        {/* Style presets */}
        <div className="mb-3">
          <span className="block text-sm font-medium text-white mb-1">Quick styles:</span>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <button
              type="button"
              onClick={() =>
                setPrompt(
                  'transform this into a watercolor painting with soft blended colors and fluid brushstrokes',
                )
              }
              className="flex flex-col items-center gap-1 p-2 sm:p-3 bg-white/10 hover:bg-white/20 border border-white/20 rounded-md transition-colors text-white"
              disabled={isGenerating}
            >
              <Palette className="w-5 h-5 sm:w-6 sm:h-6" aria-hidden="true" />
              <span className="text-xs">Watercolor</span>
            </button>
            <button
              type="button"
              onClick={() =>
                setPrompt(
                  'transform this into a photorealistic image with natural lighting and detailed textures',
                )
              }
              className="flex flex-col items-center gap-1 p-2 sm:p-3 bg-white/10 hover:bg-white/20 border border-white/20 rounded-md transition-colors text-white"
              disabled={isGenerating}
            >
              <Camera className="w-5 h-5 sm:w-6 sm:h-6" aria-hidden="true" />
              <span className="text-xs">Photo Real</span>
            </button>
            <button
              type="button"
              onClick={() =>
                setPrompt(
                  'transform this into a cartoon style illustration with bold colors and clean lines',
                )
              }
              className="flex flex-col items-center gap-1 p-2 sm:p-3 bg-white/10 hover:bg-white/20 border border-white/20 rounded-md transition-colors text-white"
              disabled={isGenerating}
            >
              <Smile className="w-5 h-5 sm:w-6 sm:h-6" aria-hidden="true" />
              <span className="text-xs">Cartoon</span>
            </button>
            <button
              type="button"
              onClick={() =>
                setPrompt('transform this into pixel art with a retro 8-bit video game aesthetic')
              }
              className="flex flex-col items-center gap-1 p-2 sm:p-3 bg-white/10 hover:bg-white/20 border border-white/20 rounded-md transition-colors text-white"
              disabled={isGenerating}
            >
              <Grid3X3 className="w-5 h-5 sm:w-6 sm:h-6" aria-hidden="true" />
              <span className="text-xs">Pixel Art</span>
            </button>
          </div>
        </div>

        {/* Previous prompts dropdown */}
        {(userPrompts && userPrompts.length > 0) ||
        (previousPrompts && previousPrompts.length > 0) ? (
          <div className="mb-3">
            <label
              htmlFor="ai-previous-prompts"
              className="block text-sm font-medium text-white mb-2"
            >
              <History className="w-4 h-4 inline mr-1" aria-hidden="true" />
              Previous prompts:
            </label>
            <select
              id="ai-previous-prompts"
              value=""
              onChange={(e) => {
                if (e.target.value) {
                  setPrompt(e.target.value)
                }
              }}
              disabled={isGenerating}
              className="w-full px-3 py-2 bg-white/10 border border-white/20 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-400 text-white [&>option]:bg-gray-900"
            >
              <option value="">Select a previous prompt...</option>
              {userPrompts && userPrompts.length > 0 && (
                <optgroup label="Your prompts (all sessions)">
                  {userPrompts.map((item, index) => (
                    <option key={`user-${index}`} value={item.prompt}>
                      {item.prompt.length > 60
                        ? item.prompt.substring(0, 60) + '...'
                        : item.prompt}
                      {item.usageCount > 1 && ` (${item.usageCount}x)`}
                    </option>
                  ))}
                </optgroup>
              )}
              {previousPrompts && previousPrompts.length > 0 && (
                <optgroup label="This session only">
                  {previousPrompts.map((prevPrompt, index) => (
                    <option key={`session-${index}`} value={prevPrompt}>
                      {prevPrompt.length > 60
                        ? prevPrompt.substring(0, 60) + '...'
                        : prevPrompt}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
          </div>
        ) : null}

        {/* Prompt input */}
        <div className="mb-3">
          <div className="flex items-center justify-between mb-1">
            <label htmlFor="prompt" className="block text-sm font-medium text-white">
              Or describe your own transformation:
            </label>
            <span
              className={`text-xs tabular-nums ${
                isPromptTooLong ? 'text-red-400 font-medium' : 'text-white/50'
              }`}
            >
              {finalPromptLength}/{MAX_PROMPT_LENGTH}
            </span>
          </div>
          <textarea
            id="prompt"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            maxLength={effectiveMaxLength}
            placeholder="e.g., 'make it look like a watercolor painting' or 'add a sunset background'"
            className="w-full px-3 py-2 bg-white/10 border border-white/20 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-400 resize-none text-white placeholder-white/50"
            rows={2}
            disabled={isGenerating}
          />
          {isPromptTooLong && (
            <p role="alert" className="text-xs text-red-400 mt-1">
              Shorten your prompt by {finalPromptLength - MAX_PROMPT_LENGTH} characters (including
              &apos;with flames&apos;).
            </p>
          )}
        </div>

        {/* With flames toggle */}
        <div className="mb-3">
          <button
            type="button"
            onClick={() => setWithFlames(!withFlames)}
            disabled={isGenerating}
            aria-pressed={withFlames}
            title={
              withFlames
                ? "Removes 'with flames' from your prompt"
                : "Appends 'with flames' to your prompt"
            }
            className={`flex items-center gap-2 px-3 py-2 rounded-md border transition-all ${
              withFlames
                ? 'bg-orange-500/20 border-orange-500/40 text-orange-400 hover:bg-orange-500/30'
                : 'bg-white/10 border-white/20 text-white/70 hover:bg-white/20'
            }`}
          >
            <Flame className={`w-4 h-4 ${withFlames ? 'animate-pulse' : ''}`} aria-hidden="true" />
            <span className="text-sm font-medium">
              {withFlames ? "🔥 'with flames' added" : "Add 'with flames' 🔥"}
            </span>
          </button>
        </div>

        {/* Recent generations */}
        {recentGenerations && recentGenerations.length > 0 && (
          <div className="mb-3">
            <span className="block text-sm font-medium text-white mb-1">
              <History className="w-4 h-4 inline mr-1" aria-hidden="true" />
              Recent generations:
            </span>
            <div className="flex gap-2 overflow-x-auto pb-1">
              {recentGenerations.map((gen) => (
                <button
                  type="button"
                  key={gen._id}
                  onClick={() => {
                    onGenerationComplete(gen.resultImageUrl, gen.generatedImageId)
                    onClose()
                  }}
                  disabled={isGenerating}
                  className="relative flex-shrink-0 w-16 h-16 rounded border border-white/20 overflow-hidden bg-white/10 hover:border-blue-400 transition-colors group"
                  title={`${gen.prompt} — click to add back as a layer`}
                >
                  <img
                    src={gen.resultImageUrl}
                    alt={gen.prompt}
                    className="w-full h-full object-cover"
                  />
                  <span className="absolute inset-x-0 bottom-0 bg-black/70 text-[10px] text-white opacity-0 group-hover:opacity-100 transition-opacity leading-tight py-0.5">
                    Add as layer
                  </span>
                </button>
              ))}
            </div>
            <p className="text-xs text-white/70 mt-1">
              Click a thumbnail to add it back as a layer.
            </p>
          </div>
        )}

        {/* Token balance */}
        <div className="mb-3 p-2 sm:p-3 bg-white/10 rounded-md border border-white/20">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Coins className="w-4 h-4 text-yellow-400" aria-hidden="true" />
              <span className="text-sm font-medium text-white">AI Generation Tokens</span>
            </div>
            <div className="text-right">
              <p className="text-lg font-semibold text-white">{tokenBalance?.tokens ?? 0}</p>
              <p className="text-xs text-white/60">1 token per generation</p>
            </div>
          </div>
          {tokenBalance === null ? (
            <button
              type="button"
              onClick={openSignIn}
              disabled={isGenerating}
              className="mt-2 w-full px-3 py-1.5 text-xs font-medium text-white bg-blue-500 hover:bg-blue-600 rounded transition-colors disabled:opacity-50"
            >
              Sign in to generate images
            </button>
          ) : (
            onBuyTokens && (
              <button
                type="button"
                onClick={openBuyTokens}
                disabled={isGenerating}
                className="mt-2 w-full px-3 py-1.5 text-xs font-medium text-black bg-yellow-400 hover:bg-yellow-500 rounded transition-colors disabled:opacity-50"
              >
                Buy more tokens
              </button>
            )
          )}
        </div>

        {hasNoTokens && (
          <div role="alert" className="mb-3 p-3 bg-red-500/10 border border-red-500/20 rounded-md">
            <p className="text-sm text-red-400">
              Insufficient tokens. You need at least 1 token.
            </p>
          </div>
        )}

        {/* Error message */}
        {error && (
          <div role="alert" className="mb-3 p-2 bg-red-500/20 border border-red-500/40 rounded-md">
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

      {/* Fixed action buttons footer */}
      <div className="border-t border-white/20 p-6 bg-black/50 backdrop-blur-sm">
        <div className="flex gap-3 justify-end">
          <button
            type="button"
            onClick={onClose}
            disabled={isGenerating}
            className="px-4 py-2 text-sm font-medium text-white bg-white/10 hover:bg-white/20 rounded-md transition-colors disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleGenerate}
            disabled={
              isGenerating ||
              !trimmedPrompt ||
              !canvasDataUrl ||
              hasNoTokens ||
              isPromptTooLong
            }
            className="px-4 py-2 text-sm font-medium text-white bg-blue-500 hover:bg-blue-600 rounded-md transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
          >
            {isGenerating ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                Generating...
              </>
            ) : (
              <>
                <Sparkles className="w-4 h-4" />
                Generate
              </>
            )}
          </button>
        </div>
      </div>
    </Modal>
  )
}
