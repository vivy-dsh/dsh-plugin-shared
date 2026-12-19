/**
 * Companion/developer mode — the one persisted switch shared by the host half.
 *
 * Missing, unreadable, or malformed state is deliberately treated as *off*:
 * the companion default must hold even when DSH_HOME is not set or the file
 * was damaged. Only an explicit boolean `true` turns developer mode on.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'

/** File name under `$DSH_HOME`. */
export const DEVELOPER_MODE_FILE = 'developer-mode.json'

/**
 * Path of the state file, or undefined when no absolute DSH home is known.
 * @param {string | undefined} home - absolute DSH home; defaults to `DSH_HOME`.
 * @returns {string | undefined}
 */
export function developerModePath(home = process.env.DSH_HOME) {
  if (typeof home !== 'string' || home === '' || !isAbsolute(home)) return undefined
  return join(resolve(home), DEVELOPER_MODE_FILE)
}

/**
 * Read the switch. Every failure mode means off.
 * @param {string | undefined} home - absolute DSH home; defaults to `DSH_HOME`.
 * @returns {boolean} true only when the file explicitly holds `{ enabled: true }`.
 */
export function readDeveloperMode(home = process.env.DSH_HOME) {
  const path = developerModePath(home)
  if (path === undefined) return false
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return parsed !== null && typeof parsed === 'object' && parsed.enabled === true
  } catch {
    return false
  }
}

/**
 * Persist the switch atomically: temp file in the same directory, then rename.
 * @param {string} home - absolute DSH home.
 * @param {boolean} enabled - next state.
 * @returns {boolean} the written value.
 */
export function writeDeveloperMode(home, enabled) {
  if (typeof enabled !== 'boolean') throw new TypeError('developer mode enabled must be a boolean')
  const path = developerModePath(home)
  if (path === undefined) throw new Error('DSH_HOME must be an absolute path to save developer mode')
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify({ enabled }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    renameSync(temporary, path)
  } catch (error) {
    try {
      if (existsSync(temporary)) unlinkSync(temporary)
    } catch {
      /* keep the original write error */
    }
    throw error
  }
  return enabled
}
