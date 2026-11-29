import { useEffect } from 'react'

export function useArtworkSync(enabled, startAutosync) {
  useEffect(() => {
    if (enabled) return startAutosync()
  }, [enabled, startAutosync])
}
