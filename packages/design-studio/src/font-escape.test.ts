import { describe, expect, it } from 'vitest'
import { renderDesignDocumentHtml } from './html'
import { normalizeDesignDocument, type DesignDocument } from './schema'

const HOSTILE = `x"><img src=y onerror=z>`

const design = {
  version: 1,
  engine: 'fabric',
  unit: 'in',
  dpi: 300,
  name: 'Badge',
  artboards: [
    {
      id: 'front',
      name: 'Front',
      format: 'cr80-front',
      width: 3.37,
      height: 2.13,
      background: '#ffffff',
      elements: [
        {
          id: 'title',
          kind: 'text',
          name: 'Title',
          text: 'Hello',
          x: 0,
          y: 0,
          width: 1,
          height: 1,
          fontFamily: HOSTILE,
        },
      ],
    },
  ],
} as unknown as DesignDocument

describe('design font family', () => {
  it('cannot leave the style attribute even without normalization', () => {
    const html = renderDesignDocumentHtml(design, { tenantName: 'Acme' } as never)
    expect(html).not.toContain('<img src=y')
    expect(html).toContain('font-family:x&quot;&gt;&lt;img')
  })

  it('is replaced by the default when it is not a font list', () => {
    const [artboard] = normalizeDesignDocument(design, design).artboards
    expect(artboard?.elements[0]).toMatchObject({ fontFamily: "'Archivo', Arial, sans-serif" })
  })
})
