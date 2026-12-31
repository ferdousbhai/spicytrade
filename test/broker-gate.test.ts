import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import {
  BrokerGateCore,
  type BrokerGateContext,
  type BrokerGateScheduler,
  type BrokerGateStorage,
  type BrokerGateStoredValue,
} from '../src/server/broker-gate-core'

const TestMutationLeaseSchema = z.object({ expiresAt: z.number(), token: z.string() })

class MemoryStorage implements BrokerGateStorage {
  readonly values = new Map<string, BrokerGateStoredValue>()
  readonly getCalls: string[] = []
  readonly putCalls: string[] = []

  async delete(key: string): Promise<boolean> {
    return this.values.delete(key)
  }

  async get(key: string): Promise<BrokerGateStoredValue | undefined> {
    this.getCalls.push(key)
    return this.values.get(key)
  }

  async put(key: string, value: BrokerGateStoredValue): Promise<void> {
    this.putCalls.push(key)
    this.values.set(key, value)
  }
}

class ControlledScheduler implements BrokerGateScheduler {
  readonly delays: number[] = []
  readonly waits: Array<() => void> = []

  wait(delay: number): Promise<void> {
    this.delays.push(delay)
    return new Promise((resolve) => this.waits.push(resolve))
  }

  releaseNext(): void {
    this.waits.shift()?.()
  }
}

function context(storage: BrokerGateStorage): BrokerGateContext {
  return { storage, waitUntil: vi.fn() }
}

describe('BrokerGate permit pacing and durable mutation lease', () => {
  it('spaces REST permits by 500ms in memory without writing to Durable Object storage', async () => {
    const storage = new MemoryStorage()
    const scheduler = new ControlledScheduler()
    const now = 10_000
    const core = new BrokerGateCore(context(storage), scheduler, () => now)

    const first = core.acquire()
    const second = core.acquire()
    const third = core.acquire()

    await first
    expect(scheduler.delays).toEqual([500, 1_000])
    expect(storage.getCalls).toEqual([])
    expect(storage.putCalls).toEqual([])

    scheduler.releaseNext()
    await second
    scheduler.releaseNext()
    await third
    expect(storage.putCalls).toEqual([])
  })

  it('preserves serialization when the object is evicted between acquire and release RPCs', async () => {
    const storage = new MemoryStorage()
    const scheduler = new ControlledScheduler()
    const firstInstance = new BrokerGateCore(context(storage), scheduler)
    const firstToken = await firstInstance.acquireMutation()

    const coldInstance = new BrokerGateCore(context(storage), scheduler)
    let secondToken: string | undefined
    const secondAcquire = coldInstance.acquireMutation().then((token) => { secondToken = token })
    await vi.waitFor(() => expect(scheduler.waits).toHaveLength(1))
    expect(secondToken).toBeUndefined()

    await firstInstance.releaseMutation(firstToken)
    scheduler.releaseNext()
    await secondAcquire

    expect(secondToken).toBeDefined()
    expect(secondToken).not.toBe(firstToken)
    await coldInstance.releaseMutation(secondToken!)
  })

  it('renews only the exact live token and extends its persisted eviction guard', async () => {
    const storage = new MemoryStorage()
    let now = 1_000
    const core = new BrokerGateCore(context(storage), new ControlledScheduler(), () => now)
    const token = await core.acquireMutation()
    const original = TestMutationLeaseSchema.parse(storage.values.get('active-mutation-lease'))

    now += 60_000
    expect(await core.renewMutation(token)).toBe(true)
    const renewed = TestMutationLeaseSchema.parse(storage.values.get('active-mutation-lease'))

    expect(renewed.expiresAt).toBeGreaterThan(original.expiresAt)
    expect(await core.renewMutation('wrong-token')).toBe(false)
    await core.releaseMutation(token)
  })
})
