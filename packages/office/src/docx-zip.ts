import JSZip from 'jszip'

// A DOCX is an attacker-supplied ZIP, and a few kilobytes can inflate to
// gigabytes. Every part is read through here so inflation stops at a limit
// instead of exhausting the process. A 1,000-page manual has a few tens of MB
// of XML, and Word writes a few dozen to a few hundred entries.
export const MAX_DOCX_ENTRIES = 10_000
export const MAX_DOCX_PART_BYTES = 64 * 1024 * 1024
export const MAX_DOCX_READ_BYTES = 128 * 1024 * 1024

// The central directory's declared size can lie, so count what comes out.
function inflate(entry: JSZip.JSZipObject, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    const stream = entry.nodeStream()
    stream
      .on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size <= limit) {
          chunks.push(chunk)
          return
        }
        stream.pause()
        reject(new Error(`Word document is too large once unpacked: ${entry.name}`))
      })
      .on('error', reject)
      .on('end', () => resolve(Buffer.concat(chunks)))
      .resume()
  })
}

// Word writes no extra fields; other ZIP tools add a few dozen bytes per part.
const MAX_EXTRA_BYTES = 1024 * 1024
const DIRECTORY_RECORD = Buffer.from('PK\x01\x02', 'latin1')

/**
 * Charge every directory record before JSZip parses the package. It allocates for
 * each one, repeated names included, and the count in the end record can lie.
 */
export function chargeEntries(data: Buffer, budget: { entries: number; extraBytes: number }): void {
  let at = data.indexOf(DIRECTORY_RECORD)
  while (at !== -1) {
    if (--budget.entries < 0) throw new Error('Word document has too many parts')
    // JSZip also allocates for each extra field, and one record can hold thousands.
    if (at + 32 <= data.length) budget.extraBytes -= data.readUInt16LE(at + 30)
    if (budget.extraBytes < 0) throw new Error('Word document has oversized part records')
    at = data.indexOf(DIRECTORY_RECORD, at + DIRECTORY_RECORD.length)
  }
}

/** Open a DOCX; `read` returns a part's text, or null when the part is absent. */
export async function openDocx(bytes: Buffer) {
  chargeEntries(bytes, { entries: MAX_DOCX_ENTRIES, extraBytes: MAX_EXTRA_BYTES })
  const zip = await JSZip.loadAsync(bytes)
  let budget = MAX_DOCX_READ_BYTES
  const read = async (path: string): Promise<string | null> => {
    const entry = zip.file(path)
    if (!entry) return null
    const data = await inflate(entry, Math.min(MAX_DOCX_PART_BYTES, budget))
    budget -= data.length
    return data.toString('utf8')
  }
  return { zip, read }
}
