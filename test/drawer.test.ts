// @vitest-environment jsdom

import { createElement } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { Drawer, DrawerClose, DrawerContent, DrawerTitle } from '../src/components/ui/drawer'
import { renderMarketScreen, stubFocusCardFetch } from './fixtures/render-market-screen'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('mobile focus drawer', () => {
  it('portals DrawerContent directly to document.body so ancestor transforms never trap fixed positioning', () => {
    const onOpenChange = vi.fn()
    const { container } = render(
      createElement(
        'div',
        { className: 'main-content' },
        createElement(
          Drawer,
          { onOpenChange, open: true, showSwipeHandle: true },
          createElement(
            DrawerContent,
            { className: 'focus-sheet' },
            createElement(DrawerTitle, null, 'NVDA detail'),
            createElement(DrawerClose, { 'aria-label': 'Close detail' }, 'Close'),
          ),
        ),
      ),
    )

    const portal = document.querySelector('[data-slot="drawer-portal"]')
    expect(portal).not.toBeNull()
    expect(portal?.parentElement).toBe(document.body)
    expect(container.querySelector('[data-slot="drawer-portal"]')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Close detail' }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('opens the ticker detail sheet in document.body when tapping a watch row on narrow viewports', () => {
    stubFocusCardFetch()
    vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
      addEventListener: () => undefined,
      matches: query === '(max-width: 959px)',
      media: query,
      removeEventListener: () => undefined,
    })))

    const onSelectTicker = vi.fn()
    renderMarketScreen({ onSelectTicker })

    expect(document.querySelector('[data-slot="drawer-popup"]')).toBeNull()
    const firstRowButton = document.querySelector<HTMLButtonElement>('.watch-row .ticker-table-button')
    expect(firstRowButton).not.toBeNull()
    fireEvent.click(firstRowButton!)

    expect(onSelectTicker).toHaveBeenCalledTimes(1)
    const portal = document.querySelector('[data-slot="drawer-portal"]')
    const popup = document.querySelector('[data-slot="drawer-popup"]')
    expect(portal?.parentElement).toBe(document.body)
    expect(popup).not.toBeNull()
  })
})
