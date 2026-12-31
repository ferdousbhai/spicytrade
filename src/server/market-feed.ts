import { DurableObject } from 'cloudflare:workers'

import { type AppEnv } from './env'
import { MarketFeedCore } from './market-feed-core'
import { type OptionGreeksReadResult, type QuoteToken } from './market-feed-contracts'

/**
 * The Durable Object the Workers runtime instantiates. It owns nothing but the
 * platform binding: every hook forwards to `MarketFeedCore`, which holds the relay
 * behaviour and can be exercised without the runtime.
 */
export class MarketFeed extends DurableObject<AppEnv> {
  private readonly core: MarketFeedCore

  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env)
    this.core = new MarketFeedCore(ctx)
  }

  override fetch(request: Request): Promise<Response> {
    return this.core.fetch(request)
  }

  readOptionGreeks(streamerSymbols: readonly string[], quoteToken: QuoteToken): Promise<OptionGreeksReadResult> {
    return this.core.readOptionGreeks(streamerSymbols, quoteToken)
  }

  override webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    return this.core.webSocketMessage(socket, message)
  }

  override webSocketClose(socket: WebSocket): Promise<void> {
    return this.core.webSocketClose(socket)
  }

  override webSocketError(socket: WebSocket): Promise<void> {
    return this.core.webSocketError(socket)
  }

  override alarm(): Promise<void> {
    return this.core.alarm()
  }
}
