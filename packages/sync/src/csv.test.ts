import assert from 'node:assert/strict'
import test from 'node:test'
import { parseCsv } from './csv'

test('accepts files at the column and row limits and skips blank lines', () => {
  const header = Array.from({ length: 500 }, (_, i) => `c${i}`).join(',')
  assert.equal(parseCsv(`${header}\n\n1\n\n`).rows.length, 1)
  assert.equal(parseCsv(`a\n${'x\n\n'.repeat(100_000)}`).rows.length, 100_000)
})

test('rejects too many columns', () => {
  assert.throws(() => parseCsv(','.repeat(500)), /columns/)
})

test('rejects too many rows', () => {
  assert.throws(() => parseCsv(`a\n${'x\n'.repeat(100_001)}`), /rows/)
})

test('rejects a wide file whose short rows expand into too many cells', () => {
  assert.throws(() => parseCsv(`${','.repeat(499)}\n${'x,\n'.repeat(4_001)}`), /cells/)
})

test('cells count the real width of rows, not only the header width', () => {
  const wide = `${'1,'.repeat(499)}1\n`
  assert.throws(() => parseCsv(`only\n${wide.repeat(4_001)}`), /cells/)
})
