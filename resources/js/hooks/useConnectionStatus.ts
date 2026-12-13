import { useEffect, useState } from 'react'
import { isRealtimeConnected, subscribeRealtimeStatus } from '../lib/api'

export type ConnectionStatus = 'connected' | 'reconnecting' | 'offline'

export function useConnectionStatus(): ConnectionStatus {
  const [wsConnected, setWsConnected] = useState<boolean>(true)
  const [browserOnline, setBrowserOnline] = useState<boolean>(true)

  useEffect(() => {
    setWsConnected(isRealtimeConnected())
    return subscribeRealtimeStatus((connected) => {
      setWsConnected(connected)
    })
  }, [])

  useEffect(() => {
    if (typeof window === 'undefined') return
    setBrowserOnline(navigator.onLine)
    const handleOnline = () => setBrowserOnline(true)
    const handleOffline = () => setBrowserOnline(false)
    window.addEventListener('online', handleOnline)
    window.addEventListener('offline', handleOffline)
    return () => {
      window.removeEventListener('online', handleOnline)
      window.removeEventListener('offline', handleOffline)
    }
  }, [])

  if (!browserOnline) return 'offline'
  if (!wsConnected) return 'reconnecting'
  return 'connected'
}
