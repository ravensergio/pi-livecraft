import assert from 'node:assert/strict'
import test from 'node:test'
import { nextForkName } from '../server/fork-name.ts'

test('fork names stack with numbers instead of suffixes', () => {
  assert.equal(nextForkName('Refactor the parser'), 'Refactor the parser - Forked')
  assert.equal(nextForkName('Refactor the parser - Forked'), 'Refactor the parser - Forked2')
  assert.equal(nextForkName('Refactor the parser - Forked2'), 'Refactor the parser - Forked3')
  assert.equal(nextForkName('Refactor the parser - Forked9'), 'Refactor the parser - Forked10')
  // A session merely mentioning the suffix keeps its full name.
  assert.equal(nextForkName('work - Forked notes'), 'work - Forked notes - Forked')
  // The 120-character session-name limit is respected.
  assert.equal(nextForkName('x'.repeat(130)).length, 120)
})
