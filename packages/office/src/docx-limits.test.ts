import { describe, expect, it } from 'vitest'
import JSZip from 'jszip'
import { docxWording } from './docx-text'
import { readDocxPageSize, setDocxPageSize, fitTablesToMeasure } from './docx-page-size'
import { MAX_DOCX_ENTRIES, MAX_DOCX_PART_BYTES, MAX_DOCX_READ_BYTES } from './docx-zip'

async function pack(parts: Record<string, string>): Promise<Buffer> {
  const zip = new JSZip()
  for (const [name, content] of Object.entries(parts)) zip.file(name, content)
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}

/** Make one directory record repeat, each copy carrying `fields` empty extra fields. */
async function paddedRecords(times: number, fields: number): Promise<Buffer> {
  const zip = await pack({ 'word/document.xml': '<w:document/>' })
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

describe('DOCX inspection limits', () => {
  it('refuses a part that inflates past the per-part limit', async () => {
    const bytes = await pack({ 'word/document.xml': ' '.repeat(MAX_DOCX_PART_BYTES + 1) })
    expect(bytes.length).toBeLessThan(1024 * 1024)
    await expect(setDocxPageSize(bytes, 'letter')).rejects.toThrow('too large')
    await expect(docxWording(bytes)).rejects.toThrow('too large')
  }, 60_000)

  it('refuses parts that together inflate past the package limit', async () => {
    const part = ' '.repeat(MAX_DOCX_READ_BYTES / 4 + 1)
    const bytes = await pack(
      Object.fromEntries([1, 2, 3, 4].map((n) => [`word/header${n}.xml`, part])),
    )
    await expect(docxWording(bytes)).rejects.toThrow('too large')
  }, 60_000)

  it('refuses a package with too many entries', async () => {
    const bytes = await pack(
      Object.fromEntries(Array.from({ length: MAX_DOCX_ENTRIES + 1 }, (_, n) => [`x${n}`, ''])),
    )
    await expect(docxWording(bytes)).rejects.toThrow('too many parts')
  }, 60_000)

  it('counts directory records before parsing, whatever the end record says', async () => {
    const zip = await pack({ 'word/document.xml': '<w:document/>' })
    const end = zip.length - 22
    const start = zip.readUInt32LE(end + 16)
    const record = zip.subarray(start, end)
    const tail = Buffer.from(zip.subarray(end))
    tail.writeUInt32LE(record.length * 20_000, 12)
    const repeated = Array<Buffer>(20_000).fill(record)
    const bytes = Buffer.concat([zip.subarray(0, start), ...repeated, tail])
    await expect(docxWording(bytes)).rejects.toThrow('too many parts')
    await expect(setDocxPageSize(bytes, 'letter')).rejects.toThrow('too many parts')
  }, 60_000)

  it('scans unterminated tags in linear time', async () => {
    const started = performance.now()
    for (const open of ['<w:pgSz ', '<w:body ', '<w:br ']) {
      const xml = open.repeat(30_000)
      readDocxPageSize(xml)
      await docxWording(await pack({ 'word/document.xml': xml }))
    }
    await expect(
      setDocxPageSize(await pack({ 'word/document.xml': '<w:pgSz '.repeat(30_000) }), 'letter'),
    ).resolves.toBeInstanceOf(Buffer)
    const cell = `<w:tcW ${'w:w="1" '.repeat(1_500)}`
    fitTablesToMeasure(
      `<w:tbl><w:tblGrid><w:gridCol w:w="99999"/></w:tblGrid><!--${cell}--></w:tbl>`,
      'letter',
    )
    expect(performance.now() - started).toBeLessThan(2_000)
  }, 120_000)

  it('refuses directory records padded with extra fields', async () => {
    await expect(docxWording(await paddedRecords(40, 8_000))).rejects.toThrow('oversized')
  }, 60_000)
})
