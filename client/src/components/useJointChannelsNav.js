import { useEffect, useState } from 'react'
import { jointChannelsAPI } from '../services/api'

/** Whether the menu shows Joint Channels. Hidden until the server says so, and on any error (feature off is a 404). */
export function useJointChannelsNav() {
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    let cancelled = false
    const probe = async () => {
      try {
        const response = await jointChannelsAPI.nav()
        if (!cancelled) setVisible(Boolean(response.data?.visible))
      } catch {
        // Leave the entry hidden.
      }
    }
    probe()
    return () => {
      cancelled = true
    }
  }, [])
  return visible
}
