import { useCallback, useEffect, useRef } from 'react'
import { apiFetch } from '../lib/api'
import type { Id } from '../lib/types'
import type { CanvasRef } from '../components/KonvaCanvas'
import { getEditKey, getGuestKey } from '../utils/guestKey'

interface UseThumbnailGeneratorOptions {
  sessionId?: Id<'paintingSessions'>
  canvasRef: React.RefObject<CanvasRef | null>
  interval?: number
  enabled?: boolean
  /**
   * Optional fingerprint of rendered canvas content (e.g., stroke/layer counts
   * and lastModified). When provided, background interval ticks skip expensive
   * stage rasterization + getImageData() if nothing changed since last capture.
   */
  contentKey?: string
}

/**
 * Upper bound on how long an unchanged contentKey may suppress capture. The key can't
 * see asynchronous rendering (e.g. an image finishing its load after a capture), so
 * idle ticks still rasterize occasionally to pick that up.
 */
const MAX_KEY_SKIP_MS = 5 * 60 * 1000

async function isAllWhiteThumbnail(dataUrl: string): Promise<boolean> {
  const image = new Image()
  await new Promise<void>((resolve, reject) => {
    image.onload = () => resolve()
    image.onerror = () => reject(new Error('Failed to decode canvas thumbnail'))
    image.src = dataUrl
  })

  const canvas = document.createElement('canvas')
  canvas.width = image.width
  canvas.height = image.height
  const context = canvas.getContext('2d')
  if (!context) return false

  context.drawImage(image, 0, 0)
  const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data
  for (let index = 0; index < pixels.length; index += 4) {
    if (pixels[index] !== 255 || pixels[index + 1] !== 255 || pixels[index + 2] !== 255) {
      return false
    }
  }

  return true
}

export function useThumbnailGenerator({
  sessionId,
  canvasRef,
  interval = 30000,
  enabled = true,
  contentKey,
}: UseThumbnailGeneratorOptions) {
  const lastThumbnailRef = useRef('')
  const lastCapturedContentKeyRef = useRef<string | undefined>(undefined)
  const lastCapturedAtRef = useRef(0)
  const contentKeyRef = useRef<string | undefined>(contentKey)
  const inFlightRef = useRef<Promise<void> | null>(null)
  const pendingSkipBlankRef = useRef<boolean | null>(null)
  const activeSessionRef = useRef(sessionId)

  useEffect(() => {
    contentKeyRef.current = contentKey
  }, [contentKey])

  useEffect(() => {
    activeSessionRef.current = sessionId
    lastThumbnailRef.current = ''
    lastCapturedContentKeyRef.current = undefined
    lastCapturedAtRef.current = 0
    inFlightRef.current = null
    pendingSkipBlankRef.current = null
  }, [sessionId])

  const generateThumbnail = useCallback(
    async (skipBlank: boolean, force = false) => {
      if (!sessionId || !canvasRef.current) return
      if (
        !force &&
        contentKeyRef.current !== undefined &&
        contentKeyRef.current === lastCapturedContentKeyRef.current &&
        Date.now() - lastCapturedAtRef.current < MAX_KEY_SKIP_MS
      ) {
        return
      }
      if (inFlightRef.current) {
        pendingSkipBlankRef.current =
          pendingSkipBlankRef.current === null
            ? skipBlank
            : pendingSkipBlankRef.current && skipBlank
        return inFlightRef.current
      }

      const targetSessionId = sessionId
      pendingSkipBlankRef.current = null
      let task: Promise<void>
      task = Promise.resolve().then(async () => {
        let nextSkipBlank = skipBlank

        try {
          while (activeSessionRef.current === targetSessionId) {
            try {
              const capturedKey = contentKeyRef.current
              const capture = canvasRef.current?.captureContent('thumbnail')
              if (capture && capture.dataUrl !== lastThumbnailRef.current) {
                const shouldSkip = nextSkipBlank && (await isAllWhiteThumbnail(capture.dataUrl))
                if (!shouldSkip && activeSessionRef.current === targetSessionId) {
                  const guestKey = getGuestKey(targetSessionId) || undefined
                  const editKey = getEditKey(targetSessionId) || undefined
                  await apiFetch(`/app/sessions/${targetSessionId}/thumbnail`, {
                    method: 'POST',
                    body: {
                      thumbnailUrl: capture.dataUrl,
                      guestKey,
                      editKey,
                    },
                    guestKey,
                    editKey,
                  })

                  if (activeSessionRef.current === targetSessionId) {
                    lastThumbnailRef.current = capture.dataUrl
                    lastCapturedContentKeyRef.current = capturedKey
                    lastCapturedAtRef.current = Date.now()
                  }
                }
                // A blank capture is not cached against the key: images may still be
                // loading, so the next tick must rasterize again.
              } else if (capture && activeSessionRef.current === targetSessionId) {
                lastCapturedContentKeyRef.current = capturedKey
                lastCapturedAtRef.current = Date.now()
              }
            } catch (error) {
              console.error('[ThumbnailGenerator] Error generating thumbnail:', error)
            }

            if (activeSessionRef.current !== targetSessionId) return

            const pendingSkipBlank = pendingSkipBlankRef.current
            if (pendingSkipBlank === null) return
            pendingSkipBlankRef.current = null
            nextSkipBlank = pendingSkipBlank
          }
        } finally {
          if (inFlightRef.current === task) {
            inFlightRef.current = null
          }
        }
      })

      inFlightRef.current = task
      await task
    },
    [canvasRef, sessionId]
  )

  useEffect(() => {
    if (!enabled || !sessionId) return

    const initialTimer = window.setTimeout(() => {
      void generateThumbnail(true)
    }, 3000)
    const intervalTimer = window.setInterval(() => {
      void generateThumbnail(true)
    }, interval)

    return () => {
      window.clearTimeout(initialTimer)
      window.clearInterval(intervalTimer)
    }
  }, [enabled, generateThumbnail, interval, sessionId])

  const generateNow = useCallback(() => generateThumbnail(false, true), [generateThumbnail])

  return { generateNow }
}
