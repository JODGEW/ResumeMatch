import { expect, test, type BrowserContext, type Page } from '@playwright/test'

import { completedAnalysis, SYNTHETIC_FILE_NAME } from '../../qa/fixtures/data'
import { DEMO_ANALYSES } from '../../src/types/demoAnalyses'
import type { ScoreBreakdown } from '../../src/types'
import { SAMPLE_ANALYSIS } from '../../src/types/sampleAnalysis'

/** Score Breakdown on Results: a category the job asks nothing of reads "Not required"
    instead of a score. Synthetic data only. */

const ANALYSIS_ID = 'qa-score-breakdown'
const LABELS = ['Technical Skills', 'Tools', 'Soft Skills', 'Experience']
const NONE = 'Not required'
const VIEWPORTS = [{ width: 1440, height: 900 }, { width: 390, height: 844 }]

// The backend sends scores as strings.
const SCORES = { technical: '42', tools: '0', softSkills: '100', experience: '0' }
const AS_BEFORE = ['42/100', '0/100', '100/100', '0/100']
const FILLED = {
  technicalSkills: ['TypeScript'],
  tools: ['Git'],
  softSkills: ['Communication'],
  experienceLevel: ['2+ years of synthetic testing'],
}
const EMPTY = { technicalSkills: [], tools: [], softSkills: [], experienceLevel: [] }

// The score ring counts up for 1.8s; with reduced motion the page is final at once.
test.use({ contextOptions: { reducedMotion: 'reduce' } })

async function openResults(context: BrowserContext, page: Page, extra: Record<string, unknown>): Promise<void> {
  const analysis = {
    ...completedAnalysis(ANALYSIS_ID, SYNTHETIC_FILE_NAME),
    scoreBreakdown: SCORES,
    ...extra,
  }
  await context.unrouteAll()
  await context.route(url => url.hostname !== '127.0.0.1', route => {
    const url = new URL(route.request().url())
    if (url.hostname !== 'api.qa.invalid') return route.abort()
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' },
      body: url.pathname === `/analysis/${ANALYSIS_ID}` ? JSON.stringify(analysis) : '[]',
    })
  })
  await page.goto(`/results/${ANALYSIS_ID}`)
  await expect(page.getByRole('heading', { name: 'QA Synthetic Software Engineer' })).toBeVisible()
}

async function expectRows(page: Page, values: string[]): Promise<void> {
  await expect(page.locator('.results-breakdown-label > span:first-child')).toHaveText(LABELS)
  await expect(page.locator('.results-breakdown-value')).toHaveText(values)
  const bars = page.locator('.results-breakdown-fill')
  await expect(bars).toHaveCount(values.filter(value => value !== NONE).length)
}

/** Position and size of every row, label and value baseline box. */
async function rowBoxes(page: Page) {
  // The card slides in; a box read mid-way is off by a fraction of a pixel.
  await page.evaluate(() => Promise.all(document.getAnimations().map(animation => animation.finished)))
  return page.locator('.results-breakdown-row').evaluateAll(rows => rows.map(row => {
    const box = (element: Element) => {
      const { x, y, width, height } = element.getBoundingClientRect()
      return { x, y, width, height }
    }
    const value = box(row.querySelector('.results-breakdown-value')!)
    return { row: box(row), label: box(row.querySelector('.results-breakdown-label')!), valueY: value.y, valueHeight: value.height }
  }))
}

test('a category with an empty list reads Not required, with no score and no bar', async ({ context, page }) => {
  await openResults(context, page, { extractedKeywords: { ...FILLED, tools: [] } })
  await expectRows(page, ['42/100', NONE, '100/100', '0/100'])

  const tools = page.locator('.results-breakdown-row').nth(1)
  await expect(tools).toHaveText(`Tools${NONE}`)
  await expect(tools.locator('.results-breakdown-track')).toBeHidden()
})

test('all four categories can read Not required', async ({ context, page }) => {
  await openResults(context, page, { extractedKeywords: EMPTY })
  await expectRows(page, [NONE, NONE, NONE, NONE])
})

test('a required category that scored zero still reads 0/100', async ({ context, page }) => {
  await openResults(context, page, { extractedKeywords: FILLED })
  await expectRows(page, AS_BEFORE)
})

