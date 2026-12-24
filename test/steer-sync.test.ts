import assert from 'node:assert/strict'
import test from 'node:test'
import { pendingSteersAfterSnapshot } from '../src/features/conversation/steer-sync.ts'

const user = (text: string) => ({ role: 'user', content: text })

test('steer chips survive until their message lands in history', () => {
  const pending = ['switch to the fast model']

  // Snapshot does not contain the steer yet: the chip stays (no gap).
  assert.deepEqual(
    pendingSteersAfterSnapshot(pending, [user('hello'), { role: 'assistant', content: 'ok' }]),
    pending,
  )

  // Snapshot now shows the steer at its real spot: the chip clears.
  assert.deepEqual(
    pendingSteersAfterSnapshot(pending, [
      user('hello'),
      user('switch to the fast model'),
      { role: 'assistant', content: 'switching' },
    ]),
    [],
  )

  // Only landed chips clear; a second, still-queued steer keeps its chip.
  assert.deepEqual(
    pendingSteersAfterSnapshot(
      ['switch to the fast model', 'also stop using tmp'],
      [user('switch to the fast model')],
    ),
    ['also stop using tmp'],
  )
})
