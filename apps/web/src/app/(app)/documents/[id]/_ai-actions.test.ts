import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32 } from 'node:zlib'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  master: Buffer.alloc(0) as Buffer,
  putObject: vi.fn(),
  writeAfterEdit: false,
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@beaconhs/tenant', () => ({ assertCan: vi.fn() }))
vi.mock('@beaconhs/storage', () => ({
  getObject: async () => state.master,
  newAttachmentKey: () => 'key',
  putObject: state.putObject,
}))
vi.mock('@/lib/audit', () => ({ recordAudit: vi.fn() }))
vi.mock('@/lib/ai-config', () => ({ getTenantAiConfig: async () => ({}) }))
vi.mock('@/lib/assistant/doc-access', () => ({ documentReadFilter: () => undefined }))
vi.mock('@/lib/auth', () => {
  const rows = (fields: object) =>
    'sourceAttachmentId' in fields
      ? [{ status: 'draft', sourceAttachmentId: 'a' }]
      : [{ id: 'a', key: 'master.docx' }]
  const tx = {
    select: (fields: object) => ({
      from: () => ({ where: () => ({ limit: async () => rows(fields) }) }),
    }),
    update: () => ({ set: () => ({ where: async () => {} }) }),
  }
  return {
    requireRequestContext: async () => ({
      tenantId: 't',
      userId: 'u',
      locale: 'en',
      db: async (run: (t: typeof tx) => unknown) => run(tx),
    }),
  }
})
// Like the AI SDK, a tool that throws is reported to the model, not to the caller.
vi.mock('@beaconhs/ai', () => ({
  AIDisabledError: class extends Error {},
  runDocAgent: async (
    _config: unknown,
    { tools }: { tools: import('@beaconhs/ai').DocAgentToolImpl },
  ) => {
    await tools.editDocument([{ find: 'hello', replace: 'goodbye' }]).catch(() => {})
    if (state.writeAfterEdit) {
      await tools.writeDocument('<p>A full rewrite of the document.</p>').catch(() => {})
    }
    return { text: 'Done.', actions: [], docChanged: false }
  },
}))

let dir: string
let runDocumentAiTurn: typeof import('./_ai-actions').runDocumentAiTurn

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bhs-fake-soffice-'))
  const fake = join(dir, 'soffice')
  await writeFile(
    fake,
    `#!/bin/sh
for last; do :; done
while [ "$1" != --convert-to ]; do shift; done
echo '<office:document><text:p>hello</text:p></office:document>' > "\${last%.*}.\${2%%:*}"
`,
  )
  await chmod(fake, 0o755)
  vi.stubEnv('SOFFICE_PATH', fake)
  ;({ runDocumentAiTurn } = await import('./_ai-actions'))
})

afterAll(async () => {
  vi.unstubAllEnvs()
  await rm(dir, { recursive: true, force: true })
})

beforeEach(() => {
  state.putObject.mockClear()
  state.writeAfterEdit = false
})

/** An uncompressed ZIP; the web app has no ZIP library of its own. */
function zipOf(parts: Record<string, string>): Buffer {
  const files: Buffer[] = []
  const directory: Buffer[] = []
  let offset = 0
  for (const [name, content] of Object.entries(parts)) {
    const data = Buffer.from(content)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt32LE(crc32(data), 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    local.copy(central, 16, 14, 28)
    central.writeUInt32LE(offset, 42)
    files.push(local, Buffer.from(name), data)
    directory.push(central, Buffer.from(name))
    offset += 30 + name.length + data.length
  }
  const size = Buffer.concat(directory).length
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(directory.length / 2, 8)
  end.writeUInt16LE(directory.length / 2, 10)
  end.writeUInt32LE(size, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...files, ...directory, end])
}

const master = (target: string) =>
  zipOf({
    'word/document.xml': '<w:document/>',
    'word/_rels/document.xml.rels': `<Relationships><Relationship Id="r1" Type="x/hyperlink" Target="${target}" TargetMode="External"/></Relationships>`,
  })

const turn = () =>
  runDocumentAiTurn('00000000-0000-4000-8000-000000000001', [{ role: 'user', content: 'edit' }])

describe('AI edits of a document with links the converter drops', () => {
  it('leaves the master alone and says why, even if the model then rewrites it', async () => {
    state.master = master('file://server/SDS/a.pdf')
    for (const writeAfterEdit of [false, true]) {
      state.writeAfterEdit = writeAfterEdit
      expect(await turn()).toEqual({
        ok: false,
        error: expect.stringContaining('would remove'),
      })
    }
    expect(state.putObject).not.toHaveBeenCalled()
  })

  it('saves when nothing would be lost', async () => {
    state.master = master('https://example.com/')
    expect(await turn()).toMatchObject({ ok: true })
    expect(state.putObject).toHaveBeenCalledOnce()
  })
})
