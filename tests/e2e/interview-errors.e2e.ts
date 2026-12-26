import { expect, test, type BrowserContext, type Page } from '@playwright/test'

/**
 * What the interview page shows when the backend refuses a request. Microphone and
 * Deepgram are faked: nothing leaves the machine. All text is synthetic.
 */

test.use({
  permissions: ['microphone', 'clipboard-read', 'clipboard-write'],
  launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] },
})

const SESSION_ID = 'qa-session-1'
const STATE = {
  resumeText: 'Synthetic resume of a fictional candidate.',
  jobDescription: 'Synthetic job description for a fictional role.',
  jobTitle: 'QA Engineer @ Northwind Synthetic',
}

type Reply = { status: number; body: unknown }
interface Backend {
  start: Reply
  turn: () => Reply | Promise<Reply>
  transcript: string
  /** Awaited before Deepgram answers with the transcript. */
  transcribing: Promise<void>
  calls: string[]
}

function startReply(timeLimit: number): Reply {
  return { status: 200, body: { sessionId: SESSION_ID, question: 'Tell me about a project.', totalQuestions: 5, timeLimit } }
}

async function openSetup(context: BrowserContext, page: Page, overrides: Partial<Backend>): Promise<Backend> {
  const backend: Backend = {
    start: startReply(1500),
    turn: () => ({ status: 500, body: {} }),
    transcript: 'A synthetic answer.',
    transcribing: Promise.resolve(),
    calls: [],
    ...overrides,
  }
  await context.route(url => url.hostname !== '127.0.0.1', async route => {
    const request = route.request()
    const url = new URL(request.url())
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' } })
    const json = ({ status, body }: Reply) => route.fulfill({
      status, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(body),
    })
    if (url.hostname === 'api.deepgram.com') {
      await backend.transcribing
      return json({ status: 200, body: { results: { channels: [{ alternatives: [{ transcript: backend.transcript }] }] } } })
    }
    if (url.hostname !== 'api.qa.invalid') return route.abort()
    backend.calls.push(`${request.method()} ${url.pathname}`)
    switch (url.pathname) {
      case '/interview/start': return json(backend.start)
      case '/interview/deepgram-token': return json({ status: 200, body: { accessToken: 'qa-synthetic-token', expiresIn: 30 } })
      case '/interview/turn': return json(await backend.turn())
      case '/interview/end': return json({ status: 200, body: { conversation: [], totalDuration: 5, questionCount: 1, assessment: ASSESSMENT } })
      case `/interview/sessions/${SESSION_ID}`: return json({ status: 200, body: SESSION })
      default: return route.abort()
    }
  })
  await context.routeWebSocket(/api\.deepgram\.com/, () => {})
  await page.addInitScript(() => localStorage.setItem('resumematch_tts', 'off'))
  await page.goto('/upload')
  await page.evaluate(usr => {
    const state = { usr, key: 'qa', idx: 1 }
    history.pushState(state, '', '/interview')
    dispatchEvent(new PopStateEvent('popstate', { state }))
  }, STATE)
  await expect(page.getByRole('button', { name: 'Start interview' })).toBeVisible()
  return backend
}

async function openInterview(context: BrowserContext, page: Page, overrides: Partial<Backend>): Promise<Backend> {
  const backend = await openSetup(context, page, overrides)
  await page.getByRole('button', { name: 'Start interview' }).click()
  return backend
}

const ASSESSMENT = {
  overallScore: 50, overallRating: 'Fair', summary: 'Synthetic summary.', categories: [], strengths: [], improvements: [],
}
const SESSION = {
  sessionId: SESSION_ID, status: 'completed', interviewType: 'behavioral', jobTitle: STATE.jobTitle,
  conversation: [{ role: 'interviewer', content: 'Tell me about a project.', timestamp: 1 }],
  totalDuration: 5, createdAt: '2026-01-15T12:00:00Z', timeLimit: 1500, createdAtEpoch: 1768478400, assessment: ASSESSMENT,
}

async function startSpeaking(page: Page): Promise<void> {
  await expect(page.getByText('Tell me about a project.')).toBeVisible()
  await page.keyboard.down('Space')
  await expect(page.getByText('Listening... release to submit')).toBeVisible()
  // One recorder chunk (250 ms cadence), so the batch transcript is requested.
  await page.waitForTimeout(400)
}

