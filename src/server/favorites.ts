import { FavoriteSymbolsSchema, MAX_FAVORITE_SYMBOLS } from '../domain/favorites'

function favoriteSelectStatement(database: D1Database, userId: string): D1PreparedStatement {
  return database.prepare(
    `SELECT symbol
     FROM user_favorite_symbols
     WHERE user_id = ?
     ORDER BY symbol
     LIMIT ?`,
  ).bind(userId, MAX_FAVORITE_SYMBOLS)
}

export async function readFavoriteSymbols(database: D1Database, userId: string): Promise<string[]> {
  const result = await favoriteSelectStatement(database, userId).all<{ symbol: string }>()
  return FavoriteSymbolsSchema.parse(result.results.map((row) => row.symbol))
}

/**
 * Device bootstrap is additive: insert-only merges commute across concurrent sign-ins,
 * so no device can replace favorites collected anonymously on another device.
 */
export async function mergeFavoriteSymbols(
  database: D1Database,
  userId: string,
  symbols: readonly string[],
): Promise<string[]> {
  const now = new Date()
  const incoming = [...new Set(FavoriteSymbolsSchema.parse(symbols))].sort()
  if (!incoming.length) return readFavoriteSymbols(database, userId)
  const insert = database.prepare(
    `INSERT INTO user_favorite_symbols (user_id, symbol, created_at)
     SELECT ?, ?, ?
     WHERE (SELECT COUNT(*) FROM user_favorite_symbols WHERE user_id = ?) < ?
     ON CONFLICT(user_id, symbol) DO NOTHING`,
  )
  const results = await database.batch<{ symbol: string }>([
    ...incoming.map((symbol) => insert.bind(
      userId,
      symbol,
      now.toISOString(),
      userId,
      MAX_FAVORITE_SYMBOLS,
    )),
    favoriteSelectStatement(database, userId),
  ])
  return FavoriteSymbolsSchema.parse((results.at(-1)?.results ?? []).map((row) => row.symbol))
}

export async function removeFavoriteSymbols(
  database: D1Database,
  userId: string,
  symbols: readonly string[],
): Promise<string[]> {
  const outgoing = [...new Set(FavoriteSymbolsSchema.min(1).parse(symbols))]
  const remove = database.prepare(
    'DELETE FROM user_favorite_symbols WHERE user_id = ? AND symbol = ?',
  )
  const results = await database.batch<{ symbol: string }>([
    ...outgoing.map((symbol) => remove.bind(userId, symbol)),
    favoriteSelectStatement(database, userId),
  ])
  return FavoriteSymbolsSchema.parse((results.at(-1)?.results ?? []).map((row) => row.symbol))
}
