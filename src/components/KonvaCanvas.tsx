import React, {
  useRef,
  useEffect,
  useState,
  useCallback,
  useMemo,
  useSyncExternalStore,
  forwardRef,
  useImperativeHandle,
  memo,
} from 'react'
import { Stage, Layer, Path, Image as KonvaImage, Circle, Text, Group, Arc, Transformer, Line } from 'react-konva'
import Konva from 'konva'
import type { Stroke, UserPresence } from '../hooks/usePaintingSession'
import {
  createExternalValue,
  useRemoteCursors,
  useRemoteStrokes,
  type ExternalValue,
  type P2PLiveStore,
} from '../lib/webrtc/p2pLiveStore'
import { usePaintingEditor, type PaintLayerDoc } from '../context/PaintingEditorContext'
import { Id } from '../../convex/_generated/dataModel'
import { compareLayers, type Layer as LayerType } from './ToolPanel'
import { useMutation } from 'convex/react'
import { api } from '../../convex/_generated/api'
import { shouldShowAdminFeatures } from '../utils/environment'
import { uploadImageFile, validateImageFile } from '../utils/imageUpload'
import { useClipboardContext } from '../context/ClipboardContext'
import {
  calculateCaptureDimensions,
  getCapturePreset,
  getRasterExportPixelRatio,
  type CanvasCapturePreset,
  type CanvasCaptureResult,
} from '../utils/canvasCapture'
import { installUnloadGuard, registerUnsavedWorkCounter } from '../lib/unsavedChanges'
import { reportSyncFailure, reportSyncSuccess } from '../lib/syncStatus'
import { reconcilePendingStrokes } from '../utils/pendingStrokes'
import {
  IDENTITY_EASING,
  getCachedRainbowSegments,
  getCachedStrokePath,
  getRainbowColor,
  type StrokeOptions,
} from '../utils/strokePathCache'

interface Point {
  x: number
  y: number
  pressure?: number
}

interface LocalStroke {
  points: Point[]
  color: string
  size: number
  opacity?: number
  id?: string
  isPending?: boolean
  isLive?: boolean
  isEraser?: boolean
  colorMode?: 'solid' | 'rainbow'
  targetLayerId?: string
  simulatePressure?: boolean
}

type StrokeGeometryOptions = Omit<StrokeOptions, 'size' | 'last' | 'simulatePressure'>

const EMPTY_LIVE_POINTS: readonly Point[] = []
const CAPTURE_OVERLAY_NAME = 'capture-overlay'
const MIN_LOCAL_BRUSH_SIZE = 0.5
const MAX_LOCAL_BRUSH_SIZE = 2000

const RAINBOW_CURSOR_ANGLES = Array.from({ length: 12 }, (_, i) => ({
  index: i,
  rotation: i * 30,
  color: getRainbowColor(i / 12),
}))

function effectiveLayerScale(scaleX: number, scaleY: number): number {
  const eff = Math.sqrt(Math.abs(scaleX * scaleY))
  return Number.isFinite(eff) && eff > 1e-3 ? eff : 1
}

function toLocalBrushSize(stageSize: number, scaleX: number, scaleY: number): number {
  const scaled = stageSize / effectiveLayerScale(scaleX, scaleY)
  if (!Number.isFinite(scaled)) return stageSize
  return Math.max(MIN_LOCAL_BRUSH_SIZE, Math.min(MAX_LOCAL_BRUSH_SIZE, scaled))
}

/**
 * Detect whether a persisted stroke contains real pen pressure variation
 * (mouse and touch strokes emit constant values such as 0.5 or 1.0).
 */
function hasRealPressure(points: readonly Point[]): boolean {
  let min = Number.POSITIVE_INFINITY
  let max = Number.NEGATIVE_INFINITY
  let count = 0
  for (let i = 0; i < points.length; i++) {
    const p = points[i].pressure
    if (typeof p === 'number' && Number.isFinite(p) && p > 0) {
      if (p < min) min = p
      if (p > max) max = p
      count++
      if (count >= 2 && max - min > 1e-3) {
        return true
      }
    }
  }
  return false
}

/**
 * Exact blank-canvas check directly on the thumbnail canvas (<=400x400) via
 * Uint32Array so thin strokes are never averaged away into false-blank whites.
 */
function isCanvasAllWhite(source: HTMLCanvasElement): boolean {
  if (source.width <= 0 || source.height <= 0) return true
  const ctx = source.getContext('2d')
  if (!ctx) return false
  const data = ctx.getImageData(0, 0, source.width, source.height).data
  const pixels32 = new Uint32Array(data.buffer, data.byteOffset, data.byteLength >>> 2)
  for (let i = 0; i < pixels32.length; i++) {
    if (pixels32[i] !== 0xffffffff) {
      return false
    }
  }
  return true
}

const RainbowSegmentsPath = memo(function RainbowSegmentsPath({
  idPrefix,
  points,
  size,
  opacity,
  name,
  cacheable = true,
  simulatePressure,
}: {
  idPrefix: string
  points: readonly Point[]
  size: number
  opacity: number
  name?: string
  cacheable?: boolean
  simulatePressure?: boolean
}) {
  const segments = getCachedRainbowSegments(points, size, cacheable, simulatePressure)
  if (segments.length === 0) return null
  return (
    <>
      {segments.map((seg) => (
        <Path
          key={`${idPrefix}-${seg.keyOffset}`}
          name={name}
          data={seg.pathData}
          fill={seg.color}
          opacity={opacity}
          listening={false}
          perfectDrawEnabled={false}
        />
      ))}
    </>
  )
})

// Memoized stroke component that computes & caches its own path only when
// the stroke reference or brush geometry options actually change.
const StrokePath = memo(function StrokePath({
  stroke,
  geometryOptions,
}: {
  stroke: Stroke
  geometryOptions: StrokeGeometryOptions
}) {
  const simulatePressure = !hasRealPressure(stroke.points)

  if (stroke.colorMode === 'rainbow' && !stroke.isEraser) {
    return (
      <RainbowSegmentsPath
        idPrefix={stroke._id}
        points={stroke.points}
        size={stroke.brushSize}
        opacity={stroke.opacity}
        simulatePressure={simulatePressure}
        cacheable
      />
    )
  }

  const pathData = getCachedStrokePath(stroke.points, {
    ...geometryOptions,
    size: stroke.brushSize,
    last: true,
    simulatePressure,
  })
  if (!pathData) return null

  return (
    <Path
      data={pathData}
      fill={stroke.isEraser ? '#000000' : stroke.brushColor}
      opacity={stroke.isEraser ? 1 : stroke.opacity}
      globalCompositeOperation={stroke.isEraser ? 'destination-out' : 'source-over'}
      listening={false}
      perfectDrawEnabled={false}
    />
  )
}, (prev, next) =>
  prev.stroke === next.stroke && prev.geometryOptions === next.geometryOptions
)

const PersistedStrokes = memo(function PersistedStrokes({
  strokes,
  geometryOptions,
}: {
  strokes: readonly Stroke[]
  geometryOptions: StrokeGeometryOptions
}) {
  return (
    <>
      {strokes.map((stroke) => (
        <StrokePath key={stroke._id} stroke={stroke} geometryOptions={geometryOptions} />
      ))}
    </>
  )
})

const PendingLayerStrokes = memo(function PendingLayerStrokes({
  strokes,
  geometryOptions,
}: {
  strokes: readonly LocalStroke[]
  geometryOptions: StrokeGeometryOptions
}) {
  return (
    <>
      {strokes.map((pendingStroke) => {
        const strokeOpacity = pendingStroke.isEraser ? 1 : (pendingStroke.opacity ?? 1)
        if (pendingStroke.colorMode === 'rainbow' && !pendingStroke.isEraser && pendingStroke.points.length >= 2) {
          return (
            <RainbowSegmentsPath
              key={pendingStroke.id}
              idPrefix={pendingStroke.id || 'pending'}
              points={pendingStroke.points}
              size={pendingStroke.size}
              opacity={strokeOpacity}
              simulatePressure={pendingStroke.simulatePressure}
              cacheable
            />
          )
        }
        const pathData = getCachedStrokePath(pendingStroke.points, {
          ...geometryOptions,
          size: pendingStroke.size,
          last: true,
          simulatePressure: pendingStroke.simulatePressure,
        })
        if (!pathData) return null
        return (
          <Path
            key={pendingStroke.id}
            data={pathData}
            fill={pendingStroke.isEraser ? '#000000' : pendingStroke.color}
            opacity={strokeOpacity}
            globalCompositeOperation={pendingStroke.isEraser ? 'destination-out' : 'source-over'}
            listening={false}
            perfectDrawEnabled={false}
          />
        )
      })}
    </>
  )
})

/**
 * Isolated live stroke renderer subscribed to RAF-batched points so rapid
 * 120-240Hz pointermove events re-render only this leaf inside the active
 * layer's Group (preserving exact z-order, transforms, and eraser masks)
 * without re-rendering KonvaCanvas.
 */
