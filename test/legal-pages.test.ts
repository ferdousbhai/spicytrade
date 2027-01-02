// @vitest-environment jsdom

import { createElement } from 'react'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, type RouteComponent, RouterProvider } from '@tanstack/react-router'
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { Route as DisclosuresRoute } from '../src/routes/disclosures'
import { Route as PrivacyRoute } from '../src/routes/privacy'
import { Route as TermsRoute } from '../src/routes/terms'

afterEach(() => {
  cleanup()
})

async function renderLegalRoute(component: RouteComponent | undefined): Promise<HTMLElement> {
  if (!component) throw new Error('Route has no component')
  vi.stubGlobal('scrollTo', () => undefined)
  const root = createRootRoute()
  const paths = ['/watch', '/dd', '/connect', '/pricing', '/terms', '/privacy', '/disclosures', '/briefs']
  const routes = [
    createRoute({ component, getParentRoute: () => root, path: '/' }),
    ...paths.map((path) => createRoute({ getParentRoute: () => root, path })),
  ]
  const router = createRouter({ history: createMemoryHistory({ initialEntries: ['/'] }), routeTree: root.addChildren(routes) })
  await router.load()
  // SAFETY: the provider is typed for the app's registered router; this stand-in tree has the same shape.
  return render(createElement(RouterProvider, { router } as never)).container
}

const hrefs = (container: HTMLElement) => [...container.querySelectorAll('a')].map((link) => link.getAttribute('href'))

describe('legal pages', () => {
  it('documents Stripe billing, broker-neutral credentials, and Yahoo EOD position alerts on /privacy', async () => {
    const container = await renderLegalRoute(PrivacyRoute.options.component)
    const text = container.textContent ?? ''

    expect(container.querySelector('h1')?.textContent).toBe('Privacy policy')
    expect(container.querySelector('time[datetime="2026-12-31"]')?.textContent).toBe('December 31, 2026')

    // Stripe billing fields, payment processing, billing portal, and deletion behavior.
    expect(text).toContain('Stripe customer ID')
    expect(text).toContain('subscription ID')
    expect(text).toContain('billing interval')
    expect(text).toContain('subscription status')
    expect(text).toContain('Stripe Billing Portal')
    expect(text).toContain('stored Stripe billing rows')
    expect(hrefs(container)).toEqual(expect.arrayContaining(['/connect', '/pricing', 'mailto:privacy@spicy.trade']))

    // Broker-neutral credential custody (zero Alpaca brand mentions inside Privacy Policy per OAuth DDQ).
    expect(text).toContain('linked brokerage accounts')
    expect(text).not.toContain('Alpaca')
    expect(text).toContain('short-lived access token')
    expect(text).toContain('AEAD-sealed')
    expect(text).not.toContain('kept with its brokerage account number')

    // Yahoo Finance EOD closes for watchlist and Pro position price/move alerts.
    expect(text).toContain('Yahoo Finance end-of-day closes')
    expect(text).toContain('price and move alerts')
  })

  it('documents Pro subscription terms and broker-neutral trading on /terms', async () => {
    const container = await renderLegalRoute(TermsRoute.options.component)
    const text = container.textContent ?? ''

    expect(container.querySelector('h1')?.textContent).toBe('Terms of use')
    expect(container.querySelector('time[datetime="2026-12-31"]')?.textContent).toBe('December 31, 2026')

    expect(text).toContain('$10/mo')
    expect(text).toContain('$99/yr')
    expect(text).toContain('30-day free trial')
    expect(text).toContain('renews automatically')
    expect(text).toContain('Stripe Billing Portal')
    expect(text).toContain('reading and deleting your saved watched positions stays open')
    expect(text).toContain('paid issuer promotions or undisclosed touting')
    expect(text).toContain('your own linked brokerage account')
    expect(text).not.toContain('Alpaca')
    expect(hrefs(container)).toEqual(expect.arrayContaining(['/privacy', '/disclosures', '/pricing', 'mailto:legal@spicy.trade']))
  })

  it('uses broker-neutral wording while keeping every risk disclosure intact on /disclosures', async () => {
    const container = await renderLegalRoute(DisclosuresRoute.options.component)
    const text = container.textContent ?? ''

    expect(container.querySelector('h1')?.textContent).toBe('Risk disclosures')
    expect(text).not.toContain('only through your own tastytrade connection')
    expect(text).not.toContain('run by an individual')
    expect(text).not.toContain('its trade ideas')
    expect(text).toContain('published by SummonGhost, Inc.')
    expect(text).toContain('impersonal market commentary published identically for all readers')
    expect(text).toContain('never paid for by issuers')
    expect(text).toContain('your own linked brokerage account')
    expect(text).toContain('Not investment advice')
    expect(text).toContain('Options are risky')
    expect(text).toContain('Data and AI can be wrong')
    expect(text).toContain('Order placement')
    expect(text).toContain('Brokerage integrations and no affiliation')
    expect(text).toContain('supports brokerage integrations with tastytrade and Alpaca')
    expect(text).toContain('not affiliated with or endorsed by any brokerage')
    expect(text).toContain('MCP connector')
    expect(hrefs(container)).toEqual(expect.arrayContaining([
      'https://www.theocc.com/company-information/documents-and-archives/options-disclosure-document',
      'https://glama.ai/mcp/connectors/trade.spicy/mcp',
    ]))
  })
})
