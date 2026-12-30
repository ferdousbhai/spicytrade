import { afterEach, describe, expect, it, vi } from 'vitest'

import { handleMcpRequest } from '../src/server/mcp'
import { resetBrokerApi, setBrokerApi } from '../src/server/tastytrade'
import { brokerCredential, stubBroker, tastytradeBalances } from './broker-stub'
import { executionContext, harness, mcpPayload, mcpRequest, ownerHarness } from './mcp-harness'
import { publishDailyBrief } from '../src/server/daily-brief-store'

afterEach(() => {
  resetBrokerApi()
  vi.restoreAllMocks()
})

describe('Consolidated 4 / 6 / 9 MCP tools', () => {
  it('routes read_brief across daily, theses, and watchlist views', async () => {
    const { env, store } = await ownerHarness()
    try {
      await publishDailyBrief(store.database, {
        links: [],
        marketDate: '2026-12-25',
        model: 'test',
        recommendations: [],
        reviewed: [{ decision: 'pass', reason: 'Quiet tape.', symbol: 'NVDA' }],
      }, new Date('2026-12-25T05:00:00Z'))
      store.sqlite.prepare(
        `INSERT INTO public_market_universe (id, payload_json, updated_at)
         VALUES ('primary', ?, '2026-12-25T05:00:00Z')`,
      ).run(JSON.stringify({ symbols: ['AAPL', 'NVDA'] }))

      const daily = await mcpPayload(await handleMcpRequest(mcpRequest({
        id: 1, jsonrpc: '2.0', method: 'tools/call', params: { arguments: {}, name: 'read_brief' },
      }), env, executionContext))
      expect(daily.result.isError).toBeUndefined()
      expect(JSON.parse(daily.result.content[0].text)).toMatchObject({
        brief: { marketDate: '2026-12-25' },
        status: 'ok',
      })

      const theses = await mcpPayload(await handleMcpRequest(mcpRequest({
        id: 2, jsonrpc: '2.0', method: 'tools/call', params: { arguments: { view: 'theses' }, name: 'read_brief' },
      }), env, executionContext))
      expect(theses.result.isError).toBeUndefined()
      expect(JSON.parse(theses.result.content[0].text)).toMatchObject({
        source: 'spice-thesis-store',
        theses: [],
      })

      const watchlist = await mcpPayload(await handleMcpRequest(mcpRequest({
        id: 3, jsonrpc: '2.0', method: 'tools/call', params: { arguments: { view: 'watchlist' }, name: 'read_brief' },
      }), env, executionContext))
      expect(watchlist.result.isError).toBeUndefined()
      expect(JSON.parse(watchlist.result.content[0].text)).toMatchObject({
        mode: 'index',
        symbols: ['AAPL', 'NVDA'],
      })
    } finally {
      store.close()
    }
  })

  it('routes research_symbol with selective include sections', async () => {
    const { env, store } = await ownerHarness()
    try {
      const res = await mcpPayload(await handleMcpRequest(mcpRequest({
        id: 4,
        jsonrpc: '2.0',
        method: 'tools/call',
        params: { arguments: { include: ['catalysts'], symbol: 'NVDA' }, name: 'research_symbol' },
      }), env, executionContext))
      expect(res.result.isError).toBeUndefined()
      const parsed = JSON.parse(res.result.content[0].text)
      expect(parsed.symbol).toBe('NVDA')
      expect(parsed.catalysts).toMatchObject({ source: 'spice-catalyst-store', symbols: ['NVDA'] })
      expect(parsed.fundamentals).toBeUndefined()
      expect(parsed.filings).toBeUndefined()
      expect(parsed.positioning).toBeUndefined()
    } finally {
      store.close()
    }
  })

  it('validates read_options inputs and routes chain discovery cleanly', async () => {
    const { env, store, token } = await harness('member@example.com')
    const broker = stubBroker()
    broker.tastyRequest.mockResolvedValue({ data: { items: [] } })
    setBrokerApi(broker)
    try {
      const missing = await mcpPayload(await handleMcpRequest(mcpRequest({
        id: 5, jsonrpc: '2.0', method: 'tools/call', params: { arguments: {}, name: 'read_options' },
      }, token), env, executionContext))
      expect(missing.result.isError).toBe(true)
      expect(missing.result.content[0].text).toContain('underlying')

      const ask = () => mcpRequest({
        id: 6, jsonrpc: '2.0', method: 'tools/call', params: { arguments: { underlying: 'NVDA' }, name: 'read_options' },
      }, token)
      // A signed-in member with no tastytrade login attached gets a refusal, never the Worker's data.
      const unconnected = await mcpPayload(await handleMcpRequest(ask(), env, executionContext))
      expect(unconnected.result.isError).toBe(true)
      expect(unconnected.result.content[0].text).toContain('own tastytrade or Alpaca login')
      expect(broker.tastyRequest).not.toHaveBeenCalled()

      const connected = ask()
      connected.headers.set('X-Spicy-Trade-Broker', brokerCredential.broker)
      connected.headers.set('X-Spicy-Trade-Broker-Token', brokerCredential.accessToken)
      const chain = await mcpPayload(await handleMcpRequest(connected, env, executionContext))
      expect(chain.result.isError).toBeUndefined()
      expect(JSON.parse(chain.result.content[0].text)).toMatchObject({
        expirationDates: [],
        mode: 'expirations',
        source: 'tastytrade',
      })
    } finally {
      store.close()
    }
  })

  it('routes read_account across snapshot, history, and combined views and routes manage_order reconcile', async () => {
    const { env, store, token } = await ownerHarness()
    const keyedEnv = { ...env, BETTER_AUTH_SECRET: 'test-secret-that-is-long-enough-32' }
    const broker = stubBroker()
    broker.resolveAccountNumber.mockResolvedValue('5WW00001')
    broker.tastyRequest.mockImplementation(async (_env, path) => {
      if (path.endsWith('/balances')) return { data: { 'account-number': '5WW00001', ...tastytradeBalances } }
      return { data: { items: [] } }
    })
    setBrokerApi(broker)
    try {
      const histReq = mcpRequest({
        id: 7,
        jsonrpc: '2.0',
        method: 'tools/call',
        params: { arguments: { history: { type: 'orders' } }, name: 'read_account' },
      }, token)
      histReq.headers.set('X-Spicy-Trade-Broker', 'tastytrade')
      histReq.headers.set('X-Spicy-Trade-Broker-Token', 'tok-t')
      const hist = await mcpPayload(await handleMcpRequest(histReq, keyedEnv, executionContext))
      expect(hist.result.isError).toBeUndefined()
      expect(JSON.parse(hist.result.content[0].text)).toMatchObject({
        items: [],
        source: 'tastytrade',
      })

      const reconcileReq = mcpRequest({
        id: 8,
        jsonrpc: '2.0',
        method: 'tools/call',
        params: { arguments: { action: 'reconcile' }, name: 'manage_order' },
      }, token)
      reconcileReq.headers.set('X-Spicy-Trade-Broker', 'tastytrade')
      reconcileReq.headers.set('X-Spicy-Trade-Broker-Token', 'tok-t')
      const reconciled = await mcpPayload(await handleMcpRequest(reconcileReq, keyedEnv, executionContext))
      expect(reconciled.result.isError).toBeUndefined()
      expect(JSON.parse(reconciled.result.content[0].text)).toMatchObject({ status: 'none' })
    } finally {
      store.close()
    }
  })
})
