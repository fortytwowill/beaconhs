// What LibreOffice may see and load while converting a tenant's document. This
// is not a sandbox: the converter still has the host's network and filesystem.

import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import JSZip from 'jszip'
import { SaxesParser } from 'saxes'

const PASSED_ENV = [
  'PATH',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'FONTCONFIG_PATH',
  'FONTCONFIG_FILE',
]

/** The converter's whole environment: no application secrets. */
export function sofficeEnv(home: string): NodeJS.ProcessEnv {
  const env: Record<string, string> = { HOME: home, TMPDIR: home }
  for (const name of PASSED_ENV) {
    const value = process.env[name]
    if (value !== undefined) env[name] = value
  }
  return env as NodeJS.ProcessEnv
}

const COMMON = '/org.openoffice.Office.Common/Security/Scripting'
const PROXY = '/org.openoffice.Inet/Settings'
// Port 9 (discard) on loopback: an http(s) load that slips past the link
// settings goes nowhere.
const SETTINGS: [path: string, name: string, value: string | number | boolean][] = [
  [COMMON, 'BlockUntrustedRefererLinks', true],
  [COMMON, 'DisableMacrosExecution', true],
  [COMMON, 'MacroSecurityLevel', 3],
  ['/org.openoffice.Office.Writer/Content/Update', 'Link', 0],
  ['/org.openoffice.Office.Calc/Content/Update', 'Link', 1],
  [PROXY, 'ooInetProxyType', 2],
  [PROXY, 'ooInetHTTPProxyName', '127.0.0.1'],
  [PROXY, 'ooInetHTTPProxyPort', 9],
  [PROXY, 'ooInetHTTPSProxyName', '127.0.0.1'],
  [PROXY, 'ooInetHTTPSProxyPort', 9],
  [PROXY, 'ooInetNoProxy', ''],
]

