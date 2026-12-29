import { spawnSync } from 'node:child_process'

function invalidRange() {
  console.error('Supply one nonempty BASE..HEAD range with both revisions available.')
  process.exit(2)
}

function git(...args) {
  const result = spawnSync('git', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 10 * 1024 * 1024,
  })
  // Git can resolve an ambiguous name successfully with a warning.
  if (result.status !== 0 || result.stderr) invalidRange()
  return result.stdout
}

// Lines that attribute or link a change without explaining it. Git's own trailer
// parser is unsuitable: it also reads "Reason: ..." as a trailer and reports only
// the last block.
const attribution = [
  /^(?:[a-z0-9-]+-by|cc|change-id)\s*:/i,
  /^\(cherry picked from commit [0-9a-f]+\)$/i,
]
// A key with a colon counts whatever its name; without one, only known keys do.
const referenceKey = /^(?:[a-z]+(?:[- ][a-z]+)*\s*:(?!\/\/)|(?:refs?|fix(?:es|ed)?|close[sd]?|resolve[sd]?|see|issues?|related(?: to)?|part of|link|reviewed-on)\s)/i
// Issue, URL, commit or ticket. Tokens are tested one at a time to avoid backtracking.
const reference = /^(?:(?:[\w.-]+\/[\w.-]+)?#\d+|[Hh][Tt][Tt][Pp][Ss]?:\/\/\S+|[0-9a-fA-F]{7,40}|[A-Z][A-Z0-9]*-\d+)\.?$/

function isReferenceList(text) {
  // Each reference may have its own label, even without punctuation
  // between entries (for example, "Refs: #1 closes #2").
  const entries = text.split(/[\s,;&]+/)
  let label = []
  for (const token of entries) {
    if (!token || (!label.length && token.toLowerCase() === 'and')) continue
    // Strip a compact label such as Refs:#1 without splitting URL ports.
    const value = token.replace(referenceKey, '')
    if (!reference.test(value)) {
      label.push(token)
      continue
    }
    if (value !== token) label.push(token.slice(0, -value.length))
    if (label.length && (label.join(' ') + ' ').replace(referenceKey, '').trim()) return false
    label = []
  }
  // An empty heading can introduce an explanation on the next line.
  return !label.join(' ').replace(referenceKey, '').trim()
}

function explains(lines) {
  let inAttribution = false
  return lines.some(line => {
    const text = line.trim()
    const item = text.replace(/^[-*+]\s+/, '')
    // Only attribution fields can wrap onto an indented identity line.
    // A new list item always starts its own field or explanation.
    if (inAttribution && /^\s+\S/.test(line) && item === text) return false
    inAttribution = attribution.some(pattern => pattern.test(item))
    return !inAttribution && item !== '' && !isReferenceList(item)
  })
}

const [range, ...extra] = process.argv.slice(2)
const refs = range?.split('..')
if (extra.length || refs?.length !== 2 || refs.some(ref => !/^[a-z0-9_][a-z0-9_./~^-]*$/i.test(ref))) {
  invalidRange()
}
const [base, head] = refs.map(ref =>
  git('-c', 'core.warnAmbiguousRefs=true', 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`).trim()
)
// NUL ends each message without treating its blank lines as boundaries.
const log = git('log', '--no-show-signature', '-z', '--format=%h%n%B', `${base}..${head}`, '--')
if (!log) invalidRange()
const messages = log.split('\0').slice(0, -1)

for (const message of messages) {
  const [id, subject, separator, ...body] = message.split(/\r?\n/)
  if (!/^[a-z][a-z0-9-]*(\([^()\s]+\))?!?: \S/i.test(subject)) {
    console.error(`${id} requires a Conventional Commit subject.`)
    process.exitCode = 1
  }
  if (separator?.trim() || !explains(body)) {
    console.error(`${id} requires a blank line and a nonempty body.`)
    process.exitCode = 1
  }
}

console.log(`Checked ${messages.length} commit${messages.length === 1 ? '' : 's'}.`)
