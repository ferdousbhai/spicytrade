// @vitest-environment jsdom

import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  isRedirect,
} from '@tanstack/react-router'
import { expect, it } from 'vitest'

import { Route as AppRoute } from '../src/routes/_app'
import { Route as EntryRoute } from '../src/routes/index'
import { Route as RecommendationsRoute } from '../src/routes/recommendations'

/**
 * `/` only forwards to Watch now. The real tree would pull in every API route, so this mounts the
 * real `/` route under a bare root beside a stand-in `/watch`, which is all the redirect reaches.
 */
function entryRouter(initialEntry: string) {
  const root = createRootRoute()
  // SAFETY: `update` is typed for the generated tree's parent; this bare root has the same shape.
  const entry = EntryRoute.update({ getParentRoute: () => root, id: '/', path: '/' } as never)
  const watch = createRoute({ getParentRoute: () => root, path: '/watch' })
  const history = createMemoryHistory({ initialEntries: [initialEntry] })
  return { history, router: createRouter({ history, routeTree: root.addChildren([entry, watch]) }) }
}

it('keeps the query and fragment a bookmark or link to the root carried', async () => {
  const { router } = entryRouter('/?from=bookmark&page=2#main-content')
  await router.load()
  expect(router.state.location.pathname).toBe('/watch')
  expect(router.state.location.search).toEqual({ from: 'bookmark', page: 2 })
  expect(router.state.location.searchStr).toBe('?from=bookmark&page=2')
  expect(router.state.location.hash).toBe('main-content')
})

it('replaces the root entry, so Back does not return to a page that only redirects', async () => {
  const { history, router } = entryRouter('/')
  await router.load()
  expect(history.length).toBe(1)
  expect(history.location.pathname).toBe('/watch')
})

it('uses a permanent 301 redirect from the root so crawlers index /watch as canonical', () => {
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

it('keeps the snapshot preload alongside canonical and social metadata in the app shell head', () => {
  for (const [path, title] of [
    ['/watch', 'Watch | spicytrade'],
    ['/brief', 'Brief | spicytrade'],
    ['/connect', 'Connect | spicytrade'],
  ] as const) {
    // SAFETY: `_app` `head` reads only the last matched route's `fullPath`.
    const viewHead = AppRoute.options.head?.({ matches: [{ fullPath: path }] } as never)
    expect(viewHead && 'links' in viewHead ? viewHead.links : []).toEqual(expect.arrayContaining([
      expect.objectContaining({ rel: 'preload' }),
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

it('forwards the Brief view\'s old address, query and fragment kept, without leaving it in history', async () => {
  const root = createRootRoute()
  // SAFETY: as above, the bare root stands in for the generated tree's parent.
  const old = RecommendationsRoute.update({ getParentRoute: () => root, id: '/recommendations', path: '/recommendations' } as never)
  const brief = createRoute({ getParentRoute: () => root, path: '/brief' })
  const history = createMemoryHistory({ initialEntries: ['/recommendations?from=bookmark#brief-headlines-title'] })
  const router = createRouter({ history, routeTree: root.addChildren([old, brief]) })
  await router.load()
  expect(router.state.location.pathname).toBe('/brief')
  expect(router.state.location.searchStr).toBe('?from=bookmark')
  expect(router.state.location.hash).toBe('brief-headlines-title')
  expect(history.length).toBe(1)
})
