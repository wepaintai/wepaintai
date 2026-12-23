import React, { Suspense, lazy, useRef, useState, useEffect, useCallback, useMemo } from 'react'
import { useAuthState } from '../lib/auth-client'
import { KonvaCanvas, CanvasRef } from './KonvaCanvas'
import { ToolPanel, Layer } from './ToolPanel'
import { type BrushSettings } from './BrushSettingsModal'
import { PresenceStrip, activeCollaborators } from './PresenceStrip'
import { SyncStatusBanner } from './SyncStatusBanner'
import { ErrorBoundary } from './ErrorBoundary'
import { Modal } from './Modal'
import { discardPendingStrokes } from '../lib/syncStatus'
import { buildExportFilename } from '../utils/exportFilename'
import { TokenDisplay } from './TokenDisplay'
import { useCheckoutReturn } from '../hooks/useCheckoutReturn'
import { useConnectionStatus } from '../hooks/useConnectionStatus'
import { shouldShowAdminFeatures } from '../utils/environment'
import { isIOS } from '../utils/device'
import { Id } from '../../convex/_generated/dataModel'
import { initP2PLogger } from '../lib/p2p-logger'
import { useThumbnailGenerator } from '../hooks/useThumbnailGenerator'
import { ClipboardProvider } from '../context/ClipboardContext'
import {
  PaintingEditorProvider,
  usePaintingEditorController,
} from '../context/PaintingEditorContext'
import {
  getCurrentGuestSession,
  setCurrentGuestSession,
  clearCurrentGuestSession,
  getGuestKey,
  consumeEditKeyFromWindowUrl,
  touchRecentGuestSession,
  removeRecentGuestSession,
} from '../utils/guestKey'

const AdminPanel = lazy(() => import('./AdminPanel').then((m) => ({ default: m.AdminPanel })))
const SessionInfo = lazy(() => import('./SessionInfo').then((m) => ({ default: m.SessionInfo })))
const P2PStatus = lazy(() => import('./P2PStatus').then((m) => ({ default: m.P2PStatus })))
const P2PDebugPanel = lazy(() => import('./P2PDebugPanel').then((m) => ({ default: m.P2PDebugPanel })))
const ImageUploadModal = lazy(() => import('./ImageUploadModal').then((m) => ({ default: m.ImageUploadModal })))
const AIGenerationModal = lazy(() => import('./AIGenerationModal').then((m) => ({ default: m.AIGenerationModal })))
const BackgroundRemovalModal = lazy(() => import('./BackgroundRemovalModal').then((m) => ({ default: m.BackgroundRemovalModal })))
const MergeTwoModal = lazy(() => import('./MergeTwoModal').then((m) => ({ default: m.MergeTwoModal })))
const ExportModal = lazy(() => import('./ExportModal').then((m) => ({ default: m.ExportModal })))

// Constant linear easing avoids invalidating KonvaCanvas stroke memoization on re-render
const LINEAR_EASING = (t: number) => t
const EMPTY_CANVAS_SENTINEL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='

/**
 * Synchronously decode a base64 PNG data URL into a Blob and trigger download
 * via createObjectURL. Keeping link.click() inside the user-gesture call stack
 * preserves Safari's download activation and avoids allocating a second canvas.
 */
function downloadPngViaBlob(dataUrl: string, filename: string): void {
  const triggerLink = (href: string, revokeAfter = false) => {
    const link = document.createElement('a')
    link.download = `${filename}.png`
    link.href = href
    link.click()
    if (revokeAfter) {
      window.setTimeout(() => URL.revokeObjectURL(href), 1000)
    }
  }

  if (typeof URL.createObjectURL !== 'function' || typeof atob !== 'function') {
    triggerLink(dataUrl)
    return
  }

  const commaIndex = dataUrl.indexOf(',')
  if (commaIndex === -1 || !dataUrl.slice(0, commaIndex).includes(';base64')) {
    triggerLink(dataUrl)
    return
  }

  try {
    const binary = atob(dataUrl.slice(commaIndex + 1))
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i)
    }
    const blob = new Blob([bytes], { type: 'image/png' })
    triggerLink(URL.createObjectURL(blob), true)
  } catch {
    triggerLink(dataUrl)
  }
}

const MAX_CAPTURE_ATTEMPTS = 3

// Wrapper component for background removal modal — captures on the next
// animation frame with bounded retries and an actionable fallback on failure.
function BackgroundRemovalModalWrapper({
  sessionId,
  canvasRef,
  onClose,
  onRemovalComplete,
  layers,
  activeLayerId,
  onBuyTokens,
  onSignIn,
}: {
  sessionId: Id<'paintingSessions'>
  canvasRef: React.RefObject<CanvasRef | null>
  onClose: () => void
  onRemovalComplete: (imageUrl: string, storageId: Id<'_storage'>) => void
  layers: Layer[]
  activeLayerId?: string
  onBuyTokens: () => void
  onSignIn: () => void
}) {
  const [canvasData, setCanvasData] = useState<string>('')
  const [captureError, setCaptureError] = useState<string | null>(null)
  const [captureAttempt, setCaptureAttempt] = useState(0)

  const handleRetryCapture = useCallback(() => {
    setCaptureError(null)
    setCanvasData('')
    setCaptureAttempt((n) => n + 1)
  }, [])

  useEffect(() => {
    let cancelled = false
    let rafId: number | undefined
    let attempt = 0

    const tryCapture = () => {
      if (cancelled) return
      const canvas = canvasRef.current
      if (!canvas) {
        attempt += 1
        if (attempt < MAX_CAPTURE_ATTEMPTS) {
          rafId = requestAnimationFrame(tryCapture)
        } else {
          setCaptureError('Could not capture canvas preview.')
        }
        return
      }
      canvas.forceRedraw()
      rafId = requestAnimationFrame(() => {
        if (cancelled) return
        const data = canvasRef.current?.captureContent('processing')?.dataUrl || ''
        if (data) {
          setCaptureError(null)
          setCanvasData(data)
        } else {
          attempt += 1
          if (attempt < MAX_CAPTURE_ATTEMPTS) {
            rafId = requestAnimationFrame(tryCapture)
          } else {
            setCaptureError('Could not capture canvas preview.')
          }
        }
      })
    }

    rafId = requestAnimationFrame(tryCapture)
    return () => {
      cancelled = true
      if (rafId !== undefined) cancelAnimationFrame(rafId)
    }
  }, [canvasRef, captureAttempt])

  return (
    <ErrorBoundary label="Background Removal" onReset={onClose}>
      <Suspense fallback={null}>
        <BackgroundRemovalModal
          isOpen={true}
          onClose={onClose}
          sessionId={sessionId}
          canvasDataUrl={canvasData}
          captureError={captureError}
          onRetryCapture={handleRetryCapture}
          layers={layers}
          activeLayerId={activeLayerId || undefined}
          onRemovalComplete={onRemovalComplete}
          onBuyTokens={onBuyTokens}
          onSignIn={onSignIn}
        />
      </Suspense>
    </ErrorBoundary>
  )
}

