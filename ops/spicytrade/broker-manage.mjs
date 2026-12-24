import { spawnSync } from 'node:child_process'

import { CliFailure } from './cli.mjs'
import { cliCommand } from './config.mjs'
import { keyringEnvironment } from './keyring-environment.mjs'
import {
  allBrokerCredentials, APP_REFRESH_TOKEN_KEY, brokerCredentialKind, brokerKeyringKeys,
  clearBrokerCredentials, isSupportedBroker, keyringClear, keyringPrompt, keyringSecret,
  KeyringUnavailable, requireSupportedPlatform, SUPPORTED_BROKERS, TASTYTRADE,
} from './keyring.mjs'
import { disconnectTastytrade } from './tastytrade-connect.mjs'

/**
 * Multi-broker keyring management (`brokers`, `disconnect <broker>`, `store-broker-grant <broker>`).
 * Every secret is prompted directly by the OS password-storage helper on a TTY -- never passed on
 * argv, never printed, and isolated per broker service so managing one broker never touches another.
 */

function requireBrokerArg(args, usageCommand) {
  const [broker, ...extra] = args
  if (!broker || extra.length) {
    throw new CliFailure(`takes one broker name (${SUPPORTED_BROKERS.join(', ')}). Usage: ${cliCommand(`${usageCommand} <broker>`)}`)
  }
  if (!isSupportedBroker(broker)) {
    throw new CliFailure(`unsupported broker. Supported brokers: ${SUPPORTED_BROKERS.join(', ')}.`)
  }
  return broker
}

/** `spicytrade brokers`: prints connected broker ids from the OS keyring, never tokens. */
export async function listBrokers(_args, out = process.stdout) {
  const entries = await allBrokerCredentials()
  const active = entries.filter(({ credential }) => credential.kind !== 'none')
  if (!active.length) {
    out.write(`· no brokerage is connected on this computer. Connect tastytrade with: ${cliCommand('connect')}\n`)
    return
  }
  for (const { broker, credential } of active) {
    if (credential.kind === 'app') out.write(`✓ ${broker} (app grant)\n`)
    else if (credential.kind === 'personal') out.write(`✓ ${broker} (personal grant)\n`)
    else out.write(`✗ ${broker} (${credential.kind}; repair with ${cliCommand(`disconnect ${broker}`)})\n`)
  }
}

/** `spicytrade disconnect <broker>`: removes every keyring entry for one broker and nothing else. */
export async function disconnectBroker(args, out = process.stdout) {
  const broker = requireBrokerArg(args, 'disconnect')
  if (broker === TASTYTRADE) {
    await disconnectTastytrade(out)
    return
  }
  const { kind } = await brokerCredentialKind(broker)
  if (kind === 'none') {
    out.write(`· ${broker} was not connected on this computer; nothing to remove.\n`)
    return
  }
  await clearBrokerCredentials(broker)
  out.write(`✓ ${broker} removed from this computer. Other connected brokerages and market tools still work.`
    + ` spicytrade kept no copy, so nothing can use that ${broker} connection now.\n`)
}

/**
 * `spicytrade store-broker-grant <broker>`: prompts on the terminal via the OS password-storage
 * helper to store an app-grant refresh token under `<broker>/app-refresh-token`, clearing stale
 * personal/cache keys for that broker alone.
 */
export async function storeBrokerGrant(args, out = process.stdout) {
  const broker = requireBrokerArg(args, 'store-broker-grant')
  requireSupportedPlatform()
  if (!process.stdin.isTTY) {
    throw new CliFailure('this prompts for the grant, so it needs a terminal')
  }
  const label = `${broker} refresh token (spicytrade app)`
  const prompt = keyringPrompt(broker, APP_REFRESH_TOKEN_KEY, label)
  out.write(`Paste your ${label} ${prompt.note}:\n`)
  const result = spawnSync(prompt.bin, prompt.args, { env: await keyringEnvironment(), stdio: 'inherit' })
  if (result.error || result.status !== 0 || !await keyringSecret(broker, APP_REFRESH_TOKEN_KEY)) {
    throw new CliFailure(`nothing was saved for the ${label}. To try again, run: ${cliCommand(`store-broker-grant ${broker}`)}`)
  }
  for (const key of brokerKeyringKeys(broker)) {
    if (key === APP_REFRESH_TOKEN_KEY) continue
    if (!await keyringClear(broker, key)) throw new KeyringUnavailable()
  }
  out.write(`✓ ${broker} refresh token saved in the keyring.\n`)
}
