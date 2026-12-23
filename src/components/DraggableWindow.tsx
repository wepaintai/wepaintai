import React from 'react'

interface DraggableWindowProps {
  title: string
  initialPosition?: { x: number; y: number }
  position?: { x: number; y: number }
  onMove?: (pos: { x: number; y: number }) => void
  onDragEnd?: (pos: { x: number; y: number }, rect: DOMRect | null) => void
  onClose?: () => void
  onDock?: () => void
  width?: number
  children: React.ReactNode
  onMouseOverToolbox?: (over: boolean) => void
}

export function DraggableWindow({
  title,
  initialPosition = { x: 260, y: 200 },
  position,
  onMove,
  onDragEnd,
  onClose,
  onDock,
  width = 220,
  children,
  onMouseOverToolbox,
}: DraggableWindowProps) {
  const [isDragging, setIsDragging] = React.useState(false)
  const [pos, setPos] = React.useState(initialPosition)
  const dragOffsetRef = React.useRef({ x: 0, y: 0 })
  const latestPosRef = React.useRef(position ?? initialPosition)
  const onMoveRef = React.useRef(onMove)
  const onDragEndRef = React.useRef(onDragEnd)
  const ref = React.useRef<HTMLDivElement>(null)

  React.useEffect(() => {
    latestPosRef.current = position ?? pos
    onMoveRef.current = onMove
    onDragEndRef.current = onDragEnd
  }, [position, pos, onMove, onDragEnd])

  const initX = initialPosition.x
  const initY = initialPosition.y
  React.useEffect(() => {
    if (!position) {
      setPos({ x: initX, y: initY })
    }
  }, [initX, initY, position])

  const startDrag = (e: React.MouseEvent | React.TouchEvent) => {
    // React touchstart listeners are passive; `touch-none` on the header
    // prevents scrolling without triggering a passive-listener warning.
    if (!('touches' in e)) {
      e.preventDefault()
    }
    const clientX = 'touches' in e ? e.touches[0].clientX : e.clientX
    const clientY = 'touches' in e ? e.touches[0].clientY : e.clientY
    const rect = ref.current?.getBoundingClientRect()
    if (rect) dragOffsetRef.current = { x: clientX - rect.left, y: clientY - rect.top }
    setIsDragging(true)
  }

  // Attach listeners once per drag gesture instead of tearing down & re-binding on every drag pixel
  React.useEffect(() => {
    if (!isDragging) return
    const handleMove = (e: MouseEvent | TouchEvent) => {
      if ('touches' in e) {
        e.preventDefault()
      }
      const clientX = 'touches' in e ? e.touches[0].clientX : e.clientX
      const clientY = 'touches' in e ? e.touches[0].clientY : e.clientY
      const newX = clientX - dragOffsetRef.current.x
      const newY = clientY - dragOffsetRef.current.y
      const maxX = window.innerWidth - (ref.current?.offsetWidth || width)
      const maxY = window.innerHeight - (ref.current?.offsetHeight || 300)
      const next = {
        x: Math.max(0, Math.min(newX, maxX)),
        y: Math.max(0, Math.min(newY, maxY)),
      }
      latestPosRef.current = next
      setPos(next)
      onMoveRef.current?.(next)
    }
    const handleEnd = () => {
      setIsDragging(false)
      if (onDragEndRef.current) {
        const rect = ref.current?.getBoundingClientRect() ?? null
        onDragEndRef.current(latestPosRef.current, rect)
      }
    }
    document.addEventListener('mousemove', handleMove)
    document.addEventListener('mouseup', handleEnd)
    document.addEventListener('touchmove', handleMove, { passive: false })
    document.addEventListener('touchend', handleEnd)
    document.addEventListener('touchcancel', handleEnd)
    return () => {
      document.removeEventListener('mousemove', handleMove)
      document.removeEventListener('mouseup', handleEnd)
      document.removeEventListener('touchmove', handleMove)
      document.removeEventListener('touchend', handleEnd)
      document.removeEventListener('touchcancel', handleEnd)
    }
  }, [isDragging, width])

  return (
    <div
      ref={ref}
      className="fixed z-50 select-none"
      style={{ left: (position ?? pos).x, top: (position ?? pos).y, width }}
      onMouseEnter={() => onMouseOverToolbox?.(true)}
      onMouseLeave={() => onMouseOverToolbox?.(false)}
    >
      <div className="bg-black/90 backdrop-blur-md border border-white/20 overflow-hidden">
        <div
          className={`flex items-center justify-between px-2 py-1.5 border-b border-white/20 touch-none ${
            isDragging ? 'cursor-grabbing' : 'cursor-grab'
          }`}
          onMouseDown={startDrag}
          onTouchStart={startDrag}
        >
          <div className="text-xs font-medium text-white/80">{title}</div>
          <div className="flex items-center gap-1">
            {onDock && (
              <button
                type="button"
                onMouseDown={(e) => e.stopPropagation()}
                onTouchStart={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation()
                  onDock()
                }}
                className="p-0.5 hover:bg-white/20 rounded text-white/80 hover:text-white"
                aria-label="Dock back to toolbox"
                title="Dock"
              >
                {/* simple dock icon using box shape */}
                <span className="block w-3 h-3 border border-white/60" />
              </button>
            )}
            {onClose && (
              <button
                type="button"
                onMouseDown={(e) => e.stopPropagation()}
                onTouchStart={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation()
                  onClose()
                }}
                className="p-0.5 hover:bg-white/20 rounded text-white/80 hover:text-white leading-none"
                aria-label="Close"
                title="Close"
              >
                ×
              </button>
            )}
          </div>
        </div>
        <div className="p-2">{children}</div>
      </div>
    </div>
  )
}
