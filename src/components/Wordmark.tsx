import { cn } from '@/lib/utils'

/**
 * The site's name in the display face. Each P carries one rung of the heat
 * ladder, mildest first: Bell, Poblano, Jalapeño (DIRECTION.md, `wordmark-heats`).
 * The heats need a dark ground: on white they fall below 3:1 contrast.
 * Callers set the size; the link around it supplies the accessible name.
 */
export function Wordmark({ className }: { className?: string }) {
  return (
    <span className={cn('font-display uppercase tracking-tight text-white', className)}>
      Let&apos;s <span className="text-heat-bell">P</span>e
      <span className="text-heat-poblano">p</span>
      <span className="text-heat-jalapeno">p</span>er
    </span>
  )
}
