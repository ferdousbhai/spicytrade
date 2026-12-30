import { readFile } from 'node:fs/promises'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { type SecFilingItem } from '../src/domain/fundamentals'
import { type JsonObject } from '../src/domain/json-payload'
import { POSITION_CHECK_CRON } from '../src/domain/schedule'
import { ALERTS_EMAIL } from '../src/domain/site'
import { MAX_WATCHED_POSITIONS } from '../src/domain/watched-position'
import { persistResearchCatalysts } from '../src/server/catalysts'
import { type AppEnv } from '../src/server/env'
import { resetInternalWatchlistWriter, setInternalWatchlistWriter } from '../src/server/internal-watchlist'
import { findPositionAlerts, monitorPositions } from '../src/server/position-monitor'
import {
  dismissPositionAlert,
  handleWatchedPositionsRequest,
  readWatchedPositions,
  removeWatchedPosition,
  watchPosition,
} from '../src/server/watched-positions'
import { migrationStore, seedMember, type SqliteD1Store } from './sqlite-d1'

const NOW = new Date('2026-12-30T12:15:00.000Z')
const later = (days: number) => new Date(NOW.getTime() + days * 24 * 60 * 60 * 1_000)

const nvda = {
  contract: { expiry: '2027-04-16', optionType: 'P' as const, shortStrike: 125, strike: 150 },
  entryPrice: 9.4,
  kind: 'watch' as const,
  provesWrong: 'Export probe closes <without> penalties.',
  reason: 'Lock-up supply.',
  symbol: 'NVDA',
}

function filing(overrides: Partial<SecFilingItem> = {}): SecFilingItem {
  return {
    accessionNumber: '0001-26-1', category: 'event', description: 'Current report', filingDate: '2026-12-30',
    form: '8-K', url: 'https://www.sec.gov/Archives/8k.htm', ...overrides,
  }
}

let store: SqliteD1Store
let env: AppEnv
let filings: SecFilingItem[]
let send: ReturnType<typeof vi.fn<NonNullable<AppEnv['EMAIL']>['send']>>
let readFilings: ReturnType<typeof vi.fn<(symbol: string) => void>>

function subscribe(userId: string, status: string) {
  store.sqlite.prepare(
    `INSERT INTO member_subscriptions (user_id, plan, status, created_at, updated_at) VALUES (?, 'pro', ?, 'now', 'now')
     ON CONFLICT (user_id) DO UPDATE SET status = excluded.status`,
  ).run(userId, status)
}

const check = (now = NOW) => monitorPositions(env, now, async (_db, symbol) => {
  readFilings(symbol)
  return {
    data: {
      cik: '0001045810', entityName: symbol, filings, flags: { activistFilings90d: 0, dilutionFilings180d: 0, form4Count30d: 0 }, provider: 'sec-edgar',
    },
    fetchedAt: now.toISOString(),
    status: 'ready',
  }
}, async () => undefined)
const positions = (userId = 'pro') => readWatchedPositions(store.database, userId)

beforeEach(async () => {
  store = await migrationStore()
  seedMember(store, 'pro')
  seedMember(store, 'other')
  subscribe('pro', 'active')
  filings = []
  send = vi.fn(async () => ({ messageId: 'm' }))
  readFilings = vi.fn<(symbol: string) => void>()
  env = { DB: store.database, EMAIL: { send } }
})

afterEach(() => store.close())

