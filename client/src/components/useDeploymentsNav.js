import { useEffect, useState } from 'react'
import { deploymentsAPI } from '../services/api'

/** Whether the menu shows Deployments. Hidden until the server says so, and on any error (feature off is a 404). */
export function useDeploymentsNav() {
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    let cancelled = false
    const probe = async () => {
      try {
        const response = await deploymentsAPI.nav()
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
