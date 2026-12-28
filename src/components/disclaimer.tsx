import { cn } from '#/lib/utils'

/**
 * The line every recommendation closes on; the Disclosures link already lives in the page footer.
 */
export function Disclaimer({ className }: { className?: string }) {
  return (
    <footer className={cn('connect-footer', className)}>
      <span>Not financial advice.</span>
    </footer>
  )
}
