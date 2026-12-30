import { z } from 'zod'

import { type AgentTool } from '../domain/agent-tool'
import { WatchPositionSchema } from '../domain/watched-position'
import { textResult } from './agent-tool-result'
import { CallerVisibleError } from './caller-visible-error'
import { type AppEnv } from './env'
import { internalWatchlistWriter } from './internal-watchlist'
import { dismissPositionAlert, readWatchedPositions, removeWatchedPosition, watchPosition } from './watched-positions'

const ReadAlertsParameters = z.strictObject({})

const ManageAlertsParameters = z.discriminatedUnion('kind', [
  WatchPositionSchema,
  z.strictObject({ kind: z.literal('remove'), positionId: z.string().min(1) }),
  z.strictObject({ alertId: z.string().min(1), kind: z.literal('dismiss') }),
])

function store(env: AppEnv): D1Database {
  if (!env.DB) throw new CallerVisibleError('PositionAlerts:store-unavailable')
  return env.DB
}

export function createPositionAlertTools(env: AppEnv, userId: string): AgentTool[] {
  return [
    {
      description: 'Positions the user asked spicytrade to watch, each with its reason, what would prove it wrong, '
        + 'open alerts, and when it was last checked. Judge each alert against the user\'s own reason.',
      execute: async () => textResult({ positions: await readWatchedPositions(store(env), userId) }),
      name: 'read_alerts',
      parameters: ReadAlertsParameters,
    },
    {
      description: 'Watch a position for new SEC filings, catalysts, the user\'s own dates, and expiry, with alerts by '
        + 'email and read_alerts; remove one; or dismiss an alert. Not price alerts. Ask before the first save, and '
        + 'leave quantity, account, and balance out of every field. Watching the same contract again edits it.',
      execute: async (params) => {
        // SAFETY: re-parsed here whatever the transport already checked.
        const action = ManageAlertsParameters.parse(params)
        const db = store(env)
        if (action.kind === 'watch') {
          const watched = await watchPosition(db, userId, action)
          // Only a tracked name is searched for catalysts. The shared list never says who added one.
          await internalWatchlistWriter().ensureSymbols(env, [watched.symbol], 'agent-discussion')
          return textResult({ status: 'watching', ...watched })
        }
        const done = action.kind === 'remove'
          ? await removeWatchedPosition(db, userId, action.positionId)
          : await dismissPositionAlert(db, userId, action.alertId)
        return textResult({ status: done ? 'done' : 'not_found' })
      },
      name: 'manage_alerts',
      parameters: ManageAlertsParameters,
    },
  ]
}
