import { useSyncExternalStore } from 'react'
import { convexHigh } from '../lib/convex'

export type ConnectionStatus = 'connected' | 'reconnecting' | 'offline'

function subscribeWsConnected(onStoreChange: () => void): () => void {
  if (typeof convexHigh.subscribeToConnectionState !== 'function') {
    return () => {}
  }
  return convexHigh.subscribeToConnectionState(() => {
    onStoreChange()
  })
}

function getWsConnectedSnapshot(): boolean {
  try {
    return convexHigh.connectionState().isWebSocketConnected
  } catch {
    return true
  }
}

function getServerTrueSnapshot(): boolean {
  return true
}

function subscribeBrowserOnline(onStoreChange: () => void): () => void {
  if (typeof window === 'undefined') {
    return () => {}
  }
  window.addEventListener('online', onStoreChange)
  window.addEventListener('offline', onStoreChange)
  return () => {
    window.removeEventListener('online', onStoreChange)
    window.removeEventListener('offline', onStoreChange)
  }
}

function getBrowserOnlineSnapshot(): boolean {
  if (typeof navigator === 'undefined') return true
  return navigator.onLine
}

/**
 * Tracks the Convex WebSocket connection state (plus navigator.onLine) so the
 * UI can show a live/reconnecting/offline indicator.
 */
export function useConnectionStatus(): ConnectionStatus {
  // Server snapshots return true so SSR HTML assumes connected/online and
  // avoids touching the sync client on the server.
  const wsConnected = useSyncExternalStore(
    subscribeWsConnected,
    getWsConnectedSnapshot,
    getServerTrueSnapshot
  )
  const browserOnline = useSyncExternalStore(
    subscribeBrowserOnline,
    getBrowserOnlineSnapshot,
    getServerTrueSnapshot
  )

  if (!browserOnline) return 'offline'
  if (!wsConnected) return 'reconnecting'
  return 'connected'
}