test('required years keep the experience score when experienceLevel is empty', async ({ context, page }) => {
  await openResults(context, page, {
    extractedKeywords: { ...FILLED, experienceLevel: [] },
    experienceCheck: {
      requiredYears: '4', resumeStatedYears: null, actualYears: 0,
      hasMismatch: false, warning: null, recommendation: null,
    },
  })
  await expectRows(page, AS_BEFORE)
})

const OLD: { name: string; extra: Record<string, unknown> }[] = [
  { name: 'there is no extractedKeywords', extra: {} },
  { name: 'extractedKeywords is null', extra: { extractedKeywords: null } },
  { name: 'the four fields are missing', extra: { extractedKeywords: { jobConditions: [] } } },
  {
    name: 'the four fields are not arrays',
    extra: { extractedKeywords: { technicalSkills: null, tools: '', softSkills: {}, experienceLevel: 'Senior' } },
  },
]

for (const { name, extra } of OLD) {
  test(`scores are unchanged when ${name}`, async ({ context, page }) => {
    await openResults(context, page, extra)
    await expectRows(page, AS_BEFORE)
  })
}

for (const viewport of VIEWPORTS) {
  test(`rows keep their height and alignment at ${viewport.width}px`, async ({ context, page }) => {
    await page.setViewportSize(viewport)
    await openResults(context, page, { extractedKeywords: FILLED })
    const scored = await rowBoxes(page)

    await openResults(context, page, { extractedKeywords: { ...FILLED, tools: [] } })
    expect(await rowBoxes(page)).toEqual(scored)
    const overflow = await page.evaluate(() =>
      document.documentElement.scrollWidth - document.documentElement.clientWidth)
    expect(overflow).toBeLessThanOrEqual(0)
  })
}

for (const theme of ['light', 'dark']) {
  test(`Not required uses the secondary text colour in the ${theme} theme`, async ({ context, page }) => {
    await page.addInitScript(value => window.localStorage.setItem('theme', value), theme)
    await openResults(context, page, { extractedKeywords: { ...FILLED, tools: [] } })
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
    const colours = await page.getByText(NONE, { exact: true }).evaluate(element => {
      const probe = element.appendChild(document.createElement('i'))
      probe.style.color = 'var(--text-secondary)'
      const secondary = getComputedStyle(probe).color
      probe.remove()
      return { actual: getComputedStyle(element).color, secondary }
    })
    expect(colours.actual).toBe(colours.secondary)
  })
}

// Saved records list the keys in any order; the page's order is fixed.
async function expectSavedScores(page: Page, saved: ScoreBreakdown): Promise<void> {
  const { technical, tools, softSkills, experience } = saved
  await expectRows(page, [technical, tools, softSkills, experience].map(value => `${value}/100`))
}

test('the public sample still shows its four scores', async ({ page }) => {
  await page.goto('/sample')
  await expect(page.getByRole('region', { name: 'Sample report' })).toBeVisible()
  await expectSavedScores(page, SAMPLE_ANALYSIS.scoreBreakdown!)
  await expect(page.getByText(NONE)).toHaveCount(0)
})

test('the demo account still shows its scores', async ({ context, page }) => {
  // The QA build signs in a fixed dev user. Swap its email in the served bundle, so the
  // real demo path runs (canned data, no backend).
  let swapped = 0
  await context.route('**/assets/*.js', async route => {
    const response = await route.fetch()
    const body = (await response.text()).replace(/email:(["'`])dev@example\.com\1/g, () => {
      swapped += 1
      return 'email:"demo123@resumeapp.com"'
    })
    return route.fulfill({ response, body })
  })
  await context.route(url => url.hostname !== '127.0.0.1', route => route.abort())

  for (const analysis of DEMO_ANALYSES) {
    await page.goto(`/results/${analysis.analysisId}`)
    await expect(page.getByRole('heading', { name: 'Score Breakdown' })).toBeVisible()
    await expectSavedScores(page, analysis.scoreBreakdown!)
    await expect(page.getByText(NONE)).toHaveCount(0)
  }
  expect(swapped).toBeGreaterThan(0)
})
