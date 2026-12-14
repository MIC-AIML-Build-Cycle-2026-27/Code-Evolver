// Terminal formatting utilities.
// Respects NO_COLOR (https://no-color.org), FORCE_COLOR, and TTY detection.

const isTTY = process.stdout.isTTY
const isStderrTTY = process.stderr.isTTY
const noColor = process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== ''
const forceColor = process.env.FORCE_COLOR !== undefined && process.env.FORCE_COLOR !== '0'

function shouldColor(isTty) {
  if (noColor) return false
  if (forceColor) return true
  return isTty
}

export const colorEnabled = shouldColor(isTTY)
export const stderrColorEnabled = shouldColor(isStderrTTY)

function code(n) {
  return colorEnabled ? `\x1b[${n}m` : ''
}
function codeStderr(n) {
  return stderrColorEnabled ? `\x1b[${n}m` : ''
}

export const bold = code('1')
export const dim = code('2')
export const red = code('31')
export const green = code('32')
export const yellow = code('33')
export const cyan = code('36')
export const gray = code('90')
export const reset = code('0')

export const boldErr = codeStderr('1')
export const redErr = codeStderr('31')
export const greenErr = codeStderr('32')
export const yellowErr = codeStderr('33')
export const resetErr = codeStderr('0')

export function wrap(text, prefix, suffix = reset) {
  return `${prefix}${text}${suffix}`
}

export function dimmed(text) { return wrap(text, dim) }
export function highlight(text) { return wrap(text, cyan) }
export function success(text) { return wrap(text, green) }
export function warning(text) { return wrap(text, yellow) }
export function error(text) { return wrap(text, red) }
export function heading(text) { return wrap(text, bold) }

export function statusTag(status) {
  const tags = {
    confirmed_regression: wrap('CONFIRMED REGRESSION', red + bold) + reset,
    potentially_affected: wrap('POTENTIALLY AFFECTED', yellow + bold) + reset,
    checked_and_passing: wrap('CHECKED AND PASSING', green + bold) + reset,
    unverified: wrap('UNVERIFIED', dim),
    answered: wrap('ANSWERED', green + bold) + reset,
    evidence_only: wrap('EVIDENCE ONLY', cyan + bold) + reset,
    insufficient_evidence: wrap('INSUFFICIENT EVIDENCE', yellow + bold) + reset,
    model_error: wrap('MODEL ERROR', red + bold) + reset,
  }
  return tags[status] ?? status
}

// Progress spinner for long operations (TTY only)
let spinnerTimer = null
let spinnerFrame = 0
const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
const SPINNER_INTERVAL = 80

export function startSpinner(message) {
  if (!isStderrTTY || noColor) {
    process.stderr.write(`${message}...\n`)
    return { stop: () => {} }
  }
  spinnerFrame = 0
  process.stderr.write(` ${SPINNER_FRAMES[0]} ${message}`)
  spinnerTimer = setInterval(() => {
    spinnerFrame = (spinnerFrame + 1) % SPINNER_FRAMES.length
    process.stderr.write(`\r ${SPINNER_FRAMES[spinnerFrame]} ${message}`)
  }, SPINNER_INTERVAL)
  return {
    stop: (result = 'done') => {
      clearInterval(spinnerTimer)
      spinnerTimer = null
      const tag = result === 'done' ? success('✓') : result === 'error' ? error('✗') : dimmed(result)
      process.stderr.write(`\r${tag} ${message}\n`)
    }
  }
}

export function writelnErr(line) {
  process.stderr.write(line + '\n')
}

export function writeResult(text) {
  process.stdout.write(text + '\n')
}
