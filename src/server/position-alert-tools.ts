import { z } from 'zod'

import { type AgentTool } from '../domain/agent-tool'
import { WatchPositionSchema } from '../domain/watched-position'
import { textResult } from './agent-tool-result'
import { CallerVisibleError } from './caller-visible-error'
import { type AppEnv } from './env'
import { dismissPositionAlert, readWatchedPositions, removeWatchedPosition, watchTrackedPosition } from './watched-positions'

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
      description: 'Watch a position for filings, catalysts, dates, expiry, and EOD close/move thresholds, with email '
        + 'and read_alerts delivery; remove one; or dismiss an alert. Ask before the first save, omit quantity/account/balance.',
      execute: async (params) => {
        // SAFETY: re-parsed here whatever the transport already checked.
        const action = ManageAlertsParameters.parse(params)
        const db = store(env)
        if (action.kind === 'watch') {
          return textResult({ status: 'watching', ...await watchTrackedPosition(env, db, userId, action) })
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
