import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test'

import { completedAnalysis, SYNTHETIC_FILE_NAME } from '../../qa/fixtures/data'
import { DEMO_ANALYSES } from '../../src/types/demoAnalyses'

/** The Job Conditions section on Results: shown when the backend returns
    extractedKeywords.jobConditions, absent in every other case. Synthetic data only. */

const ANALYSIS_ID = 'qa-job-conditions'
const TITLE = 'Job Conditions'
const INTRO = 'Check these yourself. They are not counted as keywords.'
const CONDITIONS = [
  'Lift 50 pounds',
  'Night and weekend shifts',
  'Travel up to 25%',
  'US work authorization',
  'On-site in Example City',
]
const LONG_CONDITIONS = [
  'Must be able to stand, walk, bend and reach for the whole of a ten hour shift in a synthetic warehouse, including peak weeks when the schedule changes with less than one day of notice',
  'https://qa.invalid/' + 'unbroken'.repeat(30),
  'Night shift',
]
const VIEWPORTS = [{ width: 1440, height: 900 }, { width: 390, height: 844 }]
const RAIL_WITHOUT_CONDITIONS = ['Score Breakdown', 'Keywords', 'Top Priority', 'Suggestions']

// The score ring counts up for 1.8s; with reduced motion the page is final at once.
test.use({ contextOptions: { reducedMotion: 'reduce' } })

async function openResults(context: BrowserContext, page: Page, extra: Record<string, unknown>): Promise<void> {
  const analysis = { ...completedAnalysis(ANALYSIS_ID, SYNTHETIC_FILE_NAME), ...extra }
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
  await expect(page.locator('.progress-ring')).toContainText('84')
}

function conditionList(page: Page): Locator {
  return page.getByRole('list', { name: TITLE })
}

async function expectNoSection(page: Page): Promise<void> {
  await expect(page.getByText(TITLE)).toHaveCount(0)
  await expect(page.locator('#job-conditions, a[href="#job-conditions"]')).toHaveCount(0)
}

async function expectNoSidewaysScroll(page: Page): Promise<void> {
  const overflow = await page.evaluate(() =>
    document.documentElement.scrollWidth - document.documentElement.clientWidth)
  expect(overflow).toBeLessThanOrEqual(0)
}

/** Lowest WCAG contrast of the elements' text against their composited background. */
function lowestContrast(texts: Locator): Promise<number> {
  return texts.evaluateAll(elements => {
    type Rgba = [number, number, number, number]
    const parse = (value: string): Rgba => {
      const [r, g, b, a = 1] = (value.match(/[\d.]+/g) ?? []).map(Number)
      return [r, g, b, a]
    }
    const over = (top: Rgba, below: Rgba): Rgba => [
      ...[0, 1, 2].map(i => top[i] * top[3] + below[i] * (1 - top[3])), 1,
    ] as Rgba
    const luminance = (color: Rgba) => {
      const [r, g, b] = color.slice(0, 3).map(channel => {
        const c = channel / 255
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
      })
      return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }
    return Math.min(...elements.map(element => {
      const layers: Rgba[] = []
      for (let node: Element | null = element; node; node = node.parentElement) {
        layers.unshift(parse(getComputedStyle(node).backgroundColor))
      }
      const background = layers.reduce((below, layer) => over(layer, below), [255, 255, 255, 1] as Rgba)
      const text = over(parse(getComputedStyle(element).color), background)
      const [light, dark] = [luminance(text), luminance(background)].sort((a, b) => b - a)
      return (light + 0.05) / (dark + 0.05)
    }))
  })
}

for (const viewport of VIEWPORTS) {
  test(`conditions show as one full-width list between the keywords and the priorities at ${viewport.width}px`, async ({ context, page }) => {
    await page.setViewportSize(viewport)
    await openResults(context, page, { extractedKeywords: { jobConditions: CONDITIONS } })

    await expect(page.getByRole('heading', { name: TITLE, exact: true })).toBeVisible()
    await expect(page.getByText(INTRO, { exact: true })).toBeVisible()
    await expect(conditionList(page).getByRole('listitem')).toHaveText(CONDITIONS)

    const box = async (selector: string) => (await page.locator(selector).boundingBox())!
    const section = await box('#job-conditions')
    const keywords = await box('#keywords')
    const priorities = await box('#top-priority')
    expect(section.y).toBeGreaterThanOrEqual(keywords.y + keywords.height)
    expect(section.y + section.height).toBeLessThanOrEqual(priorities.y)
    expect(section.width).toBeCloseTo(keywords.width, 0)
    await expectNoSidewaysScroll(page)
  })

  test(`long conditions wrap inside the section at ${viewport.width}px`, async ({ context, page }) => {
    await page.setViewportSize(viewport)
    await openResults(context, page, { extractedKeywords: { jobConditions: LONG_CONDITIONS } })
    await expect(conditionList(page).getByRole('listitem')).toHaveText(LONG_CONDITIONS)

    await expectNoSidewaysScroll(page)
    const badges = await conditionList(page).evaluate(list => {
      const bounds = list.getBoundingClientRect()
      return Array.from(list.querySelectorAll('.badge'), badge => {
        const rect = badge.getBoundingClientRect()
        return {
          inside: rect.left >= bounds.left - 0.5 && rect.right <= bounds.right + 0.5,
          cut: badge.scrollWidth > badge.clientWidth,
          height: rect.height,
        }
      })
    })
    expect(badges.map(({ inside, cut }) => ({ inside, cut })))
      .toEqual(LONG_CONDITIONS.map(() => ({ inside: true, cut: false })))
    // The two long ones take more lines than the short one.
    expect(badges[0].height).toBeGreaterThan(badges[2].height * 1.5)
    expect(badges[1].height).toBeGreaterThan(badges[2].height * 1.5)
  })
}

