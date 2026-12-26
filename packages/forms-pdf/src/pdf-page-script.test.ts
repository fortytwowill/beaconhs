import { afterAll, describe, expect, it } from 'vitest'
import { getBrowser, newPdfPage, setPdfContent } from './util'

// Needs a local Chrome (PUPPETEER_EXECUTABLE_PATH); skipped where there is none.
const browser = await Promise.resolve()
  .then(getBrowser)
  .catch(() => null)
afterAll(() => browser?.close())

describe.skipIf(!browser)('PDF page', () => {
  it('does not run script found in the document', async () => {
    const page = await newPdfPage(browser!)
    try {
      await setPdfContent(
        page,
        '<html><head></head><body><p>static</p><script>document.body.innerHTML = "ran"</script></body></html>',
        { waitForFonts: true },
      )
      expect(await page.content()).toContain('<p>static</p>')
    } finally {
      await page.close()
    }
  }, 60_000)
})
