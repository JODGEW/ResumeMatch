import { expect, test, type BrowserContext, type Page } from '@playwright/test'

/**
 * The Interview Sessions list: details load a few at a time behind a list that is
 * already on screen. All sessions are synthetic.
 */

const MAX_DETAIL_REQUESTS = 5
const LIST = '/interview/sessions'

interface Session { sessionId: string; status: 'active' | 'completed' }

function sessions(count: number, active: number[] = []): Session[] {
  return Array.from({ length: count }, (_, i) => ({
    sessionId: `qa-${i}`,
    status: active.includes(i) ? 'active' : 'completed',
    interviewType: 'behavioral',
    roleName: `Synthetic Role ${i}`,
    companyName: 'Northwind Synthetic',
    fileName: 'synthetic-resume.pdf',
    questionCount: 9,
    totalDuration: 600,
    createdAt: new Date(Date.UTC(2026, 0, 15, 12, 59 - i)).toISOString(),
    completedAt: '2026-01-15T13:00:00Z',
  }))
}

const scoreOf = (id: string) => 40 + Number(id.slice(3))

function detail(id: string) {
  return {
    sessionId: id,
    status: 'completed',
    conversation: [1, 2, 3].map(n => ({ role: 'interviewer', content: `Synthetic question ${n}?`, timestamp: n })),
    assessment: { overallScore: scoreOf(id), overallRating: 'Good', summary: '', categories: [], strengths: [], improvements: [] },
  }
}

interface Backend {
  sessions: Session[]
  /** Ids whose detail is refused. */
  failing: Set<string>
  /** Ids answered only by release(). null: every id. */
  holding: Set<string> | null
  listCalls: number
  detailCalls: string[]
  inFlight: number
  maxInFlight: number
  release: (count?: number) => void
}

async function install(context: BrowserContext, overrides: Partial<Backend> = {}): Promise<Backend> {
  const waiting: (() => void)[] = []
  const backend: Backend = {
    sessions: sessions(30), failing: new Set(), holding: new Set(),
    listCalls: 0, detailCalls: [], inFlight: 0, maxInFlight: 0,
    release: (count = waiting.length) => waiting.splice(0, count).forEach(answer => answer()),
    ...overrides,
  }
  await context.route('https://fonts.googleapis.com/**', route => route.fulfill({ status: 200, contentType: 'text/css', body: '' }))
  await context.route('https://api.qa.invalid/**', async route => {
    const { pathname } = new URL(route.request().url())
    const json = (status: number, body: unknown) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
    if (pathname === LIST) {
      backend.listCalls++
      return json(200, { sessions: backend.sessions })
    }
    if (!pathname.startsWith(`${LIST}/`)) return json(200, [])
    const id = pathname.slice(LIST.length + 1)
    backend.detailCalls.push(id)
    backend.maxInFlight = Math.max(backend.maxInFlight, ++backend.inFlight)
    if (backend.holding === null || backend.holding.has(id)) await new Promise<void>(resolve => waiting.push(resolve))
    else await new Promise(resolve => setTimeout(resolve, 20))
    backend.inFlight--
    // The page may be gone by the time a held request is answered.
    return (backend.failing.has(id) ? json(500, {}) : json(200, detail(id))).catch(() => {})
  })
  return backend
}

const open = (page: Page) => page.goto('/interview/history')
const row = (page: Page, i: number) => page.locator(`a[href="/interview/results/qa-${i}"]`)
const average = (page: Page) => page.locator('.ih-stat').filter({ hasText: 'avg interview score' })
const mean = (ids: number[]) => Math.round(ids.reduce((sum, i) => sum + scoreOf(`qa-${i}`), 0) / ids.length)
const ALL = Array.from({ length: 30 }, (_, i) => i)

test('the list shows before any detail; details fill in, at most five at a time; the average comes last', async ({ context, page }) => {
  const backend = await install(context, { holding: null })
  await open(page)
  await expect(page.locator('.ih-row')).toHaveCount(30)
  await expect(page.locator('.ih-stats')).toContainText('30')
  await expect(page.locator('.ih-row__ring-value')).toHaveCount(0)
  await expect(page.getByText(/\d+ questions?$/)).toHaveCount(0)
  await page.waitForTimeout(300)
  expect(backend.detailCalls).toHaveLength(MAX_DETAIL_REQUESTS)

  for (let done = 1; done <= 30; done++) {
    await expect(average(page)).toHaveCount(0)
    await expect.poll(() => backend.inFlight).toBe(Math.min(MAX_DETAIL_REQUESTS, 31 - done))
    backend.release(1)
    await expect(page.locator('.ih-row__ring-value')).toHaveCount(done)
  }
  await expect(average(page).locator('.ih-stat__value')).toHaveText(String(mean(ALL)))
  await expect(page.getByText('3 questions', { exact: true })).toHaveCount(30)
  expect(backend.maxInFlight).toBe(MAX_DETAIL_REQUESTS)
  expect([...backend.detailCalls].sort()).toEqual(backend.sessions.map(s => s.sessionId).sort())
})