test('starting an interview with an over-long job description shows the backend reason', async ({ context, page }) => {
  const reason = 'Job description is too long (25,000 characters). The limit is 20,000.'
  await openInterview(context, page, { start: { status: 400, body: { error: reason } } })
  await expect(page.locator('.interview-error')).toHaveText(reason)
  await expect(page.getByRole('button', { name: 'Start interview' })).toBeEnabled()
})

test('an over-long answer shows the backend reason and the interview goes on', async ({ context, page }) => {
  const reason = 'Answer is too long (10,500 characters). The limit is 10,000.'
  await openInterview(context, page, {
    transcript: 'word '.repeat(2_100).trim(),
    turn: () => ({ status: 400, body: { error: reason } }),
  })
  await startSpeaking(page)
  await page.keyboard.up('Space')
  await expect(page.getByRole('alert')).toHaveText(reason)
  await expect(page.getByText('Hold mic or Space to speak')).toBeVisible()
})

// The last answer when the timer runs out (M11).
const EXPIRED: Reply = { status: 400, body: { error: 'Session time has expired' } }
const LAST_ANSWER = 'My synthetic last answer about a fictional migration.'
const TIME_LIMIT_S = 4

function collectConsole(page: Page): string[] {
  const lines: string[] = []
  page.on('console', message => lines.push(message.text()))
  return lines
}

async function expectUnsavedAnswerOnResults(page: Page, backend: Backend): Promise<void> {
  await page.waitForURL(`**/interview/results/${SESSION_ID}`, { timeout: 15_000 })
  const notice = page.getByRole('alert')
  await expect(notice).toContainText("Your last answer wasn't saved")
  await expect(notice).toContainText(LAST_ANSWER)
  // The interview still ends normally and the report loads.
  await expect(page.getByText('Synthetic summary.')).toBeVisible()
  expect(backend.calls).toContain('POST /interview/end')
  await expect(notice).toContainText(LAST_ANSWER)
}

test('timer ends mid-answer and the submit fails: the report says so and offers the text', async ({ context, page }) => {
  const logs = collectConsole(page)
  const backend = await openInterview(context, page, { start: startReply(TIME_LIMIT_S), transcript: LAST_ANSWER, turn: () => EXPIRED })
  await startSpeaking(page)
  await expectUnsavedAnswerOnResults(page, backend)

  await page.getByRole('button', { name: 'Copy answer' }).click()
  await expect(page.getByRole('button', { name: 'Copied' })).toBeVisible()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(LAST_ANSWER)

  const stored = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]))
  expect(stored).not.toContain(LAST_ANSWER)
  expect(logs.join('\n')).not.toContain(LAST_ANSWER)
})

test('timer ends while the answer is being submitted and the submit fails', async ({ context, page }) => {
  const backend = await openInterview(context, page, {
    start: startReply(TIME_LIMIT_S), transcript: LAST_ANSWER,
    turn: () => new Promise(resolve => setTimeout(() => resolve(EXPIRED), TIME_LIMIT_S * 1000)),
  })
  await startSpeaking(page)
  await page.keyboard.up('Space')
  await expectUnsavedAnswerOnResults(page, backend)
})

test('timer ends while the answer is still being transcribed: it is submitted, and a failure is reported', async ({ context, page }) => {
  let transcribed!: () => void
  const backend = await openInterview(context, page, {
    start: startReply(TIME_LIMIT_S), transcript: LAST_ANSWER, turn: () => EXPIRED,
    transcribing: new Promise(resolve => { transcribed = resolve }),
  })
  await startSpeaking(page)
  await page.keyboard.up('Space')
  await page.waitForTimeout(TIME_LIMIT_S * 1000)
  transcribed()
  await expectUnsavedAnswerOnResults(page, backend)
  expect(backend.calls).toContain('POST /interview/turn')
})

test('a submit refused shortly before the timer ends is still reported', async ({ context, page }) => {
  const backend = await openInterview(context, page, { start: startReply(TIME_LIMIT_S), transcript: LAST_ANSWER, turn: () => EXPIRED })
  await startSpeaking(page)
  await page.keyboard.up('Space')
  await expect(page.getByRole('alert')).toHaveText('Session time has expired')
  await expectUnsavedAnswerOnResults(page, backend)
})

