// @vitest-environment jsdom

import { createElement } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { PricingScreen } from '../src/components/pricing-screen'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('PricingScreen', () => {
  it('renders Free and Pro plans signed out, toggles monthly/yearly, and skips billing status fetch', () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)

    const { container } = render(createElement(PricingScreen, { signedIn: false }))
    expect(container.textContent).toContain('$0')
    expect(container.textContent).toContain('$10')
    expect(container.textContent).toContain('14-day free trial')
    expect(screen.getByRole('button', { name: /Continue with Google/ })).toBeTruthy()
    expect(fetchSpy).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('radio', { name: /Yearly/ }))
    expect(container.textContent).toContain('$99')
    expect(container.textContent).toContain('/ year')
  })

  it('starts a 14-day free trial checkout for an eligible Free member', async () => {
    const navigate = vi.fn()
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/api/billing/status') {
        return Response.json({
          canTrade: false,
          maxAccounts: 1,
          multiBroker: false,
          status: 'none',
          tier: 'free',
          trialEligible: true,
        })
      }
      if (url === '/api/billing/checkout') {
        expect(init?.method).toBe('POST')
        expect(JSON.parse(String(init?.body))).toEqual({ interval: 'year' })
        return Response.json({ url: 'https://checkout.stripe.com/c/pay/cs_test_1' })
      }
      return new Response('not found', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchSpy)

    render(createElement(PricingScreen, { onNavigate: navigate, signedIn: true }))
    const cta = await screen.findByRole('button', { name: 'Start 14-day free trial' })
    fireEvent.click(screen.getByRole('radio', { name: /Yearly/ }))
    fireEvent.click(cta)

    await waitFor(() => {
      expect(navigate).toHaveBeenCalledWith('https://checkout.stripe.com/c/pay/cs_test_1')
    })
  })

  it('shows past-due alert, no trial badge, and both checkout and portal actions for a past_due member', async () => {
    const navigate = vi.fn()
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/api/billing/status') {
        return Response.json({
          canTrade: false,
          currentPeriodEnd: '2027-01-24T00:00:00.000Z',
          interval: 'month',
          maxAccounts: 1,
          multiBroker: false,
          status: 'past_due',
          tier: 'free',
          trialEligible: false,
        })
      }
      if (url === '/api/billing/portal') {
        return Response.json({ url: 'https://billing.stripe.com/p/session/bps_1' })
      }
      return new Response('not found', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchSpy)

    const { container } = render(createElement(PricingScreen, { onNavigate: navigate, signedIn: true }))
    expect(await screen.findByText('Payment past due')).toBeTruthy()
    expect(container.textContent).not.toContain('14-day free trial')
    expect(screen.getByRole('button', { name: 'Subscribe to Pro' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Manage billing' }))

    await waitFor(() => {
      expect(navigate).toHaveBeenCalledWith('https://billing.stripe.com/p/session/bps_1')
    })
  })

  it('shows active Pro standing and opens billing portal, and hides portal for owner access', async () => {
    const fetchSpy = vi.fn(async () => Response.json({
      canTrade: true,
      currentPeriodEnd: '2028-01-24T00:00:00.000Z',
      interval: 'year',
      maxAccounts: Number.MAX_SAFE_INTEGER,
      multiBroker: true,
      status: 'active',
      tier: 'pro',
      trialEligible: false,
    }))
    vi.stubGlobal('fetch', fetchSpy)

    const { container } = render(createElement(PricingScreen, { checkoutResult: 'success', signedIn: true }))
    expect(await screen.findByRole('button', { name: 'Manage billing' })).toBeTruthy()
    expect(container.textContent).toContain('Subscription started')
    expect(container.textContent).toContain('SpicyTrade Pro is active on your account.')
    expect(container.textContent).toContain('Active · yearly')
    expect(screen.queryByRole('button', { name: /Subscribe|trial/i })).toBeNull()

    cleanup()
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      canTrade: true,
      maxAccounts: Number.MAX_SAFE_INTEGER,
      multiBroker: true,
      status: 'owner',
      tier: 'pro',
      trialEligible: false,
    })))
    const ownerView = render(createElement(PricingScreen, { checkoutResult: 'canceled', signedIn: true }))
    expect(await screen.findByText('Owner access')).toBeTruthy()
    expect(ownerView.container.textContent).toContain('Checkout canceled')
    expect(screen.queryByRole('button', { name: 'Manage billing' })).toBeNull()
  })
})
