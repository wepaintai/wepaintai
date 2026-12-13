import React, { useState, useEffect } from 'react'
import type { ConnectionMode } from '../lib/webrtc/types'
import { useP2PMetrics, useRemoteStrokes, type P2PLiveStore } from '../lib/webrtc/p2pLiveStore'

interface P2PDebugPanelProps {
  isConnected: boolean
  connectionMode: ConnectionMode
  /** Subscribed here so live P2P traffic only re-renders this panel. */
  liveStore: P2PLiveStore
}

export function P2PDebugPanel({
  isConnected,
  connectionMode,
  liveStore,
}: P2PDebugPanelProps) {
  const metrics = useP2PMetrics(liveStore)
  const remoteStrokesCount = useRemoteStrokes(liveStore).size
  const [isExpanded, setIsExpanded] = useState(false)
  const [apiCallCount, setApiCallCount] = useState(0)
  const [p2pMessageCount, setP2PMessageCount] = useState(0)

  // Monitor backend API calls
  useEffect(() => {
    const originalFetch = window.fetch
    let count = 0

    window.fetch = function (...args) {
      const url = args[0]?.toString?.() ?? ''
      if (url.includes('/app/sessions/')) {
        count++
        setApiCallCount(count)
        if (url.includes('/live-strokes')) {
          console.warn('⚠️ SERVER LIVE STROKE DETECTED - P2P may not be working!')
        }
      }
      return originalFetch.apply(this, args)
    }

    return () => {
      window.fetch = originalFetch
    }
  }, [])

  // Track P2P messages
  useEffect(() => {
    if (metrics) {
      setP2PMessageCount(metrics.packetsSent + metrics.packetsReceived)
    }
  }, [metrics])

  if (!isExpanded) {
    return (
      <button
        onClick={() => setIsExpanded(true)}
        className="fixed bottom-20 right-4 bg-blue-600 text-white px-3 py-1 rounded text-xs hover:bg-blue-700"
      >
        P2P Debug
      </button>
    )
  }

  return (
    <div className="fixed bottom-20 right-4 bg-white border-2 border-gray-300 rounded-lg shadow-lg p-4 w-80 z-50">
      <div className="flex justify-between items-center mb-3">
        <h3 className="font-bold text-sm">P2P Debug Panel</h3>
        <button
          onClick={() => setIsExpanded(false)}
          className="text-gray-500 hover:text-gray-700"
        >
          ✕
        </button>
      </div>

      <div className="space-y-2 text-xs">
        <div className="border-b pb-2">
          <div className="flex justify-between">
            <span>P2P Status:</span>
            <span className={isConnected ? 'text-green-600' : 'text-red-600'}>
              {isConnected ? '✓ Connected' : '✗ Disconnected'}
            </span>
          </div>
          <div className="flex justify-between">
            <span>Mode:</span>
            <span className="font-mono">{connectionMode}</span>
          </div>
        </div>

        <div className="border-b pb-2">
          <div className="font-semibold mb-1">Live Activity:</div>
          <div className="flex justify-between">
            <span>P2P Messages:</span>
            <span className="font-mono text-green-600">{p2pMessageCount}</span>
          </div>
          <div className="flex justify-between">
            <span>Server API Calls:</span>
            <span className={`font-mono ${apiCallCount > 10 ? 'text-red-600' : 'text-gray-600'}`}>
              {apiCallCount}
            </span>
          </div>
          <div className="flex justify-between">
            <span>Remote Strokes:</span>
            <span className="font-mono">{remoteStrokesCount}</span>
          </div>
        </div>

        {metrics && (
          <div className="border-b pb-2">
            <div className="font-semibold mb-1">P2P Performance:</div>
            <div className="flex justify-between">
              <span>Latency:</span>
              <span className={`font-mono ${metrics.latency < 50 ? 'text-green-600' : 'text-yellow-600'}`}>
                {metrics.latency}ms
              </span>
            </div>
            <div className="flex justify-between">
              <span>Peers:</span>
              <span className="font-mono">{metrics.connectedPeers}</span>
            </div>
            <div className="flex justify-between">
              <span>Sent:</span>
              <span className="font-mono">{metrics.packetsSent}</span>
            </div>
            <div className="flex justify-between">
              <span>Received:</span>
              <span className="font-mono">{metrics.packetsReceived}</span>
            </div>
            <div className="flex justify-between">
              <span>Bandwidth:</span>
              <span className="font-mono">{(metrics.bytesTransferred / 1024).toFixed(1)}KB</span>
            </div>
          </div>
        )}

        <div className="bg-gray-50 p-2 rounded">
          <div className="font-semibold mb-1">P2P Status:</div>
          {isConnected ? (
            <div className="text-green-600">
              ✓ P2P Active - Live strokes via P2P only
            </div>
          ) : (
            <div className="text-red-600">
              ✗ P2P Required - No connection established
            </div>
          )}
          {apiCallCount > 5 && (
            <div className="text-blue-600 mt-1">
              ℹ Server activity: {apiCallCount} calls (completed strokes only)
            </div>
          )}
        </div>

        <div className="text-gray-500 text-xs pt-2">
          <p>• P2P messages should increase while painting</p>
          <p>• Server API calls should stay low during painting</p>
          <p>• Check console for detailed warnings</p>
        </div>
      </div>
    </div>
  )
}
