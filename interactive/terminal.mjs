import { styleText } from 'node:util'

export function printable(value) {
  return String(value).replace(/\r\n/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu, '')
}

export function terminal(output, noColor) {
  const color = !noColor && !Object.hasOwn(process.env, 'NO_COLOR') && process.env.TERM !== 'dumb' &&
    (process.env.FORCE_COLOR === undefined ? output.isTTY : process.env.FORCE_COLOR !== '0')
  const style = (format, text) => color ? styleText(format, text, { validateStream: false }) : text
  const markdown = text => {
    let fenced = false
    return printable(text).split('\n').map(line => {
      if (/^\s*\x60{3}/u.test(line)) {
        fenced = !fenced
        return style('dim', line)
      }
      if (fenced) return style('cyan', line)
      const heading = /^#{1,6}\s+(.+)$/u.exec(line)
      if (heading) return style(['bold', 'cyan'], heading[1])
      return line.replace(/\*\*([^*]+)\*\*|\x60([^\x60]+)\x60/gu, (_, bold, code) =>
        bold === undefined ? style('cyan', code) : style('bold', bold))
    }).join('\n')
  }
  const diff = text => printable(text).split('\n').map(line => {
    if (line.startsWith('@@')) return style(['bold', 'cyan'], line)
    if (line.startsWith('+')) return style('green', line)
    if (line.startsWith('-')) return style('red', line)
    return line
  }).join('\n')
  return { style, markdown, diff, line: (text = '') => output.write(text + '\n') }
}
