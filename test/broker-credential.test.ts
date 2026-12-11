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
    ['DELETE on an allowlisted market path', '/market-metrics?symbols=SPY', { method: 'DELETE' as const }],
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

  it('allows encoded share-class symbols like BRK/B on allowlisted market paths', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => (
      String(input).endsWith('/oauth/token')
        ? Response.json({ access_token: 'worker-market-token', expires_in: 900 })
        : Response.json({ data: {} })
    ))
    vi.stubGlobal('fetch', fetchMock)
    const { tastyRequest } = await import('../src/server/tastytrade')
    const brokerGate = stubBrokerGate()
    const workerSecret: SecretsStoreSecret = { get: async () => 'worker-secret' }

    await tastyRequest({
      BROKER_GATE: brokerGate.namespace,
      TASTYTRADE_CLIENT_SECRET: workerSecret,
      TASTYTRADE_REFRESH_TOKEN: workerSecret,
    }, '/instruments/equities/BRK%2FB')

    expect(fetchMock.mock.calls.some(([input]) => String(input).endsWith('/instruments/equities/BRK%2FB'))).toBe(true)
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

  it('ignores a request credential on market paths and uses the Worker credential', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => (
      String(input).endsWith('/oauth/token')
        ? Response.json({ access_token: 'worker-market-token', expires_in: 900 })
        : Response.json({ data: {} })
    ))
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

    const marketCall = fetchMock.mock.calls.find(([input]) => !String(input).endsWith('/oauth/token'))
    expect(new Headers(marketCall?.[1]?.headers).get('Authorization')).toBe('Bearer worker-market-token')
    expect(brokerGate.namespace.getByName).toHaveBeenCalledWith('tastytrade:market')
  })

  it('keeps account tools advertised and returns a missing credential as a normal tool result', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    // Every caller is a real token row now; there is no shared secret to stand in for one.
    const { env, store, token } = await ownerHarness()

    const names = await listToolNames(env, token)
    expect(names).toContain('read_account_history')
    expect(names).toContain('read_account_snapshot')
    expect(names).toContain('place_brokerage_order')

    const called = await mcpPayload(await handleMcpRequest(
      mcpRequest({
        id: 2, jsonrpc: '2.0', method: 'tools/call', params: { arguments: { type: 'orders' }, name: 'read_account_history' },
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
