import { cn } from '@/lib/utils'

/**
 * The site's name in the display face. The apostrophe is a chili hanging from
 * the cap line, in the name's own ink (DIRECTION.md, `wordmark-chili`). It is
 * sized in em, so it follows whatever size the caller sets.
 * The typed apostrophe stays in the text at no size, so a copy and a search
 * still get "Let's Pepper"; the link around the name supplies the accessible name.
 */
export function Wordmark({ className }: { className?: string }) {
  return (
    <span className={cn('font-display uppercase tracking-tight text-white', className)}>
      Let
      <svg
        viewBox="0 -22 106 172"
        aria-hidden="true"
        focusable="false"
        className="ml-[.02em] inline-block h-[.482em] w-[.297em] overflow-visible align-[.246em]"
      >
        <path
          fill="currentColor"
          d="M30 22C42 8 86 8 96 30C106 58 78 112 6 150C42 112 50 76 42 52C38 40 26 34 30 22Z"
        />
        <path
          fill="none"
          stroke="currentColor"
          strokeWidth="18"
          strokeLinecap="round"
          d="M62 15C60 0 52-11 30-14"
        />
      </svg>
      <span className="text-[0px]">&apos;</span>s Pepper
    </span>
  )
}
