import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { RequestContext } from '@beaconhs/tenant'

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/audit', () => ({ recordAudit: vi.fn(), recordAuditInTransaction: vi.fn() }))

import { createClient, withTenant } from '@beaconhs/db'
import {
  correctiveActions,
  equipmentItems,
  incidents,
  inspectionRecords,
  inspectionTypes,
  people,
  ppeItems,
  ppeTypes,
  tenants,
  trainingCourses,
  trainingRecords,
} from '@beaconhs/db/schema'
import { patchEntity } from './write'

const url = process.env.DATABASE_URL,
  adminUrl = process.env.SUPERADMIN_DATABASE_URL
for (const value of [url, adminUrl]) {
  if (!value || !['localhost', '127.0.0.1'].includes(new URL(value).hostname))
    throw new Error('API patch tests require an isolated localhost database')
}
const app = createClient({ url, max: 2 }),
  admin = createClient({ url: adminUrl, max: 2 })
const tenantId = randomUUID()
const ids = {
  person: randomUUID(),
  ppeType: randomUUID(),
  ppe: randomUUID(),
  equipment: randomUUID(),
  incident: randomUUID(),
  action: randomUUID(),
  inspectionType: randomUUID(),
  inspection: randomUUID(),
  course: randomUUID(),
  record: randomUUID(),
}
const metadata = { kept: true }
const ctx = {
  tenantId,
  userId: randomUUID(),
  membership: null,
  isSuperAdmin: false,
  permissions: new Set<string>(),
  scopes: [],
  timezone: 'UTC',
  db: (run: Parameters<RequestContext['db']>[0]) => withTenant(app.db, tenantId, run),
} as unknown as RequestContext

beforeAll(async () => {
  await admin.db.insert(tenants).values({ id: tenantId, slug: tenantId, name: 'API patch' })
  await admin.db.insert(people).values({ id: ids.person, tenantId, firstName: 'A', lastName: 'B' })
  await admin.db
    .insert(ppeTypes)
    .values({ id: ids.ppeType, tenantId, name: 'Harness', category: 'fall_protection' })
  await admin.db
    .insert(ppeItems)
    .values({ id: ids.ppe, tenantId, typeId: ids.ppeType, status: 'out_of_service', metadata })
  await admin.db.insert(equipmentItems).values({
    id: ids.equipment,
    tenantId,
    assetTag: 'A1',
    name: 'Lift',
    qrToken: randomUUID(),
    status: 'out_of_service',
    requiresPreUseInspection: true,
    metadata,
  })
  await admin.db.insert(incidents).values({
    id: ids.incident,
    tenantId,
    reference: 'INC-1',
    type: 'injury',
    severity: 'lost_time',
    title: 'Fall',
    occurredAt: new Date('2026-01-01T00:00:00Z'),
    criticalInjury: true,
    emsCalled: true,
  })
  await admin.db.insert(correctiveActions).values({
    id: ids.action,
    tenantId,
    reference: 'CA-1',
    title: 'Fix',
    severity: 'high',
    source: 'incident',
    verificationRequired: true,
    metadata,
  })
  await admin.db.insert(inspectionTypes).values({ id: ids.inspectionType, tenantId, name: 'Site' })
  await admin.db.insert(inspectionRecords).values({
    id: ids.inspection,
    tenantId,
    reference: 'INS-1',
    typeId: ids.inspectionType,
    occurredAt: new Date('2026-01-01T00:00:00Z'),
    foremanPersonIds: [ids.person],
    metadata,
  })
  await admin.db
    .insert(trainingCourses)
    .values({ id: ids.course, tenantId, code: 'C1', name: 'Course', deliveryType: 'classroom' })
  await admin.db.insert(trainingRecords).values({
    id: ids.record,
    tenantId,
    personId: ids.person,
    courseId: ids.course,
    source: 'class',
    completedOn: '2026-01-01',
  })
})
afterAll(async () => {
  try {
    await admin.db.delete(tenants).where(eq(tenants.id, tenantId))
  } finally {
    await app.sql.end()
    await admin.sql.end()
  }
})

const cases = [
  ['ppe', ppeItems, ids.ppe, { notes: 'n' }, { status: 'out_of_service', metadata }],
  [
    'equipment',
    equipmentItems,
    ids.equipment,
    { notes: 'n' },
    { status: 'out_of_service', requiresPreUseInspection: true, metadata },
  ],
  [
    'incidents',
    incidents,
    ids.incident,
    { title: 'Fall 2' },
    { type: 'injury', severity: 'lost_time', criticalInjury: true, emsCalled: true },
  ],
  [
    'corrective_actions',
    correctiveActions,
    ids.action,
    { title: 'Fix 2' },
    { severity: 'high', source: 'incident', verificationRequired: true, metadata },
  ],
  [
    'inspections',
    inspectionRecords,
    ids.inspection,
    { notes: 'n' },
    { foremanPersonIds: [ids.person], metadata },
  ],
  ['training_records', trainingRecords, ids.record, { notes: 'n' }, { source: 'class' }],
] as const

describe('API PATCH', () => {
  it.each(cases)('%s keeps the fields the request left out', async (key, table, id, body, kept) => {
    await patchEntity(ctx, key, id, body)
    const [row] = await admin.db.select().from(table).where(eq(table.id, id))
    expect(row).toMatchObject({ ...body, ...kept })
  })
})
