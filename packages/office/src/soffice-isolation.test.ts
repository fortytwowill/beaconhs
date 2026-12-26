import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import JSZip from 'jszip'

// A stand-in converter that records what it was given.
let dir: string
let sofficeConvert: typeof import('./index').sofficeConvert

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bhs-fake-soffice-'))
  const fake = join(dir, 'soffice')
  await writeFile(
    fake,
    `#!/bin/sh
env > "${dir}/env"
printf '%s\\n' "$@" > "${dir}/args"
cat "\${1#-env:UserInstallation=file://}/user/registrymodifications.xcu" > "${dir}/profile" 2>/dev/null
for last; do :; done
cp "$last" "${dir}/input"
echo converted > "\${last%.*}.pdf"
`,
  )
  await chmod(fake, 0o755)
  vi.stubEnv('SOFFICE_PATH', fake)
  vi.stubEnv('DATABASE_URL', 'postgresql://secret')
  vi.stubEnv('BETTER_AUTH_SECRET', 'secret')
  vi.resetModules()
  ;({ sofficeConvert } = await import('./index'))
})

afterAll(async () => {
  vi.unstubAllEnvs()
  await rm(dir, { recursive: true, force: true })
})

const rel = (id: string, type: string, target: string, external = true) =>
  `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"${external ? ' TargetMode="External"' : ''}/>`

const CHUNK_IMAGE = rel('c1', 'image', 'http://10.0.0.1/nested.png')

async function pack(parts: Record<string, string | Buffer>): Promise<Buffer> {
  const zip = new JSZip()
  for (const [name, content] of Object.entries(parts)) zip.file(name, content)
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}

const word = (parts: Record<string, string | Buffer>) =>
  pack({ 'word/document.xml': '<w:document/>', ...parts })

const relationships = (...items: string[]) => `<Relationships>${items.join('')}</Relationships>`

/** A ZIP whose directory repeats one entry, under an end record that says it has one. */
async function repeatedRecord(times: number): Promise<Buffer> {
  const zip = await word({})
  const end = zip.length - 22
  const start = zip.readUInt32LE(end + 16)
  const record = zip.subarray(start, end)
  const tail = Buffer.from(zip.subarray(end))
  tail.writeUInt32LE(record.length * times, 12)
  return Buffer.concat([zip.subarray(0, start), ...Array<Buffer>(times).fill(record), tail])
}

async function convertedPart(input: Buffer, path: string[]): Promise<string> {
  await sofficeConvert(input, 'document.docx', 'pdf')
  let zip = await JSZip.loadAsync(await readFile(join(dir, 'input')))
  for (const name of path.slice(0, -1)) {
    zip = await JSZip.loadAsync(await zip.file(name)!.async('nodebuffer'))
  }
  return zip.file(path.at(-1)!)!.async('string')
}

async function docx(): Promise<Buffer> {
  const zip = new JSZip()
  zip.file('word/document.xml', '<w:document/>')
  zip.file(
    'word/_rels/document.xml.rels',
    `<?xml version="1.0"?><Relationships>${[
      rel('r1', 'image', 'http://10.0.0.1/a.png'),
      rel('r2', 'oleObject', 'file:///etc/passwd').replace('External', 'Extern&#97;l'),
      rel('r3', 'hyperlink', 'https://example.com/'),
      rel('r4', 'image', 'media/b.png', false),
    ].join('')}</Relationships>`,
  )
  return zip.generateAsync({ type: 'nodebuffer' })
}

/** Make one directory record repeat, each copy carrying `fields` empty extra fields. */
async function paddedRecords(times: number, fields: number): Promise<Buffer> {
  const zip = await word({})
  const end = zip.length - 22
  const start = zip.readUInt32LE(end + 16)
  const nameEnd = start + 46 + zip.readUInt16LE(start + 28)
  const extra = Buffer.alloc(fields * 4)
  for (let id = 0; id < fields; id++) extra.writeUInt16LE(0x1000 + id, id * 4)
  const record = Buffer.concat([zip.subarray(start, nameEnd), extra])
  record.writeUInt16LE(extra.length, 30)
  const tail = Buffer.from(zip.subarray(end))
  tail.writeUInt32LE(record.length * times, 12)
  return Buffer.concat([zip.subarray(0, start), ...Array<Buffer>(times).fill(record), tail])
}

