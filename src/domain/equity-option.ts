import { z } from 'zod'

import { EquitySymbolType } from './instrument'
import { IsoDateType } from './iso-date'

/** The exact human option tuple accepted by read tools before broker-side resolution. */
export const EquityOptionTupleSchema = z.strictObject({
  expiry: IsoDateType,
  optionType: z.enum(['C', 'P']),
  strike: z.number().positive(),
  underlying: EquitySymbolType,
})

export type EquityOptionTuple = z.infer<typeof EquityOptionTupleSchema>

function tupleKey(tuple: EquityOptionTuple): string {
  return `${tuple.underlying}|${tuple.expiry}|${tuple.optionType}|${tuple.strike}`
}

/** One entry per exact contract, in first-seen order, so duplicate tuples collapse before they reach the broker. */
export function distinctTuples<Tuple extends EquityOptionTuple>(tuples: readonly Tuple[]): Tuple[] {
  return [...new Map(tuples.map((tuple) => [tupleKey(tuple), tuple])).values()]
}
