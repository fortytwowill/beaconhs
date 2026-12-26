// Minimal RFC-4180-ish CSV parser (quotes, escaped quotes, CRLF). Returns
// header row + object rows keyed by header. No dependency.

export type CsvParsed = { headers: string[]; rows: Record<string, string>[] }

// Far above a real people, location or equipment file; they bound what one import can
// make the shared process build.
export const CSV_MAX_COLUMNS = 500
export const CSV_MAX_ROWS = 100_000
export const CSV_MAX_CELLS = 2_000_000

export function parseCsv(text: string, delimiter = ','): CsvParsed {
  const records: string[][] = []
  let field = ''
  let row: string[] = []
  let inQuotes = false
  let cells = 0
  const pushField = () => {
    if (row.length >= CSV_MAX_COLUMNS) {
      throw new Error(`CSV has more than ${CSV_MAX_COLUMNS} columns.`)
    }
    row.push(field)
    field = ''
  }
  const pushRow = () => {
    pushField()
    // Blank lines are dropped here so they never accumulate or count toward the limits.
    if (row.length > 1 || (row[0] ?? '').trim() !== '') {
      // records[0] is the header.
      if (records.length > CSV_MAX_ROWS) throw new Error(`CSV has more than ${CSV_MAX_ROWS} rows.`)
      // A data row costs at least one cell per header, and more if it is wider.
      cells += Math.max(row.length, records[0]?.length ?? 0)
      if (cells > CSV_MAX_CELLS) {
        throw new Error(`CSV has more than ${CSV_MAX_CELLS} cells.`)
      }
      records.push(row)
    }
    row = []
  }
  const s = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (inQuotes) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          field += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        field += c
      }
    } else if (c === '"') {
      inQuotes = true
    } else if (c === delimiter) {
      pushField()
    } else if (c === '\n') {
      pushRow()
    } else {
      field += c
    }
  }
  if (field.length > 0 || row.length > 0) pushRow()

  const headerRow = records[0]
  if (!headerRow) return { headers: [], rows: [] }
  const headers = headerRow.map((h) => h.trim())
  const rows = records.slice(1).map((r) => {
    const obj: Record<string, string> = {}
    headers.forEach((h, idx) => {
      obj[h] = (r[idx] ?? '').trim()
    })
    return obj
  })
  return { headers, rows }
}
