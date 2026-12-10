import { useCallback, useEffect, useMemo, useState } from 'react'

import { toError } from '../domain/failure'
import { retainSymbolLookup, type Preference } from './collections'
import { type PublicSymbolLookup } from '../domain/market'
import { seedCatalystSearch } from './catalyst-refresh'
import {
  createFavoriteSync,
  favoriteStageMarkerCollection,
  stagedFavoriteSymbols,
  toggleFavoriteSymbol,
} from './favorites'
import { useCollection } from './reactive-store'

export function useWorkspaceFavorites(viewerId: string | undefined, preference: Preference | undefined) {
  const favoriteSync = useMemo(
    () => (viewerId ? createFavoriteSync(viewerId) : undefined),
    [viewerId],
  )
  // Release the viewer's listeners and in-flight requests when the viewer changes.
  useEffect(() => () => { favoriteSync?.cleanup() }, [favoriteSync])
  const stageQuery = useCollection(favoriteStageMarkerCollection)
  const favoriteQuery = useCollection(favoriteSync)
  const [mutationError, setMutationError] = useState<string>()
  const stageMarker = stageQuery.data[0]
  const pinnedSymbols = useMemo(() => (
    favoriteSync
      ? favoriteQuery.data.map((favorite) => favorite.symbol)
      : stagedFavoriteSymbols(preference, stageMarker)
  ), [favoriteQuery.data, favoriteSync, preference, stageMarker])
  const error = favoriteSync && favoriteQuery.isError
    ? 'Favorite synchronization failed.'
    : mutationError

  const togglePinned = useCallback((symbol: string, lookup?: PublicSymbolLookup) => {
    setMutationError(undefined)
    // Retain a catalog result before starring it, so clearing search does not hide it.
    const retained = lookup ? retainSymbolLookup(lookup) : Promise.resolve()
    void retained.then(() => toggleFavoriteSymbol(symbol, favoriteSync)).then((favorited) => {
      // Seeding catalyst coverage is a consequence of the favorite, never a condition of it,
      // and goes through the shared search store so a later look joins the same answer.
      if (favorited) seedCatalystSearch(symbol)
    }).catch((cause: unknown) => {
      setMutationError(toError(cause)?.message ?? 'The favorite could not be updated')
    })
  }, [favoriteSync])

  return useMemo(() => ({
    collectionFailed: stageQuery.isError,
    error,
    pinnedSymbols,
    togglePinned,
  }), [error, pinnedSymbols, stageQuery.isError, togglePinned])
}
