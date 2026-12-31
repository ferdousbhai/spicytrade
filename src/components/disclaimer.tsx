import { cn } from '#/lib/utils'

/**
 * The line every research and symbol view closes on; the Disclosures link already lives in the page footer.
 */
export function Disclaimer({ className }: { className?: string }) {
  return (
    <footer className={cn('connect-footer', className)}>
      <span>Not financial advice.</span>
    </footer>
  )
}

/**
 * Top-of-page impersonal publisher notice on DD and brief views (`/dd`, `/dd/$slug`, `/briefs/$date`).
 */
export function DdNotice({ className }: { className?: string }) {
  return (
    <p className={cn('public-page-meta dd-notice', className)}>
      Impersonal market commentary for all readers; not tailored to your account, not paid by issuers, and not financial advice.
    </p>
  )
}
