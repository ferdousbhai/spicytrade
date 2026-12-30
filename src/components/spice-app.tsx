import { createContext, useCallback, useContext, useEffect, useMemo, useRef, type ReactNode } from 'react'
import { Link, Outlet, useMatchRoute, useRouter } from '@tanstack/react-router'
import { Gauge, Newspaper, Plug, Tag } from './icons'

import { Alert, AlertDescription, AlertTitle } from '#/components/ui/alert'
import { Button } from '#/components/ui/button'
import { Empty, EmptyDescription, EmptyHeader } from '#/components/ui/empty'
import { defaultMarketSymbol, selectLiveMarketSymbols } from '../data/collections'
import { type DailyBrief } from '../domain/brief'
import { type Catalyst } from '../domain/catalyst'
import { type PublicSymbolLookup, type PublicTicker, type Ticker } from '../domain/market'
import { type PublicThesesResponse } from '../domain/thesis'
import { useLiveMarket } from '../data/live-market'
import { useTheses } from '../data/theses'
import { useMemberQuotes } from '../data/member-quotes'
import { useMarket } from '../data/use-market'
import { useWorkspaceFavorites } from '../data/use-workspace-favorites'
import { hasWebMcpRegistry } from '../lib/webmcp'
import { type Viewer, useViewer } from './auth-gate'
import { LegalLinks } from './site-page'
import { TopBar } from './top-bar'
import type { AppView, WebMcpWorkspace } from './webmcp-tools'

/** Where the application itself lives: `/` redirects here, and a symbol chosen anywhere lands here. */
const WATCH_PATH = '/watch'
const EMPTY_CATALYSTS: readonly Catalyst[] = []
const EMPTY_TICKERS: readonly PublicTicker[] = []

/**
 * Everything the three views share, computed once by the layout route and handed down. The
 * views are sibling routes under one layout, so moving between them never remounts this state
 * or re-runs the market, favorites or live-feed hooks: each of those owns a subscription or a
 * browser store, and running them per route would reconnect the feed and re-read storage on
 * every tab change.
 */
type Workspace = {
  authError?: string
  brief?: DailyBrief
  catalysts: readonly Catalyst[]
  chooseSymbol: (symbol: string, lookup?: PublicSymbolLookup) => void
  favorites: ReturnType<typeof useWorkspaceFavorites>
  /** Whether this browser holds a tastytrade login, the only source of quotes. */
  connected: boolean
  quotesFailed: boolean
  selected?: Ticker
  selectionError?: string
  /** The snapshot and the theses read have both settled, so a view paints once, in its final layout. */
  snapshotReady: boolean
  /** The boot finished without a snapshot. */
  snapshotUnavailable: boolean
  theses?: PublicThesesResponse
  tickers: readonly Ticker[]
  viewer: Viewer | null
}

const WorkspaceContext = createContext<Workspace | undefined>(undefined)

export function useWorkspace(): Workspace {
  const workspace = useContext(WorkspaceContext)
  // A view rendered outside the layout has no market to read; saying so beats rendering an
  // empty market as if it were real.
  if (!workspace) throw new Error('A spicytrade view rendered outside the application layout.')
  return workspace
}

/**
 * Loads the WebMCP tool definitions only in browsers that actually expose `modelContext`,
 * keeping the schema and handler code out of the normal visitor bundle.
 */
function useLazyWebMcpTools(workspace: WebMcpWorkspace) {
  const latest = useRef(workspace)
  useEffect(() => {
    latest.current = workspace
  })

  useEffect(() => {
    if (!hasWebMcpRegistry()) return
    const controller = new AbortController()
    void import('./webmcp-tools').then(({ registerWorkspaceWebMcpTools }) => {
      if (!controller.signal.aborted) registerWorkspaceWebMcpTools(latest, controller.signal)
    })
    return () => controller.abort()
  }, [])
}

