import { Link } from '@tanstack/react-router'
import { type ReactNode } from 'react'
import { SUPPORT_EMAIL } from '../domain/site'
import { Gauge, Newspaper, Plug } from './icons'
import { BrandMark, HOME_LINK_LABEL } from './wordmark'

/** Support and the legal pages, shared by the legal pages' header and the Connect view's footer. */
export function LegalLinks() {
  return (
    <>
      <a href={`mailto:${SUPPORT_EMAIL}`}>Support</a>
      <Link to="/terms">Terms</Link>
      <Link to="/privacy">Privacy</Link>
      <Link to="/disclosures">Disclosures</Link>
    </>
  )
}

export function SitePage({
  activeNav,
  children,
  hero,
  intro,
  layout = 'editorial',
  title,
}: {
  activeNav?: 'watch' | 'brief'
  children: ReactNode
  hero?: ReactNode
  intro?: string
  layout?: 'editorial' | 'wide'
  title: string
}) {
  return (
    <div className="site-page" data-layout={layout}>
      <a className="skip-link" href="#page-content">Skip to content</a>
      <header className="site-header">
        <Link aria-label={HOME_LINK_LABEL} className="site-brand" to="/watch">
          <BrandMark />
        </Link>
        <nav aria-label="Primary" className="site-app-nav">
          <Link data-active={activeNav === 'watch' ? 'true' : undefined} to="/watch">
            <Gauge aria-hidden="true" />
            <span>Watch</span>
          </Link>
          <Link data-active={activeNav === 'brief' ? 'true' : undefined} to="/brief">
            <Newspaper aria-hidden="true" />
            <span>Brief</span>
          </Link>
          <a href="/connect">
            <Plug aria-hidden="true" />
            <span>Connect</span>
          </a>
        </nav>
        <nav aria-label="Site" className="site-meta-nav top-actions">
          <span className="status-pill" data-tone="closed">
            <span aria-hidden="true" className="market-status" data-tone="closed" />
            <span className="quote-source">Snapshot</span>
          </span>
          <a className="top-link" href={`mailto:${SUPPORT_EMAIL}`}>Support</a>
          <a className="owner-sign-in" href="/connect">Sign in</a>
        </nav>
      </header>
      <main className="site-content" id="page-content">
        <header className="site-title">
          <div className="site-title-copy">
            <h1>{title}</h1>
            {intro && <p>{intro}</p>}
          </div>
          {hero}
        </header>
        <div className="site-prose">{children}</div>
      </main>
      <footer className="site-footer">
        <span>© 2026 spicytrade</span>
        <nav aria-label="Legal" className="site-footer-links">
          <Link to="/briefs">Briefs</Link>
          <LegalLinks />
        </nav>
      </footer>
    </div>
  )
}
