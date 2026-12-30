import { createFileRoute, useLocation } from '@tanstack/react-router'

import { AppFooter, PrimaryNav, SpiceApp } from '../components/spice-app'
import { DdSkeleton, WatchSkeleton } from '../components/view-skeletons'
import { BrandMark, HOME_LINK_LABEL } from '../components/wordmark'
import { PUBLIC_THESES_URL } from '../data/theses'
import { PUBLIC_SNAPSHOT_URL } from '../deployment'
import {
  appViewHead,
  isAppViewPath,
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
    // Starts the public boot reads alongside the app shell bundle, without preloading them on
    // static legal or server-rendered pages. Watch and DD hold their skeleton until both the
    // snapshot and the theses settle, so both start at parse time. `syncFromCloud` and
    // `loadPublicJson` only reuse a preload while both sides stay a plain CORS fetch, so keep
    // `crossOrigin` here and request headers off those reads.
    const preloads = [PUBLIC_SNAPSHOT_URL, PUBLIC_THESES_URL].map((href) => ({
      as: 'fetch' as const,
      crossOrigin: 'anonymous' as const,
      href,
      rel: 'preload',
    }))
    if (view === undefined || !isAppViewPath(view)) return { links: preloads }
    const head = appViewHead(view)
    return { ...head, links: [...preloads, ...(head.links ?? [])] }
  },
})

/**
 * What the server renders in place of the client-only shell: the live shell's own top bar,
 * navigation, footer and view skeleton, so the frame painted before hydration is the frame kept
 * after it and nothing jumps. On `/watch` the Worker fills `#watch-summary` with a plain reading
 * of the public snapshot inside `<noscript>` (`server/watch-summary.ts`): crawlers and readers
 * without JavaScript get the list, while a browser about to hydrate never paints it.
 */
function AppShellPlaceholder() {
  const view = useLocation({ select: (location) => location.pathname.replace(/\/+$/, '') })
  return (
    <div className="app-viewport">
      <div className="app-shell">
        <header className="top-bar">
          <a aria-label={HOME_LINK_LABEL} className="brand" href="/dd">
            <BrandMark />
          </a>
        </header>
        <PrimaryNav />
        <div className="text-sm">
          <main id="main-content" className="main-content">
            <div className="shell-pending">
              {view === '/watch' && <WatchSkeleton />}
              {view === '/dd' && <DdSkeleton />}
            </div>
            <div dangerouslySetInnerHTML={{ __html: '' }} id={WATCH_SUMMARY_ID} suppressHydrationWarning />
          </main>
        </div>
        <AppFooter />
      </div>
    </div>
  )
}
