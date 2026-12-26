import { createFileRoute } from '@tanstack/react-router'

import { SpiceApp } from '../components/spice-app'
import { BrandMark } from '../components/wordmark'
import { PUBLIC_SNAPSHOT_URL } from '../deployment'
import {
  appViewHead,
  GLAMA_CONNECTOR_URL,
  isAppViewPath,
  SUPPORT_EMAIL,
  WATCH_SUMMARY_ID,
} from '../domain/site'

/**
 * The application shell: a pathless layout over Watch, Brief and Connect. It owns the
 * market, favorites, viewer and live-feed state, so moving between the views swaps only the
 * outlet and never remounts or refetches what they share.
 *
 * Browser-backed reactive stores intentionally make this app shell client-rendered;
 * API routes and scheduled Workers remain server-rendered. The views inherit that from here.
 */
export const Route = createFileRoute('/_app')({
  ssr: false,
  component: SpiceApp,
  pendingComponent: AppShellPlaceholder,
  /*
   * On the server the router stops collecting heads at the first client-rendered match, which is
   * this layout, so a view's own `head` never reached the document it is served in and every
   * view went out titled with the bare site name. This head does run there and is handed the
   * whole matched branch, so it titles the document for the view that matched; in the browser
   * the view's own head sets the same title after it.
   */
  head: ({ matches }) => {
    const view = matches.at(-1)?.fullPath
    // Starts the public boot read alongside the app shell bundle, without preloading it on
    // static legal or server-rendered pages. `syncFromCloud` only reuses this preload while
    // both sides stay a plain CORS fetch, so keep `crossOrigin` here and request headers off
    // the initial public read there.
    const preload = {
      as: 'fetch' as const,
      crossOrigin: 'anonymous' as const,
      href: PUBLIC_SNAPSHOT_URL,
      rel: 'preload',
    }
    if (view === undefined || !isAppViewPath(view)) return { links: [preload] }
    const head = appViewHead(view)
    return { ...head, links: [preload, ...(head.links ?? [])] }
  },
})

/**
 * What the server renders in place of the client-only shell. Matching the top bar and footer
 * geometry lets every app view paint its frame immediately without layout shift when the live
 * shell hydrates, and keeps support, legal, and directory links readable without JavaScript. On
 * `/watch` the Worker also fills `#watch-summary` with a plain reading of the public snapshot
 * (`server/watch-summary.ts`).
 */
function AppShellPlaceholder() {
  return (
    <div className="app-viewport">
      <div className="app-shell">
        <header className="top-bar">
          <a className="brand" href="/dd">
            <BrandMark />
          </a>
        </header>
        <div className="text-sm">
          <main id="main-content" className="main-content">
            <div dangerouslySetInnerHTML={{ __html: '' }} id={WATCH_SUMMARY_ID} suppressHydrationWarning />
          </main>
        </div>
        <nav aria-label="Legal and support" className="connect-footer app-footer">
          <a href={`mailto:${SUPPORT_EMAIL}`}>Support</a>
          <a href="/terms">Terms</a>
          <a href="/privacy">Privacy</a>
          <a href="/disclosures">Disclosures</a>
          <a href={GLAMA_CONNECTOR_URL} rel="noreferrer" target="_blank">Glama</a>
        </nav>
      </div>
    </div>
  )
}