const LiveLayerStroke = memo(function LiveLayerStroke({
  livePointsStore,
  idPrefix,
  selectedTool,
  color,
  colorMode,
  size,
  opacity,
  simulatePressure,
  geometryOptions,
}: {
  livePointsStore: ExternalValue<readonly Point[]>
  idPrefix: string
  selectedTool: string
  color: string
  colorMode: 'solid' | 'rainbow'
  size: number
  opacity: number
  simulatePressure: boolean
  geometryOptions: StrokeGeometryOptions
}) {
  const points = useSyncExternalStore(
    livePointsStore.subscribe,
    livePointsStore.get,
    () => EMPTY_LIVE_POINTS,
  )
  if (points.length === 0) return null

  const isEraser = selectedTool === 'eraser'
  if (!isEraser && colorMode === 'rainbow' && points.length >= 2) {
    return (
      <RainbowSegmentsPath
        idPrefix={idPrefix}
        name={CAPTURE_OVERLAY_NAME}
        points={points}
        size={size}
        opacity={opacity}
        simulatePressure={simulatePressure}
        cacheable={false}
      />
    )
  }

  const pathData = getCachedStrokePath(points, {
    ...geometryOptions,
    size,
    last: false,
    simulatePressure,
  })
  if (!pathData) return null

  return (
    <Path
      name={CAPTURE_OVERLAY_NAME}
      data={pathData}
      fill={isEraser ? '#000000' : color}
      opacity={isEraser ? 1 : opacity}
      listening={false}
      perfectDrawEnabled={false}
      globalCompositeOperation={isEraser ? 'destination-out' : 'source-over'}
    />
  )
})

/**
 * P2P remote live strokes. Subscribes to the live store itself so incoming
 * stroke packets re-render only this layer, not KonvaCanvas or PaintingView.
 */
const RemoteStrokesLayer = memo(function RemoteStrokesLayer({
  liveStore,
  width,
  height,
  getStrokePathData,
}: {
  liveStore: P2PLiveStore
  width: number
  height: number
  getStrokePathData: (stroke: LocalStroke) => { pathData: string }
}) {
  const remoteStrokes = useRemoteStrokes(liveStore)
  return (
    <>
      {Array.from(remoteStrokes.values()).map((remoteStroke) => {
        if (remoteStroke.points.length === 0) return null

        // Denormalize points from 0-1 to canvas coordinates
        const denormalizedPoints = remoteStroke.points.map(p => ({
          x: p.x * width,
          y: p.y * height,
          pressure: p.pressure
        }))

        const { pathData } = getStrokePathData({
          points: denormalizedPoints,
          color: remoteStroke.color,
          size: remoteStroke.size,
          opacity: 0.8, // Slightly transparent for preview
          isLive: true,
        })

        if (!pathData) return null

        return (
          <Path
            key={`${remoteStroke.peerId}:${remoteStroke.strokeId}`}
            data={pathData}
            fill={remoteStroke.color}
            opacity={0.8}
            listening={false}
            perfectDrawEnabled={false}
          />
        )
      })}
    </>
  )
})

/**
 * P2P remote cursors. Subscribes to the live store itself so incoming cursor
 * packets (up to ~30 Hz per peer) re-render only this layer.
 */
const RemoteCursorsLayer = memo(function RemoteCursorsLayer({
  liveStore,
  width,
  height,
  presence,
}: {
  liveStore: P2PLiveStore
  width: number
  height: number
  presence: ReadonlyArray<UserPresence>
}) {
  const remoteCursors = useRemoteCursors(liveStore)
  const presenceByPeerKey = useMemo(() => {
    const map = new Map<string, UserPresence>()
    for (const p of presence) {
      map.set(p.userName, p)
      if (p.userId) map.set(p.userId.toString(), p)
    }
    return map
  }, [presence])

  return (
    <>
      {Array.from(remoteCursors.entries()).map(([peerId, cursor]) => {
        const x = cursor.x * width
        const y = cursor.y * height

        const peer = presenceByPeerKey.get(peerId)
        const peerColor = peer?.userColor || '#666666'
        const peerName = peer?.userName || peerId.substring(0, 8)

        return (
          <Group key={peerId} x={x} y={y} listening={false}>
            <Circle
              radius={cursor.drawing ? 8 : 5}
              fill={peerColor}
              stroke={cursor.drawing ? '#000000' : '#FFFFFF'}
              strokeWidth={cursor.drawing ? 2 : 1}
              perfectDrawEnabled={false}
            />
            <Text
              text={peerName}
              fontSize={11}
              fontStyle="bold"
              fill="white"
              stroke={peerColor}
              strokeWidth={3}
              x={-20}
              y={-25}
              align="center"
              perfectDrawEnabled={false}
            />
          </Group>
        )
      })}
    </>
  )
})

interface KonvaCanvasProps {
  sessionId: Id<"paintingSessions"> | null
  canEdit?: boolean
  color: string
  size: number
  opacity: number
  colorMode?: 'solid' | 'rainbow'
  onStrokeEnd?: () => void
  layers: LayerType[]
  selectedTool?: string
  activeLayerId?: string
  activePaintLayerId?: string | null
  onImageUploaded?: (imageId: Id<"uploadedImages">) => void
  // perfect-freehand options
  smoothing?: number
  thinning?: number
  streamline?: number
  easing?: (t: number) => number
  startTaper?: number
  startCap?: boolean
  endTaper?: number
  endCap?: boolean
}

export interface CanvasRef {
  clear: () => void
  undo: () => void
  captureContent: (preset: CanvasCapturePreset) => CanvasCaptureResult | undefined
  getDimensions: () => { width: number; height: number }
  forceRedraw: () => void
}

