import React, { useEffect, useRef, useState } from 'react'
import { Copy, Users, Share2 } from 'lucide-react'
import { Id } from '../../convex/_generated/dataModel'

interface SessionInfoProps {
  sessionId: Id<'paintingSessions'> | null
  userCount: number
  currentUser: {
    name: string
    color: string
  }
}

export function SessionInfo({ sessionId, userCount, currentUser }: SessionInfoProps) {
  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [])

  const handleCopySessionId = async () => {
    if (!sessionId) return
    try {
      const url = `${window.location.origin}?session=${sessionId}`
      await navigator.clipboard.writeText(url)
      setCopied(true)
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => setCopied(false), 2000)
    } catch {
      // Clipboard API may be unavailable in non-secure contexts
    }
  }

  if (!sessionId) return null

  return (
    <div className="absolute top-4 left-4 bg-white rounded-lg shadow-lg p-4 max-w-sm">
      <div className="flex items-center gap-2 mb-3">
        <div
          className="w-4 h-4 rounded-full"
          style={{ backgroundColor: currentUser.color }}
          aria-hidden="true"
        />
        <span className="font-medium text-sm">{currentUser.name}</span>
      </div>

      <div className="flex items-center gap-2 mb-2">
        <Users className="w-4 h-4 text-gray-500" aria-hidden="true" />
        <span className="text-sm text-gray-600">
          {userCount} user{userCount !== 1 ? 's' : ''} online
        </span>
      </div>

      <div className="flex items-center gap-2">
        <Share2 className="w-4 h-4 text-gray-500" aria-hidden="true" />
        <button
          type="button"
          onClick={handleCopySessionId}
          className="flex items-center gap-1 text-sm text-blue-600 hover:text-blue-700 transition-colors py-2.5 -my-2.5 px-1 -mx-1"
        >
          <Copy className="w-3 h-3" aria-hidden="true" />
          {copied ? 'Copied!' : 'Share session'}
        </button>
      </div>

      <div className="mt-2 text-xs text-gray-600 font-mono bg-gray-50 p-2 rounded">
        Session: {sessionId.slice(-8)}
      </div>
    </div>
  )
}
