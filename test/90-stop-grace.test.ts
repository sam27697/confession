// test/90-stop-grace.test.ts
//
// Why this exists: compose stops the old web container before it starts the
// new one, so every second the old container takes to stop is a second of
// 503 on the live site. Next's SIGTERM handler waits for open connections to
// finish, and a client holding a half-sent request keeps one open for ever,
// so with the 10 s default docker stop ran the full 10 s and ended in
// SIGKILL. Measured on staging on 2026-12-02: 10.3 s, exit 137. A production
// deploy on 2026-11-30 served 503 for 11 s for the same reason.
//
// The guard: docker-compose.yml must give the confession-web service a
// stop_grace_period that is greater than 0 s and at most 5 s. The file is
// read as text and parsed line by line, scoped to the services.confession-web
// block (the yaml package is not installed). The checker is also run on
// in-memory mutations of the real file to show it rejects each way the
// setting can be lost.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const COMPOSE = readFileSync(path.join(REPO_ROOT, 'docker-compose.yml'), 'utf8')

const MAX_SECONDS = 5

function indentOf(line: string): number {
  return line.length - line.trimStart().length
}

// Returns the lines of services.<name>, or null when the service is absent.
function serviceBlock(text: string, name: string): string[] | null {
  const lines = text.split(/\r?\n/)
  const isContent = (l: string) => l.trim() !== '' && !l.trim().startsWith('#')
  const sIdx = lines.findIndex((l) => /^services:\s*(#.*)?$/.test(l))
  if (sIdx < 0) return null
  let svcIndent = -1
  let start = -1
  for (let i = sIdx + 1; i < lines.length; i++) {
    const l = lines[i]
    if (!isContent(l)) continue
    const ind = indentOf(l)
    if (ind === 0) break // left the services map
    if (svcIndent < 0) svcIndent = ind
    if (ind === svcIndent) {
      if (start >= 0) return lines.slice(start + 1, i)
      if (new RegExp(`^\\s*${name}:\\s*(#.*)?$`).test(l)) start = i
    }
  }
  return start >= 0 ? lines.slice(start + 1) : null
}

// Raw value of a direct child key of a service block, or null when absent.
function directKey(block: string[], key: string): string | null {
  const content = block.filter((l) => l.trim() !== '' && !l.trim().startsWith('#'))
  if (content.length === 0) return null
  const childIndent = indentOf(content[0])
  const re = new RegExp(`^${key}:\\s*(.*?)\\s*$`)
  for (const l of content) {
    if (indentOf(l) !== childIndent) continue
    const m = re.exec(l.trim())
    if (m) return m[1].replace(/\s+#.*$/, '').replace(/^(["'])(.*)\1$/, '$2')
  }
  return null
}

// "3s", "2500ms", "1m", "1m30s", "1.5s" to seconds; null when not a duration.
function toSeconds(v: string): number | null {
  if (!/^(\d+(\.\d+)?(ns|us|ms|s|m|h))+$/.test(v)) return null
  const unit: Record<string, number> = { ns: 1e-9, us: 1e-6, ms: 1e-3, s: 1, m: 60, h: 3600 }
  let total = 0
  for (const m of v.matchAll(/(\d+(?:\.\d+)?)(ns|us|ms|s|m|h)/g)) total += Number(m[1]) * unit[m[2]]
  return total
}

// Empty array when the text satisfies the guard, otherwise the reasons.
function problems(text: string): string[] {
  const block = serviceBlock(text, 'confession-web')
  if (!block) return ['services.confession-web not found']
  const raw = directKey(block, 'stop_grace_period')
  if (raw === null) return ['confession-web has no stop_grace_period']
  const secs = toSeconds(raw)
  if (secs === null) return [`stop_grace_period "${raw}" is not a duration`]
  if (!(secs > 0)) return [`stop_grace_period ${raw} is not greater than 0 s`]
  if (secs > MAX_SECONDS) return [`stop_grace_period ${raw} is over ${MAX_SECONDS} s`]
  return []
}

test('confession-web has stop_grace_period', () => {
  const block = serviceBlock(COMPOSE, 'confession-web')
  assert.ok(block, 'services.confession-web not found in docker-compose.yml')
  assert.notEqual(directKey(block, 'stop_grace_period'), null, 'confession-web has no stop_grace_period')
})

test('confession-web stop_grace_period is a duration over 0 s and at most 5 s', () => {
  assert.deepEqual(problems(COMPOSE), [])
})

test('checker rejects the key moved to confession-db only', () => {
  const lines = COMPOSE.split('\n')
  const i = lines.findIndex((l) => /^\s+stop_grace_period:/.test(l))
  assert.ok(i >= 0)
  const [kept] = lines.splice(i, 1)
  const db = lines.findIndex((l) => /^\s+confession-db:\s*$/.test(l))
  lines.splice(db + 1, 0, kept)
  assert.equal(problems(lines.join('\n')).length, 1)
})

test('checker rejects the key removed', () => {
  const text = COMPOSE.split('\n').filter((l) => !/^\s+stop_grace_period:/.test(l)).join('\n')
  assert.equal(problems(text).length, 1)
})

test('checker rejects 10s, 0s and junk, and accepts ms and minute forms', () => {
  const set = (v: string) => COMPOSE.replace(/^(\s+stop_grace_period:).*$/m, `$1 ${v}`)
  assert.equal(problems(set('10s')).length, 1)
  assert.equal(problems(set('0s')).length, 1)
  assert.equal(problems(set('1m')).length, 1)
  assert.equal(problems(set('soon')).length, 1)
  assert.deepEqual(problems(set('2500ms')), [])
  assert.deepEqual(problems(set('"5s"')), [])
})
