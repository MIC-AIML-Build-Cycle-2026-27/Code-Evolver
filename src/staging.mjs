/**
 * Staging Subprocess Guard — manages Python subprocess lifecycle.
 *
 * Spawns Python analyzers with process-group isolation, monitors heartbeat,
 * and ensures clean termination (process-tree kill) on timeout or abort.
 *
 * On Windows: uses taskkill /F /T /PID
 * On POSIX:   uses -pid (process group kill)
 */

import { spawn } from 'node:child_process'
import { readStagingHeartbeat, createStaging } from './artifact-store.mjs'

const HEARTBEAT_INTERVAL_MS = 2000
const STALE_TIMEOUT_MS = 30000
const POLL_INTERVAL_MS = 500

/**
 * Options for running a Python analyzer subprocess.
 *
 * @typedef {object} AnalyzerOptions
 * @property {string} script — path to the Python script to run
 * @property {string[]} [args] — CLI arguments for the script
 * @property {object} [env] — extra environment variables
 * @property {number} [timeoutMs=30000] — total timeout before kill
 * @property {AbortSignal} [signal] — external cancellation signal
 */

/**
 * Run a Python analyzer with process isolation and heartbeat monitoring.
 *
 * @param {AnalyzerOptions} options
 * @returns {Promise<{ stagingPath: string, snapshotHash: string | null }>}
 */
export async function runAnalyzer(options) {
  const {
    script,
    args = [],
    env = {},
    timeoutMs = 30000,
    signal: externalSignal,
  } = options

  // Create a staging directory
  const staging = createStaging()
  const stagingPath = staging.path

  // Spawn Python detached with a process group
  const pythonArgs = ['-u', script, ...args, '--staging-dir', stagingPath]
  const child = spawn('python', pythonArgs, {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    detached: true,  // creates a new process group
    env: {
      ...process.env,
      PYTHONUNBUFFERED: '1',
      ...env,
    },
  })

  let heartbeatTimer = null
  let killed = false

  /** Kill the entire process tree. */
  function killProcessTree() {
    if (killed || child.pid === undefined) return
    killed = true
    try {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], {
          stdio: 'ignore',
          windowsHide: true,
        })
      } else {
        // POSIX: negative PID kills the process group
        process.kill(-child.pid, 'SIGKILL')
      }
    } catch {
      // Process may already be dead
    }
  }

  /** Start the heartbeat polling loop. */
  function startHeartbeat() {
    heartbeatTimer = setInterval(() => {
      const now = Date.now()
      const heartbeat = readStagingHeartbeat(stagingPath)
      if (heartbeat !== null && (now - heartbeat) > STALE_TIMEOUT_MS) {
        // Heartbeat is too old — kill the process tree
        killProcessTree()
      }
    }, POLL_INTERVAL_MS)
  }

  try {
    // Collect stdout/stderr
    const stdoutChunks = []
    const stderrChunks = []
    child.stdout.on('data', chunk => stdoutChunks.push(chunk))
    child.stderr.on('data', chunk => stderrChunks.push(chunk))

    // Start heartbeat monitoring
    startHeartbeat()

    // External abort signal
    if (externalSignal) {
      externalSignal.addEventListener('abort', killProcessTree, { once: true })
    }

    // Timeout
    const timeout = setTimeout(killProcessTree, timeoutMs)

    // Wait for process completion
    const { exitCode, signal } = await new Promise((resolve) => {
      child.on('close', (code, sig) => {
        resolve({ exitCode: code, signal: sig })
      })
      child.on('error', (err) => {
        resolve({ exitCode: null, signal: null, error: err })
      })
    })

    clearTimeout(timeout)
    if (heartbeatTimer) clearInterval(heartbeatTimer)
    if (externalSignal) {
      externalSignal.removeEventListener('abort', killProcessTree)
    }

    const stderr = Buffer.concat(stderrChunks).toString('utf8').trim()

    // Handle non-zero exit
    if (exitCode !== 0) {
      const msg = stderr.slice(0, 500)
      staging.discard()
      throw new Error(`Python analyzer exited with code ${exitCode}: ${msg}`)
    }

    // Read the snapshot hash from the staging directory's manifest
    const { readFileSync, existsSync } = await import('node:fs')
    const { join } = await import('node:path')
    const manifestPath = join(stagingPath, 'manifest.json')
    let snapshotHash = null
    if (existsSync(manifestPath)) {
      try {
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
        snapshotHash = manifest?.header?.snapshot_hash || null
      } catch {
        // Best-effort
      }
    }

    return { stagingPath, snapshotHash }
  } catch (error) {
    killProcessTree()
    staging.discard()
    throw error
  }
}

/**
 * Check if a Python process is still running by its heartbeat.
 * Returns true if the heartbeat is fresh (within STALE_TIMEOUT_MS).
 */
export function isProcessAlive(stagingPath) {
  const now = Date.now()
  const heartbeat = readStagingHeartbeat(stagingPath)
  if (heartbeat === null) return false
  return (now - heartbeat) < STALE_TIMEOUT_MS
}