test('timer ends mid-answer and the submit succeeds: no notice', async ({ context, page }) => {
  const backend = await openInterview(context, page, {
    start: startReply(TIME_LIMIT_S), transcript: LAST_ANSWER,
    turn: () => ({ status: 200, body: { question: 'Thank you.', closingKind: 'time_running_out', feedback: null, fillerWords: null } }),
  })
  await startSpeaking(page)
  await page.waitForURL(`**/interview/results/${SESSION_ID}`, { timeout: 15_000 })
  await expect(page.getByText('Synthetic summary.')).toBeVisible()
  expect(backend.calls).toContain('POST /interview/turn')
  await expect(page.getByText(LAST_ANSWER)).toHaveCount(0)
})

// A submit that fails while the interview is still running.
test('a failed submit shows the answer with a copy button until a new answer is saved', async ({ context, page }) => {
  const logs = collectConsole(page)
  let turns = 0
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const backend = await openInterview(context, page, {
    transcript: LAST_ANSWER,
    turn: async () => {
      if (++turns === 1) return { status: 500, body: {} }
      await held
      return { status: 200, body: { question: 'What happened next?', closingKind: null, feedback: null, fillerWords: null } }
    },
  })
  const notice = page.getByRole('status').filter({ hasText: "Your last answer wasn't saved" })
  await startSpeaking(page)
  await expect(notice).toHaveCount(0)
  await page.keyboard.up('Space')

  await expect(page.getByRole('alert')).toHaveText('Could not get the next question. Please try again.')
  await expect(notice).toContainText(LAST_ANSWER)
  await notice.getByRole('button', { name: 'Copy answer' }).click()
  await expect(notice.getByRole('button', { name: 'Copied' })).toBeVisible()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(LAST_ANSWER)
  expect(await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]))).not.toContain(LAST_ANSWER)

  // Still there while the second attempt is recorded and sent; gone once it is saved.
  backend.transcript = 'A second synthetic answer.'
  await startSpeaking(page)
  await expect(notice).toContainText(LAST_ANSWER)
  await page.keyboard.up('Space')
  await expect(page.getByText('Processing your answer...')).toBeVisible()
  await expect(notice).toContainText(LAST_ANSWER)
  release()
  await expect(page.getByText('What happened next?')).toBeVisible()
  await expect(notice).toHaveCount(0)
  expect(logs.join('\n')).not.toContain(LAST_ANSWER)

  // The saved answer cleared it for the results page as well.
  await page.getByRole('button', { name: 'End interview' }).click()
  await page.waitForURL(`**/interview/results/${SESSION_ID}`)
  await expect(page.getByText('Synthetic summary.')).toBeVisible()
  await expect(page.getByText("Your last answer wasn't saved")).toHaveCount(0)
})

test('a second failed submit replaces the text in the notice', async ({ context, page }) => {
  const backend = await openInterview(context, page, { transcript: LAST_ANSWER })
  const notice = page.getByRole('status').filter({ hasText: "Your last answer wasn't saved" })
  await startSpeaking(page)
  await page.keyboard.up('Space')
  await expect(notice).toContainText(LAST_ANSWER)

  backend.transcript = 'A second synthetic answer.'
  await startSpeaking(page)
  await page.keyboard.up('Space')
  await expect(notice).toContainText('A second synthetic answer.')
  await expect(notice).not.toContainText(LAST_ANSWER)
})

test('on the setup page Space presses the focused button', async ({ context, page }) => {
  const backend = await openSetup(context, page, {})
  const format = page.locator('.interview-setup__toggle').getByRole('button', { pressed: false }).first()
  const label = (await format.textContent()) ?? ''
  const same = page.locator('.interview-setup__toggle').getByRole('button').filter({ hasText: label })
  await same.focus()
  await page.keyboard.press('Space')
  await expect(same).toHaveAttribute('aria-pressed', 'true')

  await page.getByRole('button', { name: 'Start interview' }).focus()
  await page.keyboard.press('Space')
  await expect(page.getByText('Tell me about a project.')).toBeVisible()
  expect(backend.calls.filter(call => call === 'POST /interview/start')).toHaveLength(1)
})

test('during the interview Space records even when a button has focus', async ({ context, page }) => {
  const backend = await openInterview(context, page, {
    turn: () => ({ status: 200, body: { question: 'What happened next?', closingKind: null, feedback: null, fillerWords: null } }),
  })
  await expect(page.getByText('Tell me about a project.')).toBeVisible()
  await page.getByRole('button', { name: 'End interview' }).focus()
  await startSpeaking(page)
  await page.keyboard.up('Space')
  await expect(page.getByText('What happened next?')).toBeVisible()
  expect(backend.calls).toContain('POST /interview/turn')
  expect(backend.calls).not.toContain('POST /interview/end')
})
