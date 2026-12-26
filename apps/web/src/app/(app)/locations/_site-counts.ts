import { sql } from 'drizzle-orm'
import type { Database } from '@beaconhs/db'

/** Number of site-level descendants under each root org unit. */
export async function countSitesByRoot(
  tx: Database,
  rootIds: string[],
): Promise<Map<string, number>> {
  if (rootIds.length === 0) return new Map() // `IN ()` is a syntax error
  // Drizzle's sql tag binds arrays as single params which Postgres can't parse,
  // so the ID list is expanded via sql.join. UNION (not UNION ALL) drops rows
  // already visited, so the walk ends even when stored parents form a loop.
  const rows = await tx.execute<{ root_id: string; cnt: string }>(sql`
    WITH RECURSIVE descendants AS (
      SELECT id, id AS root_id, level
      FROM org_units
      WHERE id IN (${sql.join(
        rootIds.map((id) => sql`${id}`),
        sql`, `,
      )})
      UNION
      SELECT o.id, d.root_id, o.level
      FROM org_units o
      INNER JOIN descendants d ON o.parent_id = d.id
    )
    SELECT root_id, COUNT(*)::text AS cnt
    FROM descendants
    WHERE level = 'site'
    GROUP BY root_id
  `)
  return new Map(
    (rows as unknown as { root_id: string; cnt: string }[]).map((r) => [r.root_id, Number(r.cnt)]),
  )
}
