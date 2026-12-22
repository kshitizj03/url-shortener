import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { loadLinks, updateLinks } from './myLinks.js'

const a = { slug: 'aaaaaaa', manageToken: 'token-a' }
const b = { slug: 'bbbbbbb', manageToken: 'token-b' }

beforeEach(() => {
  const data = new Map()
  globalThis.localStorage = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) }
})

test('a tab with a stale list does not erase links saved by another tab', () => {
  const staleTab = [] // both tabs were opened before either link existed
  updateLinks((links) => [a, ...links], staleTab)
  assert.deepEqual(updateLinks((links) => [b, ...links], staleTab), [b, a])
  assert.deepEqual(loadLinks(), [b, a])
})

test('a link deleted in another tab does not come back', () => {
  updateLinks(() => [a], [])
  updateLinks((links) => links.filter((l) => l.slug !== a.slug), [a])
  assert.deepEqual(updateLinks((links) => [b, ...links], [a]), [b])
})

test('without storage, this tab still keeps its own links', () => {
  const blocked = () => { throw new Error('storage is blocked') }
  globalThis.localStorage = { getItem: blocked, setItem: blocked }
  assert.deepEqual(updateLinks((links) => [b, ...links], [a]), [b, a])
})
