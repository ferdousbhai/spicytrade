#!/usr/bin/env node
import { build } from 'vite'

/**
 * Bundle the local agent CLI (`ops/spicytrade/`) and its dependencies into one file the site
 * serves at `/spicytrade.mjs`, which `public/install.sh` downloads. One file is what lets a member
 * install with a single `curl … | bash` -- no checkout, no package manager -- and it keeps the
 * entry's name, which `config.mjs` relies on to find itself.
 *
 * It runs before every build and dev server, writing into `public/` so Vite serves and ships it
 * like any other static file; the output is ignored by git, since the source is its record.
 * Unminified, so a member who reads what they are about to run can.
 */
await build({
  build: {
    // `public/` is the site's own source directory, so everything else in it stays.
    emptyOutDir: false,
    minify: false,
    outDir: 'public',
    rolldownOptions: { output: { codeSplitting: false, entryFileNames: 'spicytrade.mjs' } },
    ssr: 'ops/spicytrade/spicytrade.mjs',
    // The installer refuses an older Node, so the bundle may use anything 22 has.
    target: 'node22',
  },
  // The site's own Vite config builds a Worker; this is a separate Node program.
  configFile: false,
  logLevel: 'warn',
  publicDir: false,
  ssr: { noExternal: true },
})
