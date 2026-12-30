import { ALERTS_EMAIL, SITE_NAME, SUPPORT_EMAIL } from '../domain/site'
import { positionLabel, type WatchedPosition } from '../domain/watched-position'

type AlertSection = {
  alerts: ReadonlyArray<{ source_url: string | null; title: string }>
  position: Pick<WatchedPosition, 'contract' | 'provesWrong' | 'reason' | 'symbol'>
}

/** Titles come from SEC and research pages, and reasons from a member's agent: all of it is text. */
function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
}

/** A provider's line break in a subject would be a header of its own. */
const oneLine = (value: string) => value.replace(/\s+/g, ' ').trim()

export function positionAlertEmail(sections: readonly AlertSection[], manageUrl: string) {
  const count = sections.reduce((sum, { alerts }) => sum + alerts.length, 0)
  const subject = count === 1
    ? oneLine(sections[0]!.alerts[0]!.title)
    : `${count} alerts on ${[...new Set(sections.map(({ position }) => position.symbol))].join(', ')}`
  const footer = `Facts to check against your own reasons, not advice. Stop watching a position at`
  const text = [
    ...sections.map(({ alerts, position }) => [
      positionLabel(position),
      ...alerts.map(({ source_url: url, title }) => `- ${oneLine(title)}${url ? `\n  ${url}` : ''}`),
      '',
      `Why you hold it: ${position.reason}`,
      `What would prove it wrong: ${position.provesWrong}`,
    ].join('\n')),
    `${footer} ${manageUrl}`,
  ].join('\n\n')
  const html = [
    ...sections.map(({ alerts, position }) => [
      `<h2 style="font-size:16px;margin:24px 0 8px">${escapeHtml(positionLabel(position))}</h2>`,
      `<ul style="margin:0 0 12px;padding-left:20px">${alerts.map(({ source_url: url, title }) => (
        `<li>${url ? `<a href="${escapeHtml(url)}">${escapeHtml(title)}</a>` : escapeHtml(title)}</li>`
      )).join('')}</ul>`,
      `<p style="margin:0 0 4px"><strong>Why you hold it:</strong> ${escapeHtml(position.reason)}</p>`,
      `<p style="margin:0"><strong>What would prove it wrong:</strong> ${escapeHtml(position.provesWrong)}</p>`,
    ].join('')),
    `<p style="margin:28px 0 0;color:#666;font-size:13px">${footer} <a href="${manageUrl}">${SITE_NAME}</a>.</p>`,
  ].join('')
  return {
    from: { email: ALERTS_EMAIL, name: SITE_NAME },
    html: `<div style="font:15px/1.5 sans-serif;max-width:560px">${html}</div>`,
    replyTo: SUPPORT_EMAIL,
    subject,
    text,
  }
}
