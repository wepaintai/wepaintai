import { useCallback, useState } from 'react'

export function useLibrary() {
  const [isLibraryModalOpen, setIsLibraryModalOpen] = useState(false)

  const openLibrary = useCallback(() => setIsLibraryModalOpen(true), [])
  const closeLibrary = useCallback(() => setIsLibraryModalOpen(false), [])

  return {
    isLibraryModalOpen,
    openLibrary,
    closeLibrary,
  }
}
