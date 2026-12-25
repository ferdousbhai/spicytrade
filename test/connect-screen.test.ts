// @vitest-environment jsdom

import { createElement } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ConnectScreen } from '../src/components/connect-screen'

afterEach(() => {
  cleanup()
})

/** A browser's storage for the page, shared across renders within one test. */
function stubStorage(): Map<string, string> {
  const values = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
  })
  return values
}

function renderInteractive(signedIn = true) {
  const fetch = vi.fn(async (input: RequestInfo | URL) => String(input).includes('/api/oauth-apps')
    ? Response.json({ apps: [] })
    : Response.json({ tokens: [] }))
  vi.stubGlobal('fetch', fetch)
  return { fetch, ...render(createElement(ConnectScreen, { owner: false, signedIn })) }
}

describe('Connect screen', () => {
  it('reads the same signed out, and asks for a sign-in only where a token needs one', () => {
    stubStorage()
    const { container, fetch } = renderInteractive(false)
    expect(container.textContent).toContain('curl -fsSL https://spicy.trade/install.sh | bash')
    expect(screen.getByRole('button', { name: /Continue with Google/ })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Create token' })).toBeNull()
    // A signed-out reader has no tokens to list, so none are asked for.
    expect(fetch).not.toHaveBeenCalled()
  })

  it('shows only the picked client\'s commands, and remembers the pick', () => {
    const storage = stubStorage()
    const { container } = renderInteractive()
    fireEvent.click(screen.getByRole('radio', { name: 'Grok' }))
    const text = container.textContent ?? ''
    expect(text).toContain('grok mcp add --transport http spicytrade https://spicy.trade/mcp')
    expect(text).not.toContain('codex mcp add')
    // No token config is shown until there is a token to put in it.
    expect(text).not.toContain('--header')
    expect(storage.get('spice.connect-client.v1')).toBe('grok')

    cleanup()
    const again = renderInteractive()
    expect(screen.getByRole('radio', { name: 'Grok' })).toHaveProperty('checked', true)
    expect(again.container.textContent).toContain('grok mcp add')

    fireEvent.click(screen.getByRole('radio', { name: 'Antigravity' }))
    expect(again.container.textContent).toContain('agy mcp add spicytrade https://spicy.trade/mcp')
  })

  it('shows Gemini and Claude remote connector instructions for both member and direct tastytrade endpoints', () => {
    stubStorage()
    const { container } = renderInteractive()
    fireEvent.click(screen.getByRole('radio', { name: 'Gemini' }))
    expect(container.textContent).toContain('https://spicy.trade/mcp/member')
    expect(container.textContent).toContain('https://spicy.trade/mcp/tastytrade')
    expect(container.textContent).toContain('Create custom app')
    expect(container.textContent).not.toContain('Copy redirect URI')

    fireEvent.click(screen.getByRole('radio', { name: 'Claude' }))
    expect(container.textContent).toContain('https://spicy.trade/mcp/member')
    expect(container.textContent).toContain('https://spicy.trade/mcp/tastytrade')
    expect(container.textContent).toContain('Add custom connector')
    expect(container.textContent).not.toContain('https://claude.ai/api/mcp/auth_callback')
  })

  it('gives any other client the bare endpoint rather than a command it may not have', () => {
    stubStorage()
    const { container } = renderInteractive()
    fireEvent.click(screen.getByRole('radio', { name: 'Other' }))
    const text = container.textContent ?? ''
    expect(text).toContain('Streamable HTTP server')
    expect(text).toContain('muse mcp login spicytrade')
    expect(text).not.toMatch(/(grok|codex) mcp add/)
    const glamaLink = screen.getByRole('link', { name: 'Glama' })
    expect(glamaLink.getAttribute('href')).toBe('https://glama.ai/mcp/connectors/trade.spicy/mcp')
  })
})
