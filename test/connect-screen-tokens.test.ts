// @vitest-environment jsdom

import { createElement } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { ConnectScreen } from '../src/components/connect-screen'

afterEach(() => {
  cleanup()
})

const UNEXPECTED = 'spicytrade answered with something unexpected. Reload the page and try again.'
const token = { createdAt: '2026-09-01T00:00:00Z', label: 'Laptop', lastUsedAt: '2026-09-02T00:00:00Z', tokenId: 't1' }
const oauthApp = { clientId: 'client-gemini', connectedAt: '2026-09-04T00:00:00Z', destination: 'gemini.google.com', name: 'Gemini' }

const position = {
  alerts: [{ createdAt: '2026-12-30T12:15:00Z', eventDate: '2026-12-30', id: 'p1/filing:1', kind: 'filing', sourceUrl: 'https://www.sec.gov/8k', title: 'NVDA filed 8-K' }],
  checkedAt: null, dates: [], entryPrice: 9.4, filingsCheckedAt: null, id: 'p1', provesWrong: 'x', reason: 'Lock-up supply.', symbol: 'NVDA', watchedSince: '2026-12-30',
}

function routeFetch(
  onTokens: (init?: RequestInit) => Promise<Response> | Response,
  onOAuthApps: (init?: RequestInit) => Promise<Response> | Response = () => Response.json({ apps: [] }),
  onPositions: (init?: RequestInit) => Response = () => Response.json({ canWatch: false, positions: [] }),
) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => (
    String(input).includes('/api/watched-positions') ? onPositions(init) : String(input).includes('/api/oauth-apps') ? onOAuthApps(init) : onTokens(init)
  ))
}

it('stops the spinner and names the server refusal when the first read fails', async () => {
  vi.stubGlobal('fetch', routeFetch(() => Response.json({ error: 'Token store unavailable' }, { status: 503 })))
  const { container } = render(createElement(ConnectScreen, { owner: false, signedIn: true }))
  await screen.findByText('Token store unavailable')
  expect(container.querySelector('[data-slot="spinner"], [role="status"]')).toBeNull()
})

it('reports a malformed token list as an unexpected response, never as the parser output', async () => {
  vi.stubGlobal('fetch', routeFetch(() => Response.json({ tokens: [{ ...token, lastUsedAt: 7 }] })))
  const { container } = render(createElement(ConnectScreen, { owner: false, signedIn: true }))
  await screen.findByText(UNEXPECTED)
  expect(container.textContent).not.toContain('invalid_type')
  expect(container.querySelector('[data-slot="spinner"], [role="status"]')).toBeNull()
})

it('reports a malformed issue response as an unexpected response', async () => {
  vi.stubGlobal('fetch', routeFetch((init) => init?.method === 'POST'
    ? Response.json({ nope: true })
    : Response.json({ tokens: [token] })))
  const { container } = render(createElement(ConnectScreen, { owner: false, signedIn: true }))
  await screen.findByText('Laptop')
  fireEvent.change(screen.getByRole('textbox', { name: 'Token name' }), { target: { value: 'Phone' } })
  fireEvent.click(screen.getByRole('button', { name: 'Create token' }))
  await screen.findByText(UNEXPECTED)
  expect(container.textContent).not.toContain('invalid_type')
  // The typed name survives a failed issue, so the member does not retype it.
  expect(screen.getByRole('textbox', { name: 'Token name' })).toHaveProperty('value', 'Phone')
})

it('reports a malformed revoke response as an unexpected response', async () => {
  vi.stubGlobal('fetch', routeFetch((init) => init?.method === 'DELETE'
    ? Response.json({ tokens: 'nope' })
    : Response.json({ tokens: [token] })))
  render(createElement(ConnectScreen, { owner: false, signedIn: true }))
  await screen.findByText('Laptop')
  fireEvent.click(screen.getByRole('button', { name: 'Revoke' }))
  await screen.findByText(UNEXPECTED)
})

