import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const checker = fileURLToPath(new URL('./check-commits.mjs', import.meta.url))

function history(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'commit-check-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  // A caller running under a Git hook may have exported its own repository.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')))
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=/dev/null', ...args,
  ], { cwd, env, encoding: 'utf8' }).trim()
  git('init', '-q')
  function commit(message) {
    git('commit', '--allow-empty', '--cleanup=verbatim', '-m', message)
    return git('rev-parse', '--short', 'HEAD')
  }
  commit('Existing history outside the range')
  git('tag', 'base')
  return {
    commit,
    git,
    check: (...args) => spawnSync(process.execPath, [checker, ...args], { cwd, env, encoding: 'utf8', timeout: 10_000 }),
  }
}

/** Validate the actual Git range and process exit status used locally and in CI. */
describe('commit message check', () => {
  it('accepts unscoped, scoped and breaking changes with explanatory bodies', (t) => {
    // Arrange
    const { commit, check } = history(t)
    commit('docs: clarify review scope\n\nReviewers need the same baseline.')
    commit('chore(deps-dev): update tooling\n\nKeep CI compatible with Node.')
    commit('feat(sync)!: require an owner\n\nAvoid accidental cross-account writes.')

    // Act
    const result = check('base..HEAD')

    // Assert
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /3 commits/)
  })

  it('identifies every invalid commit below a valid tip without printing its text', (t) => {
    // Arrange
    const { commit, check } = history(t)
    const missing = commit('fix: sensitive details')
    const invalid = commit('chore(deps)(deps): sensitive details\n\nWhy this changed.')
    const whitespace = commit('test: blank body\n\n   \t')
    const unseparated = commit('docs: missing separator\nExplanation.')
    commit('fix(review): address feedback\n\nMake the edge case visible.')

    // Act
    const result = check('base..HEAD')

    // Assert
    assert.equal(result.status, 1)
    for (const id of [missing, whitespace, unseparated]) {
      assert.match(result.stderr, new RegExp(id + '.*body'))
    }
    assert.match(result.stderr, new RegExp(invalid + '.*subject'))
    assert.doesNotMatch(result.stdout + result.stderr, /sensitive details/)
  })

  it('fails closed on missing, ambiguous, empty or unreadable ranges', (t) => {
    // Arrange
    const { commit, check } = history(t)
    commit('docs: explain ranges\n\nCover every outgoing commit.')

    // Act
    for (const args of [[], ['HEAD'], ['base...HEAD'], ['..HEAD'], ['base..'],
      ['HEAD..HEAD'], ['HEAD..base'], ['missing..HEAD'], ['--all..HEAD'], ['base..HEAD', 'extra']]) {
      const result = check(...args)

      // Assert
      assert.equal(result.status, 2, args.join(' '))
      assert.match(result.stderr, /BASE\.\.HEAD/)
    }
  })

  it('does not count Git trailers alone as an explanatory body', (t) => {
    // Arrange
    const { commit, check } = history(t)
    const missing = commit('fix: handle missing data\n\nSigned-off-by: Test <test@example.invalid>')
    const padded = commit('fix: explain inputs\n\nSigned-off-by:   Test <test@example.invalid>')
    commit('docs: clarify the contract\n\nExplain the fallback.\n\nRefs: #1')

    // Act
    const result = check('base..HEAD')

    // Assert
    assert.equal(result.status, 1)
    assert.equal(result.stderr.trim().split('\n').length, 2)
    assert.match(result.stderr, new RegExp(padded + '.*body'))
    assert.match(result.stderr, new RegExp(missing + '.*body'))
  })

  it('keeps the explanation immediately above a sign-off', (t) => {
    // Arrange
    const { commit, check } = history(t)
    commit('fix: correct inputs\n\nExplain the old behavior.\nSigned-off-by: Test <test@example.invalid>')

    // Act
    const result = check('base..HEAD')

    // Assert
    assert.equal(result.status, 0, result.stderr)
  })

  it('rejects bodies made only of attribution and issue references', (t) => {
    // Arrange
    const { commit, check } = history(t)
    const bodies = [
      'Refs: #1\n\nSigned-off-by: Test <test@example.invalid>',
      'Co-Authored-By: Test <test@example.invalid>\n\nSigned-off-by: Test <test@example.invalid>',
      '(cherry picked from commit 0a7d6aa)\nSigned-off-by: Test <test@example.invalid>',
      'Refs #466',
      'Refs: #466, fixes #467',
      'Fixes #466, closes #467',
      'Refs #466 and resolves #467',
      'Refs: #466 closes #467',
      'Refs:#466 fixes:#467',
      'Fixes #466 resolves #467 closes #468',
      'Https://example.invalid:8443/issues/466',
      'Fixes #466, closes #467, and resolves #468',
      'Refs: #466; Related to: #467 & See #468',
      '  - Refs: #466\n  - Fixes #467',
      '- Reviewed-by:\n  Test <test@example.invalid>',
      'Fixes #466, #467',
      'Closes: owner/repo#1\nResolves: https://example.invalid/issues/2',
      'Reviewed-by: Test\n <test@example.invalid>',
      'Issue: #466',
      'Refs:\n  #1\n  #2',
      'Refs:\n  - #1\n  - #2',
      'Reviewed-by:\n Test <test@example.invalid>',
      'Bug: #466',
      'Ticket: ABC-12',
      'Follow-up: #466',
      'Depends on: #466',
      '#466',
      'https://example.invalid/issues/1',
      'HTTPS://example.invalid/issues/1',
      'Related: #466',
      'See: #1',
      'Part of #466',
      'Refs: #1 and #2',
      'Refs: #1; #2 & #3',
      'Refs: ABC-123',
      'Fixes GH-12',
      'Link: https://example.invalid/a',
      'Reviewed-on: https://example.invalid/b',
      `Refs ${Array(40).fill('http://a').join(',')}`,
    ]
    const ids = bodies.map(body => commit(`fix: handle input\n\n${body}`))

    // Act
    const result = check('base..HEAD')

    // Assert
    assert.equal(result.status, 1)
    for (const id of ids) assert.match(result.stderr, new RegExp(id + '.*body'))
  })

  it('accepts explanations that resemble trailers or surround them', (t) => {
    // Arrange
    const { commit, check } = history(t)
    const bodies = [
      'Reason: offline edits were lost.',
      '  - Refs: #466\n  - Prevent offline retries from dropping queued edits.',
      '  Refs: #466\n  Preserve queued edits during retries.',
      'Refs #466, fixes the retry that lost edits.',
      'Refs: #466 and closes #467 because retries dropped edits.',
      '  - Signed-off-by: Test <test@example.invalid>\n  - Preserve queued edits.',
      'Changes:\n  - keep queued edits after a retry\n\nCo-Authored-By: Test <test@example.invalid>',
      'Why:\n  the retry dropped edits.\n\nRefs: #1',
      'Bug: retries drop queued edits.',
      'Why: the retry dropped edits.\nImpact: drivers lost sessions.',
      'Fixes: the crash when the queue is empty.',
      'See #1 for the retry that dropped queued edits.',
      `Refs ${Array(40).fill('http://a').join(',')} explain the retry.`,
      'Refs: #1\n\nKeep the queued edit after a retry.',
      'BREAKING CHANGE: an owner is now required.\n\nRefs: #1',
      'Bumps a tool.\n\n---\nupdated-dependencies:\n- dependency-name: tool\n...\n\nSigned-off-by: bot <bot@example.invalid>',
    ]
    for (const body of bodies) commit(`fix: handle input\n\n${body}`)

    // Act
    const result = check('base..HEAD')

    // Assert
    assert.equal(result.status, 0, result.stderr)
  })

  it('rejects a tag shadowing the destination branch', (t) => {
    // Arrange
    const { commit, check, git } = history(t)
    git('update-ref', 'refs/remotes/origin/main', 'HEAD')
    const missing = commit('fix: omitted body')
    git('tag', 'origin/main')
    commit('docs: clarify validation\n\nProtect the full range.')

    // Act
    const ambiguous = check('origin/main..HEAD')
    const explicit = check('refs/remotes/origin/main..HEAD')

    // Assert
    assert.equal(ambiguous.status, 2)
    assert.equal(explicit.status, 1)
    assert.match(explicit.stderr, new RegExp(missing + '.*body'))
  })
})
