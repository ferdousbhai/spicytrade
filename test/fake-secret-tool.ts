import { access, chmod, constants, mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const ISOLATED_SYSTEM_TOOLS = [
  'bash',
  'cat',
  'chmod',
  'env',
  'ln',
  'mkdir',
  'mktemp',
  'mv',
  'rm',
  'sh',
  'systemctl',
  'uname',
] as const

async function findSystemBinary(name: string): Promise<string | undefined> {
  for (const directory of ['/usr/bin', '/bin']) {
    const candidate = join(directory, name)
    try {
      await access(candidate, constants.X_OK)
      return candidate
    } catch {
      // Absent in this directory.
    }
  }
  return undefined
}

/**
 * A PATH containing only `bin`, this process's `node`, and the handful of POSIX utilities the fake
 * scripts and installer shell out to. Putting `/usr/bin` on PATH directly leaks host-installed agent
 * CLIs (such as `/usr/bin/claude` or `/usr/bin/codex`) into tests that simulate a clean machine.
 */
export async function isolatedTestPath(bin: string): Promise<string> {
  const sysbin = join(bin, 'sysbin')
  await mkdir(sysbin, { recursive: true })
  await Promise.all(ISOLATED_SYSTEM_TOOLS.map(async (name) => {
    const target = await findSystemBinary(name)
    if (!target) return
    await symlink(target, join(sysbin, name)).catch(() => undefined)
  }))
  return `${bin}:${dirname(process.execPath)}:${sysbin}`
}

/**
 * A `secret-tool` stand-in on PATH: a directory holding one file per `service/key` under
 * `store/`, plus the script itself, so a test exercises the real keyring code path
 * (`lookup`/`store` over argv and stdin) rather than a stub that never touches a CLI at all.
 *
 * `lookup` exits 1 with no stdout for an absent entry, matching secret-tool's own behavior for
 * "not stored" -- never a stored value and never a false positive. `store` reads the value from
 * stdin, exactly as `keyringStore` sends it, and lands it in the same `store/` directory a
 * caller can read back to assert what was persisted. `clear` removes an entry, and -- like the real
 * secret-tool -- exits 1 with nothing on stderr when there was none.
 *
 * Keyed by `service/key` rather than key alone, because the service is what separates spicytrade's
 * own token from a broker's credentials, and a stand-in that collapsed them could not notice
 * them being confused.
 */
export async function fakeSecretTool(entries: Record<string, string>): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'spice-secret-tool-'))
  const store = join(directory, 'store')
  await mkdir(store)
  for (const [path, value] of Object.entries(entries)) {
    await writeFile(join(store, path.replace('/', '_')), value)
  }
  await writeFile(join(directory, 'secret-tool'), `#!/usr/bin/env bash
store='${store}'
if [[ $1 == lookup ]]; then
  [[ -f "$store/$3_$5" ]] || exit 1
  cat "$store/$3_$5"
elif [[ $1 == store ]]; then
  cat > "$store/$4_$6"
elif [[ $1 == clear ]]; then
  # As the real secret-tool does: exit 1, silently, when no entry matches.
  [[ -f "$store/$3_$5" ]] || exit 1
  rm -f "$store/$3_$5"
fi
`)
  await chmod(join(directory, 'secret-tool'), 0o755)
  return directory
}
