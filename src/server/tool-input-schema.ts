import { z } from 'zod'

import {
  JsonArraySchema,
  type JsonObject,
  jsonObject,
  JsonObjectSchema,
  type JsonValue,
} from '../domain/json-payload'

/**
 * Zod stamps every `.int()` with JavaScript's safe-integer range. Published to a model that
 * reads as contract -- `maximum: 9007199254740991` on a source index says an index may run to
 * nine quadrillion -- when all it says is "a JavaScript integer". Drop exactly those two
 * bounds: every real limit here comes from a policy, a provider, or a named budget far below
 * them, so a bound equal to the language's own is the language's and not the contract's.
 */
function withoutSafeIntegerBounds(schema: JsonObject): JsonObject {
  return Object.fromEntries(Object.entries(schema)
    .filter(([keyword, value]) => !(
      (keyword === 'maximum' && value === Number.MAX_SAFE_INTEGER)
      || (keyword === 'minimum' && value === -Number.MAX_SAFE_INTEGER)
    ))
    .map(([keyword, value]) => [keyword, strippedSubschema(value)]))
}

/** Bounds sit on nested subschemas, which arrive as objects or as branches of an array. */
function strippedSubschema(value: JsonValue): JsonValue {
  const branches = JsonArraySchema.safeParse(value).data
  if (branches) return branches.map(strippedSubschema)
  const nested = jsonObject(value)
  return nested ? withoutSafeIntegerBounds(nested) : value
}

/**
 * Every tool contract is a module constant, so its published form is generated once per isolate
 * rather than on each MCP request, which builds the whole tool list again: generating all of them
 * costs about a millisecond of CPU, on every call.
 */
const publishedSchemas = new WeakMap<z.ZodType, JsonObject>()

/**
 * The JSON Schema a tool's input contract is published as in `tools/list`. The SDK validates
 * every call against this published form, so it is the contract a caller is held to, generated
 * from the same Zod schema the tool is written against.
 */
export function toolInputSchema(schema: z.ZodType): JsonObject {
  const published = publishedSchemas.get(schema)
  if (published) return published
  // `$schema` is the dialect, not part of the tool's input contract, and MCP clients do not read
  // it. Re-parsed as plain JSON because that is all a published schema is by the time it ships.
  const { $schema: _$schema, ...jsonSchema } = z.toJSONSchema(schema)
  const generated = withoutSafeIntegerBounds(JsonObjectSchema.parse(jsonSchema))
  publishedSchemas.set(schema, generated)
  return generated
}