for (const theme of ['light', 'dark']) {
  test(`text contrast is at least 4.5 in the ${theme} theme`, async ({ context, page }) => {
    await page.addInitScript(value => window.localStorage.setItem('theme', value), theme)
    await page.setViewportSize(VIEWPORTS[0])
    await openResults(context, page, { extractedKeywords: { jobConditions: CONDITIONS } })
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
    await expect(conditionList(page)).toBeVisible()

    const texts = page.locator('#job-conditions').locator('h2, p, .badge')
    await expect(texts).toHaveCount(CONDITIONS.length + 2)
    expect(await lowestContrast(texts)).toBeGreaterThanOrEqual(4.5)
  })
}

test('the page rail links to the section and shows how many conditions there are', async ({ context, page }) => {
  await page.setViewportSize(VIEWPORTS[0])
  await openResults(context, page, { extractedKeywords: { jobConditions: CONDITIONS } })
  await expect(page.locator('.results-rail__link > span:first-child'))
    .toHaveText(['Score Breakdown', 'Keywords', TITLE, 'Top Priority', 'Suggestions'])
  const link = page.locator('.results-rail__link[href="#job-conditions"]')
  await expect(link.locator('.results-rail__count')).toHaveText(String(CONDITIONS.length))
  await link.click()
  await expect(page.locator('#job-conditions')).toBeInViewport()
})

test('repeated conditions show once', async ({ context, page }) => {
  await page.setViewportSize(VIEWPORTS[0])
  await openResults(context, page, {
    extractedKeywords: { jobConditions: ['Night shift', 'Lift 50 pounds', ' Night shift ', 'night SHIFT', 'Night shift'] },
  })
  await expect(conditionList(page).getByRole('listitem')).toHaveText(['Night shift', 'Lift 50 pounds'])
  await expect(page.locator('a[href="#job-conditions"] .results-rail__count')).toHaveText('2')
})

test('entries that are not text or are blank are ignored', async ({ context, page }) => {
  await page.setViewportSize(VIEWPORTS[0])
  await openResults(context, page, {
    extractedKeywords: { jobConditions: [42, 'Night shift', null, '', '   ', { text: 'Travel' }, ['Travel'], true] },
  })
  await expect(conditionList(page).getByRole('listitem')).toHaveText(['Night shift'])
  await expect(page.locator('a[href="#job-conditions"] .results-rail__count')).toHaveText('1')
})

const ABSENT: { name: string; extractedKeywords: unknown }[] = [
  { name: 'extractedKeywords is null', extractedKeywords: null },
  { name: 'extractedKeywords is a string', extractedKeywords: 'Night shift' },
  { name: 'there is no jobConditions key', extractedKeywords: { technicalSkills: ['TypeScript'] } },
  { name: 'jobConditions is null', extractedKeywords: { jobConditions: null } },
  { name: 'jobConditions is a string', extractedKeywords: { jobConditions: 'Night shift' } },
  { name: 'jobConditions is an object', extractedKeywords: { jobConditions: { 0: 'Night shift', length: 1 } } },
  { name: 'jobConditions is a number', extractedKeywords: { jobConditions: 3 } },
  { name: 'jobConditions is empty', extractedKeywords: { jobConditions: [] } },
  { name: 'jobConditions has nothing usable', extractedKeywords: { jobConditions: ['', '  ', 7, null] } },
]

for (const { name, extractedKeywords } of ABSENT) {
  test(`the page is the same as without extractedKeywords when ${name}`, async ({ context, page }) => {
    await page.setViewportSize(VIEWPORTS[0])
    const html = () => page.locator('.results-reading-page').innerHTML()

    await openResults(context, page, {})
    await expectNoSection(page)
    await expect(page.locator('.results-rail__link > span:first-child')).toHaveText(RAIL_WITHOUT_CONDITIONS)
    const before = await html()

    await openResults(context, page, { extractedKeywords })
    await expectNoSection(page)
    expect(await html()).toBe(before)
  })
}

test('the public sample has no Job Conditions section', async ({ page }) => {
  await page.setViewportSize(VIEWPORTS[0])
  await page.goto('/sample')
  await expect(page.getByRole('region', { name: 'Sample report' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Top Priority Keywords' })).toBeVisible()
  await expectNoSection(page)
})

test('the demo account has no Job Conditions section', async ({ context, page }) => {
  await page.setViewportSize(VIEWPORTS[0])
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
    await expect(page.getByRole('heading', { name: 'Top Priority Keywords' })).toBeVisible()
    await expectNoSection(page)
  }
  expect(swapped).toBeGreaterThan(0)
})