it('keeps the server message for a refused revoke and shows the list it returns on success', async () => {
  vi.stubGlobal('fetch', routeFetch((init) => init?.method === 'DELETE'
    ? Response.json({ error: 'No such token' }, { status: 404 })
    : Response.json({ tokens: [token] })))
  render(createElement(ConnectScreen, { owner: false, signedIn: true }))
  await screen.findByText('Laptop')
  fireEvent.click(screen.getByRole('button', { name: 'Revoke' }))
  await screen.findByText('No such token')

  vi.stubGlobal('fetch', routeFetch(() => Response.json({ tokens: [] })))
  fireEvent.click(screen.getByRole('button', { name: 'Revoke' }))
  await screen.findByText('No computers or tokens yet.')
})

const phone = { createdAt: '2026-09-03T00:00:00Z', label: 'Phone', tokenId: 't2' }
const SECRET = 'hst_created_secret_value'

it('lists a created token from the create answer, with no second read that could fail it', async () => {
  let reads = 0
  vi.stubGlobal('fetch', routeFetch((init) => {
    if (init?.method === 'POST') return Response.json({ token: SECRET, tokenMetadata: phone })
    reads += 1
    // Any list read after the first fails: a create must not depend on one.
    return reads === 1 ? Response.json({ tokens: [token] }) : Response.json({ error: 'Token store unavailable' }, { status: 503 })
  }))
  const { container } = render(createElement(ConnectScreen, { owner: false, signedIn: true }))
  await screen.findByText('Laptop')
  fireEvent.change(screen.getByRole('textbox', { name: 'Token name' }), { target: { value: 'Phone' } })
  fireEvent.click(screen.getByRole('button', { name: 'Create token' }))

  await screen.findByText('Copy this now')
  expect(screen.getByText('Phone')).toBeTruthy()
  expect(container.textContent).not.toContain('Token store unavailable')
  expect(screen.getByRole('textbox', { name: 'Token name' })).toHaveProperty('value', '')
  expect(reads).toBe(1)
})

it('takes a just-created token off the screen once it is revoked', async () => {
  vi.stubGlobal('fetch', routeFetch((init) => {
    if (init?.method === 'POST') return Response.json({ token: SECRET, tokenMetadata: phone })
    if (init?.method === 'DELETE') return Response.json({ tokens: [token] })
    return Response.json({ tokens: [token] })
  }))
  const { container } = render(createElement(ConnectScreen, { owner: false, signedIn: true }))
  await screen.findByText('Laptop')
  fireEvent.change(screen.getByRole('textbox', { name: 'Token name' }), { target: { value: 'Phone' } })
  fireEvent.click(screen.getByRole('button', { name: 'Create token' }))
  await screen.findByText('Copy this now')
  expect(container.textContent).toContain(SECRET)

  const revokeButtons = screen.getAllByRole('button', { name: 'Revoke' })
  fireEvent.click(revokeButtons[revokeButtons.length - 1]!)
  await waitFor(() => expect(screen.queryByText('Copy this now')).toBeNull())
  expect(container.textContent).not.toContain(SECRET)
})

it('keeps an unread token list unknown after a create, rather than showing only the new token', async () => {
  vi.stubGlobal('fetch', routeFetch((init) => init?.method === 'POST'
    ? Response.json({ token: SECRET, tokenMetadata: phone })
    : Response.json({ error: 'Token store unavailable' }, { status: 503 })))
  const { container } = render(createElement(ConnectScreen, { owner: false, signedIn: true }))
  await screen.findByText('Token store unavailable')
  fireEvent.change(screen.getByRole('textbox', { name: 'Token name' }), { target: { value: 'Phone' } })
  fireEvent.click(screen.getByRole('button', { name: 'Create token' }))

  await screen.findByText('Copy this now')
  // The list was never read, so it is still reported unknown and never shown as the new token alone.
  expect(screen.getByText('Token store unavailable')).toBeTruthy()
  expect(container.querySelector('.connect-computers-card .connect-tokens')).toBeNull()
})

it('holds Create until the first list read answers, so a late list cannot drop the new token', async () => {
  let finish!: (response: Response) => void
  vi.stubGlobal('fetch', routeFetch(() => new Promise<Response>((resolve) => { finish = resolve })))
  render(createElement(ConnectScreen, { owner: false, signedIn: true }))
  fireEvent.change(screen.getByRole('textbox', { name: 'Token name' }), { target: { value: 'Phone' } })
  expect(screen.getByRole('button', { name: 'Create token' })).toHaveProperty('disabled', true)
  finish(Response.json({ tokens: [] }))
  await screen.findByText('No computers or tokens yet.')
  expect(screen.getByRole('button', { name: 'Create token' })).toHaveProperty('disabled', false)
})

