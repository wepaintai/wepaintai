import React, { memo, useEffect, useState } from 'react'
import { Eye } from 'lucide-react'
import { Id } from '../../convex/_generated/dataModel'
import type { UserPresence } from '../hooks/usePaintingSession'
import type { ConnectionStatus } from '../hooks/useConnectionStatus'

interface PresenceStripProps {
  presence: UserPresence[]
  currentUser: {
    id: Id<'users'> | null
    name: string
    color: string
  }
  /** Stable client id identifying this browser when the user is a guest */
  selfPresenceId?: string
  connectionStatus: ConnectionStatus
  /** True when the caller has read-only access (e.g. public view-only link) */
  readOnly?: boolean
}

// Presence records older than this are treated as gone (the server already
// filters at 5 minutes; this keeps the strip snappier).
const ACTIVE_WINDOW_MS = 2 * 60 * 1000
const STALENESS_TICK_MS = 15_000

function initialOf(name: string): string {
  const trimmed = name.trim()
  return trimmed ? trimmed[0].toUpperCase() : '?'
}

function srgbToLinear(channel255: number): number {
  const c = channel255 / 255
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const sNorm = s / 100
  const lNorm = l / 100
  const c = (1 - Math.abs(2 * lNorm - 1)) * sNorm
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1))
  const m = lNorm - c / 2
  let r: number
  let g: number
  let b: number
  const hue = ((h % 360) + 360) % 360
  if (hue < 60) [r, g, b] = [c, x, 0]
  else if (hue < 120) [r, g, b] = [x, c, 0]
  else if (hue < 180) [r, g, b] = [0, c, x]
  else if (hue < 240) [r, g, b] = [0, x, c]
  else if (hue < 300) [r, g, b] = [x, 0, c]
  else [r, g, b] = [c, 0, x]
  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)]
}

