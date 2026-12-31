#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

/**
 * Put this release's hashed files on every edge location before any page asks for them.
 *
 * A Worker version serves only the assets uploaded with it, and a deployment reaches Cloudflare's
 * locations at different moments. A new page could therefore ask a location still on the previous
 * version for a file it never had, and an open tab could ask the new version for a file it had
 * dropped; both were 404s that left the page blank. This follows Cloudflare's guidance for it
 * (https://developers.cloudflare.com/workers/versions-and-deployments/version-skew/):
 *
 *   1. add recent releases' files to this build, so the new version still answers older pages;
 *   2. deploy the code that is live now, unchanged, with both sets of files, and let that settle;
 *   3. leave the build output ready for the deploy command, which then changes only the code.
 *
 * It runs inside the build for the reason `apply-migrations.mjs` gives: the deploy command is
 * fixed in the dashboard. It runs before the migrations, so a failure here stops the release with
 * the live code and the schema as they were.
 */
const SITE = 'https://spicy.trade'
const WORKER = 'spicytrade'
const PRODUCTION_BRANCH = 'main'
const OUTPUT = '.cloudflare/output/v1/workers/default'
/** Lists every hashed file a version carries, with when each older one stopped being current. */
const MANIFEST = 'asset-releases.json'

/** How long a tab may stay open and still load a chunk it has not needed yet. */
export const RETENTION_MS = 30 * 24 * 60 * 60 * 1_000
/**
 * How long the new files must answer without a miss before pages may name them. Cloudflare quotes
 * seconds for propagation; releases here have been seen mixing versions for about a minute.
 */
const SETTLE_MS = 90_000
const SETTLE_TIMEOUT_MS = 5 * 60_000
const PROBE_INTERVAL_MS = 5_000
const DOWNLOAD_ATTEMPTS = 5

