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
  /** Ids whose detail has no assessment yet. */
  unscored: Set<string>
  /** Ids answered only by release(). null: every id. */
  holding: Set<string> | null
  /** The list is refused while true. */
  listFailing: boolean
  /** When set, list requests are answered only after it resolves. */
  listGate: Promise<void> | null
  listCalls: number
  detailCalls: string[]
  inFlight: number
  maxInFlight: number
  release: (count?: number) => void
}

async function install(context: BrowserContext, overrides: Partial<Backend> = {}): Promise<Backend> {
  const waiting: (() => void)[] = []
  const backend: Backend = {
    sessions: sessions(30), failing: new Set(), unscored: new Set(), holding: new Set(),
    listFailing: false, listGate: null,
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
      await backend.listGate
      // The page may be gone by the time a held request is answered.
      return (backend.listFailing ? json(500, {}) : json(200, { sessions: backend.sessions })).catch(() => {})
    }
    if (!pathname.startsWith(`${LIST}/`)) return json(200, [])
    const id = pathname.slice(LIST.length + 1)
    backend.detailCalls.push(id)
    backend.maxInFlight = Math.max(backend.maxInFlight, ++backend.inFlight)
    if (backend.holding === null || backend.holding.has(id)) await new Promise<void>(resolve => waiting.push(resolve))
    else await new Promise(resolve => setTimeout(resolve, 20))
    backend.inFlight--
    // The page may be gone by the time a held request is answered.
    return (backend.failing.has(id) ? json(500, {}) : json(200, backend.unscored.has(id) ? { ...detail(id), assessment: null } : detail(id))).catch(() => {})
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

// An interview that ends while the page is open: one request for its score, then five retries.
const SCORE_REQUESTS = 6
const callsFor = (backend: Backend, i: number) => backend.detailCalls.filter(id => id === `qa-${i}`).length

/** Runs the next poll on a page whose clock is installed. */
async function nextPoll(page: Page, backend: Backend) {
  const before = backend.listCalls
  // Let the page finish the round and set its timer before moving the clock.
  await page.waitForTimeout(100)
  await page.clock.runFor(3_100)
  await expect.poll(() => backend.listCalls).toBe(before + 1)
  await page.waitForTimeout(100)
}

test('an interview that ends while the page is open gets its score and joins the average', async ({ context, page }) => {
  const backend = await install(context, { sessions: sessions(3, [0]), unscored: new Set(['qa-0']) })
  await open(page)
  await expect(average(page).locator('.ih-stat__value')).toHaveText(String(mean([1, 2])))
  await expect(row(page, 0)).toContainText('In progress')
  await expect(row(page, 0).locator('.ih-row__ring-value')).toHaveCount(0)

  backend.unscored.clear()
  backend.sessions = sessions(3)
  await expect(row(page, 0)).toContainText('Completed', { timeout: 6_000 })
  await expect(row(page, 0).locator('.ih-row__ring-value')).toContainText(String(scoreOf('qa-0')))
  await expect(average(page).locator('.ih-stat__value')).toHaveText(String(mean([0, 1, 2])))
  const { listCalls } = backend
  await page.waitForTimeout(3_500)
  expect(backend.listCalls).toBe(listCalls)
  expect([0, 1, 2].map(i => callsFor(backend, i))).toEqual([2, 1, 1])
})

test('a score written after the status is picked up by a later poll', async ({ context, page }) => {
  await page.clock.install()
  const backend = await install(context, { sessions: sessions(3, [0]), unscored: new Set(['qa-0']) })
  await open(page)
  await expect(average(page).locator('.ih-stat__value')).toHaveText(String(mean([1, 2])))
  backend.sessions = sessions(3)
  for (let request = 1; request < SCORE_REQUESTS; request++) {
    await nextPoll(page, backend)
    expect(callsFor(backend, 0)).toBe(1 + request)
    await expect(row(page, 0)).toContainText('Completed')
    await expect(row(page, 0).locator('.ih-row__ring-value')).toHaveCount(0)
    await expect(average(page).locator('.ih-stat__value')).toHaveText(String(mean([1, 2])))
  }
  // The last retry finds it.
  backend.unscored.clear()
  await nextPoll(page, backend)
  await expect(row(page, 0).locator('.ih-row__ring-value')).toContainText(String(scoreOf('qa-0')))
  await expect(average(page).locator('.ih-stat__value')).toHaveText(String(mean([0, 1, 2])))
  const { listCalls } = backend
  await page.clock.runFor(30_000)
  await page.waitForTimeout(100)
  expect(backend.listCalls).toBe(listCalls)
})

for (const reason of ['has no score', 'is refused'] as const) {
  for (const other of ['nothing else is in progress', 'another interview keeps the polling going'] as const) {
    test(`a detail that always ${reason} is asked for six times at most when ${other}`, async ({ context, page }) => {
      await page.clock.install()
      const active = other.startsWith('another') ? [1] : []
      const backend = await install(context, { sessions: sessions(3, [0, ...active]), unscored: new Set(['qa-0']) })
      await open(page)
      await expect(average(page).locator('.ih-stat__value')).toHaveText(String(mean([1, 2])))
      if (reason === 'is refused') backend.failing.add('qa-0')
      backend.sessions = sessions(3, active)
      for (let request = 1; request <= SCORE_REQUESTS; request++) {
        await nextPoll(page, backend)
        expect(callsFor(backend, 0)).toBe(1 + request)
      }
      const { listCalls } = backend
      if (active.length > 0) {
        for (let poll = 0; poll < 3; poll++) await nextPoll(page, backend)
      } else {
        await page.clock.runFor(30_000)
        await page.waitForTimeout(100)
        expect(backend.listCalls).toBe(listCalls)
      }
      expect([0, 1, 2].map(i => callsFor(backend, i))).toEqual([1 + SCORE_REQUESTS, 1, 1])
      await expect(row(page, 0)).toContainText('Completed')
      await expect(row(page, 0).locator('.ih-row__ring-value')).toHaveCount(0)
    })
  }
}

test('an interview that had already ended without a score is not asked for again', async ({ context, page }) => {
  await page.clock.install()
  const backend = await install(context, { sessions: sessions(3, [0]), unscored: new Set(['qa-1']) })
  await open(page)
  await expect(average(page).locator('.ih-stat__value')).toHaveText(String(mean([0, 2])))
  for (let poll = 0; poll < 3; poll++) await nextPoll(page, backend)
  expect(callsFor(backend, 1)).toBe(1)
})

test('scores of interviews that end together load five at a time, without overlapping polls, and stop on leaving', async ({ context, page }) => {
  const ending = [0, 1, 2, 3, 4, 5, 6]
  const ids = ending.map(i => `qa-${i}`)
  const backend = await install(context, { sessions: sessions(8, ending), unscored: new Set(ids) })
  await open(page)
  await expect(average(page).locator('.ih-stat__value')).toHaveText(String(mean([7])))
  const before = backend.detailCalls.length
  backend.holding = new Set(ids)
  backend.sessions = sessions(8)
  await expect.poll(() => backend.inFlight, { timeout: 6_000 }).toBe(MAX_DETAIL_REQUESTS)
  const { listCalls } = backend
  await page.waitForTimeout(3_500)
  expect(backend.listCalls).toBe(listCalls)
  expect(backend.detailCalls).toHaveLength(before + MAX_DETAIL_REQUESTS)

  await page.getByRole('link', { name: 'New interview' }).click()
  await page.waitForURL('**/history')
  await expect(page.getByRole('heading', { name: 'Interview Sessions' })).toHaveCount(0)
  backend.release()
  await page.waitForTimeout(3_500)
  expect(backend.detailCalls).toHaveLength(before + MAX_DETAIL_REQUESTS)
  expect(backend.listCalls).toBe(listCalls)
  expect(backend.maxInFlight).toBe(MAX_DETAIL_REQUESTS)
})

const LOAD_ERROR = 'Could not load your interview sessions. Refresh the page to try again.'

test('a failed poll keeps the list and scores, and the next one updates status and score', async ({ context, page }) => {
  await page.clock.install()
  const backend = await install(context, { sessions: sessions(3, [0]), unscored: new Set(['qa-0']) })
  await open(page)
  await expect(average(page).locator('.ih-stat__value')).toHaveText(String(mean([1, 2])))

  backend.listFailing = true
  await nextPoll(page, backend)
  await expect(page.locator('.ih-row')).toHaveCount(3)
  await expect(page.locator('.ih-row__ring-value')).toHaveCount(2)
  await expect(average(page).locator('.ih-stat__value')).toHaveText(String(mean([1, 2])))
  await expect(page.locator('.ih-error')).toHaveCount(0)
  await expect(page.getByText(LOAD_ERROR)).toHaveCount(0)

  backend.listFailing = false
  backend.unscored.clear()
  backend.sessions = sessions(3)
  await nextPoll(page, backend)
  await expect(row(page, 0)).toContainText('Completed')
  await expect(row(page, 0).locator('.ih-row__ring-value')).toContainText(String(scoreOf('qa-0')))
  await expect(average(page).locator('.ih-stat__value')).toHaveText(String(mean([0, 1, 2])))
})

test('polls that keep failing stop after 40, with the list still there and no error', async ({ context, page }) => {
  await page.clock.install()
  const backend = await install(context, { sessions: sessions(3, [0]) })
  await open(page)
  await expect(average(page).locator('.ih-stat__value')).toHaveText(String(mean([0, 1, 2])))
  backend.listFailing = true
  for (let poll = 1; poll <= 40; poll++) await nextPoll(page, backend)
  await page.clock.runFor(30_000)
  await page.waitForTimeout(100)
  expect(backend.listCalls).toBe(41)
  expect(backend.detailCalls).toHaveLength(3)
  await expect(page.locator('.ih-row')).toHaveCount(3)
  await expect(page.locator('.ih-row__ring-value')).toHaveCount(3)
  await expect(average(page).locator('.ih-stat__value')).toHaveText(String(mean([0, 1, 2])))
  await expect(page.locator('.ih-error')).toHaveCount(0)
})

test('a failed first load shows the error and does not poll', async ({ context, page }) => {
  await page.clock.install()
  const backend = await install(context, { listFailing: true })
  await open(page)
  await expect(page.locator('.ih-error')).toHaveText(LOAD_ERROR)
  await page.clock.runFor(30_000)
  await page.waitForTimeout(100)
  expect(backend.listCalls).toBe(1)
  expect(backend.detailCalls).toHaveLength(0)
})

for (const when of ['after a poll failed', 'while a poll that then fails is in flight'] as const) {
  test(`leaving the page ${when} stops the polling`, async ({ context, page }) => {
    await page.clock.install()
    const backend = await install(context, { sessions: sessions(3, [0]) })
    await open(page)
    await expect(average(page)).toBeVisible()
    backend.listFailing = true
    let answer = () => {}
    if (when.startsWith('while')) backend.listGate = new Promise<void>(resolve => { answer = resolve })
    await nextPoll(page, backend)
    await page.getByRole('link', { name: 'New interview' }).click()
    await page.waitForURL('**/history')
    await expect(page.getByRole('heading', { name: 'Interview Sessions' })).toHaveCount(0)
    answer()
    await page.waitForTimeout(300)
    await page.clock.runFor(30_000)
    await page.waitForTimeout(100)
    expect(backend.listCalls).toBe(2)
  })
}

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
