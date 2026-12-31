import { describe, expect, it } from 'vitest'

// @ts-expect-error -- a plain build script, run by Node without a build step.
import { liveCodeConfig, planAssets, referencedAssets, RETENTION_MS } from '../tools/release-assets.mjs'

const NOW = new Date('2026-12-31T12:00:00.000Z')

describe('release assets', () => {
  it('keeps the previous release beside the new one and drops what is past retention', () => {
    const recent = new Date(NOW.getTime() - RETENTION_MS).toISOString()
    const lapsed = new Date(NOW.getTime() - RETENTION_MS - 1).toISOString()
    expect(planAssets(
      { 'app-old.js': null, 'lapsed.js': lapsed, 'recent.js': recent, 'returned.js': recent, 'shared.js': null },
      ['app-new.js', 'returned.js', 'shared.js'],
      NOW,
    )).toEqual({
      'app-new.js': null,
      'app-old.js': NOW.toISOString(),
      'recent.js': recent,
      'returned.js': null,
      'shared.js': null,
    })
  })

  it('reads the client files a server bundle names, not its own chunks', () => {
    const source = 'import a from "./assets/server-1.js"; const m = {preloads:["/assets/index-a_1.js",`/assets/app-b.css`]}; f("/assets/geist.woff2")'
    expect([...referencedAssets(source)]).toEqual(['index-a_1.js', 'app-b.css', 'geist.woff2'])
  })

  it('deploys the live code without a Durable Object class it does not have', () => {
    const live = { Feed: { storage: 'sqlite', type: 'durable-object' } }
    const config = {
      env: {
        DB: { id: 'x', type: 'd1' },
        FEED: { exportName: 'Feed', type: 'durable-object' },
        NEXT: { exportName: 'Next', type: 'durable-object' },
      },
      exports: { ...live, Next: { storage: 'sqlite', type: 'durable-object' } },
      name: 'spicytrade',
    }
    expect(liveCodeConfig(config, live)).toEqual({
      env: { DB: config.env.DB, FEED: config.env.FEED },
      exports: live,
      name: 'spicytrade',
    })
  })
})