describe('sofficeConvert isolation', () => {
  it('passes no application secrets and a profile that blocks linked content', async () => {
    await sofficeConvert(await docx(), 'document.docx', 'pdf')
    const env = await readFile(join(dir, 'env'), 'utf8')
    expect(env).not.toMatch(/DATABASE_URL|BETTER_AUTH_SECRET|secret/)
    expect(await readFile(join(dir, 'profile'), 'utf8')).toContain('BlockUntrustedRefererLinks')
    expect(await readFile(join(dir, 'args'), 'utf8')).toContain('--infilter=MS Word 2007 XML')
  })

  it('removes external loads from the package but keeps hyperlinks and parts', async () => {
    await sofficeConvert(await docx(), 'document.docx', 'pdf')
    const seen = await JSZip.loadAsync(await readFile(join(dir, 'input')))
    const rels = await seen.file('word/_rels/document.xml.rels')!.async('string')
    expect([...rels.matchAll(/Id="(r\d)"/g)].map((m) => m[1])).toEqual(['r3', 'r4'])
  })

  it('refuses a .docx that is another format', async () => {
    const odt = new JSZip()
    odt.file('content.xml', '<office:document-content/>')
    for (const input of [await odt.generateAsync({ type: 'nodebuffer' }), Buffer.from('<html>')]) {
      await expect(sofficeConvert(input, 'document.docx', 'pdf')).rejects.toThrow(
        'Not a Word document',
      )
    }
  })

  it('keeps external hyperlinks only for web, mail and phone targets', async () => {
    const link = (id: string, target: string) => rel(id, 'hyperlink', target)
    const rels = await convertedPart(
      await word({
        'word/_rels/document.xml.rels': `\uFEFF<?xml version="1.0" encoding="UTF-8"?>${relationships(
          link('r1', 'file:///etc/passwd'),
          link('r2', '../secrets.docx'),
          link('r3', 'smb://10.0.0.1/share'),
          link('r4', 'https://example.com/'),
          link('r5', 'HTTP://example.com/'),
          link('r6', 'mailto:safety@example.com'),
          link('r7', 'tel:+15195550100'),
        )}`,
      }),
      ['word/_rels/document.xml.rels'],
    )
    expect([...rels.matchAll(/Id="(r\d)"/g)].map((m) => m[1])).toEqual(['r4', 'r5', 'r6', 'r7'])
  })

  it('cleans packages nested inside the document, whatever they are called', async () => {
    const chunk = await word({ 'word/_rels/document.xml.rels': relationships(CHUNK_IMAGE) })
    const outer = await word({
      'word/chunk.docx': chunk,
      // Readers accept a ZIP with leading bytes, so the name and the first bytes prove nothing.
      'word/media/image1.png': Buffer.concat([Buffer.from('junk'), chunk]),
      'word/embeddings/deep.bin': await pack({ 'inner.docx': chunk }),
    })
    for (const path of [
      ['word/chunk.docx'],
      ['word/media/image1.png'],
      ['word/embeddings/deep.bin', 'inner.docx'],
    ]) {
      const rels = await convertedPart(outer, [...path, 'word/_rels/document.xml.rels'])
      expect(rels).not.toContain('10.0.0.1')
    }
  })

  it('refuses packages nested too deeply', async () => {
    let inner = await word({})
    for (let depth = 0; depth < 5; depth++) inner = await word({ 'word/chunk.docx': inner })
    await expect(sofficeConvert(inner, 'document.docx', 'pdf')).rejects.toThrow('too deeply')
  })

  it('refuses relationship parts that are too large together', async () => {
    const part = relationships(rel('r1', 'image', 'http://10.0.0.1/a.png'), ' '.repeat(4_000_000))
    const input = await word(
      Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`word/_rels/p${n}.xml.rels`, part])),
    )
    await expect(sofficeConvert(input, 'document.docx', 'pdf')).rejects.toThrow('too large')
  })

  it('refuses a part that inflates past the per-part limit', async () => {
    const input = await word({ 'word/media/image1.bmp': Buffer.alloc(128 * 1024 * 1024 + 1) })
    await expect(sofficeConvert(input, 'document.docx', 'pdf')).rejects.toThrow('too large')
  }, 60_000)

  it('refuses relationship parts another XML reader could read differently', async () => {
    const external = rel('r1', 'image', 'http://10.0.0.1/a.png')
    for (const xml of [
      relationships(external.replace('/>', '><x/></Relationship>')),
      `<!DOCTYPE Relationships [<!ATTLIST Relationship TargetMode CDATA "External">]>${relationships()}`,
      `<?xml version="1.0" encoding="UTF-7"?>${relationships()}`,
    ]) {
      const input = await word({ 'word/_rels/document.xml.rels': xml })
      await expect(sofficeConvert(input, 'document.docx', 'pdf')).rejects.toThrow('relationship')
    }
  })

  it('reports the content links it removed, but not the attached template', async () => {
    const onDroppedLinks = vi.fn()
    await sofficeConvert(
      await word({
        'word/_rels/document.xml.rels': relationships(
          rel('r1', 'hyperlink', 'file://server/SDS/a.pdf'),
          rel('r2', 'image', 'http://10.0.0.1/a.png'),
          rel('r3', 'hyperlink', 'https://example.com/'),
        ),
        'word/_rels/settings.xml.rels': relationships(
          rel('r1', 'attachedTemplate', 'file:///C:/Templates/Normal.dotm'),
        ),
      }),
      'document.docx',
      'pdf',
      { onDroppedLinks },
    )
    expect(onDroppedLinks).toHaveBeenCalledExactlyOnceWith([
      'file://server/SDS/a.pdf',
      'http://10.0.0.1/a.png',
    ])
  })

  it('counts directory records before parsing, at every level', async () => {
    const bomb = await repeatedRecord(20_000)
    for (const input of [bomb, await word({ 'word/chunk.docx': bomb })]) {
      await expect(sofficeConvert(input, 'document.docx', 'pdf')).rejects.toThrow('too many parts')
    }
  })

  it('refuses directory records padded with extra fields, at every level', async () => {
    const bomb = await paddedRecords(40, 8_000)
    for (const input of [bomb, await word({ 'word/chunk.docx': bomb })]) {
      await expect(sofficeConvert(input, 'document.docx', 'pdf')).rejects.toThrow('oversized')
    }
  })
})
