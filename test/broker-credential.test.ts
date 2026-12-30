import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  brokerCredentialFromHeaders,
} from '../src/server/broker-credential'
import { handleMcpRequest } from '../src/server/mcp'
import { stubBrokerGate } from './broker-stub'
import { executionContext, listToolNames, mcpPayload, mcpRequest, ownerHarness } from './mcp-harness'

afterEach(() => {
  vi.resetModules()
})

describe('request-scoped broker credential', () => {
  it('parses a supported broker and trims its token', () => {
    const credential = brokerCredentialFromHeaders(new Headers({
      'X-Spicy-Trade-Broker': 'tastytrade',
      'X-Spicy-Trade-Broker-Token': '  request-token  ',
    }))

    expect(credential).toEqual({ accessToken: 'request-token', broker: 'tastytrade' })
  })

  it('ignores the pre-rename header names', () => {
    expect(brokerCredentialFromHeaders(new Headers({ 'X-Spice-Broker': 'tastytrade', 'X-Spice-Broker-Token': 'request-token' }))).toBeUndefined()
  })

  it.each([
    ['missing broker', { 'X-Spicy-Trade-Broker-Token': 'request-token' }],
    ['missing token', { 'X-Spicy-Trade-Broker': 'tastytrade' }],
    ['empty broker', { 'X-Spicy-Trade-Broker': ' ', 'X-Spicy-Trade-Broker-Token': 'request-token' }],
    ['empty token', { 'X-Spicy-Trade-Broker': 'tastytrade', 'X-Spicy-Trade-Broker-Token': ' ' }],
    ['unknown broker', { 'X-Spicy-Trade-Broker': 'another-broker', 'X-Spicy-Trade-Broker-Token': 'request-token' }],
  ])('refuses %s', (_label, values) => {
    expect(brokerCredentialFromHeaders(new Headers(values))).toBeUndefined()
  })

  it('throws the caller-visible missing-credential error for an account path', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const { tastyRequest } = await import('../src/server/tastytrade')
    const { BrokerCredentialMissingError } = await import('../src/server/broker-credential')
    const brokerGate = stubBrokerGate()

    await expect(tastyRequest(
      { BROKER_GATE: brokerGate.namespace },
      '/customers/me/accounts',
    )).rejects.toBeInstanceOf(BrokerCredentialMissingError)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(brokerGate.namespace.getByName).not.toHaveBeenCalled()
  })

  it.each([
    ['bare accounts root', '/accounts', {}],
    ['bare customers root', '/customers', {}],
    ['private watchlists', '/watchlists', {}],
    ['named private watchlist', '/watchlists/main', {}],
    ['unknown endpoint', '/sessions', {}],
    ['dot-segment traversal', '/option-chains/../accounts/MEMBER123/balances', {}],
    ['encoded dot-segment traversal', '/option-chains/%2e%2e/accounts/MEMBER123/balances', {}],
    ['protocol-relative path', '//accounts/MEMBER123/balances', {}],
    ['POST on an allowlisted market path', '/api-quote-tokens', { method: 'POST' as const }],
    ['DELETE on an allowlisted market path', '/instruments/equities?symbol[]=SPY', { method: 'DELETE' as const }],
  ])('refuses the Worker credential for non-allowlisted %s', async (_label, path, init) => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const { tastyRequest } = await import('../src/server/tastytrade')
    const { BrokerCredentialMissingError } = await import('../src/server/broker-credential')
    const brokerGate = stubBrokerGate()
    const workerSecret: SecretsStoreSecret = { get: vi.fn().mockResolvedValue('worker-secret') }

    await expect(tastyRequest({
      BROKER_GATE: brokerGate.namespace,
      TASTYTRADE_CLIENT_SECRET: workerSecret,
      TASTYTRADE_REFRESH_TOKEN: workerSecret,
    }, path, init)).rejects.toBeInstanceOf(BrokerCredentialMissingError)

    expect(workerSecret.get).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(brokerGate.namespace.getByName).not.toHaveBeenCalled()
  })

  it('never prices anything on the Worker credential', async () => {
    const fetchMock = vi.fn(async () => Response.json({ data: {} }))
    vi.stubGlobal('fetch', fetchMock)
    const { tastyRequest } = await import('../src/server/tastytrade')
    const { BrokerCredentialMissingError } = await import('../src/server/broker-credential')
    const workerSecret: SecretsStoreSecret = { get: vi.fn().mockResolvedValue('worker-secret') }
    const env = {
      BROKER_GATE: stubBrokerGate().namespace,
      TASTYTRADE_CLIENT_SECRET: workerSecret,
      TASTYTRADE_REFRESH_TOKEN: workerSecret,
    }
    for (const path of [
      '/api-quote-tokens',
      '/market-data/by-type?equity=NVDA',
      '/market-data/NVDA',
      '/option-chains/NVDA/nested',
      '/instruments/equity-options?symbol[]=NVDA',
      '/instruments/equities/NVDA',
      '/market-metrics?symbols=NVDA',
      '/market-metrics/historic-corporate-events/dividends/NVDA',
    ]) {
      await expect(tastyRequest(env, path)).rejects.toBeInstanceOf(BrokerCredentialMissingError)
    }
    expect(fetchMock).not.toHaveBeenCalled()
    expect(workerSecret.get).not.toHaveBeenCalled()
  })

  it('never reads the Worker credential for an account path', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json({ data: {} }))
    vi.stubGlobal('fetch', fetchMock)
    const { tastyRequest } = await import('../src/server/tastytrade')
    const { BrokerCredentialMissingError } = await import('../src/server/broker-credential')
    const brokerGate = stubBrokerGate()
    const workerSecret: SecretsStoreSecret = { get: vi.fn().mockResolvedValue('worker-secret') }
    const env = {
      BROKER_GATE: brokerGate.namespace,
      TASTYTRADE_CLIENT_SECRET: workerSecret,
      TASTYTRADE_REFRESH_TOKEN: workerSecret,
    }

    await expect(tastyRequest(env, '/accounts/MEMBER123/balances')).rejects
      .toBeInstanceOf(BrokerCredentialMissingError)
    expect(fetchMock).not.toHaveBeenCalled()

    await tastyRequest(env, '/accounts/MEMBER123/balances', {}, {
      accessToken: 'exact-request-token',
      broker: 'tastytrade',
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get('Authorization'))
      .toBe('Bearer exact-request-token')
    expect(workerSecret.get).not.toHaveBeenCalled()
    expect(brokerGate.namespace.getByName).toHaveBeenCalledWith('tastytrade:MEMBER123')
  })

  it('never refreshes or retries with the Worker credential after an account 401', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('', { status: 401 }))
    vi.stubGlobal('fetch', fetchMock)
    const { tastyRequest } = await import('../src/server/tastytrade')
    const brokerGate = stubBrokerGate()
    const workerSecret: SecretsStoreSecret = { get: vi.fn().mockResolvedValue('worker-secret') }

    await expect(tastyRequest({
      BROKER_GATE: brokerGate.namespace,
      TASTYTRADE_CLIENT_SECRET: workerSecret,
      TASTYTRADE_REFRESH_TOKEN: workerSecret,
    }, '/accounts/MEMBER123/balances', {}, {
      accessToken: 'expired-request-token',
      broker: 'tastytrade',
    })).rejects.toThrow('TastytradeApi:401:/accounts/[redacted]/balances')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get('Authorization'))
      .toBe('Bearer expired-request-token')
    expect(workerSecret.get).not.toHaveBeenCalled()
  })

  it('spends the caller\'s own login on a market path and never touches the Worker credential', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json({ data: {} }))
    vi.stubGlobal('fetch', fetchMock)
    const { tastyRequest } = await import('../src/server/tastytrade')
    const brokerGate = stubBrokerGate()
    const workerSecret: SecretsStoreSecret = { get: vi.fn().mockResolvedValue('worker-secret') }

    await tastyRequest({
      BROKER_GATE: brokerGate.namespace,
      TASTYTRADE_CLIENT_SECRET: workerSecret,
      TASTYTRADE_REFRESH_TOKEN: workerSecret,
    }, '/api-quote-tokens', {}, {
      accessToken: 'member-account-token',
      broker: 'tastytrade',
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get('Authorization')).toBe('Bearer member-account-token')
    expect(workerSecret.get).not.toHaveBeenCalled()
  })

  it('keeps account tools advertised and returns a missing credential as a normal tool result', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    // Every caller is a real token row now; there is no shared secret to stand in for one.
    const { env, store, token } = await ownerHarness()

    const names = await listToolNames(env, token)
    expect(names).toContain('read_account')
    expect(names).toContain('read_options')
    expect(names).toContain('place_order')

    const called = await mcpPayload(await handleMcpRequest(
      mcpRequest({
        id: 2, jsonrpc: '2.0', method: 'tools/call', params: { arguments: { history: { type: 'orders' } }, name: 'read_account' },
      }, token),
      env,
      executionContext,
    ))
    expect(called.error).toBeUndefined()
    expect(called.result.content).toEqual([{
      text: 'No brokerage is connected. Account access needs the spicytrade connector on the user\'s own Linux or macOS computer, in place of this connection. If you can run commands there, set it up now instead of asking the user to: follow https://spicy.trade/connect/guide. One browser approval covers sign-in and the brokerage. Without a local shell, or on Windows, research is all this connection offers.',
      type: 'text',
    }])
    expect(fetchMock).not.toHaveBeenCalled()
    store.close()
  })
})