/** Pick dark or white text for WCAG contrast against an arbitrary CSS color. */
function avatarTextColor(bgColor: string): '#111827' | '#ffffff' {
  const color = bgColor.trim()
  let rgb: [number, number, number] | null = null

  const hex6 = /^#([0-9a-f]{6})$/i.exec(color)
  if (hex6) {
    const n = parseInt(hex6[1], 16)
    rgb = [(n >> 16) & 255, (n >> 8) & 255, n & 255]
  } else {
    const hex3 = /^#([0-9a-f]{3})$/i.exec(color)
    if (hex3) {
      rgb = [
        parseInt(hex3[1][0] + hex3[1][0], 16),
        parseInt(hex3[1][1] + hex3[1][1], 16),
        parseInt(hex3[1][2] + hex3[1][2], 16),
      ]
    } else {
      const rgbMatch = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(color)
      if (rgbMatch) {
        rgb = [Number(rgbMatch[1]), Number(rgbMatch[2]), Number(rgbMatch[3])]
      } else {
        const hslMatch = /^hsla?\(\s*([\d.]+)\s*,\s*([\d.]+)%\s*,\s*([\d.]+)%/i.exec(color)
        if (hslMatch) {
          rgb = hslToRgb(Number(hslMatch[1]), Number(hslMatch[2]), Number(hslMatch[3]))
        }
      }
    }
  }

  if (!rgb) return '#ffffff'
  const luminance =
    0.2126 * srgbToLinear(rgb[0]) +
    0.7152 * srgbToLinear(rgb[1]) +
    0.0722 * srgbToLinear(rgb[2])
  // Crossover point where dark #111827 exceeds white contrast
  return luminance > 0.179 ? '#111827' : '#ffffff'
}

/**
 * Presence rows for everyone but the current user, deduped by identity
 * (userId, or the opaque record id for guests) and limited to recently-active
 * records. Shared so every online count in the UI agrees with the strip.
 */
export function activeCollaborators(
  presence: UserPresence[],
  currentUserId: Id<'users'> | null,
  selfPresenceId?: string,
  now: number = Date.now(),
): UserPresence[] {
  const isSelf = (p: UserPresence) =>
    currentUserId ? p.userId === currentUserId : !!selfPresenceId && p._id === selfPresenceId
  const seen = new Set<string>()
  return presence.filter((p) => {
    if (isSelf(p)) return false
    if (now - p.lastSeen > ACTIVE_WINDOW_MS) return false
    const key = p.userId?.toString() || p._id.toString()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export const PresenceStrip = memo(function PresenceStrip({
  presence,
  currentUser,
  selfPresenceId,
  connectionStatus,
  readOnly = false,
}: PresenceStripProps) {
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const timer = window.setInterval(() => {
      setNow(Date.now())
    }, STALENESS_TICK_MS)
    return () => window.clearInterval(timer)
  }, [])

  const collaborators = activeCollaborators(presence, currentUser.id, selfPresenceId, now)

  const onlineCount = collaborators.length + 1
  const maxDots = 5
  const shownCollaborators = collaborators.slice(0, maxDots)
  const overflow = collaborators.length - shownCollaborators.length

  const connectionLabel =
    connectionStatus === 'connected'
      ? 'Connected'
      : connectionStatus === 'reconnecting'
        ? 'Reconnecting…'
        : 'Offline'

  return (
    <div
      className="absolute top-2 left-1/2 -translate-x-1/2 z-20 flex items-center gap-2 bg-white/90 backdrop-blur-sm rounded-full shadow px-2.5 py-1.5 text-xs text-gray-700 select-none"
      role="status"
      aria-label={`${readOnly ? 'View only. ' : ''}${onlineCount} ${onlineCount === 1 ? 'person' : 'people'} online. ${connectionLabel}`}
    >
      {readOnly && (
        <span
          className="inline-flex items-center gap-1 rounded-full bg-amber-100 text-amber-800 border border-amber-300/70 px-2 py-0.5 text-[11px] font-medium whitespace-nowrap"
          title="Public view-only painting — ask the owner for a collaborate link to edit"
        >
          <Eye className="w-3 h-3" aria-hidden="true" />
          View only
        </span>
      )}
      {/* Connection indicator */}
      {connectionStatus === 'connected' ? (
        <span className="w-2 h-2 rounded-full bg-green-500 shrink-0" title="Connected" aria-hidden="true" />
      ) : (
        <span
          className={`flex items-center gap-1 shrink-0 font-medium ${
            connectionStatus === 'reconnecting' ? 'text-amber-600' : 'text-red-600'
          }`}
        >
          <span
            className={`w-2 h-2 rounded-full ${
              connectionStatus === 'reconnecting' ? 'bg-amber-500 animate-pulse' : 'bg-red-500'
            }`}
            aria-hidden="true"
          />
          {connectionLabel}
        </span>
      )}

      {/* Collaborator dots (self first) */}
      <div className="flex items-center -space-x-1.5" aria-hidden="true">
        <span
          className="w-5 h-5 rounded-full ring-2 ring-white flex items-center justify-center text-[9px] font-bold"
          style={{
            backgroundColor: currentUser.color,
            color: avatarTextColor(currentUser.color),
          }}
          title={`${currentUser.name} (you)`}
        >
          {initialOf(currentUser.name)}
        </span>
        {shownCollaborators.map((p) => (
          <span
            key={p._id}
            className="w-5 h-5 rounded-full ring-2 ring-white flex items-center justify-center text-[9px] font-bold"
            style={{
              backgroundColor: p.userColor,
              color: avatarTextColor(p.userColor),
            }}
            title={p.userName}
          >
            {initialOf(p.userName)}
          </span>
        ))}
        {overflow > 0 && (
          <span className="w-5 h-5 rounded-full ring-2 ring-white bg-gray-700 flex items-center justify-center text-[9px] font-bold text-white">
            +{overflow}
          </span>
        )}
      </div>

      <span className="text-gray-600 whitespace-nowrap">
        {onlineCount} online
      </span>
    </div>
  )
})
