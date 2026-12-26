import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/i18n/generated', () => ({
  GeneratedValue: ({ value }: { value: unknown }) => value,
}))

import { ChatMarkdown } from './markdown'

describe('assistant markdown', () => {
  it('asks no server for an image the reply names', () => {
    const html = renderToStaticMarkup(
      <ChatMarkdown>
        {[
          '![site plan](https://collector.example/a.png?d=secret)',
          '![ref][x]',
          '[![linked](//collector.example/b.png)](https://example.com)',
          '',
          '[x]: https://collector.example/c.png',
        ].join('\n\n')}
      </ChatMarkdown>,
    )
    expect(html).not.toContain('<img')
    expect(html).not.toContain('collector.example')
    expect(html).toContain('site plan')
    expect(html).toContain('href="https://example.com"')
  })
})