it('lists connected OAuth apps with their redirect host and removes one when revoked', async () => {
  vi.stubGlobal('fetch', routeFetch(
    () => Response.json({ tokens: [] }),
    (init) => init?.method === 'DELETE'
      ? Response.json({ apps: [] })
      : Response.json({ apps: [oauthApp] }),
  ))
  const { container } = render(createElement(ConnectScreen, { owner: false, signedIn: true }))
  await screen.findByText(/gemini\.google\.com/)
  expect(container.querySelector('[data-connected-apps="true"]')?.textContent).toContain('Gemini')

  fireEvent.click(screen.getByRole('button', { name: 'Revoke' }))
  await screen.findByText('No connected OAuth apps yet.')
})

it('shows saved positions with their alerts, and deletes one', async () => {
  const apps = () => Response.json({ apps: [] })
  vi.stubGlobal('fetch', routeFetch(() => Response.json({ tokens: [] }), apps, (init) => (
    Response.json({ canWatch: false, positions: init?.method === 'DELETE' ? [] : [position] })
  )))
  render(createElement(ConnectScreen, { owner: false, signedIn: true }))
  expect((await screen.findByRole('link', { name: 'NVDA filed 8-K' })).getAttribute('href')).toBe('https://www.sec.gov/8k')
  fireEvent.click(screen.getByRole('button', { name: 'Delete NVDA' }))
  await waitFor(() => expect(screen.getByRole('link', { name: 'Start 30-day free trial' }).getAttribute('href')).toBe('/pricing'))
})

it('lets a Pro member add a position without an agent, and shows why one was refused', async () => {
  let refuse = true
  const sent = vi.fn<(body: string) => void>()
  vi.stubGlobal('fetch', routeFetch(() => Response.json({ tokens: [] }), undefined, (init) => {
    if (init?.method !== 'POST') return Response.json({ canWatch: true, positions: [] })
    sent(String(init.body))
    return refuse
      ? Response.json({ error: 'That contract has already expired.' }, { status: 400 })
      : Response.json({ canWatch: true, positions: [position] })
  }))
  render(createElement(ConnectScreen, { owner: false, signedIn: true }))
  const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
  await screen.findByLabelText('Ticker')
  expect(screen.getByLabelText('Position').getAttribute('id')).toBe('watch-pos-instrument')
  expect(screen.getByLabelText('Position').getAttribute('name')).toBe('instrument')
  expect(screen.getByRole('textbox', { name: 'Token name' }).getAttribute('id')).toBe('headless-token-label')
  expect(screen.getByRole('textbox', { name: 'Token name' }).getAttribute('name')).toBe('label')
  expect(document.querySelector('.connect-connected-apps[data-connected-apps="true"]')).not.toBeNull()
  fill('Ticker', 'NVDA')
  fill('Position', 'P')
  fill('Expiry', '2027-04-16')
  fill('Strike', '150')
  fill('Entry price', '9.4')
  fill('Why you hold it', 'Lock-up supply.')
  fill('What would prove you wrong', 'x')
  fireEvent.click(screen.getByRole('button', { name: 'Watch position' }))
  await screen.findByText('That contract has already expired.')
  // What was typed survives a refusal.
  expect(screen.getByLabelText('Ticker')).toHaveProperty('value', 'NVDA')
  expect(JSON.parse(sent.mock.calls[0]?.[0] ?? '')).toEqual({
    contract: { expiry: '2027-04-16', optionType: 'P', strike: 150 },
    entryPrice: 9.4, kind: 'watch', provesWrong: 'x', reason: 'Lock-up supply.', symbol: 'NVDA',
  })

  refuse = false
  fireEvent.click(screen.getByRole('button', { name: 'Watch position' }))
  await screen.findByRole('button', { name: 'Add position' })
  expect(screen.getByRole('button', { name: 'Delete NVDA' })).toBeTruthy()
})
