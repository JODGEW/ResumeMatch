import { expect, test, type BrowserContext, type Page } from '@playwright/test'

/** The one ⓘ popover, driven where the interview report uses it. Synthetic data only. */

const SESSION_ID = 'qa-session-1'

const SESSION = {
  sessionId: SESSION_ID,
  status: 'completed',
  interviewType: 'behavioral',
  jobTitle: 'Synthetic Engineer @ Example Co',
  jobDescription: 'Synthetic job description.',
  resumeText: 'Synthetic resume.',
  questionCount: 1,
  startedAt: '2026-01-05T15:00:00Z',
  completedAt: '2026-01-05T15:10:00Z',
  transcript: [
    { role: 'interviewer', content: 'What did you build?' },
    { role: 'candidate', content: 'A synthetic service.' },
  ],
  assessment: {
    overallScore: 75,
    overallRating: 'Good',
    summary: 'A synthetic summary.',
    categories: [{ name: 'Communication Structure', score: 75, weight: 20, comment: 'Clear.' }],
    strengths: ['Clear structure.'],
    improvements: ['Add numbers.'],
  },
}

async function openReport(context: BrowserContext, page: Page): Promise<void> {
  await context.route(url => url.hostname !== '127.0.0.1', route => {
    const url = new URL(route.request().url())
    if (url.hostname !== 'api.qa.invalid') return route.abort()
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' },
      body: JSON.stringify(SESSION),
    })
  })
  await page.goto(`/interview/results/${SESSION_ID}`)
}

const trigger = (page: Page) => page.getByRole('button', { name: 'About scoring' })
const panel = (page: Page) => page.getByRole('dialog', { name: 'About scoring' })

test('a click opens it, moves focus in and shows the details', async ({ context, page }) => {
  await openReport(context, page)
  await expect(trigger(page)).toHaveAttribute('aria-expanded', 'false')
  await expect(panel(page)).toHaveCount(0)

  await trigger(page).click()
  await expect(panel(page)).toBeVisible()
  await expect(panel(page)).toBeFocused()
  await expect(trigger(page)).toHaveAttribute('aria-expanded', 'true')
  await expect(panel(page).getByRole('listitem')).toHaveCount(5)
  await expect(panel(page)).toContainText('not a hiring decision')

  await trigger(page).click()
  await expect(panel(page)).toHaveCount(0)
})

for (const key of ['Enter', 'Space']) {
  test(`${key} opens it, Escape closes it and focus returns to the button`, async ({ context, page }) => {
    await openReport(context, page)
    await trigger(page).focus()
    await page.keyboard.press(key)
    await expect(panel(page)).toBeFocused()

    await page.keyboard.press('Escape')
    await expect(panel(page)).toHaveCount(0)
    await expect(trigger(page)).toBeFocused()
  })
}

test('a click outside closes it, a click inside does not', async ({ context, page }) => {
  await openReport(context, page)
  await trigger(page).click()
  await panel(page).getByRole('listitem').first().click()
  await expect(panel(page)).toBeVisible()

  await page.getByRole('heading', { level: 1 }).click()
  await expect(panel(page)).toHaveCount(0)
})

test('tabbing past it closes it', async ({ context, page }) => {
  await openReport(context, page)
  await trigger(page).click()
  await page.keyboard.press('Shift+Tab')
  await expect(trigger(page)).toBeFocused()
  await expect(panel(page)).toBeVisible()
  await page.keyboard.press('Shift+Tab')
  await expect(panel(page)).toHaveCount(0)
})

test('it stays inside a phone screen', async ({ context, page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await openReport(context, page)
  await trigger(page).click()
  const box = (await panel(page).boundingBox())!
  expect(box.x).toBeGreaterThanOrEqual(0)
  expect(box.x + box.width).toBeLessThanOrEqual(390)
  expect(box.y).toBeGreaterThanOrEqual(0)
  expect(box.y + box.height).toBeLessThanOrEqual(844)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
})

test('Space opens it on the interview setup page, which cancels Space elsewhere', async ({ context, page }) => {
  await page.addInitScript(() => {
    navigator.mediaDevices.enumerateDevices = async () =>
      [{ deviceId: 'default', kind: 'audioinput', label: 'Synthetic Bluetooth Mic', groupId: '' }] as MediaDeviceInfo[]
  })
  await openReport(context, page)
  await page.goto('/upload')
  await page.evaluate(() => {
    const state = { usr: { resumeText: 'Synthetic.', jobDescription: 'Synthetic.', startFresh: true }, key: 'qa', idx: 1 }
    history.pushState(state, '', '/interview')
    dispatchEvent(new PopStateEvent('popstate', { state }))
  })
  const button = page.getByRole('button', { name: 'About Bluetooth microphones' })
  await button.focus()
  await page.keyboard.press('Space')
  await expect(page.getByRole('dialog', { name: 'About Bluetooth microphones' })).toBeVisible()
})
