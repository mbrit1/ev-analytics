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

const [range, ...extra] = process.argv.slice(2)
const refs = range?.split('..')
if (extra.length || refs?.length !== 2 || refs.some(ref => !/^[a-z0-9_][a-z0-9_./~^-]*$/i.test(ref))) {
  invalidRange()
}
const [base, head] = refs.map(ref =>
  git('-c', 'core.warnAmbiguousRefs=true', 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`).trim()
)
// Ask Git which lines are trailers. NUL separates each message and its
// trailer block without treating blank lines inside the body as boundaries.
const log = git('log', '--no-show-signature', '-z', '--format=%h%n%B%x00%(trailers:only)', `${base}..${head}`, '--')
if (!log) invalidRange()
const fields = log.split('\0')
const count = (fields.length - 1) / 2

for (let i = 0; i < count; i++) {
  const [id, subject, separator, ...lines] = fields[2 * i].split(/\r?\n/)
  // Git reformats trailer spacing, so compare the non-whitespace content.
  const trailers = fields[2 * i + 1].replace(/\s/g, '')
  const body = lines.join('').replace(/\s/g, '')
  if (!/^[a-z][a-z0-9-]*(\([^()\s]+\))?!?: \S/i.test(subject)) {
    console.error(`${id} requires a Conventional Commit subject.`)
    process.exitCode = 1
  }
  if (separator?.trim() || !body || body === trailers) {
    console.error(`${id} requires a blank line and a nonempty body.`)
    process.exitCode = 1
  }
}

console.log(`Checked ${count} commit${count === 1 ? '' : 's'}.`)