describe('what counts as an alert', () => {
  const position = { contract: nvda.contract, dates: [], symbol: 'NVDA', watchedSince: '2026-12-30' }
  const kinds = (found: ReturnType<typeof findPositionAlerts>) => found.map(({ key }) => key)

  it('is a filing made since the watch began, other than routine insider forms', () => {
    const found = findPositionAlerts(position, [
      filing(),
      filing({ accessionNumber: 'old', filingDate: '2026-12-29' }),
      filing({ accessionNumber: 'form4', category: 'insider', form: '4' }),
    ], [], NOW)
    expect(kinds(found)).toEqual(['filing:0001-26-1'])
    expect(found[0]?.title).toBe('NVDA filed 8-K: Current report')
  })

  it('is one of the member\'s own dates, from a week before', () => {
    const dates = [{ date: '2027-01-05', label: 'Lock-up expiry' }, { date: '2027-01-19', label: 'Second tranche' }]
    expect(findPositionAlerts({ ...position, dates }, [], [], NOW).map(({ title }) => title)).toEqual(['Lock-up expiry (2027-01-05)'])
  })

  it('is expiry at a month and again in the last week, naming only the closer one', () => {
    const at = (iso: string) => findPositionAlerts(position, [], [], new Date(`${iso}T15:00:00Z`)).map(({ title }) => title)
    expect(at('2027-03-16')).toEqual([])
    expect(at('2027-03-17')).toEqual(['NVDA 150/125P 2027-04-16 expires in 30 days'])
    expect(at('2027-04-15')).toEqual(['NVDA 150/125P 2027-04-16 expires tomorrow'])
    expect(at('2027-04-16')).toEqual(['NVDA 150/125P 2027-04-16 expires today'])
    expect(at('2027-04-17')).toEqual([])
  })

  it('fires Yahoo EOD price target, floor, and single-day move alerts once watched', () => {
    const withThresholds = { ...position, movePercent: 8, priceAbove: 160, priceBelow: 120 }
    // A close before watchedSince does not fire.
    expect(findPositionAlerts(withThresholds, [], [], NOW, { asOf: '2026-12-29', changePercent: -10, close: 115 })).toEqual([])

    const dropped = findPositionAlerts(withThresholds, [], [], NOW, { asOf: '2026-12-30', changePercent: -9.5, close: 118.4 })
    expect(dropped.map(({ key }) => key)).toEqual(['price:below:120', 'price:move:2026-12-30'])
    expect(dropped[0]?.title).toContain('$118.40')
    expect(dropped[1]?.title).toContain('−9.5%')

    const rallied = findPositionAlerts(withThresholds, [], [], NOW, { asOf: '2026-12-30', changePercent: 4, close: 162.5 })
    expect(rallied.map(({ key }) => key)).toEqual(['price:above:160'])
    expect(rallied[0]?.title).toContain('$162.50')
  })
})