const KonvaCanvasComponent = (props: KonvaCanvasProps, ref: React.Ref<CanvasRef>) => {
  const {
    sessionId,
    color,
    size,
    opacity,
    colorMode = 'solid',
    onStrokeEnd,
    layers,
    activePaintLayerId,
    selectedTool = 'brush',
    activeLayerId,
    onImageUploaded,
    // perfect-freehand options
    smoothing = 0.5,
    thinning = 0.5,
    streamline = 0.5,
    easing = IDENTITY_EASING,
    startTaper = 0,
    startCap = true,
    endTaper = 0,
    endCap = true,
  } = props

  const stageRef = useRef<Konva.Stage>(null)
  const drawingLayerRef = useRef<Konva.Layer>(null)
  const cursorGroupRef = useRef<Konva.Group>(null)
  const transformerRef = useRef<Konva.Transformer>(null)
  // Enclosing Group refs for attaching transformer & computing inverse pointer transforms
  const paintGroupRefs = useRef<Map<string, Konva.Group>>(new Map())
  const imageGroupRefs = useRef<Map<string, Konva.Group>>(new Map())
  const aiImageGroupRefs = useRef<Map<string, Konva.Group>>(new Map())

  const [isDrawing, setIsDrawing] = useState(false)
  const isDrawingRef = useRef(false)
  const activePointerIdRef = useRef<number | null>(null)
  const activePointerTypeRef = useRef<string>('mouse')
  const [activePointerType, setActivePointerType] = useState<string>('mouse')
  const activeStrokeLayerIdRef = useRef<string | null>(null)
  const [livePointsStore] = useState(() => createExternalValue<readonly Point[]>(EMPTY_LIVE_POINTS))
  const currentStrokeRef = useRef<Point[]>([])
  const currentStrokeIdRef = useRef<string | null>(null)
  const rafIdRef = useRef<number | null>(null)
  const [pendingStrokes, setPendingStrokes] = useState<Map<string, LocalStroke>>(new Map())
  const strokeEndedRef = useRef(false)
  const loadedImagesRef = useRef<Map<string, HTMLImageElement>>(new Map())
  const loadingImageIdsRef = useRef<Set<string>>(new Set())
  const activeImageIdsRef = useRef<Set<string>>(new Set())
  const isMountedRef = useRef(true)
  const containerRef = useRef<HTMLDivElement>(null)
  const [dimensions, setDimensions] = useState({ width: 0, height: 0 })
  const [konvaImages, setKonvaImages] = useState<Map<string, HTMLImageElement>>(new Map())
  // Map to track pending strokes by their temporary IDs to backend IDs
  const pendingStrokeIdsRef = useRef<Map<string, Id<"strokes"> | null>>(new Map())
  // Latest backend stroke ids, kept for resolvePendingStroke's race check
  const confirmedStrokeIdsRef = useRef<Set<string>>(new Set())

  const cancelPendingFrame = useCallback(() => {
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current)
      rafIdRef.current = null
    }
  }, [])

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
    }
  }, [])

  useEffect(() => () => cancelPendingFrame(), [cancelPendingFrame])

  const scheduleLiveStrokeFlush = useCallback(() => {
    if (rafIdRef.current !== null) return
    rafIdRef.current = requestAnimationFrame(() => {
      rafIdRef.current = null
      livePointsStore.set([...currentStrokeRef.current])
    })
  }, [livePointsStore])

  // Called when addStrokeToSession settles — possibly much later, after a
  // failed stroke has been queued and replayed. A backend id links the
  // optimistic stroke so the confirmation effect can clear it once the real
  // stroke arrives; undefined means the stroke was permanently dropped
  // (poison pill / clear-canvas discard), so remove the optimistic copy
  // instead of letting it render forever.
  const resolvePendingStroke = useCallback((tempId: string, strokeId: Id<"strokes"> | undefined) => {
    if (strokeId && !confirmedStrokeIdsRef.current.has(strokeId)) {
      pendingStrokeIdsRef.current.set(tempId, strokeId)
    } else {
      // Either dropped, or the backend stroke already arrived via the query
      // before this mapping landed (the confirmation effect can no longer
      // match it) — clear the optimistic copy now.
      pendingStrokeIdsRef.current.delete(tempId)
      setPendingStrokes(prev => {
        if (!prev.has(tempId)) return prev
        const map = new Map(prev)
        map.delete(tempId)
        return map
      })
    }
  }, [])

  // Imperatively position/show/hide the brush cursor Konva group so pointermove
  // never triggers a React re-render of the canvas.
  const updateCursorIndicator = useCallback((pt: Point | null) => {
    const group = cursorGroupRef.current
    if (!group) return
    if (pt) {
      group.position({ x: pt.x, y: pt.y })
      if (!group.visible()) group.visible(true)
    } else {
      if (!group.visible()) return
      group.visible(false)
    }
    group.getLayer()?.batchDraw()
  }, [])

  // Track canvas hover / modal state (via ref-backed shared context)
  const { setIsMouseOverCanvas, isAIModalOpenRef, isAnyModalOpenRef } = useClipboardContext()
  // Drag and drop state
  const [isDragOver, setIsDragOver] = useState(false)
  const [isUploading, setIsUploading] = useState(false)

  // Consume shared session, layer, image, and P2P state from the single editor
  // controller mounted in PaintingView (avoids duplicate subscriptions & side effects).
  const {
    canEdit: sessionCanEdit,
    guestKey,
    editKey,
    strokes,
    rawStrokes,
    presence,
    currentUser,
    selfPresenceId,
    addStrokeToSession,
    updateUserPresence,
    images,
    uploadedImages,
    aiImages,
    paintLayers: paintLayersData,
    updateImageTransform,
    updateAIImageTransform,
    updatePaintLayer: updatePaintLayerTransform,
    p2p: {
      isConnected: isP2PConnected,
      liveStore: p2pLiveStore,
      sendStrokePoint,
      sendCursorPosition,
    },
  } = usePaintingEditor()

  const effectiveCanEdit = props.canEdit ?? sessionCanEdit

  // Low-frequency clock for fallback Convex presence cursor staleness (avoids Date.now() during render)
  const [presenceNow, setPresenceNow] = useState<number>(0)
  useEffect(() => {
    if (isP2PConnected || presence.length === 0) return
    const initTimer = setTimeout(() => {
      setPresenceNow(Date.now())
    }, 0)
    const interval = setInterval(() => {
      setPresenceNow(Date.now())
    }, 5000)
    return () => {
      clearTimeout(initTimer)
      clearInterval(interval)
    }
  }, [isP2PConnected, presence.length])

  // Image upload: intent (+ secret token) -> POST /uploads/image -> commit
  const createUploadIntent = useMutation(api.images.createUploadIntent)
  const commitImageUpload = useMutation(api.images.commitImageUpload)

  // Stable geometry options object for memoized stroke renderers
  const strokeGeometryOptions = useMemo<StrokeGeometryOptions>(
    () => ({
      smoothing,
      thinning,
      streamline,
      easing,
      startTaper,
      startCap,
      endTaper,
      endCap,
    }),
    [smoothing, thinning, streamline, easing, startTaper, startCap, endTaper, endCap],
  )

  // Precomputed layer & image lookup maps (O(1) access during render & pointer events)
  const sortedLayers = useMemo(() => [...layers].sort(compareLayers), [layers])

  const layersById = useMemo(() => {
    const map = new Map<string, LayerType>()
    for (const l of layers) map.set(l.id, l)
    return map
  }, [layers])

  const paintLayersById = useMemo(() => {
    const map = new Map<string, PaintLayerDoc>()
    if (paintLayersData) {
      for (const pl of paintLayersData) {
        map.set(pl._id, pl)
      }
    }
    return map
  }, [paintLayersData])

  const uploadedImagesById = useMemo(() => {
    const map = new Map<string, (typeof uploadedImages)[number]>()
    for (const img of uploadedImages) map.set(img._id, img)
    return map
  }, [uploadedImages])

  const aiImagesById = useMemo(() => {
    const map = new Map<string, (typeof aiImages)[number]>()
    for (const img of aiImages) map.set(img._id, img)
    return map
  }, [aiImages])

  // Single authoritative target layer ID for live & committed strokes so live
  // strokes never render twice across paint/image/drawing layers.
  const liveStrokeTargetLayerId = useMemo(() => {
    const activeLayer = activeLayerId ? layersById.get(activeLayerId) : undefined
    if (selectedTool === 'eraser') {
      if (activeLayer && ['paint', 'image', 'ai-image'].includes(activeLayer.type)) {
        return activeLayer.id
      }
      return null
    }
    if (selectedTool === 'brush') {
      if (activeLayer) {
        if (
          activeLayer.type === 'image' ||
          activeLayer.type === 'ai-image' ||
          activeLayer.type === 'paint' ||
          activeLayer.type === 'stroke'
        ) {
          return activeLayer.id
        }
      }
      if (activePaintLayerId && layersById.has(activePaintLayerId)) {
        return activePaintLayerId
      }
      const firstPaintLayer = layers.find((l) => l.type === 'paint')
      if (firstPaintLayer) return firstPaintLayer.id
      if (paintLayersData && paintLayersData.length > 0) {
        return paintLayersData[0]._id
      }
    }
    return null
  }, [activeLayerId, activePaintLayerId, layers, layersById, paintLayersData, selectedTool])

  // Group persisted strokes by layerId in O(S) once per strokes change
  // (Convex returns strokes ordered ascending by strokeOrder already).
  const strokesByLayerId = useMemo(() => {
    const map = new Map<string, Stroke[]>()
    for (const stroke of strokes) {
      const lid = stroke.layerId
      if (!lid) continue
      let list = map.get(lid)
      if (!list) {
        list = []
        map.set(lid, list)
      }
      list.push(stroke)
    }
    for (const list of map.values()) {
      let sorted = true
      for (let i = 1; i < list.length; i++) {
        if (list[i].strokeOrder < list[i - 1].strokeOrder) {
          sorted = false
          break
        }
      }
      if (!sorted) {
        list.sort((a, b) => a.strokeOrder - b.strokeOrder)
      }
    }
    return map
  }, [strokes])

  const pendingStrokesByLayerId = useMemo(() => {
    const map = new Map<string, LocalStroke[]>()
    for (const ps of pendingStrokes.values()) {
      const lid = ps.targetLayerId
      if (!lid) continue
      let list = map.get(lid)
      if (!list) {
        list = []
        map.set(lid, list)
      }
      list.push(ps)
    }
    return map
  }, [pendingStrokes])

  // Load images & evict deleted images from caches so bitmaps can be GC'd.
  // Uses component-lifetime isMountedRef + activeImageIdsRef (not per-effect
  // cancellation) so React StrictMode re-runs or concurrent image list updates
  // never discard an in-flight image load.
  useEffect(() => {
    const activeIds = new Set<string>()
    for (const image of uploadedImages) activeIds.add(image._id)
    for (const image of aiImages) activeIds.add(image._id)
    activeImageIdsRef.current = activeIds

    let evicted = false
    for (const id of Array.from(loadedImagesRef.current.keys())) {
      if (!activeIds.has(id)) {
        loadedImagesRef.current.delete(id)
        evicted = true
      }
    }
    for (const id of Array.from(loadingImageIdsRef.current)) {
      if (!activeIds.has(id)) {
        loadingImageIdsRef.current.delete(id)
      }
    }
    if (evicted) {
      queueMicrotask(() => {
        if (!isMountedRef.current) return
        setKonvaImages((prev) => {
          let next: Map<string, HTMLImageElement> | null = null
          for (const id of prev.keys()) {
            if (!activeImageIdsRef.current.has(id)) {
              next ??= new Map(prev)
              next.delete(id)
            }
          }
          return next ?? prev
        })
      })
    }

    const loadImage = (id: string, url: string) => {
      if (loadedImagesRef.current.has(id) || loadingImageIdsRef.current.has(id)) return
      loadingImageIdsRef.current.add(id)

      const img = new window.Image()
      img.crossOrigin = 'anonymous'
      img.onload = () => {
        loadingImageIdsRef.current.delete(id)
        if (!isMountedRef.current || !activeImageIdsRef.current.has(id)) return
        loadedImagesRef.current.set(id, img)
        setKonvaImages((prev) => {
          if (prev.get(id) === img) return prev
          const next = new Map(prev)
          next.set(id, img)
          return next
        })
      }
      img.onerror = () => {
        loadingImageIdsRef.current.delete(id)
      }
      img.src = url
    }

    uploadedImages.forEach((image) => {
      if (image.url) {
        loadImage(image._id, image.url)
      }
    })

    aiImages.forEach((image) => {
      if (image.imageUrl) {
        loadImage(image._id, image.imageUrl)
      }
    })
  }, [uploadedImages, aiImages])

  // Update dimensions when container resizes
  useEffect(() => {
    const updateDimensions = () => {
      if (containerRef.current) {
        const { clientWidth, clientHeight } = containerRef.current
        setDimensions({ width: clientWidth, height: clientHeight })
      }
    }

    // Use RAF to ensure DOM is ready
    const rafId = requestAnimationFrame(updateDimensions)

    // Also update on resize
    window.addEventListener('resize', updateDimensions)
    return () => {
      cancelAnimationFrame(rafId)
      window.removeEventListener('resize', updateDimensions)
    }
  }, [])

  // Warn before tab close while a stroke is mid-draw or still syncing
  // (in-flight/queued strokes are counted in unsavedChanges/syncStatus)
  useEffect(() => {
    isDrawingRef.current = isDrawing
  }, [isDrawing])
  useEffect(() => {
    installUnloadGuard()
    return registerUnsavedWorkCounter(() => (isDrawingRef.current ? 1 : 0))
  }, [])

  // Remove confirmed strokes from pending when they appear in the backend
  // strokes. Uses rawStrokes (not filtered by optimistic undo): a stroke the
  // user undoes while its save is still in flight is still *confirmed*, and
  // must not leave its optimistic copy stuck on the canvas.
  useEffect(() => {
    let cancelled = false
    confirmedStrokeIdsRef.current = new Set(rawStrokes.map(s => s._id))
    if (rawStrokes.length > 0) {
      queueMicrotask(() => {
        if (cancelled) return
        setPendingStrokes(prev =>
          reconcilePendingStrokes(prev, pendingStrokeIdsRef.current, confirmedStrokeIdsRef.current)
        )
      })
    }
    return () => {
      cancelled = true
    }
  }, [rawStrokes])

  // Clean up pending strokes that haven't been confirmed after 30 seconds
  useEffect(() => {
    const cleanup = setInterval(() => {
      setPendingStrokes(prev => {
        // Only clean up if we have a lot of pending strokes (more than 20)
        // Return prev unchanged when <= 20 to avoid triggering a re-render.
        if (prev.size <= 20) return prev
        const newPending = new Map(prev)
        const firstKey = newPending.keys().next().value
        if (firstKey) {
          newPending.delete(firstKey)
          pendingStrokeIdsRef.current.delete(firstKey)
        }
        return newPending
      })
    }, 30000)

    return () => clearInterval(cleanup)
  }, [])

  // Generate stroke path data (cached for completed strokes via WeakMap)
  const getStrokePathData = useCallback((strokeData: LocalStroke) => {
    if (strokeData.points.length === 0) return { pathData: '' }
    const pathData = getCachedStrokePath(strokeData.points, {
      ...strokeGeometryOptions,
      size: strokeData.size,
      last: !strokeData.isLive,
      simulatePressure: strokeData.simulatePressure,
    })
    return { pathData }
  }, [strokeGeometryOptions])

  const getLayerGroupNode = useCallback((targetLayerId: string | null | undefined): Konva.Group | undefined => {
    if (!targetLayerId) return undefined
    const targetLayer = layersById.get(targetLayerId)
    if (!targetLayer) return undefined
    if (targetLayer.type === 'paint') {
      return paintGroupRefs.current.get(targetLayerId)
    }
    if (targetLayer.type === 'image') {
      return imageGroupRefs.current.get(targetLayerId)
    }
    if (targetLayer.type === 'ai-image') {
      return aiImageGroupRefs.current.get(targetLayerId)
    }
    return undefined
  }, [layersById])

  // Map stage point to the target layer's Group local coordinates so strokes &
  // eraser masks stay locked to transformed paint, image, and AI-image layers.
  const toLayerLocalPoint = useCallback((pt: Point, targetLayerId: string | null | undefined): Point => {
    const node = getLayerGroupNode(targetLayerId)
    if (!node) return pt
    const abs = node.getAbsoluteTransform().copy()
    abs.invert()
    const p = abs.point({ x: pt.x, y: pt.y })
    return { x: p.x, y: p.y, pressure: pt.pressure }
  }, [getLayerGroupNode])

  const getLayerLocalBrushSize = useCallback((stageSize: number, targetLayerId: string | null | undefined): number => {
    const node = getLayerGroupNode(targetLayerId)
    if (!node) return stageSize
    return toLocalBrushSize(stageSize, node.scaleX(), node.scaleY())
  }, [getLayerGroupNode])

  // Get pointer position in stage coordinates
  const getPointerPosition = useCallback((e: Konva.KonvaEventObject<PointerEvent>): Point => {
    const stage = stageRef.current
    if (!stage) return { x: 0, y: 0, pressure: 0.5 }

    const pos = stage.getPointerPosition()
    if (!pos) return { x: 0, y: 0, pressure: 0.5 }

    const rawPressure = e.evt.pressure
    const pressure =
      typeof rawPressure === 'number' && Number.isFinite(rawPressure) ? rawPressure : 0.5

    return {
      x: pos.x,
      y: pos.y,
      pressure,
    }
  }, [])

  // Handle pointer down
  const handlePointerDown = useCallback((e: Konva.KonvaEventObject<PointerEvent>) => {
    if (!effectiveCanEdit) return

    // Ignore secondary touches/pointers and non-primary mouse buttons (e.g. right-click)
    if (e.evt.isPrimary === false) return
    if (e.evt.pointerType === 'mouse' && e.evt.button !== 0) return
    if (
      isDrawingRef.current &&
      activePointerIdRef.current !== null &&
      activePointerIdRef.current !== e.evt.pointerId
    ) {
      return
    }

    // Don't start drawing if transform tool is selected
    if (selectedTool === 'transform') {
      return
    }

    const activeLayer = activeLayerId ? layersById.get(activeLayerId) : undefined

    // Block painting/erasing if active layer is hidden or its image hasn't loaded yet
    if (selectedTool === 'brush' || selectedTool === 'eraser') {
      if (activeLayer && activeLayer.visible === false) {
        return
      }
      if (
        activeLayer &&
        (activeLayer.type === 'image' || activeLayer.type === 'ai-image') &&
        !loadedImagesRef.current.has(activeLayer.id)
      ) {
        return
      }
    }

    // Check if erasing on a valid layer
    if (selectedTool === 'eraser') {
      if (!activeLayer || !['paint', 'image', 'ai-image'].includes(activeLayer.type)) {
        return
      }
    }

    const stagePoint = getPointerPosition(e)
    const targetLayerId = liveStrokeTargetLayerId
    activeStrokeLayerIdRef.current = targetLayerId
    activePointerIdRef.current = e.evt.pointerId

    const pointerType = e.evt.pointerType || 'mouse'
    activePointerTypeRef.current = pointerType
    setActivePointerType(pointerType)

    // Convert stage pointer to target layer Group-local coords when painting/erasing
    const point =
      selectedTool === 'brush' || selectedTool === 'eraser'
        ? toLayerLocalPoint(stagePoint, targetLayerId)
        : stagePoint

    // Normal brush/eraser behavior
    cancelPendingFrame()
    isDrawingRef.current = true
    setIsDrawing(true)
    strokeEndedRef.current = false

    const initialPoints = [point]
    currentStrokeRef.current = initialPoints
    livePointsStore.set(initialPoints)
    // Presence cursors render in stage coordinates, so never send layer-local points
    updateUserPresence(stagePoint.x, stagePoint.y, true, selectedTool)

    // Initialize stroke ID for P2P
    const strokeId = crypto.randomUUID()
    currentStrokeIdRef.current = strokeId

    // Send first point via P2P in normalized stage coordinates
    if (isP2PConnected && dimensions.width > 0 && dimensions.height > 0) {
      const normalizedX = stagePoint.x / dimensions.width
      const normalizedY = stagePoint.y / dimensions.height
      sendStrokePoint(strokeId, normalizedX, normalizedY, stagePoint.pressure ?? 0.5)
    }
  }, [
    effectiveCanEdit,
    getPointerPosition,
    toLayerLocalPoint,
    liveStrokeTargetLayerId,
    cancelPendingFrame,
    livePointsStore,
    updateUserPresence,
    isP2PConnected,
    dimensions.width,
    dimensions.height,
    sendStrokePoint,
    selectedTool,
    activeLayerId,
    layersById,
  ])

  // Handle pointer move
  const handlePointerMove = useCallback((e: Konva.KonvaEventObject<PointerEvent>) => {
    if (!effectiveCanEdit) {
      updateCursorIndicator(null)
      const stage = e.target.getStage()
      const container = stage?.container()
      if (container) container.style.cursor = 'default'
      return
    }

    if (isDrawingRef.current) {
      // Ignore stray palms / secondary pointers while actively drawing
      if (activePointerIdRef.current !== null && e.evt.pointerId !== activePointerIdRef.current) {
        return
      }
    } else if (e.evt.isPrimary === false) {
      return
    }

    const stagePoint = getPointerPosition(e)
    const activeLayer = activeLayerId ? layersById.get(activeLayerId) : undefined
    const activeLayerHidden = !!activeLayer && activeLayer.visible === false

    // Imperatively update brush cursor indicator without triggering React re-renders
    if (selectedTool === 'brush' || selectedTool === 'eraser') {
      updateCursorIndicator(stagePoint)
    } else {
      updateCursorIndicator(null)
    }

    if (!isDrawingRef.current) {
      // Still update presence even if not drawing, for cursor tracking
      if (isP2PConnected && dimensions.width > 0 && dimensions.height > 0) {
        const normalizedX = stagePoint.x / dimensions.width
        const normalizedY = stagePoint.y / dimensions.height
        sendCursorPosition(normalizedX, normalizedY, false)
      }
      updateUserPresence(stagePoint.x, stagePoint.y, false, 'brush')

      // Update cursor based on tool
      const stage = e.target.getStage()
      if (stage) {
        const container = stage.container()
        if (container) {
          if (selectedTool === 'transform') {
            const target = e.target
            const parent = target.getParent()
            const isTransformerChild = parent?.getClassName() === 'Transformer'
            if (isTransformerChild) {
              const name = target.name() || ''
              if (name === 'rotater') {
                container.style.cursor = "url('/cursors/rotate.svg') 12 12, crosshair"
              } else if (name === 'top-left' || name === 'bottom-right') {
                container.style.cursor = 'nwse-resize'
              } else if (name === 'top-right' || name === 'bottom-left') {
                container.style.cursor = 'nesw-resize'
              } else if (name === 'middle-left' || name === 'middle-right') {
                container.style.cursor = 'ew-resize'
              } else if (name === 'top-center' || name === 'bottom-center') {
                container.style.cursor = 'ns-resize'
              } else {
                container.style.cursor = "url('/cursors/move.svg') 12 12, move"
              }
            } else {
              const className = target.getClassName()
              if (className === 'Image' || className === 'Group') {
                container.style.cursor = "url('/cursors/move.svg') 12 12, move"
              } else {
                container.style.cursor = 'default'
              }
            }
          } else if (selectedTool === 'eraser' || selectedTool === 'brush') {
            container.style.cursor = 'none'
          } else {
            container.style.cursor = 'crosshair'
          }
        }
      }
      return
    }

    // Handle drawing (only if brush or eraser tool is selected)
    if (selectedTool !== 'brush' && selectedTool !== 'eraser') return
    if (activeLayerHidden) return

    const targetLayerId = activeStrokeLayerIdRef.current ?? liveStrokeTargetLayerId
    const point = toLayerLocalPoint(stagePoint, targetLayerId)

    // Accumulate points synchronously and batch UI updates to once per animation frame
    currentStrokeRef.current.push(point)
    scheduleLiveStrokeFlush()

    // Send points via P2P in normalized stage coordinates
    const strokeId = currentStrokeIdRef.current
    if (isP2PConnected && strokeId && dimensions.width > 0 && dimensions.height > 0) {
      const normalizedX = stagePoint.x / dimensions.width
      const normalizedY = stagePoint.y / dimensions.height
      sendStrokePoint(strokeId, normalizedX, normalizedY, stagePoint.pressure ?? 0.5)
    }

    // Update presence
    if (isP2PConnected && dimensions.width > 0 && dimensions.height > 0) {
      const normalizedX = stagePoint.x / dimensions.width
      const normalizedY = stagePoint.y / dimensions.height
      sendCursorPosition(normalizedX, normalizedY, true)
    }
    updateUserPresence(stagePoint.x, stagePoint.y, true, selectedTool)
  }, [
    effectiveCanEdit,
    getPointerPosition,
    toLayerLocalPoint,
    liveStrokeTargetLayerId,
    scheduleLiveStrokeFlush,
    updateCursorIndicator,
    updateUserPresence,
    isP2PConnected,
    dimensions.width,
    dimensions.height,
    sendStrokePoint,
    sendCursorPosition,
    selectedTool,
    activeLayerId,
    layersById,
  ])

  // Commit the in-progress stroke points to Convex and register an optimistic pending copy
  const commitStrokePoints = useCallback((finalStrokePoints: Point[], targetLayerOverride?: string | null) => {
    if (finalStrokePoints.length === 0) return

    const layerIdToUse = targetLayerOverride ?? liveStrokeTargetLayerId ?? null
    const targetLayer = layerIdToUse ? layersById.get(layerIdToUse) : undefined
    const localSize = getLayerLocalBrushSize(size, layerIdToUse)
    const coordSpace: 'stage' | 'layer' | undefined =
      targetLayer && (targetLayer.type === 'paint' || targetLayer.type === 'image' || targetLayer.type === 'ai-image')
        ? 'layer'
        : undefined
    const isEraser = selectedTool === 'eraser'
    const effectiveColor = isEraser ? '#000000' : color
    const effectiveOpacity = isEraser ? 1 : opacity
    const effectiveColorMode = isEraser ? 'solid' : colorMode
    const simulatePressure = activePointerTypeRef.current !== 'pen'

    const tempId = crypto.randomUUID()
    const newPendingStroke: LocalStroke = {
      points: finalStrokePoints,
      color: effectiveColor,
      size: localSize,
      opacity: effectiveOpacity,
      id: tempId,
      isPending: true,
      isEraser,
      colorMode: effectiveColorMode,
      targetLayerId: layerIdToUse || undefined,
      simulatePressure,
    }
    setPendingStrokes(prev => new Map(prev).set(tempId, newPendingStroke))
    pendingStrokeIdsRef.current.set(tempId, null)

    addStrokeToSession(
      finalStrokePoints,
      effectiveColor,
      localSize,
      effectiveOpacity,
      isEraser,
      layerIdToUse,
      effectiveColorMode,
      coordSpace,
    )
      .then((strokeId) => {
        resolvePendingStroke(tempId, strokeId)
      })
      .catch((err) => {
        console.error('[KonvaCanvas] Error saving stroke:', err)
        resolvePendingStroke(tempId, undefined)
      })
  }, [
    liveStrokeTargetLayerId,
    layersById,
    getLayerLocalBrushSize,
    addStrokeToSession,
    color,
    colorMode,
    opacity,
    resolvePendingStroke,
    selectedTool,
    size,
  ])

  const finishStroke = useCallback((appendPoint?: Point) => {
    strokeEndedRef.current = true
    isDrawingRef.current = false
    activePointerIdRef.current = null
    cancelPendingFrame()
    setIsDrawing(false)

    const targetLayerId = activeStrokeLayerIdRef.current ?? liveStrokeTargetLayerId
    activeStrokeLayerIdRef.current = null

    const activeLayer = activeLayerId ? layersById.get(activeLayerId) : undefined
    if (activeLayer && activeLayer.visible === false) {
      currentStrokeRef.current = []
      currentStrokeIdRef.current = null
      livePointsStore.set(EMPTY_LIVE_POINTS)
      onStrokeEnd?.()
      return
    }

    const finalStrokePoints = appendPoint
      ? [...currentStrokeRef.current, appendPoint]
      : [...currentStrokeRef.current]

    if (finalStrokePoints.length > 0) {
      commitStrokePoints(finalStrokePoints, targetLayerId)
    }

    currentStrokeRef.current = []
    currentStrokeIdRef.current = null
    livePointsStore.set(EMPTY_LIVE_POINTS)
    onStrokeEnd?.()
  }, [
    activeLayerId,
    cancelPendingFrame,
    commitStrokePoints,
    layersById,
    livePointsStore,
    liveStrokeTargetLayerId,
    onStrokeEnd,
  ])

  // Handle pointer up on stage
  const handlePointerUp = useCallback((e: Konva.KonvaEventObject<PointerEvent>) => {
    if (activePointerIdRef.current !== null && e.evt.pointerId !== activePointerIdRef.current) {
      return
    }
    if (!isDrawingRef.current || strokeEndedRef.current || (selectedTool !== 'brush' && selectedTool !== 'eraser')) {
      return
    }

    const stagePoint = getPointerPosition(e)
    const targetLayerId = activeStrokeLayerIdRef.current ?? liveStrokeTargetLayerId
    const drawPoint = toLayerLocalPoint(stagePoint, targetLayerId)
    finishStroke(drawPoint)
  }, [finishStroke, getPointerPosition, liveStrokeTargetLayerId, selectedTool, toLayerLocalPoint])

  // Handle pointer cancel on stage (e.g. touch/stylus interruption)
  const handlePointerCancel = useCallback((e: Konva.KonvaEventObject<PointerEvent>) => {
    if (activePointerIdRef.current !== null && e.evt.pointerId !== activePointerIdRef.current) {
      return
    }
    if (!isDrawingRef.current || strokeEndedRef.current) return
    finishStroke()
  }, [finishStroke])

  // Fallback global listeners to ensure drawing stops if pointer capture fails
  // or the pointer is cancelled outside the stage.
  useEffect(() => {
    if (!isDrawing) return

    const handleGlobalPointerEnd = (e: PointerEvent) => {
      if (activePointerIdRef.current !== null && e.pointerId !== activePointerIdRef.current) {
        return
      }
      if (strokeEndedRef.current) return
      finishStroke()
    }

    document.addEventListener('pointerup', handleGlobalPointerEnd)
    document.addEventListener('pointercancel', handleGlobalPointerEnd)
    return () => {
      document.removeEventListener('pointerup', handleGlobalPointerEnd)
      document.removeEventListener('pointercancel', handleGlobalPointerEnd)
    }
  }, [isDrawing, finishStroke])

  // Handle document mouse leave - hide cursor when mouse leaves window
  useEffect(() => {
    const handleDocumentMouseLeave = (e: MouseEvent) => {
      if (e.clientY <= 0 || e.clientX <= 0 ||
          e.clientX >= window.innerWidth || e.clientY >= window.innerHeight) {
        updateCursorIndicator(null)
        setIsMouseOverCanvas(false)
      }
    }

    document.addEventListener('mouseleave', handleDocumentMouseLeave)
    document.addEventListener('mouseout', handleDocumentMouseLeave)

    return () => {
      document.removeEventListener('mouseleave', handleDocumentMouseLeave)
      document.removeEventListener('mouseout', handleDocumentMouseLeave)
    }
  }, [updateCursorIndicator, setIsMouseOverCanvas])

  // Drag and drop handlers
  const handleDragOver = useCallback((e: React.DragEvent) => {
    if (!effectiveCanEdit) return
    e.preventDefault()
    e.stopPropagation()

    // Check if the dragged item contains files
    const hasFiles = e.dataTransfer.types.includes('Files')
    if (hasFiles) {
      setIsDragOver(true)
    }
  }, [effectiveCanEdit])

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    if (!effectiveCanEdit) return
    e.preventDefault()
    e.stopPropagation()

    // Only hide drag over state if we're leaving the container entirely
    const rect = containerRef.current?.getBoundingClientRect()
    if (rect) {
      const isOutside = e.clientX < rect.left || e.clientX > rect.right ||
                       e.clientY < rect.top || e.clientY > rect.bottom
      if (isOutside) {
        setIsDragOver(false)
      }
    }
  }, [effectiveCanEdit])

  const handleDrop = useCallback(async (e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setIsDragOver(false)

    if (!sessionId || !effectiveCanEdit || isUploading) return

    const files = Array.from(e.dataTransfer.files)
    const imageFile = files.find(file => file.type.startsWith('image/'))

    if (!imageFile) return

    // Validate the file
    const validation = validateImageFile(imageFile)
    if (!validation.valid) {
      console.error('Invalid file:', validation.error)
      return
    }

    setIsUploading(true)

    try {
      const result = await uploadImageFile(
        imageFile,
        {
          sessionId,
          guestKey,
          editKey,
          canvasWidth: dimensions.width || 800,
          canvasHeight: dimensions.height || 600,
          onImageUploaded,
        },
        createUploadIntent,
        commitImageUpload
      )

      if (!result.success) {
        console.error('Upload failed:', result.error)
      }
    } catch (error) {
      console.error('Drag and drop upload error:', error)
    } finally {
      setIsUploading(false)
    }
  }, [sessionId, effectiveCanEdit, isUploading, dimensions, onImageUploaded, createUploadIntent, commitImageUpload, guestKey, editKey])

  // Clipboard paste handler: allow whenever no modal is open and focus is not in an editable field
  useEffect(() => {
    const onPaste = async (e: ClipboardEvent) => {
      if (!sessionId || !effectiveCanEdit || isUploading) return

      // Block if AI modal or any dialog/modal is open
      if (
        isAIModalOpenRef.current ||
        isAnyModalOpenRef.current ||
        document.querySelector('[role="dialog"][aria-modal="true"]')
      ) {
        return
      }

      const active = document.activeElement as HTMLElement | null
      if (
        active &&
        (active.tagName === 'INPUT' ||
          active.tagName === 'TEXTAREA' ||
          active.tagName === 'SELECT' ||
          active.isContentEditable)
      ) {
        return
      }

      const dt = e.clipboardData
      if (!dt) return

      const items = Array.from(dt.items || [])
      const imageItem = items.find(it => it.type && it.type.startsWith('image/'))
      if (!imageItem) return

      const file = imageItem.getAsFile()
      if (!file) return

      e.preventDefault()

      const mimeType = file.type || 'image/png'
      const ext = (mimeType.split('/')[1] || 'png').toLowerCase()
      const filename = file.name && file.name.trim().length > 0 ? file.name : `pasted-image-${Date.now()}.${ext}`
      const fileWithName = new File([file], filename, { type: mimeType })

      const validation = validateImageFile(fileWithName)
      if (!validation.valid) {
        console.error('Invalid pasted image:', validation.error)
        return
      }

      setIsUploading(true)
      try {
        const result = await uploadImageFile(
          fileWithName,
          {
            sessionId,
            guestKey,
            editKey,
            canvasWidth: dimensions.width || 800,
            canvasHeight: dimensions.height || 600,
            onImageUploaded,
          },
          createUploadIntent,
          commitImageUpload
        )
        if (!result.success) {
          console.error('Pasted image upload failed:', result.error)
        }
      } catch (err) {
        console.error('Clipboard paste upload error:', err)
      } finally {
        setIsUploading(false)
      }
    }

    document.addEventListener('paste', onPaste)
    return () => document.removeEventListener('paste', onPaste)
  }, [
    sessionId,
    effectiveCanEdit,
    isUploading,
    isAIModalOpenRef,
    isAnyModalOpenRef,
    guestKey,
    editKey,
    dimensions.width,
    dimensions.height,
    onImageUploaded,
    createUploadIntent,
    commitImageUpload,
  ])

  // Expose methods via ref
  useImperativeHandle(ref, () => ({
    clear: () => {
      // Backend clearSession removes strokes while preserving uploaded & AI image layers
      drawingLayerRef.current?.clear()
      cancelPendingFrame()
      setPendingStrokes(new Map())
      pendingStrokeIdsRef.current.clear()
      currentStrokeRef.current = []
      currentStrokeIdRef.current = null
      activePointerIdRef.current = null
      activeStrokeLayerIdRef.current = null
      isDrawingRef.current = false
      livePointsStore.set(EMPTY_LIVE_POINTS)
      setIsDrawing(false)
      strokeEndedRef.current = false
      stageRef.current?.getLayers().forEach((layer) => layer.batchDraw())
    },
    undo: () => {
      // Deprecated: session-level undo is handled by PaintingView
    },
    captureContent: (preset) => {
      const stage = stageRef.current
      if (!stage || stage.width() <= 0 || stage.height() <= 0) {
        return undefined
      }

      const visibleLayerIds = new Set(layers.filter((layer) => layer.visible).map((layer) => layer.id))
      const rasterScales = images
        .filter((image) => visibleLayerIds.has(image._id))
        .flatMap((image) => [image.scaleX ?? image.scale, image.scaleY ?? image.scale])
        .filter((scale): scale is number => typeof scale === 'number')
      const captureDimensions = calculateCaptureDimensions({
        width: stage.width(),
        height: stage.height(),
        preset,
        desiredPixelRatio: preset === 'export' ? getRasterExportPixelRatio(rasterScales) : undefined,
      })
      if (!captureDimensions) return undefined

      const overlayNodes = stage.find(`.${CAPTURE_OVERLAY_NAME}`)
      const overlayVisibility = overlayNodes.map((node) => node.visible())

      try {
        overlayNodes.forEach((node) => node.visible(false))

        const stageCanvas = stage.toCanvas({ pixelRatio: captureDimensions.pixelRatio })
        const tempCanvas = document.createElement('canvas')
        tempCanvas.width = stageCanvas.width
        tempCanvas.height = stageCanvas.height
        const tempCtx = tempCanvas.getContext('2d')

        if (!tempCtx) return undefined

        tempCtx.fillStyle = 'white'
        tempCtx.fillRect(0, 0, tempCanvas.width, tempCanvas.height)
        tempCtx.drawImage(stageCanvas, 0, 0)

        const isBlank = preset === 'thumbnail' ? isCanvasAllWhite(tempCanvas) : undefined
        const config = getCapturePreset(preset)
        return {
          dataUrl: tempCanvas.toDataURL(config.mimeType, config.quality),
          width: tempCanvas.width,
          height: tempCanvas.height,
          ...(isBlank !== undefined ? { isBlank } : {}),
        }
      } catch {
        return undefined
      } finally {
        const layersToRedraw = new Set<Konva.Layer>()
        overlayNodes.forEach((node, index) => {
          node.visible(overlayVisibility[index])
          const layer = node.getLayer()
          if (layer) layersToRedraw.add(layer)
        })
        layersToRedraw.forEach((layer) => layer.batchDraw())
      }
    },
    getDimensions: () => {
      // If dimensions haven't been set yet, try to get them from the container
      if (dimensions.width === 0 || dimensions.height === 0) {
        if (containerRef.current) {
          const { clientWidth, clientHeight } = containerRef.current
          return { width: clientWidth || 800, height: clientHeight || 600 }
        }
      }
      return dimensions
    },
    forceRedraw: () => {
      const stage = stageRef.current
      if (!stage) return
      stage.getLayers().forEach((layer) => layer.batchDraw())
      stage.batchDraw()
    },
  }), [cancelPendingFrame, dimensions, images, layers, livePointsStore])

  // Attach transformer to active layer's enclosing Group when in transform mode (editors only)
  useEffect(() => {
    const transformer = transformerRef.current
    const stage = stageRef.current
    if (!transformer || !stage) return
    if (!effectiveCanEdit || selectedTool !== 'transform' || !activeLayerId) {
      transformer.nodes([])
      stage.batchDraw()
      return
    }

    const activeLayer = layersById.get(activeLayerId)
    let node: Konva.Node | undefined
    if (activeLayer?.type === 'paint') {
      node = paintGroupRefs.current.get(activeLayerId)
    } else if (activeLayer?.type === 'image') {
      node = imageGroupRefs.current.get(activeLayerId)
    } else if (activeLayer?.type === 'ai-image') {
      node = aiImageGroupRefs.current.get(activeLayerId)
    }
    if (node) {
      transformer.nodes([node])
      transformer.getLayer()?.batchDraw()
    } else {
      transformer.nodes([])
      stage.batchDraw()
    }
  }, [effectiveCanEdit, selectedTool, activeLayerId, layersById, images, konvaImages])

  // Enforce correct layer ordering when layers change
  useEffect(() => {
    const timer = setTimeout(() => {
      const stage = stageRef.current
      if (!stage) return
      stage.batchDraw()
    }, 100)

    return () => clearTimeout(timer)
  }, [layers])

  // Toggle Konva's native keepRatio on transform start: uniform on corners, free on edges
  const handleTransformStart = useCallback(() => {
    const tr = transformerRef.current
    if (!tr) return
    const active = tr.getActiveAnchor()
    const isCorner =
      active === 'top-left' ||
      active === 'top-right' ||
      active === 'bottom-left' ||
      active === 'bottom-right'
    tr.keepRatio(isCorner)
  }, [])

  const simulateLivePressure = activePointerType !== 'pen'
  const activeLayerObj = activeLayerId ? layersById.get(activeLayerId) : undefined

  return (
    <div
      ref={containerRef}
      className={`relative w-full h-full transition-all duration-200 ${
        isDragOver ? 'ring-4 ring-blue-400 ring-opacity-50 bg-blue-50/20' : ''
      }`}
      onMouseEnter={() => setIsMouseOverCanvas(true)}
      onMouseLeave={() => {
        setIsMouseOverCanvas(false)
        updateCursorIndicator(null)
      }}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* Drag and drop overlay */}
      {isDragOver && (
        <div className="absolute inset-0 bg-blue-500/10 border-4 border-dashed border-blue-400 flex items-center justify-center z-40 pointer-events-none">
          <div className="bg-white/90 backdrop-blur-sm rounded-lg p-6 text-center shadow-lg">
            <div className="text-2xl mb-2">📁</div>
            <div className="text-lg font-semibold text-gray-800">Drop image here</div>
            <div className="text-sm text-gray-600">PNG, JPG, GIF, WebP • Max 5MB</div>
          </div>
        </div>
      )}

      {/* Upload progress overlay */}
      {isUploading && (
        <div className="absolute inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-white rounded-lg p-6 text-center shadow-lg">
            <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600 mx-auto mb-4"></div>
            <div className="text-lg font-semibold text-gray-800">Uploading image...</div>
          </div>
        </div>
      )}

      {/* Debug overlay to show layer order */}
      {import.meta.env.DEV && shouldShowAdminFeatures() && (
        <div className="absolute top-2 right-2 bg-black/80 text-white text-xs p-2 z-50 rounded">
          <div className="font-bold mb-1">Layer Render Order:</div>
          {sortedLayers.map((layer, idx) => (
            <div key={layer.id} className="flex items-center gap-2">
              <span className="text-gray-400">{idx}:</span>
              <span className={layer.type === 'paint' ? 'text-blue-400' : layer.type === 'ai-image' ? 'text-purple-400' : 'text-green-400'}>
                {layer.name}
              </span>
              <span className="text-gray-500">(order: {layer.order})</span>
            </div>
          ))}
        </div>
      )}
      <Stage
        ref={stageRef}
        width={dimensions.width}
        height={dimensions.height}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        style={{ touchAction: 'none' }}
      >
        {/* Content layers render first; transformer should be above them */}
        {sortedLayers.map((layer) => {
          if (!layer.visible) return null

          const isActiveTransformLayer =
            effectiveCanEdit && selectedTool === 'transform' && layer.id === activeLayerId
          const isLiveTargetLayer =
            isDrawing &&
            (selectedTool === 'brush' || selectedTool === 'eraser') &&
            liveStrokeTargetLayerId === layer.id

          // Paint layer
          if (layer.type === 'paint') {
            const paintLayer = paintLayersById.get(layer.id)
            const plX = paintLayer?.x ?? dimensions.width / 2
            const plY = paintLayer?.y ?? dimensions.height / 2
            const plScaleX = paintLayer?.scaleX ?? paintLayer?.scale ?? 1
            const plScaleY = paintLayer?.scaleY ?? paintLayer?.scale ?? 1
            const plRotation = paintLayer?.rotation ?? 0
            const layerStrokes = strokesByLayerId.get(layer.id)
            const layerPendingStrokes = pendingStrokesByLayerId.get(layer.id)

            return (
              <Layer
                key={layer.id}
                listening={isActiveTransformLayer}
                opacity={layer.opacity}
              >
                <Group
                  ref={(node) => {
                    if (node) paintGroupRefs.current.set(layer.id, node)
                    else paintGroupRefs.current.delete(layer.id)
                  }}
                  x={plX}
                  y={plY}
                  rotation={plRotation}
                  scaleX={plScaleX}
                  scaleY={plScaleY}
                  draggable={isActiveTransformLayer}
                  dragCursor={"url('/cursors/move.svg') 12 12, grabbing"}
                  onDragEnd={async (e) => {
                    if (!effectiveCanEdit || e.target !== e.currentTarget) return
                    const node = e.target as Konva.Group
                    try {
                      await updatePaintLayerTransform({
                        layerId: layer.id as Id<'paintLayers'>,
                        x: node.x(),
                        y: node.y(),
                      })
                      reportSyncSuccess()
                    } catch (err) {
                      console.error('[KonvaCanvas] Failed to save paint layer position:', err)
                      reportSyncFailure(err)
                    }
                  }}
                  onTransformEnd={async (e) => {
                    if (!effectiveCanEdit || e.target !== e.currentTarget) return
                    const node = e.target as Konva.Group
                    try {
                      await updatePaintLayerTransform({
                        layerId: layer.id as Id<'paintLayers'>,
                        scaleX: node.scaleX(),
                        scaleY: node.scaleY(),
                        rotation: node.rotation(),
                        x: node.x(),
                        y: node.y(),
                      })
                      reportSyncSuccess()
                    } catch (err) {
                      console.error('[KonvaCanvas] Failed to save paint layer transform:', err)
                      reportSyncFailure(err)
                    }
                  }}
                  onTransformStart={handleTransformStart}
                >
                  {layerStrokes && layerStrokes.length > 0 && (
                    <PersistedStrokes strokes={layerStrokes} geometryOptions={strokeGeometryOptions} />
                  )}
                  {layerPendingStrokes && layerPendingStrokes.length > 0 && (
                    <PendingLayerStrokes strokes={layerPendingStrokes} geometryOptions={strokeGeometryOptions} />
                  )}
                  {isLiveTargetLayer && (
                    <LiveLayerStroke
                      livePointsStore={livePointsStore}
                      idPrefix={`live-paint-${layer.id}`}
                      selectedTool={selectedTool}
                      color={color}
                      colorMode={colorMode}
                      size={toLocalBrushSize(size, plScaleX, plScaleY)}
                      opacity={opacity}
                      simulatePressure={simulateLivePressure}
                      geometryOptions={strokeGeometryOptions}
                    />
                  )}
                </Group>
              </Layer>
            )
          }

          // Uploaded image layer — transform lives on the enclosing Group so
          // layer-space strokes & eraser masks move, scale, and rotate with the image,
          // while legacy stage-space strokes (coordSpace !== 'layer') remain in an
          // untransformed sibling Group so pre-existing drawings keep exact positions.
          if (layer.type === 'image') {
            const image = uploadedImagesById.get(layer.id)
            const loadedImage = konvaImages.get(layer.id)

            if (!image || !loadedImage) return null
            const imgScaleX = image.scaleX ?? image.scale
            const imgScaleY = image.scaleY ?? image.scale
            const layerStrokes = strokesByLayerId.get(layer.id)
            const layerSpaceStrokes = layerStrokes?.filter((s) => s.coordSpace === 'layer')
            const legacyStageStrokes = layerStrokes?.filter((s) => s.coordSpace !== 'layer')
            const layerPendingStrokes = pendingStrokesByLayerId.get(layer.id)

            return (
              <Layer
                key={layer.id}
                listening={isActiveTransformLayer}
                opacity={layer.opacity}
              >
                <Group
                  id={layer.id}
                  ref={(node) => {
                    if (node) imageGroupRefs.current.set(layer.id, node)
                    else imageGroupRefs.current.delete(layer.id)
                  }}
                  x={image.x}
                  y={image.y}
                  rotation={image.rotation}
                  scaleX={imgScaleX}
                  scaleY={imgScaleY}
                  draggable={isActiveTransformLayer}
                  dragCursor={"url('/cursors/move.svg') 12 12, grabbing"}
                  onDragEnd={async (e) => {
                    if (!effectiveCanEdit || e.target !== e.currentTarget) return
                    const node = e.target as Konva.Group
                    try {
                      await updateImageTransform(layer.id as Id<"uploadedImages">, {
                        x: node.x(),
                        y: node.y(),
                      })
                      reportSyncSuccess()
                    } catch (err) {
                      console.error('[KonvaCanvas] Failed to save image position:', err)
                      reportSyncFailure(err)
                    }
                  }}
                  onTransformEnd={async (e) => {
                    if (!effectiveCanEdit || e.target !== e.currentTarget) return
                    const node = e.target as Konva.Group
                    try {
                      await updateImageTransform(layer.id as Id<"uploadedImages">, {
                        scaleX: node.scaleX(),
                        scaleY: node.scaleY(),
                        rotation: node.rotation(),
                        x: node.x(),
                        y: node.y(),
                      })
                      reportSyncSuccess()
                    } catch (err) {
                      console.error('[KonvaCanvas] Failed to save image transform:', err)
                      reportSyncFailure(err)
                    }
                  }}
                  onTransformStart={handleTransformStart}
                >
                  <KonvaImage
                    image={loadedImage}
                    x={-image.width / 2}
                    y={-image.height / 2}
                    width={image.width}
                    height={image.height}
                  />
                  {layerSpaceStrokes && layerSpaceStrokes.length > 0 && (
                    <PersistedStrokes strokes={layerSpaceStrokes} geometryOptions={strokeGeometryOptions} />
                  )}
                  {layerPendingStrokes && layerPendingStrokes.length > 0 && (
                    <PendingLayerStrokes strokes={layerPendingStrokes} geometryOptions={strokeGeometryOptions} />
                  )}
                  {isLiveTargetLayer && (
                    <LiveLayerStroke
                      livePointsStore={livePointsStore}
                      idPrefix={`live-img-${layer.id}`}
                      selectedTool={selectedTool}
                      color={color}
                      colorMode={colorMode}
                      size={toLocalBrushSize(size, imgScaleX, imgScaleY)}
                      opacity={opacity}
                      simulatePressure={simulateLivePressure}
                      geometryOptions={strokeGeometryOptions}
                    />
                  )}
                </Group>
                {legacyStageStrokes && legacyStageStrokes.length > 0 && (
                  <Group listening={false}>
                    <PersistedStrokes strokes={legacyStageStrokes} geometryOptions={strokeGeometryOptions} />
                  </Group>
                )}
              </Layer>
            )
          }

          // AI-generated image layer — transform lives on the enclosing Group so
          // layer-space strokes & eraser masks move, scale, and rotate with the AI image,
          // while legacy stage-space strokes stay in an untransformed sibling Group.
          if (layer.type === 'ai-image') {
            const aiImage = aiImagesById.get(layer.id)
            const loadedImage = konvaImages.get(layer.id)

            if (!aiImage || !loadedImage) return null
            const aiScaleX = aiImage.scaleX ?? aiImage.scale
            const aiScaleY = aiImage.scaleY ?? aiImage.scale
            const layerStrokes = strokesByLayerId.get(layer.id)
            const layerSpaceStrokes = layerStrokes?.filter((s) => s.coordSpace === 'layer')
            const legacyStageStrokes = layerStrokes?.filter((s) => s.coordSpace !== 'layer')
            const layerPendingStrokes = pendingStrokesByLayerId.get(layer.id)

            return (
              <Layer
                key={layer.id}
                listening={isActiveTransformLayer}
                opacity={layer.opacity}
              >
                <Group
                  id={layer.id}
                  ref={(node) => {
                    if (node) aiImageGroupRefs.current.set(layer.id, node)
                    else aiImageGroupRefs.current.delete(layer.id)
                  }}
                  x={aiImage.x}
                  y={aiImage.y}
                  rotation={aiImage.rotation}
                  scaleX={aiScaleX}
                  scaleY={aiScaleY}
                  draggable={isActiveTransformLayer}
                  dragCursor={"url('/cursors/move.svg') 12 12, grabbing"}
                  onDragEnd={async (e) => {
                    if (!effectiveCanEdit || e.target !== e.currentTarget) return
                    const node = e.target as Konva.Group
                    try {
                      await updateAIImageTransform(layer.id as Id<"aiGeneratedImages">, {
                        x: node.x(),
                        y: node.y(),
                      })
                      reportSyncSuccess()
                    } catch (err) {
                      console.error('[KonvaCanvas] Failed to save AI image position:', err)
                      reportSyncFailure(err)
                    }
                  }}
                  onTransformEnd={async (e) => {
                    if (!effectiveCanEdit || e.target !== e.currentTarget) return
                    const node = e.target as Konva.Group
                    try {
                      await updateAIImageTransform(layer.id as Id<"aiGeneratedImages">, {
                        scaleX: node.scaleX(),
                        scaleY: node.scaleY(),
                        rotation: node.rotation(),
                        x: node.x(),
                        y: node.y(),
                      })
                      reportSyncSuccess()
                    } catch (err) {
                      console.error('[KonvaCanvas] Failed to save AI image transform:', err)
                      reportSyncFailure(err)
                    }
                  }}
                  onTransformStart={handleTransformStart}
                >
                  <KonvaImage
                    image={loadedImage}
                    x={-aiImage.width / 2}
                    y={-aiImage.height / 2}
                    width={aiImage.width}
                    height={aiImage.height}
                  />
                  {layerSpaceStrokes && layerSpaceStrokes.length > 0 && (
                    <PersistedStrokes strokes={layerSpaceStrokes} geometryOptions={strokeGeometryOptions} />
                  )}
                  {layerPendingStrokes && layerPendingStrokes.length > 0 && (
                    <PendingLayerStrokes strokes={layerPendingStrokes} geometryOptions={strokeGeometryOptions} />
                  )}
                  {isLiveTargetLayer && (
                    <LiveLayerStroke
                      livePointsStore={livePointsStore}
                      idPrefix={`live-ai-${layer.id}`}
                      selectedTool={selectedTool}
                      color={color}
                      colorMode={colorMode}
                      size={toLocalBrushSize(size, aiScaleX, aiScaleY)}
                      opacity={opacity}
                      simulatePressure={simulateLivePressure}
                      geometryOptions={strokeGeometryOptions}
                    />
                  )}
                </Group>
                {legacyStageStrokes && legacyStageStrokes.length > 0 && (
                  <Group listening={false}>
                    <PersistedStrokes strokes={legacyStageStrokes} geometryOptions={strokeGeometryOptions} />
                  </Group>
                )}
              </Layer>
            )
          }

          return null
        })}

        {/* Drawing layer for fallback live strokes and cursors */}
        <Layer ref={drawingLayerRef} name={CAPTURE_OVERLAY_NAME} listening={false}>
          {/* Fallback live brush stroke ONLY when no layer exists yet (!activeLayer && !liveStrokeTargetLayerId) */}
          {isDrawing && selectedTool === 'brush' && !activeLayerObj && !liveStrokeTargetLayerId && (
            <LiveLayerStroke
              livePointsStore={livePointsStore}
              idPrefix="live-fallback"
              selectedTool={selectedTool}
              color={color}
              colorMode={colorMode}
              size={size}
              opacity={opacity}
              simulatePressure={simulateLivePressure}
              geometryOptions={strokeGeometryOptions}
            />
          )}

          {/* P2P remote strokes */}
          {isP2PConnected && (
            <RemoteStrokesLayer
              liveStore={p2pLiveStore}
              width={dimensions.width}
              height={dimensions.height}
              getStrokePathData={getStrokePathData}
            />
          )}

          {/* Remote cursors */}
          {isP2PConnected && (
            <RemoteCursorsLayer
              liveStore={p2pLiveStore}
              width={dimensions.width}
              height={dimensions.height}
              presence={presence}
            />
          )}

          {/* Fallback remote cursors from Convex presence when P2P is not connected */}
          {!isP2PConnected && presence
            .filter((p) => {
              // Exclude our own presence record
              const self = currentUser.id
                ? p.userId === currentUser.id
                : !!selfPresenceId && p._id === selfPresenceId
              if (self) return false
              // Hide cursors that have gone stale (using interval tick, never Date.now() in render)
              return presenceNow === 0 || presenceNow - p.lastSeen < 15000
            })
            .map((p) => (
              <Group key={p._id} x={p.cursorX} y={p.cursorY} listening={false}>
                <Circle
                  radius={p.isDrawing ? 8 : 5}
                  fill={p.userColor}
                  stroke={p.isDrawing ? '#000000' : '#FFFFFF'}
                  strokeWidth={p.isDrawing ? 2 : 1}
                  perfectDrawEnabled={false}
                />
                <Text
                  text={p.userName}
                  fontSize={11}
                  fontStyle="bold"
                  fill="white"
                  stroke={p.userColor}
                  strokeWidth={3}
                  x={-20}
                  y={-25}
                  align="center"
                  perfectDrawEnabled={false}
                />
              </Group>
            ))}

          {/* Cursor size indicator — positioned imperatively via cursorGroupRef so pointermove causes zero React re-renders */}
          {effectiveCanEdit && (selectedTool === 'brush' || selectedTool === 'eraser') && (() => {
            const hiddenLayer = !!activeLayerObj && activeLayerObj.visible === false
            const unloadedImageLayer =
              !!activeLayerObj &&
              (activeLayerObj.type === 'image' || activeLayerObj.type === 'ai-image') &&
              !konvaImages.has(activeLayerObj.id)
            // Mirror the handlePointerDown guard: erasing only works on paint/image/ai-image layers
            const eraserInvalidLayer = selectedTool === 'eraser' &&
              (!activeLayerObj || !['paint', 'image', 'ai-image'].includes(activeLayerObj.type))
            const isDisabled = hiddenLayer || unloadedImageLayer || eraserInvalidLayer
            const len = Math.max(12, size)
            const half = len / 2
            const outerRadius = Math.max(0.5, size / 2)
            const innerRadius = Math.max(0, size / 2 - 1)
            return (
              <Group ref={cursorGroupRef} visible={false} listening={false}>
                {isDisabled ? (
                  <Group opacity={0.9} listening={false}>
                    <Circle radius={len * 0.6} stroke="#ff4d4d" strokeWidth={1} fill="rgba(255,0,0,0.08)" perfectDrawEnabled={false} />
                    <Line points={[-half, -half, half, half]} stroke="#ff0000" strokeWidth={2} lineCap="round" perfectDrawEnabled={false} />
                    <Line points={[-half, half, half, -half]} stroke="#ff0000" strokeWidth={2} lineCap="round" perfectDrawEnabled={false} />
                  </Group>
                ) : colorMode === 'rainbow' && selectedTool === 'brush' ? (
                  <Group listening={false}>
                    {RAINBOW_CURSOR_ANGLES.map((seg) => (
                      <Arc
                        key={seg.index}
                        angle={30}
                        rotation={seg.rotation}
                        innerRadius={innerRadius}
                        outerRadius={outerRadius}
                        fill={seg.color}
                        opacity={0.8}
                        perfectDrawEnabled={false}
                      />
                    ))}
                    <Circle
                      radius={innerRadius}
                      fill="rgba(255, 255, 255, 0.1)"
                      listening={false}
                      perfectDrawEnabled={false}
                    />
                  </Group>
                ) : (
                  <Group listening={false}>
                    <Circle
                      radius={outerRadius}
                      fill={selectedTool === 'eraser' ? '#ff0000' : color}
                      opacity={selectedTool === 'eraser' ? 0.1 : 0.2}
                      listening={false}
                      perfectDrawEnabled={false}
                    />
                    <Circle
                      radius={outerRadius}
                      stroke={selectedTool === 'eraser' ? '#ff0000' : color}
                      strokeWidth={1}
                      opacity={0.8}
                      listening={false}
                      perfectDrawEnabled={false}
                    />
                  </Group>
                )}
              </Group>
            )
          })()}
        </Layer>

        {/* Shared transformer for transform tool (render on top for hit-testing) */}
        {selectedTool === 'transform' && (
          <Layer name={CAPTURE_OVERLAY_NAME}>
            <Transformer
              ref={transformerRef}
              rotateEnabled
              resizeEnabled
              padding={12}
              anchorSize={16}
              anchorCornerRadius={2}
              anchorStrokeWidth={2}
              rotateAnchorOffset={48}
              // Allow non-uniform on edge anchors; toggled to uniform for corners in onTransformStart
              keepRatio={false}
              onTransformStart={handleTransformStart}
              enabledAnchors={["top-left", "top-right", "bottom-left", "bottom-right", "middle-right", "middle-left", "top-center", "bottom-center"]}
              boundBoxFunc={(oldBox, newBox) => {
                const minSize = 10
                if (Math.abs(newBox.width) < minSize || Math.abs(newBox.height) < minSize) {
                  return oldBox
                }
                return newBox
              }}
            />
          </Layer>
        )}
      </Stage>
    </div>
  )
}

export const KonvaCanvas = memo(forwardRef(KonvaCanvasComponent))
KonvaCanvas.displayName = 'KonvaCanvas'
