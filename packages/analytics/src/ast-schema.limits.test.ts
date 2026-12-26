import { describe, expect, it } from 'vitest'
import { parseBhqlQuery } from './ast-schema'
import { discoverEntityMap } from './server/discover'

const entityMap = discoverEntityMap()
const times = <T>(n: number, item: (i: number) => T) => Array.from({ length: n }, (_, i) => item(i))

function spine(dimensions: number, facts = 0) {
  return {
    version: 'bhql/1',
    display: 'table',
    stages: [
      {
        source: 'people',
        spine: {
          dimensions: times(dimensions, (i) => ({ alias: `d${i}`, source: 'people' })),
          facts: times(facts, (i) => ({
            alias: `f${i}`,
            source: 'training_records',
            on: [{ field: 'person_id', equals: 'd0.id' }],
          })),
        },
        aggregations: [{ fn: 'count', alias: 'n' }],
      },
    ],
  }
}

function joined(joinedSources: number, metricRefs = 0) {
  return {
    version: 'bhql/1',
    display: 'table',
    stages: [
      {
        source: 'people',
        joinedSources: times(joinedSources, (i) => ({
          source: 'people',
          measures: [{ fn: 'count', alias: `j${i}` }],
          on: [],
        })),
        metricRefs: times(metricRefs, (i) => ({ metricId: 'x', alias: `m${i}`, on: [] })),
      },
    ],
  }
}

describe('BHQL source limits', () => {
  it('accepts queries at the limits', () => {
    expect(() => parseBhqlQuery(spine(4, 8), entityMap)).not.toThrow()
    expect(() => parseBhqlQuery(joined(8, 4), entityMap)).not.toThrow()
  })

  it('rejects more cross-joined or joined sources than the limits', () => {
    expect(() => parseBhqlQuery(spine(5), entityMap)).toThrow('at most 4 dimensions')
    expect(() => parseBhqlQuery(spine(1, 9), entityMap)).toThrow('at most 8 facts')
    expect(() => parseBhqlQuery(joined(13), entityMap)).toThrow('at most 12 joined sources')
    expect(() => parseBhqlQuery(joined(0, 13), entityMap)).toThrow('at most 12 joined sources')
    expect(() => parseBhqlQuery(joined(7, 6), entityMap)).toThrow('at most 12 joined sources')
  })
})
