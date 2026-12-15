import type { DailyBrief } from '../domain/brief'
import { errorName, toError } from '../domain/failure'
import { BRIEF_ARCHIVE_PATH, BRIEF_FEED_PATH, briefPagePath, SITE_NAME, SITE_ORIGIN } from '../domain/site'
import { listDailyBriefs } from './daily-brief-store'
import { type AppEnv } from './env'

/** Matches the sitemap cache horizon: briefs publish once per market day. */
const FEED_MAX_AGE_SECONDS = 60 * 60

const escapeXml = (value: string) => value
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;')
  .replaceAll("'", '&apos;')

function briefSummary(brief: DailyBrief): string {
  const parts: string[] = []
  if (brief.recommendations.length) {
    parts.push(brief.recommendations.map((rec) => `${rec.symbol}: ${rec.trade}`).join(' | '))
  } else {
    parts.push('No trades.')
  }
  const watching = brief.watching ?? []
  if (watching.length) {
    parts.push(`Watching ${watching.map((entry) => entry.symbol).join(', ')}.`)
  }
  const reviewed = brief.reviewed ?? []
  if (reviewed.length) {
    parts.push(`Reviewed ${reviewed.map((entry) => entry.symbol).join(', ')}.`)
  }
  return parts.join(' ')
}

function briefTitle(brief: DailyBrief): string {
  const traded = brief.recommendations.map((rec) => rec.symbol)
  return traded.length
    ? `Options brief ${brief.marketDate}: ${traded.join(', ')}`
    : `Options brief ${brief.marketDate}: No trades`
}

export function renderBriefFeed(briefs: readonly DailyBrief[]): string {
  const feedUrl = `${SITE_ORIGIN}${BRIEF_FEED_PATH}`
  const archiveUrl = `${SITE_ORIGIN}${BRIEF_ARCHIVE_PATH}`
  const updated = briefs[0]?.publishedAt ?? '2026-12-01T00:00:00.000Z'
  const entries = briefs.map((brief) => {
    const link = `${SITE_ORIGIN}${briefPagePath(brief.marketDate)}`
    return [
      '  <entry>',
      `    <id>${escapeXml(link)}</id>`,
      `    <title>${escapeXml(briefTitle(brief))}</title>`,
      `    <link href="${escapeXml(link)}" rel="alternate"/>`,
      `    <updated>${escapeXml(brief.publishedAt)}</updated>`,
      `    <summary type="text">${escapeXml(briefSummary(brief))}</summary>`,
      '  </entry>',
    ].join('\n')
  }).join('\n')

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<feed xmlns="http://www.w3.org/2005/Atom">',
    `  <id>${escapeXml(archiveUrl)}</id>`,
    `  <title>${escapeXml(`${SITE_NAME} daily options briefs`)}</title>`,
    `  <subtitle>${escapeXml('Daily options briefs, trades, and reviewed passes from spicytrade.')}</subtitle>`,
    `  <link href="${escapeXml(feedUrl)}" rel="self" type="application/atom+xml"/>`,
    `  <link href="${escapeXml(archiveUrl)}" rel="alternate" type="text/html"/>`,
    `  <updated>${escapeXml(updated)}</updated>`,
    ...(entries ? [entries] : []),
    '</feed>',
    '',
  ].join('\n')
}

export async function briefFeedResponse(env: AppEnv): Promise<Response> {
  if (!env.DB) {
    return new Response('Brief feed is temporarily unavailable\n', {
      headers: { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8' },
      status: 503,
    })
  }
  try {
    const briefs = await listDailyBriefs(env.DB)
    return new Response(renderBriefFeed(briefs), {
      headers: {
        'Cache-Control': `public, max-age=${FEED_MAX_AGE_SECONDS}`,
        'Content-Type': 'application/atom+xml; charset=utf-8',
      },
    })
  } catch (error) {
    console.error('BriefFeedUnavailable', errorName(toError(error)))
    return new Response('Brief feed is temporarily unavailable\n', {
      headers: { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8' },
      status: 503,
    })
  }
}