/** Write a locked-down user profile under `workDir`; returns the soffice switch for it. */
export async function writeSofficeProfile(workDir: string): Promise<string> {
  const profile = join(workDir, 'profile')
  await mkdir(join(profile, 'user'), { recursive: true })
  const items = SETTINGS.map(
    ([path, name, value]) =>
      `<item oor:path="${path}"><prop oor:name="${name}" oor:op="fuse"><value>${value}</value></prop></item>`,
  )
  await writeFile(
    join(profile, 'user', 'registrymodifications.xcu'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<oor:items xmlns:oor="http://openoffice.org/2001/registry">\n${items.join('\n')}\n</oor:items>\n`,
  )
  return `-env:UserInstallation=${pathToFileURL(profile).href}`
}

// The sanitizer must not become a decompression bomb itself, so these are totals
// for the document and everything nested in it. A large manual has a few hundred
// parts, well under 1 MiB of relationships and a few hundred MiB of media.
const MAX_ENTRIES = 10_000
// Word writes no extra fields; other ZIP tools add a few dozen bytes per part.
const MAX_EXTRA_BYTES = 1024 * 1024
const MAX_PART_BYTES = 128 * 1024 * 1024
const MAX_TOTAL_BYTES = 512 * 1024 * 1024
const MAX_RELS_BYTES = 16 * 1024 * 1024
// An altChunk document holding a chart with its workbook is two levels down.
const MAX_NESTING = 3

type Budget = {
  entries: number
  extraBytes: number
  bytes: number
  relsBytes: number
  dropped: string[]
}

const DIRECTORY_RECORD = Buffer.from('PK\x01\x02', 'latin1')

/**
 * Charge every directory record before JSZip parses the package. It allocates for
 * each one, repeated names included, and the count in the end record can lie.
 */
function chargeEntries(data: Buffer, budget: { entries: number; extraBytes: number }): void {
  let at = data.indexOf(DIRECTORY_RECORD)
  while (at !== -1) {
    if (--budget.entries < 0) throw new Error('Word document has too many parts')
    // JSZip also allocates for each extra field, and one record can hold thousands.
    if (at + 32 <= data.length) budget.extraBytes -= data.readUInt16LE(at + 30)
    if (budget.extraBytes < 0) throw new Error('Word document has oversized part records')
    at = data.indexOf(DIRECTORY_RECORD, at + DIRECTORY_RECORD.length)
  }
}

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

const OLE_SIGNATURE = Buffer.from('d0cf11e0a1b11ae1', 'hex')
const ZIP_END = Buffer.from('PK\x05\x06', 'latin1')

/**
 * ZIP readers locate a package from its end, so neither the name nor the first
 * bytes of a part say whether LibreOffice can open it as a nested document.
 * OLE compound files are read as such, even when they carry a ZIP.
 */
function isPackage(data: Buffer): boolean {
  return !data.subarray(0, 8).equals(OLE_SIGNATURE) && data.subarray(-65_557).includes(ZIP_END)
}

const LINK_TARGET = /^(?:https?|mailto|tel):/i

/**
 * Drop every relationship that points outside the package, except web, mail and
 * phone hyperlinks. LibreOffice resolves a relationship by id whatever its type,
 * so a "hyperlink" with a file target would load like any other.
 */
function withoutExternalLoads(xml: string, dropped: string[]): string {
  const parser = new SaxesParser({ xmlns: false })
  const parts: string[] = []
  let start = 0
  let kept = 0
  let inRelationship = false
  const refuse = () => {
    throw new Error('Word document has an unsupported relationship part')
  }
  // A DTD or another encoding would let LibreOffice read something else than
  // what is checked here. Word writes neither.
  parser.on('doctype', refuse)
  parser.on('xmldecl', ({ encoding }) => {
    if (encoding && !/^(utf-8|us-ascii)$/i.test(encoding)) refuse()
  })
  parser.on('opentagstart', (tag) => {
    if (inRelationship) refuse()
    inRelationship = tag.name.split(':').pop() === 'Relationship'
    start = xml.lastIndexOf('<', parser.position - 1)
  })
  parser.on('closetag', (tag) => {
    inRelationship = false
    const attributes = tag.attributes as Record<string, string>
    if (
      tag.name.split(':').pop() !== 'Relationship' ||
      attributes.TargetMode?.toLowerCase() !== 'external' ||
      (attributes.Type?.endsWith('/hyperlink') && LINK_TARGET.test(attributes.Target ?? ''))
    ) {
      return
    }
    // Word points at its author's template; losing that changes nothing visible.
    if (!attributes.Type?.endsWith('/attachedTemplate')) dropped.push(attributes.Target ?? '')
    parts.push(xml.slice(kept, start))
    kept = parser.position
  })
  parser.write(xml).close()
  return parts.join('') + xml.slice(kept)
}

/** Clean `zip` in place, including any package stored inside it. */
async function cleanPackage(zip: JSZip, budget: Budget, depth: number): Promise<void> {
  for (const name of Object.keys(zip.files)) {
    const entry = zip.file(name)
    if (!entry) continue
    const isRels = name.toLowerCase().endsWith('.rels')
    const data = await inflate(
      entry,
      Math.min(MAX_PART_BYTES, budget.bytes, isRels ? budget.relsBytes : Infinity),
    )
    budget.bytes -= data.length
    if (isRels) {
      budget.relsBytes -= data.length
      const xml = data.toString('utf8')
      const cleaned = withoutExternalLoads(xml, budget.dropped)
      if (cleaned !== xml) zip.file(name, cleaned)
    } else if (isPackage(data)) {
      if (depth === MAX_NESTING) throw new Error('Word document nests packages too deeply')
      // Always rebuilt, so LibreOffice only sees what was inspected.
      chargeEntries(data, budget)
      const nested = await JSZip.loadAsync(data)
      await cleanPackage(nested, budget, depth + 1)
      zip.file(name, await nested.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }))
    }
  }
}

/**
 * The DOCX bytes LibreOffice is allowed to open: a real Word package, rebuilt
 * from what was inspected, with no external loads declared. `dropped` lists the
 * targets removed from it, so a caller that saves the result can refuse to.
 */
export async function sanitizeDocxInput(
  input: Buffer,
): Promise<{ docx: Buffer; dropped: string[] }> {
  const budget: Budget = {
    entries: MAX_ENTRIES,
    extraBytes: MAX_EXTRA_BYTES,
    bytes: MAX_TOTAL_BYTES,
    relsBytes: MAX_RELS_BYTES,
    dropped: [],
  }
  chargeEntries(input, budget)
  const zip = await JSZip.loadAsync(input).catch(() => null)
  if (!zip?.file('word/document.xml')) throw new Error('Not a Word document')
  await cleanPackage(zip, budget, 0)
  const docx = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  return { docx, dropped: budget.dropped }
}
