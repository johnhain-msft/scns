'use client'

/**
 * The "one app, two modes" seam: when the person has chosen simple mode,
 * the root path lands on /simple instead of the operator overview. Every
 * other operator route stays reachable — this only redirects the landing.
 */
import { useEffect } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import { readUiMode } from '@/lib/ui-mode'

export function ModeRedirect() {
  const pathname = usePathname()
  const router = useRouter()

  useEffect(() => {
    if (pathname === '/' && readUiMode() === 'simple') {
      router.replace('/simple')
    }
  }, [pathname, router])

  return null
}