export function SpiceApp() {
  const auth = useViewer()
  const viewer: Viewer | null = auth.phase === 'ready' ? auth.user : null
  const authError = auth.phase === 'error' ? auth.message : undefined
  const router = useRouter()
  const matchRoute = useMatchRoute()
  const market = useMarket()
  const thesesRead = useTheses()
  const { chooseSymbol: saveSelectedSymbol, preference, snapshot } = market
  const { connected, failed: quotesFailed, tickers } = useMemberQuotes(snapshot?.tickers ?? EMPTY_TICKERS)
  const favorites = useWorkspaceFavorites(viewer?.id, preference)
  // A thesis outranks the brief on both views, so they wait for the theses read to settle (loaded
  // or failed) rather than paint the brief layout and swap it for the DD hub a beat later.
  const snapshotReady = Boolean(snapshot) && !thesesRead.loading
  const snapshotUnavailable = market.bootstrapComplete && !snapshot
  const fallbackSymbol = snapshot && defaultMarketSymbol(snapshot)
  const selected = tickers.find((ticker) => ticker.symbol === preference?.selectedSymbol)
    ?? tickers.find((ticker) => ticker.symbol === fallbackSymbol)
  // Favorites stream in the table's default order (volume, busiest first), so when there are more
  // of them than one socket carries, the ones that stream are the ones on top of the list.
  const streamSymbols = useMemo(() => {
    const volumeOf = new Map(tickers.map((ticker) => [ticker.symbol, ticker.volume ?? 0]))
    const pinnedByVolume = [...favorites.pinnedSymbols]
      .sort((left, right) => (volumeOf.get(right) ?? 0) - (volumeOf.get(left) ?? 0) || left.localeCompare(right))
    return selectLiveMarketSymbols(
      selected?.symbol,
      pinnedByVolume,
      tickers.flatMap((ticker) => (ticker.price === undefined ? [] : [ticker.symbol])),
    )
  }, [favorites.pinnedSymbols, selected?.symbol, tickers])
  useLiveMarket(streamSymbols, connected)
  const collectionFailed = market.collectionFailed || favorites.collectionFailed
  // Reconnect is the feed healing itself. The top bar says Live or Snapshot; a banner
  // for the in-between states would flash on every tab wake.
  const visibleSnapshotWarning = [
    collectionFailed ? 'Browser storage failed; reload the page.' : undefined,
    market.warning,
  ].filter((warning): warning is string => Boolean(warning)).join(' ') || undefined
  // The freshest quote in hand is what the reader is looking at; without quotes nothing is dated.
  const lastUpdatedAt = useMemo(() => tickers.reduce<string | undefined>((latest, { updatedAt }) => (
    updatedAt && (!latest || updatedAt > latest) ? updatedAt : latest
  ), undefined), [tickers])

  // Stable row callbacks keep the memoized market rows from re-rendering on every
  // workspace render. The selection itself stays in the market preference, not the URL; this
  // only brings the reader to the view that shows it. A row tap on Watch is already there, and
  // navigating to the same location would re-run the route's load for nothing.
  const chooseSymbol = useCallback((symbol: string, lookup?: PublicSymbolLookup) => {
    void saveSelectedSymbol(symbol, lookup)
    if (!router.matchRoute({ to: WATCH_PATH })) void router.navigate({ to: WATCH_PATH })
  }, [router, saveSelectedSymbol])

  const catalysts = snapshot?.catalysts ?? EMPTY_CATALYSTS
  const workspace = useMemo<Workspace>(() => ({
    authError,
    brief: snapshot?.brief,
    catalysts,
    chooseSymbol,
    connected,
    favorites,
    quotesFailed,
    selected,
    selectionError: market.selectionError,
    snapshotReady,
    snapshotUnavailable,
    theses: thesesRead.data,
    tickers,
    viewer,
  }), [
    authError,
    catalysts,
    chooseSymbol,
    connected,
    favorites,
    market.selectionError,
    quotesFailed,
    selected,
    snapshot?.brief,
    snapshotReady,
    snapshotUnavailable,
    thesesRead.data,
    tickers,
    viewer,
  ])
  // The same workspace, offered to an agent driving this tab; see `webmcp-tools.ts`.
  useLazyWebMcpTools({
    brief: snapshot?.brief,
    catalysts: workspace.catalysts,
    chooseSymbol,
    marketState: snapshot?.marketState,
    openView: (to) => void router.navigate({ to }),
    pinnedSymbols: favorites.pinnedSymbols,
    selectedSymbol: selected?.symbol,
    signedIn: Boolean(viewer),
    syncedAt: snapshot?.syncedAt,
    tickers,
    togglePinned: favorites.togglePinned,
  })

  return (
    <div className="app-viewport">
      <a className="skip-link" href="#main-content">Skip to content</a>
      <div className="app-shell">
        {/* The age belongs to the market data, so it is stated where that data is read and
            nowhere else: on the brief or connect view it would describe something the
            reader is not looking at. */}
        <TopBar
          lastUpdatedAt={matchRoute({ to: WATCH_PATH }) ? lastUpdatedAt : undefined}
          marketClosesAt={snapshot?.marketClosesAt}
          marketOpensAt={snapshot?.marketOpensAt}
          marketState={snapshot?.marketState}
          quotesConnected={connected}
          // Pricing carries its own Google sign-in on the plan it unlocks, so the top bar does not
          // repeat it there.
          signInOnPage={Boolean(matchRoute({ to: '/pricing' }))}
          viewerChecking={auth.phase === 'checking'}
          viewerImage={viewer?.image}
          viewerName={viewer?.name}
        />
        <PrimaryNav />
        <div className="text-sm">
          <main id="main-content" className="main-content">
            {visibleSnapshotWarning && (
              <Alert>
                <AlertTitle>Market data may be stale</AlertTitle>
                <AlertDescription>{visibleSnapshotWarning}</AlertDescription>
              </Alert>
            )}
            <WorkspaceContext.Provider value={workspace}>
              <Outlet />
            </WorkspaceContext.Provider>
          </main>
        </div>
        <AppFooter />
      </div>
    </div>
  )
}

