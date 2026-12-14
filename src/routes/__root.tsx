import { HeadContent, Link, Scripts, createRootRoute, useRouter } from '@tanstack/react-router'
import { useEffect, useState } from 'react'

import { SitePage } from '#/components/site-page'
import { bootRecoveryScript } from '../boot-recovery'
import geistLatinFont from '@fontsource-variable/geist/files/geist-latin-wght-normal.woff2?url'
import appCss from '../styles.css?url'
import {
  BRIEF_FEED_PATH,
  CLOUDFLARE_WEB_ANALYTICS_BEACON,
  CLOUDFLARE_WEB_ANALYTICS_SCRIPT_URL,
  SITE_DESCRIPTION,
  SITE_NAME,
  SITE_OG_IMAGE_ALT,
  SITE_ORIGIN,
} from '../domain/site'

export const Route = createRootRoute({
  head: () => ({
    meta: [
      {
        charSet: 'utf-8',
      },
      {
        name: 'viewport',
        content: 'width=device-width, initial-scale=1, viewport-fit=cover',
      },
      {
        name: 'theme-color',
        content: '#000000',
      },
      {
        name: 'apple-mobile-web-app-capable',
        content: 'yes',
      },
      {
        name: 'apple-mobile-web-app-status-bar-style',
        content: 'black-translucent',
      },
      {
        title: SITE_NAME,
      },
      {
        name: 'description',
        content: SITE_DESCRIPTION,
      },
      // Link previews read these from the server-rendered document; the shell itself is client-rendered.
      { property: 'og:type', content: 'website' },
      { property: 'og:site_name', content: SITE_NAME },
      { property: 'og:title', content: SITE_NAME },
      { property: 'og:description', content: SITE_DESCRIPTION },
      { property: 'og:url', content: `${SITE_ORIGIN}/watch` },
      { property: 'og:image', content: `${SITE_ORIGIN}/og-card.png` },
      { property: 'og:image:type', content: 'image/png' },
      { property: 'og:image:width', content: '1200' },
      { property: 'og:image:height', content: '630' },
      { property: 'og:image:alt', content: SITE_OG_IMAGE_ALT },
      { name: 'twitter:card', content: 'summary_large_image' },
      { name: 'twitter:title', content: SITE_NAME },
      { name: 'twitter:description', content: SITE_DESCRIPTION },
      { name: 'twitter:image', content: `${SITE_ORIGIN}/og-card.png` },
      { name: 'twitter:image:alt', content: SITE_OG_IMAGE_ALT },
    ],
    links: [
      {
        rel: 'preload',
        href: geistLatinFont,
        as: 'font',
        type: 'font/woff2',
        crossOrigin: 'anonymous',
      },
      {
        rel: 'stylesheet',
        href: appCss,
      },
      {
        rel: 'manifest',
        href: '/manifest.webmanifest',
      },
      {
        rel: 'icon',
        href: '/spice-mark.svg',
      },
      {
        rel: 'apple-touch-icon',
        href: '/spice-mark-180.png',
      },
      {
        rel: 'alternate',
        type: 'application/atom+xml',
        title: `${SITE_NAME} daily options briefs`,
        href: BRIEF_FEED_PATH,
      },
    ],
  }),
  notFoundComponent: NotFoundPage,
  shellComponent: RootDocument,
})

/** An address that names no page: the site's own frame, and the one way back to the market. */
function NotFoundPage() {
  return (
    <SitePage title="Page not found">
      <section>
        <p>Try <Link to="/watch">Watch</Link>, <Link to="/brief">Brief</Link>, or <Link to="/connect">Connect</Link>.</p>
      </section>
    </SitePage>
  )
}

function RootDocument({ children }: { children: React.ReactNode }) {
  // The document CSP runs no inline script without this request's nonce (`security-headers.ts`).
  // The browser hides a script's nonce from the DOM once parsed, so hydration would read it as
  // empty and report a mismatch; the tag itself never changes on the client.
  const nonce = useRouter().options.ssr?.nonce
  return (
    <html className="dark" lang="en">
      <head>
        <HeadContent />
        <script dangerouslySetInnerHTML={{ __html: bootRecoveryScript() }} nonce={nonce} suppressHydrationWarning />
      </head>
      <body>
        {children}
        <BootSignal />
        <LegacyServiceWorkerRetirement />

        <Scripts />
        {import.meta.env.PROD && (
          <script
            data-cf-beacon={CLOUDFLARE_WEB_ANALYTICS_BEACON}
            nonce={nonce}
            src={CLOUDFLARE_WEB_ANALYTICS_SCRIPT_URL}
            suppressHydrationWarning
            type="module"
          />
        )}
      </body>
    </html>
  )
}

const LEGACY_SPICE_CACHE_PREFIX = 'spice-public-shell-'

async function clearLegacySpiceCaches(): Promise<void> {
  if (!('caches' in globalThis)) return
  const names = await caches.keys()
  await Promise.all(names
    .filter((name) => name.startsWith(LEGACY_SPICE_CACHE_PREFIX))
    .map((name) => caches.delete(name)))
}

async function retireLegacyServiceWorker(): Promise<void> {
  // The worker clears caches on activation now, which is the path that survives a document
  // its own code cannot load. This covers the other case: caches orphaned by a worker that
  // is already gone, where no activation will ever come.
  await clearLegacySpiceCaches()
  const registration = await navigator.serviceWorker.getRegistration('/')
  if (registration) {
    // Registering the same URL updates the installed offline-shell worker to the
    // recovery-only worker, which clears its caches and unregisters itself.
    await navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' })
  }
}

declare global {
  /** Installed by the inline recovery guard in the document head, before any module runs. */
  var __spiceBooted: (() => void) | undefined
}

/** Rendering at all is the proof the entry module ran; the recovery guard needs nothing more. */
function BootSignal() {
  useEffect(() => {
    globalThis.__spiceBooted?.()
  }, [])
  return null
}

function LegacyServiceWorkerRetirement() {
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return
    void retireLegacyServiceWorker().catch((cause: unknown) => {
      console.error('LegacyServiceWorkerRetirementFailed', cause)
      setFailed(true)
    })
  }, [])
  return failed ? (
    <aside className="service-worker-error" role="alert">
      spicytrade could not clear an obsolete offline copy. Clear this site's browser data, then reload.
    </aside>
  ) : null
}
