import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'

import { BRIEF_ENVELOPE } from '../src/domain/brief-envelope'
import {
  listDailyBriefs,
  publishDailyBrief,
  readAdjacentBriefDates,
  readDailyBriefBefore,
  readDailyBriefOn,
  readLatestDailyBrief,
} from '../src/server/daily-brief-store'
import { dailyBriefFixture } from './fixtures/market'
import { migrationStore } from './sqlite-d1'

const { id: _id, publishedAt: _publishedAt, ...submission } = dailyBriefFixture

describe('daily brief store', () => {
  it('publishes a submission with its own id and instant, and replaces the same market date', async () => {
    const store = await migrationStore()
    const first = await publishDailyBrief(store.database, submission, new Date('2026-08-13T13:35:00.000Z'))
    expect(first.id).toBe('brief-2026-08-13')
    expect(first.publishedAt).toBe('2026-08-13T13:35:00.000Z')

    const second = await publishDailyBrief(store.database, { ...submission, recommendations: [] }, new Date('2026-08-13T14:00:00.000Z'))
    expect(second.id).toBe(first.id)
    await expect(readLatestDailyBrief(store.database)).resolves.toEqual(second)
    expect(store.sqlite.prepare('SELECT COUNT(*) AS n FROM daily_briefs').get()).toEqual({ n: 1 })
    store.close()
  })

  it('refuses a submission outside the contract before anything is written', async () => {
    const store = await migrationStore()
    await expect(publishDailyBrief(store.database, { ...submission, model: '' })).rejects.toThrow()
    // A caller's claim is not the contract: an id smuggled in with the submission is refused.
    // SAFETY: the widened value is exactly what this case exists to reject.
    await expect(publishDailyBrief(store.database, { ...submission, id: 'brief-2026-08-13' } as never)).rejects.toThrow()
    // One uncitable link refuses the whole brief rather than publishing it or the rest of it.
    await expect(publishDailyBrief(store.database, {
      ...submission,
      links: [...submission.links, { url: 'https://reuters.com@evil.example/x' }],
    })).rejects.toThrow()
    await expect(readLatestDailyBrief(store.database)).resolves.toBeUndefined()
    store.close()
  })

  it('walks the archive one issue at a time, by market date', async () => {
    const store = await migrationStore()
    await publishDailyBrief(store.database, { ...submission, marketDate: '2026-08-11' }, new Date('2026-08-11T13:35:00.000Z'))
    await publishDailyBrief(store.database, { ...submission, marketDate: '2026-08-12' }, new Date('2026-08-12T13:35:00.000Z'))
    const latest = await publishDailyBrief(store.database, submission, new Date('2026-08-13T13:35:00.000Z'))
    // A retried run republishes the oldest date last; its instant is now the newest of all.
    await publishDailyBrief(store.database, { ...submission, marketDate: '2026-08-11' }, new Date('2026-08-13T15:00:00.000Z'))

    const walked: string[] = []
    for (let cursor: string | undefined = latest.marketDate; cursor;) {
      const previous = await readDailyBriefBefore(store.database, cursor)
      if (previous) walked.push(previous.id)
      cursor = previous?.marketDate
    }
    expect(walked).toEqual(['brief-2026-08-12', 'brief-2026-08-11'])
    store.close()
  })

  it('reads one market date exactly, its neighbours by date, and the whole archive newest first', async () => {
    const store = await migrationStore()
    const oldest = await publishDailyBrief(store.database, { ...submission, marketDate: '2026-08-11' }, new Date('2026-08-11T13:35:00.000Z'))
    const latest = await publishDailyBrief(store.database, submission, new Date('2026-08-13T13:35:00.000Z'))
    // Published last, for a date in between: order is by market date, never by instant.
    const middle = await publishDailyBrief(store.database, { ...submission, marketDate: '2026-08-12', recommendations: [] }, new Date('2026-08-13T15:00:00.000Z'))

    await expect(readDailyBriefOn(store.database, '2026-08-12')).resolves.toEqual(middle)
    // A date between two briefs is no brief: the exact read never answers with a neighbour.
    await expect(readDailyBriefOn(store.database, '2026-08-10')).resolves.toBeUndefined()
    await expect(readDailyBriefOn(store.database, '2026-08-14')).resolves.toBeUndefined()
    await expect(readDailyBriefOn(store.database, 'latest')).rejects.toThrow()

    await expect(readAdjacentBriefDates(store.database, '2026-08-12')).resolves.toEqual({ newer: '2026-08-13', older: '2026-08-11' })
    await expect(readAdjacentBriefDates(store.database, '2026-08-11')).resolves.toEqual({ newer: '2026-08-12', older: null })
    await expect(readAdjacentBriefDates(store.database, '2026-08-13')).resolves.toEqual({ newer: null, older: '2026-08-12' })

    await expect(listDailyBriefs(store.database)).resolves.toEqual([latest, middle, oldest])
    store.close()
  })

  it('lists nothing from an empty archive, and fails the listing on a stored brief outside the contract', async () => {
    const store = await migrationStore()
    await expect(listDailyBriefs(store.database)).resolves.toEqual([])
    await publishDailyBrief(store.database, submission, new Date('2026-08-13T13:35:00.000Z'))
    store.sqlite.prepare("INSERT INTO daily_briefs (id, published_at, payload_json) VALUES ('brief-2026-08-12', 'x', '{\"marketDate\":\"2026-08-12\"}')").run()
    // A row that no longer parses is not dropped from the list: the archive would silently lose a day.
    await expect(listDailyBriefs(store.database)).rejects.toThrow()
    store.close()
  })

  it('keeps the newest market date standing when an older date is republished later', async () => {
    const store = await migrationStore()
    const latest = await publishDailyBrief(store.database, submission, new Date('2026-08-13T13:35:00.000Z'))
    await publishDailyBrief(store.database, { ...submission, marketDate: '2026-08-12' }, new Date('2026-08-13T15:00:00.000Z'))

    await expect(readLatestDailyBrief(store.database)).resolves.toEqual(latest)
    store.close()
  })

  it('refuses an archive cursor that is not a market date', async () => {
    const store = await migrationStore()
    await publishDailyBrief(store.database, submission, new Date('2026-08-13T13:35:00.000Z'))
    await expect(readDailyBriefBefore(store.database, '2026-08-14T00:00:00.000Z')).rejects.toThrow()
    store.close()
  })

  it('fails visibly on a stored row that no longer fits the contract', async () => {
    const store = await migrationStore()
    store.sqlite.prepare(
      'INSERT INTO daily_briefs (id, published_at, payload_json) VALUES (?, ?, ?)',
    ).run('brief-2026-08-13', '2026-08-13T13:35:00.000Z', JSON.stringify({ id: 'brief-2026-08-13', ideas: [] }))
    await expect(readLatestDailyBrief(store.database)).rejects.toThrow()
    store.close()
  })

  it('drops the retired positions book from stored briefs, which the strict contract would refuse', async () => {
    const store = await migrationStore()
    const stored = { ...dailyBriefFixture, positions: { closed: [], open: [] } }
    store.sqlite.prepare('INSERT INTO daily_briefs (id, published_at, payload_json) VALUES (?, ?, ?)')
      .run(stored.id, stored.publishedAt, JSON.stringify(stored))
    await expect(readLatestDailyBrief(store.database)).rejects.toThrow()
    store.sqlite.exec(await readFile(new URL('../migrations/0058_drop_brief_positions.sql', import.meta.url), 'utf8'))
    await expect(readLatestDailyBrief(store.database)).resolves.toEqual(dailyBriefFixture)
    store.close()
  })

  it('stores the day\'s review and refuses one outside its envelope', async () => {
    const store = await migrationStore()
    const reviewed = [{ decision: 'pass' as const, reason: 'Up 40% on the news already.', symbol: 'AMD' }]
    await expect(publishDailyBrief(store.database, { ...submission, reviewed })).resolves.toMatchObject({ reviewed })
    for (const refused of [
      { decision: 'pass', reason: 'two\nlines', symbol: 'AMD' },
      { decision: 'pass', reason: ' ', symbol: 'AMD' },
      { decision: 'pass', reason: 'x'.repeat(BRIEF_ENVELOPE.reviewReason + 1), symbol: 'AMD' },
      { decision: 'skip', reason: 'r', symbol: 'AMD' },
      { decision: 'pass', reason: 'r', symbol: 'not a symbol' },
    ]) {
      // SAFETY: the publish boundary takes untrusted values; the type is the caller's claim.
      await expect(publishDailyBrief(store.database, { ...submission, reviewed: [refused] } as never)).rejects.toThrow()
    }
    store.close()
  })
})
