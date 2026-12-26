import { describe, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))

import { inlineEmailCss } from './email-inline'

describe('inlineEmailCss', () => {
  it('inlines builder CSS onto matching elements for mail clients', () => {
    const rendered = inlineEmailCss(`
      <style>
        .card { color: #123456; padding: 12px; }
        .card strong { font-weight: 700; }
      </style>
      <div class="card"><strong>Safety first</strong></div>
    `)

    expect(rendered).not.toContain('<style>')
    expect(rendered).toMatch(/<div class="card" style="[^"]*color: #123456[^"]*padding: 12px/)
    expect(rendered).toMatch(/<strong style="font-weight: 700;?">Safety first<\/strong>/)
  })

  it('leaves markup without an authored style block byte-for-byte unchanged', () => {
    const html = '<div class="card">{{employee_name}}</div>'
    expect(inlineEmailCss(html)).toBe(html)
  })

  it('keeps responsive media rules while inlining their base declarations', () => {
    const rendered = inlineEmailCss(`
      <style>
        .column { width: 50%; }
        @media (max-width: 600px) { .column { width: 100%; } }
      </style>
      <div class="column">Content</div>
    `)

    expect(rendered).toContain('style="width: 50%;"')
    expect(rendered).toContain('@media (max-width: 600px)')
    expect(rendered).toContain('.column')
    expect(rendered).toContain('width: 100%')
  })

  it('refuses a design whose inlined styles would be far too large', () => {
    const html = `<style>p { font-family: ${'a'.repeat(50_000)}; }</style>${'<p>x</p>'.repeat(1_000)}`
    expect(() => inlineEmailCss(html)).toThrow('too many styles')
  })

  it('counts rules that share elements through one repeated id', () => {
    const html = `<style>#a { font-family: ${'a'.repeat(50_000)}; }</style>${'<p id="a">x</p>'.repeat(1_000)}`
    expect(() => inlineEmailCss(html)).toThrow('too many styles')
  })

  it('accepts a large builder design with one id rule per block', () => {
    const blocks = Array.from({ length: 2_000 }, (_, index) => index)
    const css = blocks.map((i) => `#i${i} { padding: 10px; color: #123456; font-size: 14px; }`)
    const body = blocks.map((i) => `<div id="i${i}">Line ${i}</div>`)
    const rendered = inlineEmailCss(`<style>${css.join('')}</style>${body.join('')}`)
    expect(rendered).toMatch(/<div id="i1999" style="[^"]*font-size: 14px/)
  })

  it('still substitutes ordinary CSS variables', () => {
    const html = `<style>p { --brand: #123456; color: var(--brand); }</style>${'<p>x</p>'.repeat(500)}`
    expect(inlineEmailCss(html)).toContain('style="color: #123456;"')
  })

  it('does not multiply a large CSS variable into every use', () => {
    const uses = Array.from({ length: 20 }, (_, i) => `--copy-${i}: var(--big);`).join(' ')
    const colours = `color: var(--big); background: var(--big); border-color: var(--big);`
    const html = `<style>p { --big: ${'a'.repeat(10_000)}; ${uses} ${colours} }</style>${'<p>x</p>'.repeat(100)}`
    expect(inlineEmailCss(html).length).toBeLessThan(2_000_000)
  })
})
