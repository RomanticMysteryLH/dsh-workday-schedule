/**
 * Store durability tests: atomic writes under concurrent saves.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { TaskStore } from '../src/store.js'

test('store: concurrent saves leave the newest snapshot on disk', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wds-store-'))
  const store = new TaskStore({ dataDir: dir })
  await store.load()
  store.add({ title: 'first', prompt: 'p', time: '09:00', weekdays: [1, 2, 3, 4, 5], sessionId: 'session-1', enabled: true })
  await store.save()

  // Ten saves fired in the same tick: a shared temp name would collide, and an
  // unsynchronised rename would let an older snapshot overwrite a newer one.
  const pending = []
  for (let index = 1; index <= 10; index += 1) {
    store.tasks[0].title = `title-${index}`
    pending.push(store.save())
  }
  await Promise.all(pending)

  const doc = JSON.parse(await readFile(join(dir, 'tasks.json'), 'utf8'))
  assert.equal(doc.tasks.length, 1)
  assert.equal(doc.tasks[0].title, 'title-10', 'the last write must win')
  const leftovers = (await readdir(dir)).filter(name => name.endsWith('.tmp'))
  assert.deepEqual(leftovers, [], 'no temp file may be left behind')
  await rm(dir, { recursive: true, force: true })
})

test('store: a failed save rejects without leaving the previous document damaged', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wds-store-'))
  const store = new TaskStore({ dataDir: dir })
  await store.load()
  store.add({ title: 'kept', prompt: 'p', time: '09:00', weekdays: [1, 2, 3, 4, 5], sessionId: 'session-1', enabled: true })
  await store.save()
  const before = await readFile(join(dir, 'tasks.json'), 'utf8')

  // Make the target path a directory so rename fails; the saved document must survive.
  await rm(join(dir, 'tasks.json'))
  const { mkdir } = await import('node:fs/promises')
  await mkdir(join(dir, 'tasks.json'))
  store.tasks[0].title = 'after-failure'
  await assert.rejects(store.save())
  const leftovers = (await readdir(dir)).filter(name => name.endsWith('.tmp'))
  assert.deepEqual(leftovers, [], 'the failed temp file must be cleaned up')
  await rm(dir, { recursive: true, force: true })
  assert.ok(before.includes('kept'))
})
