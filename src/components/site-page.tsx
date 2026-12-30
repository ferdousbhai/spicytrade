import { Link } from '@tanstack/react-router'
import { type ReactNode } from 'react'
import { GLAMA_CONNECTOR_URL, SUPPORT_EMAIL } from '../domain/site'
import { Gauge, Newspaper, Plug, Tag } from './icons'
import { BrandMark, HOME_LINK_LABEL } from './wordmark'

/** Support, legal pages, and directory listing shared by `SitePage` and the app shell footer. */
export function LegalLinks() {
  return (
    <>
      <a href={`mailto:${SUPPORT_EMAIL}`}>Support</a>
      <Link to="/terms">Terms</Link>
      <Link to="/privacy">Privacy</Link>
      <Link to="/disclosures">Disclosures</Link>
      <a href={GLAMA_CONNECTOR_URL} rel="noreferrer" target="_blank">Glama</a>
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
  activeNav?: 'watch' | 'dd'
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
        <Link aria-label={HOME_LINK_LABEL} className="site-brand" to="/dd">
          <BrandMark />
        </Link>
      </header>
      {/* Outside the header: its backdrop blur would otherwise become the containing block of the
          fixed tab bar, pinning it under the header instead of to the viewport. */}
      <nav aria-label="Primary" className="site-app-nav">
        <Link data-active={activeNav === 'dd' ? 'true' : undefined} to="/dd">
          <Newspaper aria-hidden="true" />
          <span>DD</span>
        </Link>
        <Link data-active={activeNav === 'watch' ? 'true' : undefined} to="/watch">
          <Gauge aria-hidden="true" />
          <span>Watch</span>
        </Link>
        <a href="/connect">
          <Plug aria-hidden="true" />
          <span>Connect</span>
        </a>
        <a href="/pricing">
          <Tag aria-hidden="true" />
          <span>Pricing</span>
        </a>
      </nav>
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