describe('the watch', () => {
  it('emails the news beside the member\'s own reason, once', async () => {
    await watchPosition(store.database, 'pro', nvda, NOW)
    filings = [filing({ description: 'Entry <b>into</b> agreement' })]
    await persistResearchCatalysts(env, 'gemini', [{
      confidence: 'confirmed', date: '2027-01-05', id: 'gemini:NVDA:ces', kind: 'conference', source: 'nvidia.com',
      sourceUrl: 'https://nvidia.com/ces', symbol: 'NVDA', timing: 'unknown', title: 'CES keynote', updatedAt: NOW.toISOString(),
    }], NOW)

    expect(await check()).toEqual({ alertCount: 2, emailCount: 1, positionCount: 1 })
    const message = send.mock.calls[0]![0]
    expect(message).toMatchObject({ from: { email: ALERTS_EMAIL }, subject: '2 alerts on NVDA', to: 'pro@example.com' })
    expect(message.text).toContain('What would prove it wrong: Export probe closes <without> penalties.')
    expect(message.html).toContain('Entry &lt;b&gt;into&lt;/b&gt; agreement')
    expect(message.html).toContain('Export probe closes &lt;without&gt; penalties.')
    expect(message.html).toContain('CES keynote (confirmed 2027-01-05)')

    expect(await check()).toEqual({ alertCount: 0, emailCount: 0, positionCount: 1 })
    expect(send).toHaveBeenCalledOnce()
    expect((await positions())[0]).toMatchObject({ checkedAt: NOW.toISOString(), filingsCheckedAt: NOW.toISOString() })
  })

  it('sends again what a failed send left behind', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await watchPosition(store.database, 'pro', nvda, NOW)
    filings = [filing()]
    send.mockRejectedValueOnce(new Error('pro@example.com is suppressed'))
    expect(await check()).toMatchObject({ alertCount: 1, emailCount: 0 })
    expect(logged.mock.calls).toEqual([['PositionAlertEmailFailed', 'Error']])
    expect(await check()).toMatchObject({ alertCount: 0, emailCount: 1 })
  })

  it('keeps the age of the last filings it could read when a read fails', async () => {
    await watchPosition(store.database, 'pro', nvda, NOW)
    await check()
    await monitorPositions(env, later(1), async () => ({ data: null, fetchedAt: later(1).toISOString(), status: 'failed' }), async () => undefined)
    expect((await positions())[0]).toMatchObject({ checkedAt: later(1).toISOString(), filingsCheckedAt: NOW.toISOString() })
  })

  it('emails Yahoo EOD price alerts once per threshold and rejects inverted bounds', async () => {
    await expect(watchPosition(store.database, 'pro', { ...nvda, priceAbove: 100, priceBelow: 120 }, NOW))
      .rejects.toThrow('priceBelow must be lower than priceAbove')

    await watchPosition(store.database, 'pro', { ...nvda, movePercent: 8, priceAbove: 160, priceBelow: 120 }, NOW)
    const readCloses = vi.fn(async () => new Map([['NVDA', { asOf: '2026-12-30', changePercent: -9.2, close: 118.5 }]]))
    const runWithCloses = () => monitorPositions(
      env,
      NOW,
      async (_db, symbol) => {
        readFilings(symbol)
        return {
          data: {
            cik: '0001045810', entityName: symbol, filings: [], flags: { activistFilings90d: 0, dilutionFilings180d: 0, form4Count30d: 0 }, provider: 'sec-edgar',
          },
          fetchedAt: NOW.toISOString(),
          status: 'ready',
        }
      },
      async () => undefined,
      readCloses,
    )

    expect(await runWithCloses()).toEqual({ alertCount: 2, emailCount: 1, positionCount: 1 })
    expect(readCloses).toHaveBeenCalledOnce()
    expect(send.mock.calls[0]![0].text).toContain('$118.50')
    expect((await positions())[0]).toMatchObject({ movePercent: 8, priceAbove: 160, priceBelow: 120 })
    // Second check on the same close deduplicates cleanly.
    expect(await runWithCloses()).toEqual({ alertCount: 0, emailCount: 0, positionCount: 1 })
  })

  it('stops with the plan, and leaves what was saved for the member to read and delete', async () => {
    await watchPosition(store.database, 'pro', nvda, NOW)
    filings = [filing()]
    subscribe('pro', 'canceled')
    expect(await check()).toMatchObject({ positionCount: 0 })
    expect(readFilings).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    expect(await positions()).toHaveLength(1)
  })
})

describe('a saved position', () => {
  it.each(['quantity', 'account', 'balance'])('refuses a %s', async (field) => {
    await expect(watchPosition(store.database, 'pro', { ...nvda, [field]: 5 }, NOW)).rejects.toThrow()
    expect(await positions()).toEqual([])
  })

  it('is edited, not duplicated, when the same contract is watched again', async () => {
    const first = await watchPosition(store.database, 'pro', nvda, NOW)
    const second = await watchPosition(store.database, 'pro', { ...nvda, reason: 'New reason.' }, later(3))
    expect(second.id).toBe(first.id)
    expect(await positions()).toMatchObject([{ reason: 'New reason.', watchedSince: '2026-12-30' }])
  })

  it('refuses an expired contract, an impossible date, and one more than the limit', async () => {
    const watch = (change: JsonObject) => watchPosition(store.database, 'pro', { ...nvda, ...change }, NOW)
    await expect(watch({ contract: { ...nvda.contract, expiry: '2026-12-29' } })).rejects.toThrow('already expired')
    await expect(watch({ contract: { ...nvda.contract, expiry: '2027-02-30' } })).rejects.toThrow('not a real date')
    for (let strike = 1; strike <= MAX_WATCHED_POSITIONS; strike += 1) {
      await watch({ contract: { expiry: '2027-04-16', optionType: 'C', strike } })
    }
    await expect(watch({})).rejects.toThrow('Remove one first')
    // At the limit, an edit still lands.
    await watch({ contract: { expiry: '2027-04-16', optionType: 'C', strike: 1 }, reason: 'Edited.' })
  })

  it('is out of reach of every other member', async () => {
    const { id } = await watchPosition(store.database, 'pro', nvda, NOW)
    filings = [filing()]
    await check()
    const alertId = (await positions())[0]!.alerts[0]!.id
    expect(await positions('other')).toEqual([])
    expect(await removeWatchedPosition(store.database, 'other', id)).toBe(false)
    expect(await dismissPositionAlert(store.database, 'other', alertId, NOW)).toBe(false)

    expect(await dismissPositionAlert(store.database, 'pro', alertId, NOW)).toBe(true)
    expect((await positions())[0]?.alerts).toEqual([])
    expect(await removeWatchedPosition(store.database, 'pro', id)).toBe(true)
    expect(store.sqlite.prepare('SELECT count(*) AS n FROM position_alerts').get()).toEqual({ n: 0 })
  })

  it('goes with the account', async () => {
    await watchPosition(store.database, 'pro', nvda, NOW)
    store.sqlite.prepare('DELETE FROM "user" WHERE id = ?').run('pro')
    expect(store.sqlite.prepare('SELECT count(*) AS n FROM watched_positions').get()).toEqual({ n: 0 })
  })
})

