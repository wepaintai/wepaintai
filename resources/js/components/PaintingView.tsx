import React, { Suspense, lazy, useRef, useState, useEffect, useCallback, useMemo } from 'react'
import { useAuthState } from '../lib/auth'
import { KonvaCanvas, CanvasRef } from './KonvaCanvas'
import { ToolPanel, Layer } from './ToolPanel'
import { type BrushSettings } from './BrushSettingsModal'
import { PresenceStrip, activeCollaborators } from './PresenceStrip'
import { SyncStatusBanner } from './SyncStatusBanner'
import { discardPendingStrokes } from '../lib/syncStatus'
import { buildExportFilename } from '../utils/exportFilename'
import { TokenDisplay } from './TokenDisplay'
import { useConnectionStatus } from '../hooks/useConnectionStatus'
import { shouldShowAdminFeatures } from '../utils/environment'
import { isIOS } from '../utils/device'
import type { Id } from '../lib/types'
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

// Wrapper component for background removal modal
function BackgroundRemovalModalWrapper({ 
  sessionId, 
  canvasRef, 
  onClose, 
  onRemovalComplete,
  layers,
  activeLayerId
}: {
  sessionId: Id<"paintingSessions">
  canvasRef: React.RefObject<CanvasRef | null>
  onClose: () => void
  onRemovalComplete: (imageUrl: string, storageId: Id<"_storage">) => void
  layers: Layer[]
  activeLayerId?: string
}) {
  const [canvasData, setCanvasData] = useState<string>('')
  const [isLoading, setIsLoading] = useState(true)
  
  useEffect(() => {
    let cancelled = false
    let innerTimer: ReturnType<typeof setTimeout> | undefined

    const captureCanvas = () => {
      if (cancelled || !canvasRef.current) return
      canvasRef.current.forceRedraw()

      innerTimer = setTimeout(() => {
        if (cancelled || !canvasRef.current) return
        const data = canvasRef.current.captureContent('processing')?.dataUrl || ''
        setCanvasData(data)
        setIsLoading(false)
      }, 200)
    }
    
    const timer = setTimeout(captureCanvas, 500)
    return () => {
      cancelled = true
      clearTimeout(timer)
      if (innerTimer !== undefined) clearTimeout(innerTimer)
    }
  }, [canvasRef])
  
  return (
    <Suspense fallback={null}>
      <BackgroundRemovalModal
        isOpen={!isLoading}
        onClose={onClose}
        sessionId={sessionId}
        canvasDataUrl={canvasData}
        layers={layers}
        activeLayerId={activeLayerId || undefined}
        onRemovalComplete={onRemovalComplete}
      />
    </Suspense>
  )
}

