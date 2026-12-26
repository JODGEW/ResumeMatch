import { expect, test, type BrowserContext, type Page } from '@playwright/test'

/** The rating under the score must stay inside the Interview Results ring, and a report
    without a rating must still render. Synthetic data only. */

const SESSION_ID = 'qa-session-1'
/** 140px ring: circle r=60 with a 10px stroke, so the inner edge is 55px from the centre. */
const INNER_RADIUS = 55

// Every label rating_for_score() in interviewEnd returns, plus "Fair" from older fixtures.
const RATINGS = [
  { rating: 'Excellent', score: 88, lines: 1 },
  { rating: 'Good', score: 77, lines: 1 },
  { rating: 'Needs Improvement', score: 55, lines: 2 },
  { rating: 'Fair', score: 50, lines: 1 },
  { rating: 'Poor', score: 25, lines: 1 },
]

/** `rating: undefined` drops the field from the JSON response. */
async function openReport(context: BrowserContext, page: Page, rating: string | null | undefined, score: number): Promise<void> {
  const session = {
    sessionId: SESSION_ID, status: 'completed', interviewType: 'behavioral',
    jobTitle: 'Synthetic Engineer @ Example Co', jobDescription: 'Synthetic job description.',
    resumeText: 'Synthetic resume.', totalDuration: 600, createdAt: '2026-01-05T15:00:00Z',
    conversation: [{ role: 'interviewer', content: 'What did you build?', timestamp: 1 }],
    assessment: {
      overallScore: score, overallRating: rating, summary: 'A synthetic summary.',
      categories: [{ name: 'Communication Structure', score, weight: 20, comment: 'Synthetic.' }],
      strengths: ['Clear structure.'], improvements: ['Add numbers.'],
    },
  }
  await context.route(url => url.hostname !== '127.0.0.1', route => {
    if (new URL(route.request().url()).hostname !== 'api.qa.invalid') return route.abort()
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' },
      body: JSON.stringify(session),
    })
  })
  await page.goto(`/interview/results/${SESSION_ID}`)
}

/** Positions relative to the ring centre; one box per rendered line of the rating. */
function measure(page: Page) {
  return page.locator('.ir-overall__band').evaluate(band => {
    const ring = band.closest('.ir-overall__ring')!.getBoundingClientRect()
    const cx = ring.left + ring.width / 2
    const cy = ring.top + ring.height / 2
    const range = document.createRange()
    range.selectNodeContents(band)
    const lines = Array.from(range.getClientRects(), r => ({
      left: r.left - cx, right: r.right - cx, top: r.top - cy, bottom: r.bottom - cy,
    }))
    const style = getComputedStyle(band)
    const box = band.getBoundingClientRect()
    const scoreLineHeight = parseFloat(getComputedStyle(band.parentElement!).lineHeight)
    const blockTop = box.top - parseFloat(style.marginTop) - scoreLineHeight
    return {
      lines,
      fontSize: parseFloat(style.fontSize),
      ringWidth: ring.width,
      blockOffset: (blockTop + box.bottom) / 2 - cy,
    }
  })
}

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  for (const { rating, score, lines } of RATINGS) {
    test(`"${rating}" stays inside the ring at ${viewport.width}x${viewport.height}`, async ({ context, page }) => {
      await page.setViewportSize(viewport)
      await openReport(context, page, rating, score)
      await expect(page.locator('.ir-overall__band')).toHaveText(rating)
      await page.evaluate(() => document.fonts.ready.then(() => undefined))

      const m = await measure(page)
      for (const line of m.lines) {
        for (const x of [line.left, line.right]) {
          for (const y of [line.top, line.bottom]) expect(Math.hypot(x, y)).toBeLessThan(INNER_RADIUS)
        }
        // Centred horizontally.
        expect(Math.abs(line.left + line.right) / 2).toBeLessThanOrEqual(1)
      }
      expect(m.lines).toHaveLength(lines)
      expect(m.fontSize).toBeGreaterThanOrEqual(12)
      expect(m.ringWidth).toBe(140)
      // Score and rating together stay vertically centred.
      expect(Math.abs(m.blockOffset)).toBeLessThanOrEqual(1)
    })
  }
}

async function downloadReportText(page: Page): Promise<string> {
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Interview report' }).click(),
  ])
  const chunks: Buffer[] = []
  for await (const chunk of await download.createReadStream()) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

test('the downloaded report keeps the rating in brackets', async ({ context, page }) => {
  await openReport(context, page, 'Good', 77)
  await expect(page.locator('.ir-overall__band')).toHaveText('Good')
  expect((await downloadReportText(page)).split('\n')).toContain('## Assessment: 77% (Good)')
})

for (const { name, rating } of [
  { name: 'null', rating: null },
  { name: 'missing', rating: undefined },
  { name: 'empty', rating: '' },
]) {
  test(`${name} rating: the report stays readable`, async ({ context, page }) => {
    const pageErrors: string[] = []
    page.on('pageerror', error => pageErrors.push(error.message))
    await openReport(context, page, rating, 77)

    await expect(page.locator('.ir-overall__value')).toHaveText('Overall score 77%')
    await expect(page.getByText('A synthetic summary.')).toBeVisible()
    await expect(page.getByText('Clear structure.')).toBeVisible()
    await expect(page.getByText('Add numbers.')).toBeVisible()
    await expect(page.locator('.ir-overall__band')).toHaveCount(0)
    await expect(page.locator('.ir-page')).not.toContainText(/null|undefined/)

    const report = await downloadReportText(page)
    expect(report.split('\n')).toContain('## Assessment: 77%')
    expect(report).not.toMatch(/null|undefined/)
    expect(pageErrors).toEqual([])
  })
}
