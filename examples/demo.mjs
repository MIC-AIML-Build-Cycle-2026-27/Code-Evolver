import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { makeFixture } from './fixture.mjs'

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url))
const fixture = makeFixture()
try {
  const commands = [
    ['ask', '--ref', fixture.base, 'Where does loadConfig define cache expiry?'],
    ['explain-impact', '--report', fixture.reportFile]
  ]
  for (const args of commands) {
    const result = spawnSync(process.execPath, [cli, ...args, '--repo', fixture.repo, '--trace', ...process.argv.slice(2)], {
      stdio: 'inherit', windowsHide: true
    })
    if (result.status !== 0) process.exitCode ||= result.status ?? 1
  }
} finally {
  fixture.cleanup()
}