// Wrapper component to handle canvas data capture with proper timing
function AIGenerationModalWrapper({ 
  sessionId, 
  canvasRef, 
  onClose, 
  onGenerationComplete,
  layers,
  strokes 
}: {
  sessionId: Id<"paintingSessions">
  canvasRef: React.RefObject<CanvasRef | null>
  onClose: () => void
  onGenerationComplete: (imageUrl: string, storageId: Id<"_storage">) => void
  layers: Layer[]
  strokes: any[]
}) {
  const [canvasData, setCanvasData] = useState<string>('')
  const [dimensions, setDimensions] = useState({ width: 800, height: 600 })
  const hasContentRef = useRef(
    (strokes && strokes.length > 0) ||
      layers.some((layer) => layer.type === 'image' || layer.type === 'ai-image')
  )

  // Capture the canvas snapshot once when the modal opens instead of
  // re-encoding a full PNG on every collaborator stroke while the modal is open.
  useEffect(() => {
    if (!hasContentRef.current) {
      setCanvasData('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=')
      return
    }

    let cancelled = false
    let innerTimer: ReturnType<typeof setTimeout> | undefined
    let retryTimer: ReturnType<typeof setTimeout> | undefined

    const captureCanvas = () => {
      if (cancelled || !canvasRef.current) return
      canvasRef.current.forceRedraw()

      innerTimer = setTimeout(() => {
        if (cancelled || !canvasRef.current) return
        const data = canvasRef.current.captureContent('processing')?.dataUrl || ''
        const dims = canvasRef.current.getDimensions() || { width: 800, height: 600 }
        setCanvasData(data)
        setDimensions(dims)

        if (!data) {
          retryTimer = setTimeout(() => {
            if (cancelled) return
            const retryData = canvasRef.current?.captureContent('processing')?.dataUrl || ''
            if (retryData) {
              setCanvasData(retryData)
            }
          }, 500)
        }
      }, 200)
    }

    const timer = setTimeout(captureCanvas, 500)
    return () => {
      cancelled = true
      clearTimeout(timer)
      if (innerTimer !== undefined) clearTimeout(innerTimer)
      if (retryTimer !== undefined) clearTimeout(retryTimer)
    }
  }, [canvasRef])
  
  return (
    <Suspense fallback={null}>
      <AIGenerationModal
        isOpen={true}
        onClose={onClose}
        sessionId={sessionId}
        canvasDataUrl={canvasData}
        canvasWidth={dimensions.width}
        canvasHeight={dimensions.height}
        onGenerationComplete={onGenerationComplete}
      />
    </Suspense>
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
  const { isSignedIn, isLoaded, isAuthDisabled: authDisabled } = useAuthState()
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
  const brushSettingsLoadedRef = useRef(false)
  useEffect(() => {
    try {
      const saved = localStorage.getItem('brushSettings')
      if (saved) setBrushSettings({ ...DEFAULT_BRUSH_SETTINGS, ...JSON.parse(saved) })
    } catch (e) {
      console.error('Failed to parse saved brush settings:', e)
    }
  }, [])

  // Save brush settings to localStorage when they change. Skip the mount run
  // so the defaults never overwrite saved settings before they are restored.
  useEffect(() => {
    if (!brushSettingsLoadedRef.current) {
      brushSettingsLoadedRef.current = true
      return
    }
    try {
      localStorage.setItem('brushSettings', JSON.stringify(brushSettings))
    } catch {
      // Quota exceeded / private mode: settings just won't persist
    }
  }, [brushSettings])

  // Cap settings are kept constant
  const startCap = true
  const endCap = true

  const [sessionId, setSessionId] = useState<Id<"paintingSessions"> | null>(null)
  const [showImageUpload, setShowImageUpload] = useState(false)
  const [showAIGeneration, setShowAIGeneration] = useState(false)
  const [showBackgroundRemoval, setShowBackgroundRemoval] = useState(false)
  const [showMergeTwo, setShowMergeTwo] = useState(false)
  const [showExportModal, setShowExportModal] = useState(false)
  const [exportCanvasDataUrl, setExportCanvasDataUrl] = useState<string>('')
  const [selectedTool, setSelectedTool] = useState('brush')
  const [activeLayerId, setActiveLayerId] = useState<string | undefined>(undefined)
  // Check if admin features should be shown based on environment
  const adminFeaturesEnabled = shouldShowAdminFeatures()
  const [isAdminPanelVisible, setIsAdminPanelVisible] = useState(adminFeaturesEnabled)
  
  // Mutation state to prevent concurrent operations
  const [isMutating, setIsMutating] = useState(false)
  const lastMutationTime = useRef(0)
  // Busy states so async action buttons disable instead of eating clicks
  const [isClearing, setIsClearing] = useState(false)
  const [isExporting, setIsExporting] = useState(false)

  // Keep isMutating true through the undo/redo rate-limit window so the
  // buttons' disabled state matches the guard instead of eating clicks
  const releaseMutationLock = useCallback(() => {
    const remaining = lastMutationTime.current + 100 - Date.now()
    if (remaining > 0) {
      setTimeout(() => setIsMutating(false), remaining)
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

  // Fingerprint rendered canvas content so idle 30s thumbnail ticks skip stage capture
  // Layer/image mutations (move, scale, rotate, opacity, visibility, reorder) don't bump
  // session.lastModified, so their rendered state is part of the fingerprint.
  const thumbnailContentKey = useMemo(() => {
    const layerKey = layers
      .map((l) => `${l.id}/${l.visible ? 1 : 0}/${l.opacity}/${l.order}`)
      .join(',')
    const imageKey = [...uploadedImages, ...aiImages]
      .map(
        (img) =>
          `${img._id}/${img.url ?? ''}/${img.x}/${img.y}/${img.scale}/${img.scaleX ?? ''}/${img.scaleY ?? ''}/${img.rotation}/${img.opacity}`,
      )
      .join(',')
    return `${rawStrokes.length}:${session?.lastModified ?? 0}|${layerKey}|${imageKey}`
  }, [rawStrokes.length, session?.lastModified, layers, uploadedImages, aiImages])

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
    if (process.env.NODE_ENV === 'development') {
      initP2PLogger();
    }
  }, []);

  // Set active paint layer when layers are loaded
  useEffect(() => {
    if (paintLayers && paintLayers.length > 0 && !activePaintLayerId) {
      setActivePaintLayerId(paintLayers[0]._id)
    }
  }, [paintLayers, activePaintLayerId])

  // Keep active paint layer valid after deletions
  useEffect(() => {
    if (!paintLayers) return
    const currentIds = new Set(paintLayers.map(pl => pl._id))
    if (activePaintLayerId && !currentIds.has(activePaintLayerId as Id<"paintLayers">)) {
      const fallback = paintLayers[0]
      if (fallback) {
        setActivePaintLayerId(fallback._id)
      }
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

  // Create a new session or join existing one on mount
  // Wait until auth state is loaded (unless auth is disabled)
  useEffect(() => {
    const initSession = async () => {
      try {
        // Check if there's a session ID in the URL
        const urlParams = new URLSearchParams(window.location.search)
        const existingSessionId = urlParams.get('session') as Id<"paintingSessions"> | null
        
        if (existingSessionId) {
          consumeEditKeyFromWindowUrl(existingSessionId)
          // Use session from URL; it's recorded as the guest's current session
          // only once access is confirmed (see effect below)
          setSessionId(existingSessionId)
          return
        }

        // No URL param: resume this device's guest session — for guests
        // directly, and for signed-in users when they hold its guest key
        // (they painted as a guest and just signed in; usePaintingSession
        // claims the session for their account once it loads). Signed-in
        // users without the key start fresh.
        const stored = getCurrentGuestSession() as Id<"paintingSessions"> | null
        if (stored) {
          if (!effectiveIsSignedIn) {
            setSessionId(stored)
            return
          }
          if (isSignedIn && getGuestKey(stored)) {
            setSessionId(stored)
            return
          }
          // Signed-in without the key: the pointer can't be claimed by this
          // account, so drop it rather than resurrecting it on every load
          clearCurrentGuestSession()
        }

        // Create new session if needed
        if (createNewSession) {
          const newSessionId = await createNewSession('Collaborative Painting', 800, 600)
          if (newSessionId) {
            setSessionId(newSessionId)
            // Only persist guest session locally for anonymous users
            if (!effectiveIsSignedIn) {
              setCurrentGuestSession(newSessionId)
            }
          }
        }
      } catch (error) {
        console.error('Failed to create/join session:', error)
        // Don't set a fallback session ID - let the UI handle the loading state
      }
    }
    
    // Only run if we don't have a session yet and auth is ready
    const authReady = authDisabled || isLoaded
    if (sessionId === null && authReady) {
      initSession()
    }
  }, [createNewSession, sessionId, effectiveIsSignedIn, isSignedIn, isLoaded, authDisabled])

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

  // Track the guest's current session in localStorage based on access:
  // record it once confirmed accessible, and forget it when the session is
  // private or deleted so reloads and "new canvas" don't resurrect it.
  // A view-only visit (public link without edit access) is never recorded as
  // the current session, so the guest's next visit doesn't reopen a canvas
  // they can't paint on.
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

  // Switch to another session (or null to create a fresh one) without a full
  // page reload: update the URL via history and let React state drive the swap.
  // Opening a concrete session pushes a history entry so Back returns to the
  // previous canvas instead of exiting the app; the null/new-canvas case keeps
  // replaceState (a fresh session id gets written over it once created).
  const switchToSession = useCallback((newSessionId: Id<"paintingSessions"> | null) => {
    try {
      const url = new URL(window.location.href)
      if (newSessionId) {
        url.searchParams.set('session', newSessionId)
        window.history.pushState(window.history.state, '', url.toString())
      } else {
        url.searchParams.delete('session')
        window.history.replaceState(window.history.state, '', url.toString())
      }
    } catch {}
    setSessionId(newSessionId)
  }, [])

  // Follow browser Back/Forward across the entries pushed above. Entries
  // without a session param are ambiguous (guest-owned URLs are masked), so
  // only concrete session ids are followed.
  useEffect(() => {
    const onPopState = () => {
      const params = new URLSearchParams(window.location.search)
      const target = params.get('session') as Id<"paintingSessions"> | null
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
        // Signed-in: show session param
        if (url.searchParams.get('session') !== sessionId) {
          url.searchParams.set('session', sessionId)
          window.history.replaceState(window.history.state, '', url.toString())
        }
      } else {
        // Guest: mask only if this is their own session (they have the guest key)
        const hasGuestKey = getGuestKey(sessionId as any)
        if (hasGuestKey) {
          // Owner (guest): mask
          if (url.searchParams.has('session')) {
            url.searchParams.delete('session')
            window.history.replaceState(window.history.state, '', url.origin + url.pathname)
          }
        } else {
          // Non-owner guest (e.g., public shared): show session param
          if (url.searchParams.get('session') !== sessionId) {
            url.searchParams.set('session', sessionId)
            window.history.replaceState(window.history.state, '', url.toString())
          }
        }
      }
    } catch {}
  }, [sessionId, currentUser.id])

  // Reset transient per-session state when switching sessions
  useEffect(() => {
    setHasLocalStrokes(false)
    setPendingUndoStrokeIds(new Set())
    setActiveLayerId(undefined)
    setActivePaintLayerId(null)
  }, [sessionId])

  const strokeThumbnailTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => {
    if (strokeThumbnailTimerRef.current) clearTimeout(strokeThumbnailTimerRef.current)
  }, [])

  const handleStrokeEnd = useCallback(() => {
    if (!canEdit) return
    // Mark that we have at least one local stroke in this session
    setHasLocalStrokes(true)

    // Debounce thumbnail capture across rapid successive strokes
    if (strokeThumbnailTimerRef.current) clearTimeout(strokeThumbnailTimerRef.current)
    strokeThumbnailTimerRef.current = setTimeout(() => {
      strokeThumbnailTimerRef.current = null
      generateThumbnail()
    }, 1000)
  }, [canEdit, generateThumbnail])

  // Prune optimistic pendingUndoStrokeIds once the server stroke list no longer
  // contains them (avoids briefly flashing the undone stroke before refetch finishes).
  useEffect(() => {
    setPendingUndoStrokeIds((prev) => {
      if (prev.size === 0) return prev
      const liveIds = new Set(rawStrokes.map((s) => s._id))
      let changed = false
      const next = new Set<string>()
      for (const id of prev) {
        if (liveIds.has(id as Id<'strokes'>)) {
          next.add(id)
        } else {
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [rawStrokes])

  const handleUndo = useCallback(async () => {
    if (!canEdit) return
    // Skip the undoRedoAvailability check if we know we have strokes
    // This avoids waiting for the query on first undo
    const canUndoLocally = hasLocalStrokes || lastStrokeInfo !== null || (rawStrokes && rawStrokes.length > 0)
    
    // Check if we can undo before attempting
    if (!canUndoLocally && (!undoRedoAvailability?.canUndo || isMutating)) return
    if (isMutating) return
    
    // Rate limit to prevent too many concurrent mutations
    const now = Date.now()
    if (now - lastMutationTime.current < 100) return
    lastMutationTime.current = now
    
    setIsMutating(true)
    
    // Optimistic update: immediately hide the last stroke
    let lastStrokeId: string | null = null
    
    // Use the pre-computed lastStrokeInfo for O(1) access
    if (lastStrokeInfo) {
      lastStrokeId = lastStrokeInfo.id
      
      // Add to pending undo set for immediate visual feedback
      setPendingUndoStrokeIds(prev => new Set(prev).add(lastStrokeId!))
    }
    
    let succeeded = false
    try {
      // undoLastStroke never throws — it reports failures to the sync banner
      // and returns false — so check the return value instead of catching.
      const result = await undoLastStroke()
      if (result !== false) {
        succeeded = true
        // Success - the stroke will be removed from rawStrokes automatically
        // If we were relying solely on local flag before server queries caught up, clear it now
        if (hasLocalStrokes && (!rawStrokes || rawStrokes.length <= 1)) {
          setHasLocalStrokes(false)
        }
      }
    } finally {
      releaseMutationLock()
      // Only restore immediately on failure; on success wait for rawStrokes to drop it.
      if (!succeeded && lastStrokeId) {
        setPendingUndoStrokeIds(prev => {
          const newSet = new Set(prev)
          newSet.delete(lastStrokeId)
          return newSet
        })
      }
    }
  }, [canEdit, hasLocalStrokes, lastStrokeInfo, rawStrokes, undoRedoAvailability?.canUndo, isMutating, undoLastStroke, releaseMutationLock])

  const handleRedo = useCallback(async () => {
    if (!canEdit) return
    // Check if we can redo before attempting
    if (!undoRedoAvailability?.canRedo || isMutating) return
    
    // Rate limit to prevent too many concurrent mutations
    const now = Date.now()
    if (now - lastMutationTime.current < 100) return
    lastMutationTime.current = now
    
    setIsMutating(true)
    
    try {
      await redoLastStroke()
    } catch (error) {
      console.error('Failed to redo stroke:', error)
      // The UI will automatically update based on the query state
    } finally {
      releaseMutationLock()
    }
  }, [canEdit, undoRedoAvailability?.canRedo, isMutating, redoLastStroke, releaseMutationLock])

  const handleClear = useCallback(async () => {
    if (!isOwner || isClearing) return
    setIsClearing(true)
    // Clear local canvas immediately for responsiveness
    canvasRef.current?.clear()
    setHasLocalStrokes(false)
    // Drop this session's queued failed strokes too — otherwise a
    // post-recovery replay would resurrect them onto the cleared canvas.
    if (sessionId) discardPendingStrokes(sessionId)

    // Clear the session in the backend
    try {
      await clearSession()
    } catch (error) {
      console.error('Failed to clear session:', error)
    } finally {
      setIsClearing(false)
    }
  }, [isOwner, isClearing, sessionId, clearSession])

  const handleExport = useCallback(() => {
    if (isExporting) return
    setIsExporting(true)
    try {
      const capture = canvasRef.current?.captureContent('export')
      if (capture) {
        // On iOS, show the export modal instead of direct download
        if (isIOS()) {
          setExportCanvasDataUrl(capture.dataUrl)
          setShowExportModal(true)
        } else {
          // Non-iOS devices: use direct download
          const link = document.createElement('a')
          link.download = `${buildExportFilename(session?.name)}.png`
          link.href = capture.dataUrl
          link.click()
        }

        // Generate thumbnail after export (editors only)
        if (canEdit) generateThumbnail()
      }
    } finally {
      // Capture is synchronous; hold the busy state briefly so a double-click
      // can't trigger a second download
      setTimeout(() => setIsExporting(false), 600)
    }
  }, [isExporting, session?.name, canEdit, generateThumbnail])

  const toggleAdminPanel = useCallback(() => {
    setIsAdminPanelVisible(prev => !prev)
  }, [])

  const handleImageUpload = useCallback(() => {
    if (!canEdit) return
    setShowImageUpload(true)
  }, [canEdit])

  const handleImageUploaded = useCallback((imageId: Id<"uploadedImages">) => {
    // console.log('Image uploaded:', imageId)
    setShowImageUpload(false)
    // Automatically select the newly uploaded image layer
    setActiveLayerId(imageId)
    // Switch to transform tool to position/resize the new image
    setSelectedTool('transform')
  }, [])

  const handleAIGenerate = useCallback(() => {
    if (!canEdit) return
    setShowAIGeneration(true)
  }, [canEdit])
  
  const handleBackgroundRemoval = useCallback(() => {
    if (!canEdit) return
    setShowBackgroundRemoval(true)
  }, [canEdit])

  const handleAIGenerationComplete = useCallback(async (imageUrl: string, storageId: Id<"_storage">) => {
    if (!sessionId || !canEdit) return
    
    // Add the generated image to the canvas
    // console.log('handleAIGenerationComplete called with URL:', imageUrl)
    // console.log('URL type:', typeof imageUrl)
    // console.log('URL length:', imageUrl.length)
    
    // Create an image element to get dimensions
    const img = new Image()
    img.crossOrigin = 'anonymous'
    
    img.onload = async () => {
      try {
        // Small delay to ensure canvas is fully rendered and dimensions are available
        await new Promise(resolve => setTimeout(resolve, 100))
        
        // Get canvas dimensions with better fallback handling
        let canvasDimensions = canvasRef.current?.getDimensions()
        
        // If dimensions are still 0 or undefined, wait a bit more
        if (!canvasDimensions || canvasDimensions.width === 0 || canvasDimensions.height === 0) {
          await new Promise(resolve => setTimeout(resolve, 200))
          canvasDimensions = canvasRef.current?.getDimensions()
        }
        
        // Final fallback to viewport size if still no dimensions
        if (!canvasDimensions || canvasDimensions.width === 0 || canvasDimensions.height === 0) {
          canvasDimensions = {
            width: window.innerWidth,
            height: window.innerHeight
          }
        }
        
        // Debug: Log dimensions being sent
        console.log('[PaintingView] Adding AI image with dimensions:', {
          imageWidth: img.width,
          imageHeight: img.height,
          canvasWidth: canvasDimensions.width,
          canvasHeight: canvasDimensions.height,
          imageNaturalWidth: img.naturalWidth,
          imageNaturalHeight: img.naturalHeight,
        })
        
        // Add the AI-generated image to Convex
        // (session, guest key and edit key are filled in by the editor context)
        const newImageId = await addAIGeneratedImage({
          // The server derives the layer URL from the blob
          storageId,
          width: img.naturalWidth || img.width,
          height: img.naturalHeight || img.height,
          canvasWidth: canvasDimensions.width,
          canvasHeight: canvasDimensions.height,
        })
        // Automatically select the newly created AI image layer
        if (newImageId) {
          setActiveLayerId(newImageId)
        }
        
        // console.log('AI-generated image added to canvas')
        setShowAIGeneration(false)
        // Switch to transform tool to position/resize the new image
        setSelectedTool('transform')
      } catch (error) {
        console.error('Failed to add AI-generated image:', error)
      }
    }
    
    img.onerror = (e) => {
      console.error('Failed to load generated image from URL:', imageUrl)
      console.error('Error event:', e)
      setShowAIGeneration(false)
      setSelectedTool('brush')
    }
    
    img.src = imageUrl
  }, [sessionId, canEdit, addAIGeneratedImage])

  const handleToolChange = useCallback((tool: string) => {
    if (!canEdit) return
    setSelectedTool(tool)
    if (tool === 'upload') {
      handleImageUpload()
    }
  }, [canEdit, handleImageUpload])

  // Add keyboard listeners for tool shortcuts and admin panel
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      // Check if we're typing in an input field
      const isInputField = event.target instanceof Element && 
                          ['INPUT', 'TEXTAREA'].includes(event.target.tagName)
      
      // Undo/Redo shortcuts (editors only)
      if (canEdit && (event.ctrlKey || event.metaKey) && !isInputField) {
        if (event.key === 'z' && !event.shiftKey) {
          event.preventDefault()
          handleUndo()
          return
        } else if ((event.key === 'z' && event.shiftKey) || event.key === 'y') {
          event.preventDefault()
          handleRedo()
          return
        }
      }
      
      // Tool shortcuts (when not typing in an input field; editors only)
      if (canEdit && !event.ctrlKey && !event.metaKey && !event.altKey && !isInputField) {
        switch (event.key.toLowerCase()) {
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
      if (adminFeaturesEnabled && event.ctrlKey && event.shiftKey && event.key === 'A') {
        event.preventDefault()
        toggleAdminPanel()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [canEdit, toggleAdminPanel, adminFeaturesEnabled, handleImageUpload, handleAIGenerate, handleUndo, handleRedo])

  // Update activeLayerId when layers change (especially important for new sessions)
  useEffect(() => {
    // If no active layer is set and we have layers, select the first paint layer
    if (!activeLayerId && layers.length > 0) {
      const firstPaintLayer = layers.find(l => l.type === 'paint')
      if (firstPaintLayer) {
        console.log('[PaintingView] Setting initial activeLayerId to:', firstPaintLayer.id)
        setActiveLayerId(firstPaintLayer.id)
        setActivePaintLayerId(firstPaintLayer.id)
      }
    }
  }, [layers, activeLayerId])

  // Handle layer operations
  const handleLayerVisibilityChange = useCallback(async (layerId: string, visible: boolean) => {
    if (!canEdit) return
    console.log('[PaintingView] handleLayerVisibilityChange called', { layerId, visible })
    try {
      // Check if it's a paint layer
      const paintLayer = paintLayers?.find(layer => layer._id === layerId)
      if (paintLayer) {
        console.log('[PaintingView] Toggling paint layer visibility', { layerId, name: paintLayer.name, to: visible })
        await updatePaintLayer({
          layerId: paintLayer._id,
          visible,
        })
        console.log('[PaintingView] Paint layer visibility updated OK', { layerId, to: visible })
        // Force canvas redraw
        canvasRef.current?.forceRedraw?.()
        return
      }

      // Check if it's an uploaded image
      const uploadedImage = uploadedImages.find(img => img._id === layerId)
      if (uploadedImage) {
        console.log('[PaintingView] Toggling uploaded image visibility', { layerId, filename: uploadedImage.filename, to: visible })
        await updateImageTransform(uploadedImage._id, { opacity: visible ? 1 : 0 })
        console.log('[PaintingView] Uploaded image opacity updated OK', { layerId, to: visible ? 1 : 0 })
        return
      }

      // Check if it's an AI image
      const aiImage = aiImages.find(img => img._id === layerId)
      if (aiImage) {
        console.log('[PaintingView] Toggling AI image visibility', { layerId, to: visible })
        await updateAIImageTransform(aiImage._id, { opacity: visible ? 1 : 0 })
        console.log('[PaintingView] AI image opacity updated OK', { layerId, to: visible ? 1 : 0 })
        return
      }

      console.warn('[PaintingView] Layer not found for visibility toggle', { layerId, visible })
    } catch (err) {
      console.error('[PaintingView] Error toggling layer visibility', { layerId, visible, err })
    }
  }, [canEdit, uploadedImages, aiImages, paintLayers, updateImageTransform, updateAIImageTransform, updatePaintLayer])

  const handleLayerDelete = useCallback(async (layerId: string) => {
    // Deleting layers/images is owner-only (the backend enforces it too)
    if (!isOwner) return
    // Check if it's a paint layer
    const paintLayer = paintLayers?.find(layer => layer._id === layerId)
    if (paintLayer) {
      // Prevent deleting the last paint layer
      const paintLayersCount = paintLayers?.length || 0
      if (paintLayersCount <= 1) {
        console.log('[PaintingView] Cannot delete the last paint layer')
        return
      }

      try {
        await deletePaintLayer(paintLayer._id)
      } catch (error) {
        console.error('[PaintingView] Error deleting paint layer:', error)
      }
      return
    }

    // Check if it's an uploaded image
    const uploadedImage = uploadedImages.find(img => img._id === layerId)
    if (uploadedImage) {
      await deleteImage(uploadedImage._id)
      return
    }

    // Check if it's an AI image
    const aiImage = aiImages.find(img => img._id === layerId)
    if (aiImage) {
      try {
        await deleteAIImage(aiImage._id)
      } catch (error) {
        console.error('[PaintingView] Error deleting AI image:', error)
      }
    } else {
      console.warn('[PaintingView] Layer not found for deletion:', layerId)
    }
  }, [isOwner, uploadedImages, aiImages, paintLayers, deleteImage, deletePaintLayer, deleteAIImage])

  const handleLayerReorder = useCallback(async (layerId: string, newOrder: number) => {
    if (!sessionId || !canEdit) return

    // Clamp newOrder to valid range
    const maxOrder = layers.length - 1
    const clampedOrder = Math.max(0, Math.min(newOrder, maxOrder))

    // Use the unified reorderLayer mutation
    await reorderLayer(layerId, clampedOrder)

    // Force canvas redraw to reflect new layer order
    canvasRef.current?.forceRedraw?.()
  }, [sessionId, canEdit, layers, reorderLayer])

  const commitLayerOpacity = useCallback(async (layerId: string, nextOpacity: number) => {
    if (!canEdit) return
    const paintLayer = paintLayers?.find(layer => layer._id === layerId)
    if (paintLayer) {
      await updatePaintLayer({
        layerId: paintLayer._id,
        opacity: nextOpacity,
      })
      canvasRef.current?.forceRedraw?.()
      return
    }

    const uploadedImage = uploadedImages.find(img => img._id === layerId)
    if (uploadedImage) {
      await updateImageTransform(uploadedImage._id, { opacity: nextOpacity })
      return
    }

    const aiImage = aiImages.find(img => img._id === layerId)
    if (aiImage) {
      await updateAIImageTransform(aiImage._id, { opacity: nextOpacity })
    }
  }, [canEdit, uploadedImages, aiImages, paintLayers, updateImageTransform, updateAIImageTransform, updatePaintLayer])

  const commitLayerOpacityRef = useRef(commitLayerOpacity)
  useEffect(() => {
    commitLayerOpacityRef.current = commitLayerOpacity
  }, [commitLayerOpacity])
  const opacityThrottleRef = useRef<Map<string, { lastSent: number; pending?: number; timer?: ReturnType<typeof setTimeout> }>>(new Map())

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
  const handleLayerOpacityChange = useCallback((layerId: string, nextOpacity: number) => {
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
  }, [canEdit])

  const handleMergeTwo = useCallback(() => {
    if (canEdit) setShowMergeTwo(true)
  }, [canEdit])

  const handleActiveLayerChange = useCallback((layerId: string) => {
    setActiveLayerId(layerId)
    const layer = layers.find(l => l.id === layerId)
    if (layer && layer.type === 'paint') {
      setActivePaintLayerId(layerId)
    }
  }, [layers])

  // Handle creating new paint layer
  const handleCreatePaintLayer = useCallback(async () => {
    if (!sessionId || !canEdit) return

    // Generate a name for the new layer
    const paintLayerCount = paintLayers?.filter(l => l.name.startsWith('Layer')).length || 0
    const newLayerName = `Layer ${paintLayerCount + 2}` // +2 because we already have Layer 1

    const layerId = await createPaintLayer(newLayerName)

    // Set the new layer as active
    if (layerId) {
      setActiveLayerId(layerId)
      setActivePaintLayerId(layerId)
    }
  }, [sessionId, canEdit, paintLayers, createPaintLayer])

  return (
    <ClipboardProvider isAIModalOpen={showAIGeneration}>
      <PaintingEditorProvider value={editor}>
      <div className="relative w-full h-full bg-gray-50">
      {/* Button to toggle Admin Panel - only shown when admin features are enabled */}
      {adminFeaturesEnabled && (
        <>
          <button 
            onClick={toggleAdminPanel} 
            className="absolute top-2 right-28 z-50 bg-black/90 backdrop-blur-md border border-white/20 hover:bg-black/80 text-white font-bold py-1 px-2 rounded text-xs"
            title="Toggle Admin Panel (Ctrl+Shift+A)"
            aria-label={`${isAdminPanelVisible ? 'Hide' : 'Show'} admin panel (Ctrl+Shift+A)`}
          >
            {isAdminPanelVisible ? 'Hide' : 'Show'} Admin
          </button>
          
        </>
      )}

      {validSessionId ? (
        // key forces a remount on session switch so per-session canvas state
        // (pendingStrokes, imageMasks, konvaImages) resets by contract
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
          {!sessionError && (loadTimedOut ? (
            <div className="text-center max-w-sm px-4">
              <div className="text-gray-800 text-lg font-semibold mb-2">This is taking longer than expected</div>
              <p className="text-gray-600 text-sm mb-4">
                We couldn't {sessionId ? 'load' : 'create'} the painting session. Check your connection and try again.
              </p>
              <div className="flex items-center justify-center gap-2">
                <button
                  className="px-3 py-2 bg-blue-600 hover:bg-blue-700 rounded text-white text-sm"
                  onClick={() => window.location.reload()}
                >
                  Try again
                </button>
                <button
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
              <p className="text-gray-600">{sessionId || hasSessionParam ? 'Loading session...' : hasSessionParam === false ? 'Creating painting session...' : 'Loading...'}</p>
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
      />
      {adminFeaturesEnabled && (
        <Suspense fallback={null}>
          <SessionInfo
            sessionId={sessionId}
            userCount={activeCollaborators(presence, currentUser.id, selfPresenceId).length + 1}
            currentUser={currentUser}
          />
          <P2PStatus
            isConnected={isP2PConnected}
            connectionMode={connectionMode}
            liveStore={p2pLiveStore}
            className="absolute bottom-2 left-2 z-10"
          />
          {/* Debug panel - only in development and when admin features are enabled */}
          {process.env.NODE_ENV === 'development' && (
            <P2PDebugPanel
              isConnected={isP2PConnected}
              connectionMode={connectionMode}
              liveStore={p2pLiveStore}
            />
          )}
        </Suspense>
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
        canUndo={canEdit && ((hasLocalStrokes || lastStrokeInfo !== null || (undoRedoAvailability?.canUndo ?? false))) && !isMutating}
        canRedo={canEdit && (undoRedoAvailability?.canRedo ?? false) && !isMutating}
        canEdit={sessionReady ? canEdit : true}
        isOwner={sessionReady ? isOwner : true}
      />
      {sessionError && (
        <div className="fixed inset-0 z-[200] flex items-center justify-center bg-black/80">
          <div className="bg-black/90 border border-white/20 rounded-lg p-6 text-center max-w-sm">
            {sessionError === 'not_found' ? (
              <>
                <div className="text-white text-lg font-semibold mb-2">This painting no longer exists</div>
                <div className="text-white/70 text-sm mb-4">It may have been deleted, or the link may be incomplete or mistyped.</div>
              </>
            ) : (
              <>
                <div className="text-white text-lg font-semibold mb-2">This session is private</div>
                <div className="text-white/70 text-sm mb-4">Only the owner can view it unless it’s shared publicly. If it’s yours, sign in to open it.</div>
              </>
            )}
            <div className="flex items-center justify-center gap-2">
              {sessionError === 'unauthorized' && (
                <button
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
                className="px-3 py-2 bg-white/10 hover:bg-white/20 border border-white/20 rounded text-white text-sm"
                onClick={startNewPainting}
              >
                Start a new painting
              </button>
            </div>
          </div>
        </div>
      )}
      {showImageUpload && (
        <Suspense fallback={null}>
          <ImageUploadModal
            sessionId={sessionId}
            onImageUploaded={handleImageUploaded}
            onClose={(uploaded) => {
              setShowImageUpload(false)
              if (!uploaded) {
                setSelectedTool('brush')
              }
            }}
            canvasWidth={canvasRef.current?.getDimensions().width}
            canvasHeight={canvasRef.current?.getDimensions().height}
          />
        </Suspense>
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
        />
      )}
      {showMergeTwo && sessionId && (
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
          />
        </Suspense>
      )}
      {/* Admin Panel - only rendered when admin features are enabled */}
      {adminFeaturesEnabled && isAdminPanelVisible && (
        <Suspense fallback={null}>
          <AdminPanel
            isVisible={isAdminPanelVisible}
            onClose={toggleAdminPanel}
            size={size}
            onSizeChange={setSize}
            smoothing={brushSettings.smoothing}
            onSmoothingChange={(value) => setBrushSettings(prev => ({ ...prev, smoothing: value }))}
            thinning={brushSettings.thinning}
            onThinningChange={(value) => setBrushSettings(prev => ({ ...prev, thinning: value }))}
            streamline={brushSettings.streamline}
            onStreamlineChange={(value) => setBrushSettings(prev => ({ ...prev, streamline: value }))}
            startTaper={brushSettings.startTaper}
            onStartTaperChange={(value) => setBrushSettings(prev => ({ ...prev, startTaper: value }))}
            startCap={startCap}
            onStartCapChange={() => {}} // Cap settings are constant for now
            endTaper={brushSettings.endTaper}
            onEndTaperChange={(value) => setBrushSettings(prev => ({ ...prev, endTaper: value }))}
            endCap={endCap}
            onEndCapChange={() => {}} // Cap settings are constant for now
          />
        </Suspense>
      )}

      {/* Export modal for iOS devices */}
      {showExportModal && (
        <Suspense fallback={null}>
          <ExportModal
            isOpen={showExportModal}
            onClose={() => setShowExportModal(false)}
            canvasDataUrl={exportCanvasDataUrl}
            defaultFilename={buildExportFilename(session?.name)}
          />
        </Suspense>
      )}
    </div>
      </PaintingEditorProvider>
      </ClipboardProvider>
  )
}
