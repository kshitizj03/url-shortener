import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { allSaved, loadLinks, updateLinks } from './myLinks.js'

const a = { slug: 'aaaaaaa', manageToken: 'token-a' }
const b = { slug: 'bbbbbbb', manageToken: 'token-b' }

beforeEach(() => {
  const data = new Map()
  globalThis.localStorage = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) }
  updateLinks(() => []) // a successful save also clears what an earlier test left unsaved
})

test('a tab with a stale list does not erase links saved by another tab', () => {
  updateLinks((links) => [a, ...links])
  assert.deepEqual(updateLinks((links) => [b, ...links]), [b, a])
  assert.deepEqual(loadLinks(), [b, a])
})

test('a link deleted in another tab does not come back', () => {
  updateLinks(() => [a])
  updateLinks((links) => links.filter((l) => l.slug !== a.slug))
  assert.deepEqual(updateLinks((links) => [b, ...links]), [b])
})

test('without storage, this tab still keeps its own links and knows they are not saved', () => {
  const blocked = () => { throw new Error('storage is blocked') }
  globalThis.localStorage = { getItem: blocked, setItem: blocked }
  updateLinks((links) => [a, ...links])
  assert.deepEqual(updateLinks((links) => [b, ...links]), [b, a])
  assert.equal(allSaved(), false)
})

test('when storage is full, links stay in this tab and are saved once there is room', () => {
  let full = false
  const store = globalThis.localStorage
  const setItem = store.setItem
  store.setItem = (k, v) => { if (full) throw new Error('QuotaExceededError'); setItem(k, v) }
  const old = { slug: 'old0000', manageToken: 'token-old' }
  updateLinks(() => [old])
  assert.equal(allSaved(), true)
  full = true
  updateLinks((links) => [a, ...links])
  assert.deepEqual(updateLinks((links) => [b, ...links]), [b, a, old])
  assert.equal(allSaved(), false)
  full = false
  updateLinks((links) => links.filter((l) => l.slug !== old.slug))
  assert.deepEqual(loadLinks(), [b, a])
  assert.equal(allSaved(), true)
})

test('stored data that is not a list is ignored instead of breaking the page', () => {
  for (const bad of ['{}', '123', 'null', '{oops']) {
    localStorage.setItem('myLinks', bad)
    assert.deepEqual(loadLinks(), [])
  }
})