// Wrapper component to handle canvas data capture on the next animation frame
function AIGenerationModalWrapper({
  sessionId,
  canvasRef,
  onClose,
  onGenerationComplete,
  layers,
  strokes,
  onBuyTokens,
  onSignIn,
}: {
  sessionId: Id<'paintingSessions'>
  canvasRef: React.RefObject<CanvasRef | null>
  onClose: () => void
  onGenerationComplete: (imageUrl: string, storageId: Id<'_storage'>) => void
  layers: Layer[]
  strokes: readonly unknown[]
  onBuyTokens: () => void
  onSignIn: () => void
}) {
  const hasContent =
    strokes.length > 0 ||
    layers.some((layer) => layer.type === 'image' || layer.type === 'ai-image')
  const hasContentRef = useRef(hasContent)
  const [canvasData, setCanvasData] = useState<string>(() =>
    hasContent ? '' : EMPTY_CANVAS_SENTINEL,
  )
  const [captureError, setCaptureError] = useState<string | null>(null)
  const [captureAttempt, setCaptureAttempt] = useState(0)
  const [dimensions, setDimensions] = useState({ width: 800, height: 600 })

  const handleRetryCapture = useCallback(() => {
    setCaptureError(null)
    setCanvasData(hasContentRef.current ? '' : EMPTY_CANVAS_SENTINEL)
    setCaptureAttempt((n) => n + 1)
  }, [])

  // Capture the canvas snapshot once when the modal opens instead of
  // re-encoding a full PNG on every collaborator stroke while the modal is open.
  useEffect(() => {
    let cancelled = false
    let rafId: number | undefined
    let attempt = 0

    const tryCapture = () => {
      if (cancelled) return
      const canvas = canvasRef.current
      if (!canvas) {
        attempt += 1
        if (attempt < MAX_CAPTURE_ATTEMPTS) {
          rafId = requestAnimationFrame(tryCapture)
        } else {
          setCaptureError('Could not capture canvas preview.')
        }
        return
      }
      const dims = canvas.getDimensions()
      if (dims && dims.width > 0 && dims.height > 0) {
        setDimensions(dims)
      }
      if (!hasContentRef.current) {
        setCaptureError(null)
        setCanvasData(EMPTY_CANVAS_SENTINEL)
        return
      }
      canvas.forceRedraw()
      rafId = requestAnimationFrame(() => {
        if (cancelled) return
        const data = canvasRef.current?.captureContent('processing')?.dataUrl || ''
        if (data) {
          setCaptureError(null)
          setCanvasData(data)
        } else {
          attempt += 1
          if (attempt < MAX_CAPTURE_ATTEMPTS) {
            rafId = requestAnimationFrame(tryCapture)
          } else {
            setCaptureError('Could not capture canvas preview.')
          }
        }
      })
    }

    rafId = requestAnimationFrame(tryCapture)

    return () => {
      cancelled = true
      if (rafId !== undefined) cancelAnimationFrame(rafId)
    }
  }, [canvasRef, captureAttempt])

  return (
    <ErrorBoundary label="AI Generation" onReset={onClose}>
      <Suspense fallback={null}>
        <AIGenerationModal
          isOpen={true}
          onClose={onClose}
          sessionId={sessionId}
          canvasDataUrl={canvasData}
          captureError={captureError}
          onRetryCapture={handleRetryCapture}
          canvasWidth={dimensions.width}
          canvasHeight={dimensions.height}
          onGenerationComplete={onGenerationComplete}
          onBuyTokens={onBuyTokens}
          onSignIn={onSignIn}
        />
      </Suspense>
    </ErrorBoundary>
  )
}

const DEFAULT_BRUSH_SETTINGS: BrushSettings = {
  smoothing: 0.5,
  thinning: 0.5,
  streamline: 0.5,
  startTaper: 0,
  endTaper: 0,
}

