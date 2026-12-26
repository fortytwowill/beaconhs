import { describe, expect, it } from 'vitest'
import { parseBhqlQuery } from './ast-schema'
import { discoverEntityMap } from './server/discover'

const entityMap = discoverEntityMap()
const one = { ex: 'lit', value: 1 }
const DEPTH = 14

describe('BHQL expression parsing cost', () => {
  // Several expression kinds declare the same child keys. Parsing must not redo
  // a subtree once per kind, or the work doubles at every level of nesting.
  it.each([
    ['call / logic', (a: unknown) => ({ ex: 'call', fn: 'abs', args: [a] })],
    ['compare / arith', (a: unknown) => ({ ex: 'compare', op: '=', left: a, right: one })],
    ['agg / isnull', (a: unknown) => ({ ex: 'agg', fn: 'max', arg: a })],
  ])('does not grow exponentially with nested %s nodes', (_name, wrap) => {
    for (const leaf of ['lit', 'not-a-kind']) {
      let reads = 0
      let expr: unknown = {
        get ex() {
          reads++
          return leaf
        },
        value: 1,
      }
      for (let i = 0; i < DEPTH; i++) expr = wrap(expr)
      expect(() =>
        parseBhqlQuery(
          {
            version: 'bhql/1',
            display: 'table',
            stages: [{ source: 'people', aggregations: [{ kind: 'expr', alias: 'x', expr }] }],
          },
          entityMap,
        ),
      ).toThrow()
      expect(reads).toBeGreaterThan(0)
      expect(reads).toBeLessThan(50)
    }
  })
})