/*
 * The tabs and the footer are shared with the server-rendered shell placeholder (`routes/_app.tsx`),
 * so the frame a reader sees before hydration is the frame they keep. The tabs are fixed to the top
 * bar on desktop and to the bottom on a phone; in the document they follow the top bar, so the
 * keyboard reaches them right after the brand rather than after the whole page.
 */
export function PrimaryNav() {
  return (
    <nav aria-label="Primary navigation" className="bottom-nav items-center text-muted-foreground">
      <PrimaryLink icon={<Newspaper />} label="DD" to="/dd" />
      <PrimaryLink icon={<Gauge />} label="Watch" to={WATCH_PATH} />
      <PrimaryLink icon={<Plug />} label="Connect" to="/connect" />
      <PrimaryLink icon={<Tag />} label="Pricing" to="/pricing" />
    </nav>
  )
}

export function AppFooter() {
  return (
    <nav aria-label="Legal and support" className="connect-footer app-footer">
      <LegalLinks />
    </nav>
  )
}

/** The router marks the current view `aria-current="page"`, which is also what the nav styles key on. */
function PrimaryLink({ icon, label, to }: { icon: ReactNode; label: string; to: AppView }) {
  return (
    <Link
      className="primary-link inline-flex flex-1 rounded-md items-center justify-center whitespace-nowrap transition-colors duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] active:translate-y-px focus-visible:outline-1 focus-visible:outline-ring [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4"
      to={to}
    >
      {icon}
      <span>{label}</span>
    </Link>
  )
}

/** What a market-reading view shows until the snapshot arrives, and whether the session check failed. */
export function SnapshotPending({ skeleton }: { skeleton: ReactNode }) {
  const { authError, snapshotReady, snapshotUnavailable } = useWorkspace()
  return (
    <>
      {authError && (
        <Alert variant="destructive">
          <AlertTitle>Session check failed</AlertTitle>
          <AlertDescription>{authError}</AlertDescription>
          <Button onClick={() => window.location.reload()} size="sm" type="button" variant="outline">Try again</Button>
        </Alert>
      )}
      {!snapshotReady && (snapshotUnavailable
        ? <SnapshotUnavailable />
        : skeleton)}
    </>
  )
}

/**
 * The snapshot never arrived. Said plainly, with the one thing a reader can do about it: a
 * reload asks again from the start, the same answer a failed session check gives.
 */
function SnapshotUnavailable() {
  return (
    <section aria-live="polite" className="market-state">
      <Empty>
        <EmptyHeader>
          <h2 className="market-state-title">Market data unavailable</h2>
        </EmptyHeader>
        <Button onClick={() => window.location.reload()} size="sm" type="button" variant="outline">Try again</Button>
      </Empty>
    </section>
  )
}

export function MarketState({ message }: { message: string }) {
  return (
    <section aria-live="polite" className="market-state">
      <Empty><EmptyHeader><EmptyDescription>{message}</EmptyDescription></EmptyHeader></Empty>
    </section>
  )
}
