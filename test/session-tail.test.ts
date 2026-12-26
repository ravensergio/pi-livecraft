import assert from 'node:assert/strict'
import test from 'node:test'
import { appendFile, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readSessionTail } from '../server/session-tail.ts'

const entry = (id: string, parentId: string | null) =>
  `${JSON.stringify({ type: 'message', id, parentId, message: { role: 'user', content: [] } })}\n`

test('reads only what was appended between calls, leaf is the last entry', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-tail-'))
  try {
    const path = join(dir, 'session.jsonl')
    await writeFile(
      path,
      `{"type":"session","id":"h","timestamp":"t","cwd":"c"}\n${entry('a', null)}${
        entry('b', 'a')
      }`,
      'utf8',
    )
    let tail = await readSessionTail(path)
    assert.deepEqual(tail.entries.map((e) => e.id), ['a', 'b'])
    assert.equal(tail.leafId, 'b')

    // Mid-turn append: only the new line is parsed; a torn trailing line waits.
    await appendFile(path, `${entry('c', 'b')}{\"type\":\"message\",\"id\":\"d\",\"paren`, 'utf8')
    tail = await readSessionTail(path)
    assert.deepEqual(tail.entries.map((e) => e.id), ['a', 'b', 'c'])
    assert.equal(tail.leafId, 'c')

    // The torn line completes: it is picked up, not duplicated or skipped.
    await appendFile(path, 'tId":"c","message":{"role":"user","content":[]}}\n', 'utf8')
    tail = await readSessionTail(path)
    assert.deepEqual(tail.entries.map((e) => e.id), ['a', 'b', 'c', 'd'])
    assert.equal(tail.leafId, 'd')

    // A replaced (shorter) file re-reads from zero instead of serving stale.
    await writeFile(
      path,
      `{"type":"session","id":"h","timestamp":"t","cwd":"c"}\n${entry('x', null)}`,
      'utf8',
    )
    tail = await readSessionTail(path)
    assert.deepEqual(tail.entries.map((e) => e.id), ['x'])
    assert.equal(tail.leafId, 'x')

    // And a truncated-to-empty file reads empty, not the old contents.
    await truncate(path, 0)
    tail = await readSessionTail(path)
    assert.deepEqual(tail.entries, [])
    assert.equal(tail.leafId, null)
  } finally {
    await rm(dir, { force: true, recursive: true })
  }
})
