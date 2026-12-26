import { describe, expect, it } from 'vitest'
import { slugify } from './slug'

describe('Builder slugify', () => {
  it('normalises a very long underscore run without stalling the server', () => {
    const started = performance.now()
    expect(slugify(`__My App${'_'.repeat(200_000)}a__`)).toHaveLength(60)
    expect(slugify('__My App__')).toBe('my_app')
    // Linear time is a few milliseconds; the backtracking form takes many seconds.
    expect(performance.now() - started).toBeLessThan(2_000)
  })
})