test('failed details affect only their own rows and stay out of the average', async ({ context, page }) => {
  const failed = [0, 7, 29]
  const backend = await install(context, { failing: new Set(failed.map(i => `qa-${i}`)) })
  await open(page)
  const loaded = ALL.filter(i => !failed.includes(i))
  await expect(average(page).locator('.ih-stat__value')).toHaveText(String(mean(loaded)))
  for (const i of failed) {
    await expect(row(page, i)).toContainText(`Synthetic Role ${i}`)
    await expect(row(page, i).locator('.ih-row__ring-value')).toHaveCount(0)
    // The count from the list stands in.
    await expect(row(page, i)).toContainText('9 questions')
  }
  await expect(page.locator('.ih-row__ring-value')).toHaveCount(27)
  await expect(page.getByRole('alert')).toHaveCount(0)
  expect(backend.maxInFlight).toBeLessThanOrEqual(MAX_DETAIL_REQUESTS)
  expect(backend.detailCalls).toHaveLength(30)
})

test('leaving the page stops the remaining requests', async ({ context, page }) => {
  const backend = await install(context, { holding: null, sessions: sessions(30, [0]) })
  await open(page)
  await expect.poll(() => backend.inFlight).toBeGreaterThanOrEqual(MAX_DETAIL_REQUESTS)
  await page.getByRole('link', { name: 'New interview' }).click()
  await page.waitForURL('**/history')
  await expect(page.getByRole('heading', { name: 'Interview Sessions' })).toHaveCount(0)
  backend.release()
  // Longer than one poll interval.
  await page.waitForTimeout(3_500)
  expect(backend.detailCalls).toHaveLength(MAX_DETAIL_REQUESTS)
  expect(backend.listCalls).toBe(1)
})

test('polling asks again only for missing details, keeps the average and never overlaps rounds', async ({ context, page }) => {
  const backend = await install(context, { sessions: sessions(30, [0]), failing: new Set(['qa-4']), holding: new Set(['qa-9']) })
  await open(page)
  await expect(page.locator('.ih-row__ring-value')).toHaveCount(28)
  // One detail of the first round is still open: no new round, no average.
  await page.waitForTimeout(3_500)
  expect(backend.listCalls).toBe(1)
  await expect(average(page)).toHaveCount(0)
  backend.holding = new Set(['qa-4'])
  backend.release()
  const first = String(mean(ALL.filter(i => i !== 4)))
  await expect(average(page).locator('.ih-stat__value')).toHaveText(first)

  // The next round retries the failed one only; the number stays meanwhile.
  await expect.poll(() => backend.listCalls, { timeout: 6_000 }).toBe(2)
  await expect.poll(() => backend.inFlight).toBe(1)
  await expect(average(page).locator('.ih-stat__value')).toHaveText(first)
  await page.waitForTimeout(3_500)
  expect(backend.listCalls).toBe(2)
  backend.failing.clear()
  backend.release()
  await expect(average(page).locator('.ih-stat__value')).toHaveText(String(mean(ALL)))

  await expect.poll(() => backend.listCalls, { timeout: 6_000 }).toBe(3)
  const calls = (id: string) => backend.detailCalls.filter(c => c === id).length
  for (const { sessionId } of backend.sessions) expect(calls(sessionId)).toBe(sessionId === 'qa-4' ? 2 : 1)
  expect(backend.maxInFlight).toBeLessThanOrEqual(MAX_DETAIL_REQUESTS)

  // The interview ends: the row flips and polling stops.
  backend.sessions = sessions(30)
  await expect(row(page, 0)).toContainText('Completed', { timeout: 6_000 })
  const listCalls = backend.listCalls
  await page.waitForTimeout(3_500)
  expect(backend.listCalls).toBe(listCalls)
})

test('an interview that stays active is polled every 3 seconds, 40 times at most', async ({ context, page }) => {
  await page.clock.install()
  const backend = await install(context, { sessions: sessions(1, [0]) })
  await open(page)
  await expect(average(page)).toBeVisible()
  for (let poll = 1; poll <= 40; poll++) {
    // Let the page finish the round and set its timer before moving the clock.
    await page.waitForTimeout(40)
    await page.clock.runFor(2_900)
    expect(backend.listCalls).toBe(poll)
    await page.clock.runFor(200)
    await expect.poll(() => backend.listCalls).toBe(poll + 1)
  }
  await page.waitForTimeout(40)
  await page.clock.runFor(30_000)
  expect(backend.listCalls).toBe(41)
  expect(backend.detailCalls).toHaveLength(1)
})

test('the demo account shows the sample session and calls no interview endpoint', async ({ context, page }) => {
  const backend = await install(context)
  // The QA build signs in dev@example.com; the demo is recognised by its email only.
  await context.route(/127\.0\.0\.1:4173\/assets\/.*\.js$/, async route => {
    const response = await route.fetch()
    await route.fulfill({ response, body: (await response.text()).replaceAll('dev@example.com', 'demo123@resumeapp.com') })
  })
  await open(page)
  await expect(page.locator('.ih-row')).toHaveCount(1)
  await expect(page.locator('.ih-row__ring-value')).toContainText('77')
  await expect(page.locator('.ih-row__rating')).toHaveText('Good')
  await expect(page.locator('.ih-row')).toContainText(/\d+ questions/)
  await expect(average(page).locator('.ih-stat__value')).toHaveText('77')
  expect(backend.listCalls + backend.detailCalls.length).toBe(0)
})
