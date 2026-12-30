// @vitest-environment jsdom

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  isRedirect,
  RouterContextProvider,
} from '@tanstack/react-router'
import { expect, it } from 'vitest'

import { PUBLIC_THESES_URL } from '../src/data/theses'
import { PUBLIC_SNAPSHOT_URL } from '../src/deployment'
import { GLAMA_CONNECTOR_URL } from '../src/domain/site'
import { Route as AppRoute } from '../src/routes/_app'
import { Route as BriefRedirectRoute } from '../src/routes/brief'
import { Route as EntryRoute } from '../src/routes/index'
import { Route as RecommendationsRoute } from '../src/routes/recommendations'

/**
 * `/` forwards permanently to `/dd`, the living DD hub. The real tree would pull in every API
 * route, so this mounts the real `/` route under a bare root beside a stand-in `/dd`, which is
 * all the redirect reaches.
 */
function entryRouter(initialEntry: string) {
  const root = createRootRoute()
  // SAFETY: `update` is typed for the generated tree's parent; this bare root has the same shape.
  const entry = EntryRoute.update({ getParentRoute: () => root, id: '/', path: '/' } as never)
  const dd = createRoute({ getParentRoute: () => root, path: '/dd' })
  const history = createMemoryHistory({ initialEntries: [initialEntry] })
  return { history, router: createRouter({ history, routeTree: root.addChildren([entry, dd]) }) }
}

it('keeps the query and fragment a bookmark or link to the root carried', async () => {
  const { router } = entryRouter('/?from=bookmark&page=2#main-content')
  await router.load()
  expect(router.state.location.pathname).toBe('/dd')
  expect(router.state.location.search).toEqual({ from: 'bookmark', page: 2 })
  expect(router.state.location.searchStr).toBe('?from=bookmark&page=2')
  expect(router.state.location.hash).toBe('main-content')
})

it('replaces the root entry, so Back does not return to a page that only redirects', async () => {
  const { history, router } = entryRouter('/')
  await router.load()
  expect(history.length).toBe(1)
  expect(history.location.pathname).toBe('/dd')
})

it('uses a permanent 301 redirect from the root so crawlers index /dd as canonical', () => {
  let caught: unknown
  try {
    // SAFETY: `beforeLoad` reads only `location.hash` and `location.search` to build the redirect.
    EntryRoute.options.beforeLoad?.({ location: { hash: '', search: {} } } as never)
  } catch (thrown) {
    caught = thrown
  }
  expect(isRedirect(caught)).toBe(true)
  expect(isRedirect(caught) && caught.status).toBe(301)
})

it('keeps the snapshot and theses preloads alongside canonical and social metadata in the app shell head', () => {
  for (const [path, title] of [
    ['/watch', 'Watch | spicytrade'],
    ['/dd', 'DD | spicytrade'],
    ['/connect', 'Connect | spicytrade'],
    ['/pricing', 'Pricing | spicytrade'],
  ] as const) {
    // SAFETY: `_app` `head` reads only the last matched route's `fullPath`.
    const viewHead = AppRoute.options.head?.({ matches: [{ fullPath: path }] } as never)
    expect(viewHead && 'links' in viewHead ? viewHead.links : []).toEqual(expect.arrayContaining([
      { as: 'fetch', crossOrigin: 'anonymous', href: PUBLIC_SNAPSHOT_URL, rel: 'preload' },
      { as: 'fetch', crossOrigin: 'anonymous', href: PUBLIC_THESES_URL, rel: 'preload' },
      { href: `https://spicy.trade${path}`, rel: 'canonical' },
    ]))
    const meta = viewHead && 'meta' in viewHead ? viewHead.meta : []
    expect(meta).toEqual(expect.arrayContaining([
      { title },
      { content: title, property: 'og:title' },
      { content: `https://spicy.trade${path}`, property: 'og:url' },
      { content: title, name: 'twitter:title' },
    ]))
  }
})

it('forwards legacy /brief and /recommendations addresses permanently to /dd, keeping query and fragment', async () => {
  for (const [oldRoute, id, path, initial] of [
    [BriefRedirectRoute, '/brief', '/brief', '/brief?from=bookmark#brief-watching-title'],
    [RecommendationsRoute, '/recommendations', '/recommendations', '/recommendations?from=bookmark#brief-headlines-title'],
  ] as const) {
    const root = createRootRoute()
    // SAFETY: as above, the bare root stands in for the generated tree's parent.
    const old = oldRoute.update({ getParentRoute: () => root, id, path } as never)
    const dd = createRoute({ getParentRoute: () => root, path: '/dd' })
    const history = createMemoryHistory({ initialEntries: [initial] })
    const router = createRouter({ history, routeTree: root.addChildren([old, dd]) })
    await router.load()
    expect(router.state.location.pathname).toBe('/dd')
    expect(router.state.location.searchStr).toBe('?from=bookmark')
    expect(router.state.location.hash).toBe(initial.split('#')[1])
    expect(history.length).toBe(1)

    let caught: unknown
    try {
      // SAFETY: `beforeLoad` reads only `location.hash` and `location.search` to build the redirect.
      oldRoute.options.beforeLoad?.({ location: { hash: '', search: {} } } as never)
    } catch (thrown) {
      caught = thrown
    }
    expect(isRedirect(caught)).toBe(true)
    expect(isRedirect(caught) && caught.status).toBe(301)
  }
})

it('renders the app frame, the view skeleton, and the legal links in the server-rendered app shell', () => {
  const Placeholder = AppRoute.options.pendingComponent
  expect(Placeholder).toBeTypeOf('function')
  // The placeholder reads the location to pick its view skeleton, so it renders inside a router.
  const router = createRouter({ history: createMemoryHistory({ initialEntries: ['/watch'] }), routeTree: createRootRoute() })
  // SAFETY: the provider is typed for the app's registered router and takes its child as the third argument.
  const html = renderToStaticMarkup(createElement(RouterContextProvider, { router } as never, createElement(Placeholder!)))
  expect(html).toContain('aria-label="Primary navigation"')
  expect(html).toContain('page-skeleton-watch')
  expect(html).toContain('id="watch-summary"')
  expect(html).toContain('href="/terms"')
  expect(html).toContain('href="/privacy"')
  expect(html).toContain('href="/disclosures"')
  expect(html).toContain(`href="${GLAMA_CONNECTOR_URL}"`)
  expect(html).toContain('>Glama</a>')
})