it('is scheduled and sends from the address the binding allows', async () => {
  const config = await readFile(new URL('../cloudflare.config.ts', import.meta.url), 'utf8')
  expect(config).toContain(`schedule: '${POSITION_CHECK_CRON}'`)
  expect(config).toContain(`allowedSenderAddresses: ['${ALERTS_EMAIL}']`)
})

describe('the website', () => {
  const ensureSymbols = vi.fn(async () => [])
  beforeEach(() => { ensureSymbols.mockClear(); setInternalWatchlistWriter({ ensureSymbols }) })
  afterEach(() => resetInternalWatchlistWriter())

  const request = (userId: string, method: string, body?: JsonObject, origin = 'https://spicy.trade') => (
    handleWatchedPositionsRequest(
      new Request('https://spicy.trade/api/watched-positions', {
        body: body && JSON.stringify(body), headers: { origin }, method,
      }),
      env,
      async () => ({ email: `${userId}@example.com`, id: userId, name: userId }),
    )
  )
  const future = { ...nvda, contract: { ...nvda.contract, expiry: '2099-01-16' } }

  it('lets a Pro member add a position and tracks its symbol', async () => {
    const response = await request('pro', 'POST', future)
    expect(await response.json()).toMatchObject({ canWatch: true, positions: [{ symbol: 'NVDA' }] })
    expect(ensureSymbols).toHaveBeenCalledWith(env, ['NVDA'], 'agent-discussion')
  })

  it('refuses a free member, another site, a size, and an expired contract, saving nothing', async () => {
    expect((await request('other', 'POST', future)).status).toBe(403)
    expect((await request('pro', 'POST', future, 'https://evil.example')).status).toBe(403)
    expect((await request('pro', 'POST', { ...future, quantity: 3 })).status).toBe(400)
    const expired = await request('pro', 'POST', { ...nvda, contract: { ...nvda.contract, expiry: '2020-01-17' } })
    expect([expired.status, await expired.json()]).toEqual([400, { error: 'That contract has already expired.' }])
    expect(await positions()).toEqual([])
    expect(ensureSymbols).not.toHaveBeenCalled()
  })

  it('lets a member whose plan lapsed see and delete what they saved', async () => {
    const { id } = await watchPosition(store.database, 'pro', nvda, NOW)
    subscribe('pro', 'canceled')
    expect(await (await request('pro', 'GET')).json()).toMatchObject({ canWatch: false, positions: [{ id }] })
    expect(await (await request('pro', 'DELETE', { id })).json()).toEqual({ canWatch: false, positions: [] })
  })

  it('keeps the dates an agent saved when an edit leaves them out', async () => {
    const dates = [{ date: '2027-02-01', label: 'Lock-up' }]
    await watchPosition(store.database, 'pro', { ...nvda, dates }, NOW)
    await watchPosition(store.database, 'pro', { ...nvda, reason: 'Edited.' }, NOW)
    expect(await positions()).toMatchObject([{ dates, reason: 'Edited.' }])
    await watchPosition(store.database, 'pro', { ...nvda, dates: [] }, NOW)
    expect(await positions()).toMatchObject([{ dates: [] }])
  })
})