export function PaintingView() {
  const { isSignedIn, isLoaded, userId } = useAuthState()
  const authDisabled = import.meta.env.VITE_AUTH_DISABLED === 'true'
  const effectiveIsSignedIn = authDisabled || isSignedIn
  const canvasRef = useRef<CanvasRef | null>(null)
  const [color, setColor] = useState('#000000')
  const [size, setSize] = useState(20) // perfect-freehand: size
  const [opacity, setOpacity] = useState(1.0)
  const [colorMode, setColorMode] = useState<'solid' | 'rainbow'>('solid')

  // Brush settings for perfect-freehand. Start from the defaults on both the
  // server and the first client render (so hydration matches), then restore
  // any saved settings from localStorage after mount.
  const [brushSettings, setBrushSettings] = useState<BrushSettings>(DEFAULT_BRUSH_SETTINGS)
  const [brushSettingsHydrated, setBrushSettingsHydrated] = useState(false)
  useEffect(() => {
    try {
      const saved = localStorage.getItem('brushSettings')
      if (saved) setBrushSettings({ ...DEFAULT_BRUSH_SETTINGS, ...JSON.parse(saved) })
    } catch (e) {
      if (import.meta.env.DEV) {
        console.error('Failed to parse saved brush settings:', e)
      }
    } finally {
      setBrushSettingsHydrated(true)
    }
  }, [])

  // Save brush settings to localStorage when they change, after initial hydration.
  useEffect(() => {
    if (!brushSettingsHydrated) return
    try {
      localStorage.setItem('brushSettings', JSON.stringify(brushSettings))
    } catch {
      // Quota exceeded / private mode: settings just won't persist
    }
  }, [brushSettings, brushSettingsHydrated])

  // Cap settings are kept constant
  const startCap = true
  const endCap = true

  const [sessionId, setSessionId] = useState<Id<'paintingSessions'> | null>(null)
  const [showImageUpload, setShowImageUpload] = useState(false)
  const [uploadCanvasDimensions, setUploadCanvasDimensions] = useState<
    { width: number; height: number } | undefined
  >(undefined)
  const [showAIGeneration, setShowAIGeneration] = useState(false)
  const [showBackgroundRemoval, setShowBackgroundRemoval] = useState(false)
  const [showMergeTwo, setShowMergeTwo] = useState(false)
  const [showExportModal, setShowExportModal] = useState(false)
  const [showPurchaseModal, setShowPurchaseModal] = useState(false)
  const [showAuthModal, setShowAuthModal] = useState(false)
  const [exportCanvasDataUrl, setExportCanvasDataUrl] = useState<string>('')
  const [selectedTool, setSelectedTool] = useState('brush')
  const [activeLayerId, setActiveLayerId] = useState<string | undefined>(undefined)
  // Check if admin features should be shown based on environment; panel stays
  // closed on mount until explicitly toggled.
  const adminFeaturesEnabled = shouldShowAdminFeatures()
  const [isAdminPanelVisible, setIsAdminPanelVisible] = useState(false)
  const [adminPresenceNow, setAdminPresenceNow] = useState(() => Date.now())

  useEffect(() => {
    if (!adminFeaturesEnabled) return
    const timer = window.setInterval(() => setAdminPresenceNow(Date.now()), 15_000)
    return () => window.clearInterval(timer)
  }, [adminFeaturesEnabled])

  // Mutation state to prevent concurrent operations
  const [isMutating, setIsMutating] = useState(false)
  const lastMutationTime = useRef(0)
  const mutationLockTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const exportResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Busy states so async action buttons disable instead of eating clicks
  const [isClearing, setIsClearing] = useState(false)
  const [isExporting, setIsExporting] = useState(false)

  useEffect(() => {
    return () => {
      if (mutationLockTimerRef.current) clearTimeout(mutationLockTimerRef.current)
      if (exportResetTimerRef.current) clearTimeout(exportResetTimerRef.current)
    }
  }, [])

  // Keep isMutating true through the undo/redo rate-limit window so the
  // buttons' disabled state matches the guard instead of eating clicks
  const releaseMutationLock = useCallback(() => {
    const remaining = lastMutationTime.current + 100 - Date.now()
    if (mutationLockTimerRef.current) clearTimeout(mutationLockTimerRef.current)
    if (remaining > 0) {
      mutationLockTimerRef.current = setTimeout(() => {
        mutationLockTimerRef.current = null
        setIsMutating(false)
      }, remaining)
    } else {
      setIsMutating(false)
    }
  }, [])

  // Optimistic UI state for undo operations
  const [pendingUndoStrokeIds, setPendingUndoStrokeIds] = useState<Set<string>>(new Set())
  // Track whether we have locally drawn since load (helps enable Undo immediately on fresh sessions)
  const [hasLocalStrokes, setHasLocalStrokes] = useState(false)

  // Single editor session controller shared with KonvaCanvas via PaintingEditorProvider
  const editor = usePaintingEditorController({
    sessionId,
    pendingUndoStrokeIds,
  })
  const {
    session,
    sessionStatus,
    canEdit,
    isOwner,
    sessionReady,
    validSessionId,
    sessionError,
    createNewSession,
    presence,
    currentUser,
    selfPresenceId,
    clearSession,
    undoLastStroke,
    redoLastStroke,
    rawStrokes,
    strokes,
    undoRedoAvailability,
    lastStrokeInfo,
    uploadedImages,
    aiImages,
    updateImageTransform,
    updateAIImageTransform,
    deleteImage,
    deleteAIImage,
    addAIGeneratedImage,
    paintLayers,
    createPaintLayer,
    updatePaintLayer,
    deletePaintLayer,
    reorderLayer,
    layers,
    p2p: {
      isConnected: isP2PConnected,
      connectionMode,
      liveStore: p2pLiveStore,
    },
  } = editor
  const connectionStatus = useConnectionStatus()

  // Fingerprint rendered canvas content so idle 30s thumbnail ticks skip stage capture.
  // Deliberately excludes `session.lastModified` (which thumbnail updates bump) to
  // avoid a 30s feedback loop, while including stroke changes and paint/image transforms.
  const thumbnailContentKey = useMemo(() => {
    const lastStrokeId = rawStrokes.length > 0 ? rawStrokes[rawStrokes.length - 1]._id : ''
    const paintTransformKey = (paintLayers ?? [])
      .map(
        (pl) =>
          `${pl._id}/${pl.visible ? 1 : 0}/${pl.opacity}/${pl.layerOrder}/${pl.x ?? ''}/${pl.y ?? ''}/${pl.scale ?? ''}/${pl.scaleX ?? ''}/${pl.scaleY ?? ''}/${pl.rotation ?? ''}`,
      )
      .join(',')
    const layerKey = layers
      .map((l) => `${l.id}/${l.visible ? 1 : 0}/${l.opacity}/${l.order}`)
      .join(',')
    const imageKey = [...uploadedImages, ...aiImages]
      .map(
        (img) =>
          `${img._id}/${img.url ?? ''}/${img.x}/${img.y}/${img.scale}/${img.scaleX ?? ''}/${img.scaleY ?? ''}/${img.rotation}/${img.opacity}`,
      )
      .join(',')
    return `${rawStrokes.length}:${lastStrokeId}|${paintTransformKey}|${layerKey}|${imageKey}`
  }, [rawStrokes, paintLayers, layers, uploadedImages, aiImages])

  // Thumbnail generation (editors only — avoid unauthorized mutation spam in view-only mode)
  const { generateNow: generateThumbnail } = useThumbnailGenerator({
    sessionId: validSessionId || undefined,
    canvasRef,
    interval: 30000, // Generate thumbnail every 30 seconds
    enabled: sessionReady && canEdit,
    contentKey: thumbnailContentKey,
  })
  const [activePaintLayerId, setActivePaintLayerId] = useState<string | null>(null)

  // Initialize P2P logger in development
  useEffect(() => {
    if (import.meta.env.DEV) {
      initP2PLogger()
    }
  }, [])

  // Set active paint layer when layers are loaded
  useEffect(() => {
    if (paintLayers && paintLayers.length > 0 && !activePaintLayerId) {
      setActivePaintLayerId(paintLayers[0]._id)
    }
  }, [paintLayers, activePaintLayerId])

  // Keep active paint layer valid after deletions
  useEffect(() => {
    if (!paintLayers) return
    const currentIds = new Set(paintLayers.map((pl) => pl._id))
    if (activePaintLayerId && !currentIds.has(activePaintLayerId as Id<'paintLayers'>)) {
      const fallback = paintLayers[0]
      setActivePaintLayerId(fallback ? fallback._id : null)
    }
  }, [paintLayers, activePaintLayerId])

  // Extract and scrub any #edit= token from the URL on initial load (client.tsx
  // already did this before analytics started) and whenever the hash changes
  // (e.g., an edit link pasted into the address bar of an open tab).
  useEffect(() => {
    const captureFromUrl = () => {
      consumeEditKeyFromWindowUrl(sessionId)
    }
    captureFromUrl()
    window.addEventListener('hashchange', captureFromUrl)
    return () => window.removeEventListener('hashchange', captureFromUrl)
  }, [sessionId])

  const authReady = authDisabled || isLoaded
  const checkoutSessionId = useCheckoutReturn(sessionId, userId, authReady)
  const inFlightCreateRef = useRef<Promise<Id<'paintingSessions'> | null | undefined> | null>(null)

  // Create a new session or join existing one on mount.
  // Deduplicates concurrent session creation (e.g. StrictMode remounts or auth
  // transitions) via `inFlightCreateRef` and guards stale commits via `cancelled`.
  useEffect(() => {
    if (sessionId !== null || !authReady || checkoutSessionId === undefined) return

    let cancelled = false

    const initSession = async () => {
      try {
        // Explicit links take precedence over an authorized checkout return.
        const urlParams = new URLSearchParams(window.location.search)
        const urlSessionId = urlParams.get('session') as Id<'paintingSessions'> | null
        const existingSessionId = urlSessionId || checkoutSessionId

        if (existingSessionId) {
          consumeEditKeyFromWindowUrl(existingSessionId)
          if (!cancelled) {
            setSessionId(existingSessionId)
          }
          return
        }

        // No URL param: resume this device's guest session — for guests
        // directly, and for signed-in users when they hold its guest key
        // (they painted as a guest and just signed in; usePaintingSession
        // claims the session for their account once it loads). Signed-in
        // users without the key start fresh.
        const stored = getCurrentGuestSession() as Id<'paintingSessions'> | null
        if (stored) {
          if (!effectiveIsSignedIn) {
            if (!cancelled) setSessionId(stored)
            return
          }
          if (isSignedIn && getGuestKey(stored)) {
            if (!cancelled) setSessionId(stored)
            return
          }
          // Signed-in without the key: the pointer can't be claimed by this
          // account, so drop it rather than resurrecting it on every load
          clearCurrentGuestSession()
        }

        // Create new session if needed (reusing any in-flight creation promise)
        if (createNewSession) {
          let createPromise = inFlightCreateRef.current
          if (!createPromise) {
            createPromise = createNewSession('Collaborative Painting', 800, 600).finally(() => {
              if (inFlightCreateRef.current === createPromise) {
                inFlightCreateRef.current = null
              }
            })
            inFlightCreateRef.current = createPromise
          }
          const newSessionId = await createPromise
          if (!cancelled && newSessionId) {
            setSessionId(newSessionId)
            // Only persist guest session locally for anonymous users
            if (!effectiveIsSignedIn) {
              setCurrentGuestSession(newSessionId)
            }
          }
        }
      } catch (error) {
        if (import.meta.env.DEV) {
          console.error('Failed to create/join session:', error)
        }
      }
    }

    void initSession()
    return () => {
      cancelled = true
    }
  }, [createNewSession, sessionId, effectiveIsSignedIn, isSignedIn, authReady, checkoutSessionId])

  // Whether the page was opened with ?session=. Unknown (null) on the server
  // and during hydration so both render the same neutral placeholder.
  const [hasSessionParam, setHasSessionParam] = useState<boolean | null>(null)
  useEffect(() => {
    setHasSessionParam(new URLSearchParams(window.location.search).has('session'))
  }, [])

  // Surface an error instead of spinning forever if session load/creation hangs
  // (backend unreachable, session creation failed, etc.)
  const [loadTimedOut, setLoadTimedOut] = useState(false)
  useEffect(() => {
    if (sessionReady || sessionError) {
      setLoadTimedOut(false)
      return
    }
    const timer = setTimeout(() => setLoadTimedOut(true), 20000)
    return () => clearTimeout(timer)
  }, [sessionReady, sessionError])

  // Track the guest's current session in localStorage based on access
  useEffect(() => {
    if (!sessionId || effectiveIsSignedIn) return
    if (sessionStatus === 'ok' && !canEdit) {
      if (getCurrentGuestSession() === sessionId) {
        clearCurrentGuestSession()
      }
    } else if (sessionStatus === 'ok') {
      setCurrentGuestSession(sessionId)
      touchRecentGuestSession(sessionId, session?.name)
    } else if (sessionStatus === 'not_found' || sessionStatus === 'unauthorized') {
      if (getCurrentGuestSession() === sessionId) {
        clearCurrentGuestSession()
      }
      removeRecentGuestSession(sessionId)
    }
  }, [sessionId, sessionStatus, canEdit, effectiveIsSignedIn, session?.name])

  // Switch to another session (or null to create a fresh one) without a full page reload
  const switchToSession = useCallback((newSessionId: Id<'paintingSessions'> | null) => {
    try {
      const url = new URL(window.location.href)
      if (newSessionId) {
        url.searchParams.set('session', newSessionId)
        window.history.pushState({}, '', url.toString())
      } else {
        url.searchParams.delete('session')
        window.history.replaceState({}, '', url.toString())
      }
    } catch {
      // Ignore history errors in restricted contexts
    }
    setSessionId(newSessionId)
  }, [])

  // Follow browser Back/Forward across the entries pushed above
  useEffect(() => {
    const onPopState = () => {
      const params = new URLSearchParams(window.location.search)
      const target = params.get('session') as Id<'paintingSessions'> | null
      if (target) {
        consumeEditKeyFromWindowUrl(target)
        setSessionId((current) => (current === target ? current : target))
      }
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  // Leave the current session behind so a fresh painting is created
  const startNewPainting = useCallback(() => {
    clearCurrentGuestSession()
    switchToSession(null)
  }, [switchToSession])

  // Keep URL masked for guest-owned sessions; show for others and signed-in users
  useEffect(() => {
    if (!sessionId) return
    try {
      const url = new URL(window.location.href)
      if (currentUser.id) {
        if (url.searchParams.get('session') !== sessionId) {
          url.searchParams.set('session', sessionId)
          window.history.replaceState({}, '', url.toString())
        }
      } else {
        const hasGuestKey = getGuestKey(sessionId)
        if (hasGuestKey) {
          if (url.searchParams.has('session')) {
            url.searchParams.delete('session')
            window.history.replaceState({}, '', url.origin + url.pathname)
          }
        } else {
          if (url.searchParams.get('session') !== sessionId) {
            url.searchParams.set('session', sessionId)
            window.history.replaceState({}, '', url.toString())
          }
        }
      }
    } catch {
      // Ignore history errors in restricted contexts
    }
  }, [sessionId, currentUser.id])

  // Reset transient per-session state when switching sessions
  useEffect(() => {
    setHasLocalStrokes(false)
    setPendingUndoStrokeIds(new Set())
    setActiveLayerId(undefined)
    setActivePaintLayerId(null)
  }, [sessionId])

  const strokeThumbnailTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(
    () => () => {
      if (strokeThumbnailTimerRef.current) clearTimeout(strokeThumbnailTimerRef.current)
    },
    [],
  )

  const handleStrokeEnd = useCallback(() => {
    if (!canEdit) return
    setHasLocalStrokes(true)

    // Debounce thumbnail capture across rapid successive strokes
    if (strokeThumbnailTimerRef.current) clearTimeout(strokeThumbnailTimerRef.current)
    strokeThumbnailTimerRef.current = setTimeout(() => {
      strokeThumbnailTimerRef.current = null
      void generateThumbnail()
    }, 1000)
  }, [canEdit, generateThumbnail])

  const handleUndo = useCallback(async () => {
    if (!canEdit) return
    const canUndoLocally =
      hasLocalStrokes || lastStrokeInfo !== null || (rawStrokes && rawStrokes.length > 0)

    if (!canUndoLocally && (!undoRedoAvailability?.canUndo || isMutating)) return
    if (isMutating) return

    const now = Date.now()
    if (now - lastMutationTime.current < 100) return
    lastMutationTime.current = now

    setIsMutating(true)

    let lastStrokeId: string | null = null
    if (lastStrokeInfo) {
      lastStrokeId = lastStrokeInfo.id
      setPendingUndoStrokeIds((prev) => new Set(prev).add(lastStrokeId!))
    }

    try {
      const result = await undoLastStroke()
      if (result !== false) {
        if (hasLocalStrokes && (!rawStrokes || rawStrokes.length <= 1)) {
          setHasLocalStrokes(false)
        }
      }
    } finally {
      releaseMutationLock()
      if (lastStrokeId) {
        setPendingUndoStrokeIds((prev) => {
          const newSet = new Set(prev)
          newSet.delete(lastStrokeId)
          return newSet
        })
      }
    }
  }, [
    canEdit,
    hasLocalStrokes,
    lastStrokeInfo,
    rawStrokes,
    undoRedoAvailability?.canUndo,
    isMutating,
    undoLastStroke,
    releaseMutationLock,
  ])

  const handleRedo = useCallback(async () => {
    if (!canEdit) return
    if (!undoRedoAvailability?.canRedo || isMutating) return

    const now = Date.now()
    if (now - lastMutationTime.current < 100) return
    lastMutationTime.current = now

    setIsMutating(true)

    try {
      await redoLastStroke()
    } catch (error) {
      if (import.meta.env.DEV) {
        console.error('Failed to redo stroke:', error)
      }
    } finally {
      releaseMutationLock()
    }
  }, [canEdit, undoRedoAvailability?.canRedo, isMutating, redoLastStroke, releaseMutationLock])

  const handleClear = useCallback(async () => {
    if (!isOwner || isClearing) return
    setIsClearing(true)
    canvasRef.current?.clear()
    setHasLocalStrokes(false)
    if (sessionId) discardPendingStrokes(sessionId)

    try {
      await clearSession()
      void generateThumbnail()
    } catch (error) {
      if (import.meta.env.DEV) {
        console.error('Failed to clear session:', error)
      }
    } finally {
      setIsClearing(false)
    }
  }, [isOwner, isClearing, sessionId, clearSession, generateThumbnail])

  const handleExport = useCallback(() => {
    if (isExporting) return
    setIsExporting(true)
    try {
      const capture = canvasRef.current?.captureContent('export')
      if (capture) {
        if (isIOS()) {
          setExportCanvasDataUrl(capture.dataUrl)
          setShowExportModal(true)
        } else {
          downloadPngViaBlob(capture.dataUrl, buildExportFilename(session?.name))
        }

        if (canEdit) void generateThumbnail()
      }
    } finally {
      if (exportResetTimerRef.current) clearTimeout(exportResetTimerRef.current)
      exportResetTimerRef.current = setTimeout(() => {
        exportResetTimerRef.current = null
        setIsExporting(false)
      }, 600)
    }
  }, [isExporting, session?.name, canEdit, generateThumbnail])

  const toggleAdminPanel = useCallback(() => {
    setIsAdminPanelVisible((prev) => !prev)
  }, [])

  const handleBuyTokens = useCallback(() => {
    setShowPurchaseModal(true)
  }, [])

  const handleSignIn = useCallback(() => {
    if (!authDisabled) {
      setShowAuthModal(true)
    }
  }, [authDisabled])

  const handleImageUpload = useCallback(() => {
    if (!canEdit) return
    const dims = canvasRef.current?.getDimensions()
    setUploadCanvasDimensions(
      dims && dims.width > 0 && dims.height > 0 ? dims : undefined,
    )
    setShowImageUpload(true)
  }, [canEdit])

  const handleImageUploaded = useCallback((imageId: Id<'uploadedImages'>) => {
    setShowImageUpload(false)
    setActiveLayerId(imageId)
    setSelectedTool('transform')
  }, [])

  const handleAIGenerate = useCallback(() => {
    if (!canEdit) return
    if (!effectiveIsSignedIn) {
      handleSignIn()
      return
    }
    setShowAIGeneration(true)
  }, [canEdit, effectiveIsSignedIn, handleSignIn])

  const handleBackgroundRemoval = useCallback(() => {
    if (!canEdit) return
    if (!effectiveIsSignedIn) {
      handleSignIn()
      return
    }
    setShowBackgroundRemoval(true)
  }, [canEdit, effectiveIsSignedIn, handleSignIn])

  const handleAIGenerationComplete = useCallback(
    async (imageUrl: string, storageId: Id<'_storage'>) => {
      if (!sessionId || !canEdit) return

      const img = new Image()
      img.crossOrigin = 'anonymous'

      img.onload = async () => {
        try {
          await new Promise((resolve) => setTimeout(resolve, 100))

          let canvasDimensions = canvasRef.current?.getDimensions()
          if (!canvasDimensions || canvasDimensions.width === 0 || canvasDimensions.height === 0) {
            await new Promise((resolve) => setTimeout(resolve, 200))
            canvasDimensions = canvasRef.current?.getDimensions()
          }
          if (!canvasDimensions || canvasDimensions.width === 0 || canvasDimensions.height === 0) {
            canvasDimensions = {
              width: window.innerWidth,
              height: window.innerHeight,
            }
          }

          if (import.meta.env.DEV) {
            console.log('[PaintingView] Adding AI image with dimensions:', {
              imageWidth: img.width,
              imageHeight: img.height,
              canvasWidth: canvasDimensions.width,
              canvasHeight: canvasDimensions.height,
              imageNaturalWidth: img.naturalWidth,
              imageNaturalHeight: img.naturalHeight,
            })
          }

          const newImageId = await addAIGeneratedImage({
            storageId,
            width: img.naturalWidth || img.width,
            height: img.naturalHeight || img.height,
            canvasWidth: canvasDimensions.width,
            canvasHeight: canvasDimensions.height,
          })
          if (newImageId) {
            setActiveLayerId(newImageId)
          }

          setShowAIGeneration(false)
          setSelectedTool('transform')
        } catch (error) {
          if (import.meta.env.DEV) {
            console.error('Failed to add AI-generated image:', error)
          }
        }
      }

      img.onerror = (e) => {
        if (import.meta.env.DEV) {
          console.error('Failed to load generated image from URL:', imageUrl, e)
        }
        setShowAIGeneration(false)
        setSelectedTool('brush')
      }

      img.src = imageUrl
    },
    [sessionId, canEdit, addAIGeneratedImage],
  )

  const handleToolChange = useCallback(
    (tool: string) => {
      if (!canEdit) return
      setSelectedTool(tool)
      if (tool === 'upload') {
        handleImageUpload()
      }
    },
    [canEdit, handleImageUpload],
  )

  // Keyboard listeners for undo/redo, tool shortcuts, and admin panel
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      // Block canvas shortcuts whenever any modal dialog is open
      const hasOpenModal =
        showImageUpload ||
        showAIGeneration ||
        showBackgroundRemoval ||
        showMergeTwo ||
        showExportModal ||
        showPurchaseModal ||
        showAuthModal ||
        Boolean(sessionError) ||
        document.querySelector('[role="dialog"][aria-modal="true"]') !== null
      if (hasOpenModal) return

      const target = event.target
      const isEditable =
        target instanceof Element &&
        (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) ||
          (target instanceof HTMLElement && target.isContentEditable) ||
          target.closest('[contenteditable="true"]') !== null)

      const key = event.key.toLowerCase()

      // Undo/Redo shortcuts (editors only)
      if (canEdit && (event.ctrlKey || event.metaKey) && !event.altKey && !isEditable) {
        if (key === 'z' && !event.shiftKey) {
          event.preventDefault()
          void handleUndo()
          return
        } else if ((key === 'z' && event.shiftKey) || (key === 'y' && !event.shiftKey)) {
          event.preventDefault()
          void handleRedo()
          return
        }
      }

      // Tool shortcuts (when not typing in an editable field; editors only)
      if (canEdit && !event.ctrlKey && !event.metaKey && !event.altKey && !isEditable) {
        switch (key) {
          case 'b':
            event.preventDefault()
            setSelectedTool('brush')
            break
          case 'e':
            event.preventDefault()
            setSelectedTool('eraser')
            break
          case 'h':
            event.preventDefault()
            setSelectedTool('transform')
            break
          case 'u':
            event.preventDefault()
            setSelectedTool('upload')
            handleImageUpload()
            break
          case 'g':
            event.preventDefault()
            setSelectedTool('ai')
            handleAIGenerate()
            break
          case 'i':
            event.preventDefault()
            setSelectedTool('inpaint')
            break
        }
      }

      // Admin panel toggle (Ctrl+Shift+A) - only when admin features are enabled
      if (adminFeaturesEnabled && event.ctrlKey && event.shiftKey && key === 'a') {
        event.preventDefault()
        toggleAdminPanel()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [
    canEdit,
    toggleAdminPanel,
    adminFeaturesEnabled,
    handleImageUpload,
    handleAIGenerate,
    handleUndo,
    handleRedo,
    showImageUpload,
    showAIGeneration,
    showBackgroundRemoval,
    showMergeTwo,
    showExportModal,
    showPurchaseModal,
    showAuthModal,
    sessionError,
  ])

  // Keep activeLayerId initialized and valid after any layer (paint, image, or AI) is deleted
  useEffect(() => {
    if (layers.length === 0) return
    const activeExists = activeLayerId ? layers.some((l) => l.id === activeLayerId) : false
    if (!activeExists) {
      const fallback = layers.find((l) => l.type === 'paint') ?? layers[0]
      if (fallback) {
        if (import.meta.env.DEV) {
          console.log('[PaintingView] Updating activeLayerId to fallback:', fallback.id)
        }
        setActiveLayerId(fallback.id)
        if (fallback.type === 'paint') {
          setActivePaintLayerId(fallback.id)
        }
      }
    }
  }, [layers, activeLayerId])

  // Handle layer operations
  const handleLayerVisibilityChange = useCallback(
    async (layerId: string, visible: boolean) => {
      if (!canEdit) return
      if (import.meta.env.DEV) {
        console.log('[PaintingView] handleLayerVisibilityChange called', { layerId, visible })
      }
      try {
        const paintLayer = paintLayers?.find((layer) => layer._id === layerId)
        if (paintLayer) {
          await updatePaintLayer({
            layerId: paintLayer._id,
            visible,
          })
          canvasRef.current?.forceRedraw?.()
          return
        }

        const uploadedImage = uploadedImages.find((img) => img._id === layerId)
        if (uploadedImage) {
          await updateImageTransform(uploadedImage._id, { opacity: visible ? 1 : 0 })
          return
        }

        const aiImage = aiImages.find((img) => img._id === layerId)
        if (aiImage) {
          await updateAIImageTransform(aiImage._id, { opacity: visible ? 1 : 0 })
          return
        }

        if (import.meta.env.DEV) {
          console.warn('[PaintingView] Layer not found for visibility toggle', { layerId, visible })
        }
      } catch (err) {
        if (import.meta.env.DEV) {
          console.error('[PaintingView] Error toggling layer visibility', { layerId, visible, err })
        }
      }
    },
    [
      canEdit,
      uploadedImages,
      aiImages,
      paintLayers,
      updateImageTransform,
      updateAIImageTransform,
      updatePaintLayer,
    ],
  )

  const handleLayerDelete = useCallback(
    async (layerId: string) => {
      // Deleting layers/images is owner-only (the backend enforces it too)
      if (!isOwner) return

      const pickFallbackAfterDelete = () => {
        if (activeLayerId !== layerId) return
        const remaining = layers.filter((l) => l.id !== layerId)
        const fallback = remaining.find((l) => l.type === 'paint') ?? remaining[0]
        setActiveLayerId(fallback?.id)
        if (fallback?.type === 'paint') {
          setActivePaintLayerId(fallback.id)
        }
      }

      const paintLayer = paintLayers?.find((layer) => layer._id === layerId)
      if (paintLayer) {
        const paintLayersCount = paintLayers?.length || 0
        if (paintLayersCount <= 1) {
          if (import.meta.env.DEV) {
            console.log('[PaintingView] Cannot delete the last paint layer')
          }
          return
        }

        try {
          await deletePaintLayer(paintLayer._id)
          pickFallbackAfterDelete()
        } catch (error) {
          if (import.meta.env.DEV) {
            console.error('[PaintingView] Error deleting paint layer:', error)
          }
        }
        return
      }

      const uploadedImage = uploadedImages.find((img) => img._id === layerId)
      if (uploadedImage) {
        try {
          await deleteImage(uploadedImage._id)
          pickFallbackAfterDelete()
        } catch (error) {
          if (import.meta.env.DEV) {
            console.error('[PaintingView] Error deleting image:', error)
          }
        }
        return
      }

      const aiImage = aiImages.find((img) => img._id === layerId)
      if (aiImage) {
        try {
          await deleteAIImage(aiImage._id)
          pickFallbackAfterDelete()
        } catch (error) {
          if (import.meta.env.DEV) {
            console.error('[PaintingView] Error deleting AI image:', error)
          }
        }
      } else if (import.meta.env.DEV) {
        console.warn('[PaintingView] Layer not found for deletion:', layerId)
      }
    },
    [
      isOwner,
      activeLayerId,
      layers,
      uploadedImages,
      aiImages,
      paintLayers,
      deleteImage,
      deletePaintLayer,
      deleteAIImage,
    ],
  )

  const handleLayerReorder = useCallback(
    async (layerId: string, newOrder: number) => {
      if (!sessionId || !canEdit) return

      const maxOrder = Math.max(0, layers.length - 1)
      const clampedOrder = Math.max(0, Math.min(newOrder, maxOrder))

      await reorderLayer(layerId, clampedOrder)
      canvasRef.current?.forceRedraw?.()
    },
    [sessionId, canEdit, layers, reorderLayer],
  )

  const commitLayerOpacity = useCallback(
    async (layerId: string, nextOpacity: number) => {
      if (!canEdit) return
      const paintLayer = paintLayers?.find((layer) => layer._id === layerId)
      if (paintLayer) {
        await updatePaintLayer({
          layerId: paintLayer._id,
          opacity: nextOpacity,
        })
        canvasRef.current?.forceRedraw?.()
        return
      }

      const uploadedImage = uploadedImages.find((img) => img._id === layerId)
      if (uploadedImage) {
        await updateImageTransform(uploadedImage._id, { opacity: nextOpacity })
        return
      }

      const aiImage = aiImages.find((img) => img._id === layerId)
      if (aiImage) {
        await updateAIImageTransform(aiImage._id, { opacity: nextOpacity })
      }
    },
    [
      canEdit,
      uploadedImages,
      aiImages,
      paintLayers,
      updateImageTransform,
      updateAIImageTransform,
      updatePaintLayer,
    ],
  )

  const commitLayerOpacityRef = useRef(commitLayerOpacity)
  useEffect(() => {
    commitLayerOpacityRef.current = commitLayerOpacity
  }, [commitLayerOpacity])
  const opacityThrottleRef = useRef<
    Map<string, { lastSent: number; pending?: number; timer?: ReturnType<typeof setTimeout> }>
  >(new Map())

  useEffect(() => {
    const map = opacityThrottleRef.current
    return () => {
      for (const entry of map.values()) {
        if (entry.timer) clearTimeout(entry.timer)
      }
      map.clear()
    }
  }, [])

  // Throttle layer opacity writes to at most ~12 Hz (leading + trailing) so
  // dragging a layer opacity slider doesn't spam 60 Convex mutations/sec.
  const handleLayerOpacityChange = useCallback(
    (layerId: string, nextOpacity: number) => {
      if (!canEdit) return
      const THROTTLE_MS = 80
      const now = Date.now()
      const map = opacityThrottleRef.current
      let entry = map.get(layerId)
      if (!entry) {
        entry = { lastSent: 0 }
        map.set(layerId, entry)
      }

      const elapsed = now - entry.lastSent
      if (elapsed >= THROTTLE_MS) {
        if (entry.timer) {
          clearTimeout(entry.timer)
          entry.timer = undefined
        }
        entry.pending = undefined
        entry.lastSent = now
        void commitLayerOpacityRef.current(layerId, nextOpacity)
      } else {
        entry.pending = nextOpacity
        if (!entry.timer) {
          entry.timer = setTimeout(() => {
            const current = map.get(layerId)
            if (!current) return
            current.timer = undefined
            if (current.pending !== undefined) {
              const val = current.pending
              current.pending = undefined
              current.lastSent = Date.now()
              void commitLayerOpacityRef.current(layerId, val)
            }
          }, THROTTLE_MS - elapsed)
        }
      }
    },
    [canEdit],
  )

  const handleMergeTwo = useCallback(() => {
    if (!canEdit) return
    if (!effectiveIsSignedIn) {
      handleSignIn()
      return
    }
    setShowMergeTwo(true)
  }, [canEdit, effectiveIsSignedIn, handleSignIn])

  const handleActiveLayerChange = useCallback(
    (layerId: string) => {
      setActiveLayerId(layerId)
      const layer = layers.find((l) => l.id === layerId)
      if (layer && layer.type === 'paint') {
        setActivePaintLayerId(layerId)
      }
    },
    [layers],
  )

  // Handle creating new paint layer (pick the lowest unused "Layer N")
  const handleCreatePaintLayer = useCallback(async () => {
    if (!sessionId || !canEdit) return

    const usedNames = new Set((paintLayers ?? []).map((l) => l.name.trim()))
    let nextNumber = 1
    while (usedNames.has(`Layer ${nextNumber}`)) {
      nextNumber += 1
    }
    const newLayerName = `Layer ${nextNumber}`

    const layerId = await createPaintLayer(newLayerName)

    if (layerId) {
      setActiveLayerId(layerId)
      setActivePaintLayerId(layerId)
    }
  }, [sessionId, canEdit, paintLayers, createPaintLayer])

  const isAnyModalOpen =
    showImageUpload ||
    showAIGeneration ||
    showBackgroundRemoval ||
    showMergeTwo ||
    showExportModal ||
    showPurchaseModal ||
    showAuthModal ||
    Boolean(sessionError)

  return (
    <ClipboardProvider isAIModalOpen={showAIGeneration} isAnyModalOpen={isAnyModalOpen}>
      <PaintingEditorProvider value={editor}>
        <div className="relative w-full h-full overflow-hidden bg-gray-50">
          {/* Button to toggle Admin Panel - only shown when admin features are enabled */}
          {adminFeaturesEnabled && (
            <button
              type="button"
              onClick={toggleAdminPanel}
              className="absolute top-2 right-28 z-50 bg-black/90 backdrop-blur-md border border-white/20 hover:bg-black/80 text-white font-bold py-1 px-2 rounded text-xs"
              title="Toggle Admin Panel (Ctrl+Shift+A)"
              aria-label={`${isAdminPanelVisible ? 'Hide' : 'Show'} admin panel (Ctrl+Shift+A)`}
            >
              {isAdminPanelVisible ? 'Hide' : 'Show'} Admin
            </button>
          )}

          {validSessionId ? (
            // key forces a remount on session switch so per-session canvas state resets by contract
            <KonvaCanvas
              key={validSessionId}
              ref={canvasRef}
              sessionId={validSessionId}
              canEdit={canEdit}
              color={color}
              size={size}
              opacity={opacity}
              colorMode={colorMode}
              layers={layers}
              selectedTool={selectedTool}
              activeLayerId={activeLayerId}
              activePaintLayerId={activePaintLayerId}
              onImageUploaded={handleImageUploaded}
              // perfect-freehand options
              smoothing={brushSettings.smoothing}
              thinning={brushSettings.thinning}
              streamline={brushSettings.streamline}
              easing={LINEAR_EASING}
              startTaper={brushSettings.startTaper}
              startCap={startCap}
              endTaper={brushSettings.endTaper}
              endCap={endCap}
              onStrokeEnd={handleStrokeEnd}
            />
          ) : (
            <div className="absolute inset-0 flex items-center justify-center bg-gray-100">
              {!sessionError &&
                (loadTimedOut ? (
                  <div className="text-center max-w-sm px-4">
                    <div className="text-gray-800 text-lg font-semibold mb-2">
                      This is taking longer than expected
                    </div>
                    <p className="text-gray-600 text-sm mb-4">
                      We couldn&apos;t {sessionId ? 'load' : 'create'} the painting session. Check
                      your connection and try again.
                    </p>
                    <div className="flex items-center justify-center gap-2">
                      <button
                        type="button"
                        className="px-3 py-2 bg-blue-600 hover:bg-blue-700 rounded text-white text-sm"
                        onClick={() => window.location.reload()}
                      >
                        Try again
                      </button>
                      <button
                        type="button"
                        className="px-3 py-2 bg-gray-200 hover:bg-gray-300 rounded text-gray-800 text-sm"
                        onClick={startNewPainting}
                      >
                        Start a new painting
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="text-center">
                    <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-600 mx-auto mb-4"></div>
                    <p className="text-gray-600">
                      {sessionId || hasSessionParam
                        ? 'Loading session...'
                        : hasSessionParam === false
                          ? 'Creating painting session...'
                          : 'Loading...'}
                    </p>
                  </div>
                ))}
            </div>
          )}

          {/* Persistent "changes aren't saving" banner (auth expiry / network) */}
          <SyncStatusBanner />

          {/* Presence strip + connection indicator — visible to all users */}
          {validSessionId && (
            <PresenceStrip
              presence={presence}
              currentUser={currentUser}
              selfPresenceId={selfPresenceId}
              connectionStatus={connectionStatus}
              readOnly={!canEdit}
            />
          )}

          <TokenDisplay
            className={`absolute right-4 z-40 rounded-lg bg-white/90 px-3 py-2 text-gray-900 shadow backdrop-blur-sm ${
              adminFeaturesEnabled ? 'top-24' : 'top-4'
            }`}
            isPurchaseOpen={showPurchaseModal}
            onPurchaseOpenChange={setShowPurchaseModal}
            onSignIn={handleSignIn}
          />

          {adminFeaturesEnabled && (
            <ErrorBoundary label="Admin overlays" fallback={null}>
              <Suspense fallback={null}>
                <SessionInfo
                  sessionId={sessionId}
                  userCount={
                    activeCollaborators(presence, currentUser.id, selfPresenceId, adminPresenceNow)
                      .length + 1
                  }
                  currentUser={currentUser}
                />
                <P2PStatus
                  isConnected={isP2PConnected}
                  connectionMode={connectionMode}
                  liveStore={p2pLiveStore}
                  className="absolute bottom-2 left-2 z-10"
                />
                {/* Debug panel - only in development and when admin features are enabled */}
                {import.meta.env.DEV && (
                  <P2PDebugPanel
                    isConnected={isP2PConnected}
                    connectionMode={connectionMode}
                    liveStore={p2pLiveStore}
                  />
                )}
              </Suspense>
            </ErrorBoundary>
          )}

          <ToolPanel
            sessionId={sessionId}
            color={color}
            size={size}
            opacity={opacity}
            onColorChange={setColor}
            onSizeChange={setSize}
            onOpacityChange={setOpacity}
            onUndo={handleUndo}
            onRedo={handleRedo}
            onClear={handleClear}
            onExport={handleExport}
            isClearing={isClearing}
            isExporting={isExporting}
            onNewCanvas={startNewPainting}
            onOpenSession={switchToSession}
            onImageUpload={handleImageUpload}
            onAIGenerate={handleAIGenerate}
            onBackgroundRemoval={handleBackgroundRemoval}
            onMergeTwo={handleMergeTwo}
            selectedTool={selectedTool}
            onToolChange={handleToolChange}
            layers={layers}
            activeLayerId={activeLayerId}
            onActiveLayerChange={handleActiveLayerChange}
            onLayerVisibilityChange={handleLayerVisibilityChange}
            onLayerReorder={handleLayerReorder}
            onLayerDelete={handleLayerDelete}
            onLayerOpacityChange={handleLayerOpacityChange}
            onCreatePaintLayer={handleCreatePaintLayer}
            colorMode={colorMode}
            onColorModeChange={setColorMode}
            brushSettings={brushSettings}
            onBrushSettingsChange={setBrushSettings}
            canUndo={
              canEdit &&
              (hasLocalStrokes ||
                lastStrokeInfo !== null ||
                (undoRedoAvailability?.canUndo ?? false)) &&
              !isMutating
            }
            canRedo={canEdit && (undoRedoAvailability?.canRedo ?? false) && !isMutating}
            canEdit={sessionReady ? canEdit : false}
            sessionLoading={!sessionReady && !sessionError}
            isOwner={sessionReady ? isOwner : false}
            isAuthModalOpen={showAuthModal}
            onAuthModalOpenChange={setShowAuthModal}
          />

          <Modal
            isOpen={Boolean(sessionError)}
            onClose={startNewPainting}
            dismissible={false}
            titleId="session-error-title"
            zIndexClassName="z-[200]"
            backdropClassName="bg-black/80"
            panelClassName="bg-black/90 border border-white/20 rounded-lg p-6 text-center max-w-sm w-full"
          >
            {sessionError === 'not_found' ? (
              <>
                <h2 id="session-error-title" className="text-white text-lg font-semibold mb-2">
                  This painting no longer exists
                </h2>
                <div className="text-white/70 text-sm mb-4">
                  It may have been deleted, or the link may be incomplete or mistyped.
                </div>
              </>
            ) : (
              <>
                <h2 id="session-error-title" className="text-white text-lg font-semibold mb-2">
                  This session is private
                </h2>
                <div className="text-white/70 text-sm mb-4">
                  Only the owner can view it unless it&apos;s shared publicly. If it&apos;s yours,
                  sign in to open it.
                </div>
              </>
            )}
            <div className="flex items-center justify-center gap-2">
              {sessionError === 'unauthorized' && (
                <button
                  type="button"
                  className="px-3 py-2 bg-blue-600 hover:bg-blue-700 rounded text-white text-sm"
                  onClick={() => {
                    // Come back to this (private) session after signing in
                    const here = window.location.pathname + window.location.search
                    window.location.href = `/login?redirect=${encodeURIComponent(here)}`
                  }}
                >
                  Sign in
                </button>
              )}
              <button
                type="button"
                className="px-3 py-2 bg-white/10 hover:bg-white/20 border border-white/20 rounded text-white text-sm"
                onClick={startNewPainting}
              >
                Start a new painting
              </button>
            </div>
          </Modal>

          {showImageUpload && (
            <ErrorBoundary
              label="Image Upload"
              onReset={() => {
                setShowImageUpload(false)
                setSelectedTool('brush')
              }}
            >
              <Suspense fallback={null}>
                <ImageUploadModal
                  sessionId={sessionId}
                  onImageUploaded={handleImageUploaded}
                  onClose={() => {
                    setShowImageUpload(false)
                    setSelectedTool('brush')
                  }}
                  canvasWidth={uploadCanvasDimensions?.width}
                  canvasHeight={uploadCanvasDimensions?.height}
                />
              </Suspense>
            </ErrorBoundary>
          )}

          {showAIGeneration && sessionId && (
            <AIGenerationModalWrapper
              sessionId={sessionId}
              canvasRef={canvasRef}
              onClose={() => {
                setShowAIGeneration(false)
                setSelectedTool('brush')
              }}
              onGenerationComplete={handleAIGenerationComplete}
              layers={layers}
              strokes={strokes}
              onBuyTokens={handleBuyTokens}
              onSignIn={handleSignIn}
            />
          )}

          {showBackgroundRemoval && sessionId && (
            <BackgroundRemovalModalWrapper
              sessionId={sessionId}
              canvasRef={canvasRef}
              onClose={() => {
                setShowBackgroundRemoval(false)
                setSelectedTool('brush')
              }}
              onRemovalComplete={handleAIGenerationComplete}
              layers={layers}
              activeLayerId={activeLayerId || undefined}
              onBuyTokens={handleBuyTokens}
              onSignIn={handleSignIn}
            />
          )}

          {showMergeTwo && sessionId && (
            <ErrorBoundary
              label="Merge Two Layers"
              onReset={() => {
                setShowMergeTwo(false)
                setSelectedTool('brush')
              }}
            >
              <Suspense fallback={null}>
                <MergeTwoModal
                  isOpen={showMergeTwo}
                  onClose={() => {
                    setShowMergeTwo(false)
                    setSelectedTool('brush')
                  }}
                  sessionId={sessionId}
                  layers={layers}
                  onMergeComplete={handleAIGenerationComplete}
                  onBuyTokens={handleBuyTokens}
                  onSignIn={handleSignIn}
                />
              </Suspense>
            </ErrorBoundary>
          )}

          {/* Admin Panel - only rendered when admin features are enabled and toggled on */}
          {adminFeaturesEnabled && isAdminPanelVisible && (
            <ErrorBoundary label="Admin Panel" onReset={toggleAdminPanel}>
              <Suspense fallback={null}>
                <AdminPanel
                  isVisible={isAdminPanelVisible}
                  onClose={toggleAdminPanel}
                  size={size}
                  onSizeChange={setSize}
                  smoothing={brushSettings.smoothing}
                  onSmoothingChange={(value) =>
                    setBrushSettings((prev) => ({ ...prev, smoothing: value }))
                  }
                  thinning={brushSettings.thinning}
                  onThinningChange={(value) =>
                    setBrushSettings((prev) => ({ ...prev, thinning: value }))
                  }
                  streamline={brushSettings.streamline}
                  onStreamlineChange={(value) =>
                    setBrushSettings((prev) => ({ ...prev, streamline: value }))
                  }
                  startTaper={brushSettings.startTaper}
                  onStartTaperChange={(value) =>
                    setBrushSettings((prev) => ({ ...prev, startTaper: value }))
                  }
                  endTaper={brushSettings.endTaper}
                  onEndTaperChange={(value) =>
                    setBrushSettings((prev) => ({ ...prev, endTaper: value }))
                  }
                />
              </Suspense>
            </ErrorBoundary>
          )}

          {/* Export modal for iOS devices */}
          {showExportModal && (
            <ErrorBoundary label="Export dialog" onReset={() => setShowExportModal(false)}>
              <Suspense fallback={null}>
                <ExportModal
                  isOpen={showExportModal}
                  onClose={() => setShowExportModal(false)}
                  canvasDataUrl={exportCanvasDataUrl}
                  defaultFilename={buildExportFilename(session?.name)}
                />
              </Suspense>
            </ErrorBoundary>
          )}
        </div>
      </PaintingEditorProvider>
    </ClipboardProvider>
  )
}