/** The client files the live server code names in its pages. Server chunks import by `./`. */
export function referencedAssets(source) {
  return new Set([...source.matchAll(/["'`]\/assets\/([\w.-]+\.(?:js|css|woff2))/g)].map((match) => match[1]))
}

/**
 * The manifest for the coming release: `null` for a file it ships itself, and for a retained one
 * the time it was superseded. A file past retention is dropped.
 */
export function planAssets(liveFiles, currentNames, now) {
  const files = Object.fromEntries(currentNames.map((name) => [name, null]))
  for (const [name, supersededAt] of Object.entries(liveFiles)) {
    if (name in files) continue
    const since = supersededAt ?? now.toISOString()
    if (now.getTime() - Date.parse(since) <= RETENTION_MS) files[name] = since
  }
  return files
}

/**
 * The new config with the live code's Durable Object classes: a class this release introduces does
 * not exist in that code, so neither it nor a binding to it can be deployed with it.
 */
export function liveCodeConfig(config, liveExports) {
  const env = Object.fromEntries(Object.entries(config.env)
    .filter(([, binding]) => binding.type !== 'durable-object' || binding.exportName in liveExports))
  return { ...config, env, exports: liveExports }
}

function cf(...args) {
  const result = spawnSync('npx', ['cf', ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  if (result.status !== 0) throw new Error(`cf ${args.slice(0, 3).join(' ')} failed: ${result.stderr}`)
  return JSON.parse(result.stdout)
}

function readLiveVersion() {
  const [deployment] = cf('workers', 'deployments', 'list', '--worker', WORKER, '--per-page', '1').deployments
  if (deployment?.versions.length !== 1) throw new Error('Expected one live version; finish or roll back the traffic split first.')
  return cf('workers', 'versions', 'get', deployment.versions[0].version_id, '--worker', WORKER, '--include', 'modules')
}

/** A miss reaches the Worker, which answers with a page, so the type is checked with the status. */
async function fetchAsset(name) {
  // The query keeps an edge cache from answering for a version that does not have the file.
  const response = await fetch(`${SITE}/assets/${name}?release=${Date.now()}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  return response.ok && !response.headers.get('content-type')?.includes('text/html') ? bytes : null
}

async function downloadAsset(name) {
  for (let attempt = 0; attempt < DOWNLOAD_ATTEMPTS; attempt += 1) {
    const bytes = await fetchAsset(name)
    if (bytes) return bytes
    await sleep(PROBE_INTERVAL_MS)
  }
  throw new Error(`The live site no longer serves /assets/${name}.`)
}

async function readLiveManifest(source) {
  const response = await fetch(`${SITE}/${MANIFEST}?release=${Date.now()}`)
  if (response.status === 404) return null
  if (!response.ok) throw new Error(`${MANIFEST} answered ${response.status}.`)
  const { files } = await response.json()
  const unlisted = [...referencedAssets(source)].filter((name) => !(name in files))
  if (unlisted.length > 0) throw new Error(`${MANIFEST} does not match the live version; missing ${unlisted.join(', ')}.`)
  return files
}

/** Swap the live code into the build output, deploy it, and put this release's code back. */
function deployLiveCode(live) {
  const bundle = join(OUTPUT, 'bundle')
  const configPath = join(OUTPUT, 'worker.config.json')
  const held = `${OUTPUT}-held`
  rmSync(held, { force: true, recursive: true })
  mkdirSync(held)
  cpSync(configPath, join(held, 'worker.config.json'))
  renameSync(bundle, join(held, 'bundle'))
  try {
    for (const module of live.modules) {
      // The API lists the asset header rules as a module; they already ship with the assets.
      if (module.name === '_headers') continue
      const path = join(bundle, module.name)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, Buffer.from(module.content_base64, 'base64'))
    }
    const config = JSON.parse(readFileSync(configPath, 'utf8'))
    writeFileSync(configPath, JSON.stringify(liveCodeConfig(config, live.exports)))
    const args = ['cf', 'deploy', '--prebuilt', '--message', 'Live code with the next release\'s assets']
    if (process.argv.includes('--dry-run')) args.push('--dry-run')
    const result = spawnSync('npx', args, { stdio: 'inherit' })
    if (result.status !== 0) throw new Error('Deploying the live code with the new assets failed.')
  } finally {
    rmSync(bundle, { force: true, recursive: true })
    renameSync(join(held, 'bundle'), bundle)
    cpSync(join(held, 'worker.config.json'), configPath)
    rmSync(held, { recursive: true })
  }
}

async function waitUntilServed(names) {
  const deadline = Date.now() + SETTLE_TIMEOUT_MS
  let servedSince = null
  while (Date.now() < deadline) {
    const misses = (await Promise.all(names.map(fetchAsset))).filter((bytes) => bytes === null).length
    if (misses > 0) servedSince = null
    else servedSince ??= Date.now()
    if (servedSince !== null && Date.now() - servedSince >= SETTLE_MS) return
    await sleep(PROBE_INTERVAL_MS)
  }
  throw new Error('The new assets did not settle in time.')
}

async function main() {
  const dryRun = process.argv.includes('--dry-run')
  const production = process.env.WORKERS_CI
    ? process.env.WORKERS_CI_BRANCH === PRODUCTION_BRANCH
    : dryRun || process.argv.includes('--production')
  if (!production) {
    process.stdout.write('Assets: skipped (not a production release).\n')
    return
  }
  const assets = join(OUTPUT, 'assets', 'assets')
  if (!existsSync(assets)) throw new Error('No build output; run the build first.')
  const currentNames = readdirSync(assets)
  const live = readLiveVersion()
  const source = live.modules.map((module) => Buffer.from(module.content_base64, 'base64').toString('utf8')).join('\n')
  const liveFiles = await readLiveManifest(source)
  const files = planAssets(liveFiles ?? {}, currentNames, new Date())
  const retained = Object.keys(files).filter((name) => files[name] !== null)
  await Promise.all(retained.map(async (name) => writeFileSync(join(assets, name), await downloadAsset(name))))
  writeFileSync(join(OUTPUT, 'assets', MANIFEST), JSON.stringify({ files }))
  process.stdout.write(`Assets: ${currentNames.length} current, ${retained.length} retained.\n`)
  if (liveFiles === null) {
    process.stdout.write(`Assets: the live version has no ${MANIFEST}; this release starts it.\n`)
    return
  }
  const added = currentNames.filter((name) => !(name in liveFiles))
  if (added.length === 0) return
  deployLiveCode(live)
  if (dryRun) return
  process.stdout.write(`Assets: waiting for ${added.length} new files to settle.\n`)
  await waitUntilServed(added)
}

if (import.meta.main) {
  await main().catch((cause) => {
    process.stderr.write(`Assets: ${cause.message}\n`)
    process.exit(1)
  })
}
