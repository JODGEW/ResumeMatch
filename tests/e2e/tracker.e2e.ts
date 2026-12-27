import { readFileSync } from 'node:fs'

import { expect, test, type BrowserContext, type Locator, type Page, type Route } from '@playwright/test'

import { buildSampleData, type Application } from '../../src/types/tracker'

type ApiApplication = Omit<Application, 'id'> & { applicationId: string }
type Write = { method: string; path: string; body: unknown }

const STAGE_LABELS: Record<Application['applicationStatus'], string> = {
  not_applied: 'Not Applied',
  applied: 'Applied',
  screening: 'Screening',
  interviewing: 'Interviewing',
  offer: 'Offer',
  rejected: 'Rejected',
}

// Synthetic records from src/types/tracker.ts (the demo account's sample data).
const FIXTURE = buildSampleData()

function toApi({ id, ...rest }: Application): ApiApplication {
  return { ...rest, applicationId: id }
}

function byStatus(status: Application['applicationStatus']): number {
  return FIXTURE.filter(app => app.applicationStatus === status).length
}

async function installTrackerRoutes(context: BrowserContext, apps = FIXTURE): Promise<Write[]> {
  const writes: Write[] = []
  await context.route('https://fonts.googleapis.com/**', route => route.fulfill({
    status: 200,
    contentType: 'text/css; charset=utf-8',
    body: '',
  }))
  await context.route('https://api.qa.invalid/**', route => {
    const request = route.request()
    const method = request.method()
    const url = new URL(request.url())
    const json = (body: unknown) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })

    if (url.pathname === '/applications' && method === 'GET') {
      return json({ applications: apps.map(toApi), count: apps.length })
    }
    if (url.pathname.startsWith('/applications') && ['PUT', 'POST', 'DELETE'].includes(method)) {
      const body = request.postData() ? request.postDataJSON() : null
      writes.push({ method, path: url.pathname, body })
      if (method === 'POST') return json({ applicationId: 'qa-created-1', message: 'Application created' })
      if (method === 'DELETE') return json({ message: 'Application deleted' })
      const id = url.pathname.split('/').pop()
      const existing = FIXTURE.find(app => app.id === id)
      return json({
        message: 'Application updated',
        application: { ...(existing ? toApi(existing) : { applicationId: id }), ...(body as object) },
      })
    }
    return json([])
  })
  return writes
}

async function openTracker(context: BrowserContext, page: Page, apps = FIXTURE): Promise<Write[]> {
  const writes = await installTrackerRoutes(context, apps)
  await page.goto('/tracker')
  await expect(page.getByRole('heading', { name: 'Outreach Tracker' })).toBeVisible()
  await expect(page.getByText(apps[0].companyName, { exact: true })).toBeVisible()
  return writes
}

/** The list row (role=button, aria-expanded) that carries this company name. */
function row(page: Page, companyName: string): Locator {
  return page.getByRole('button').filter({ has: page.getByText(companyName, { exact: true }) })
}

test('list renders every fixture row with its application stage', async ({ context, page }) => {
  await openTracker(context, page)
  for (const app of FIXTURE) {
    const appRow = row(page, app.companyName)
    await expect(appRow).toHaveCount(1)
    await expect(appRow.getByText(STAGE_LABELS[app.applicationStatus], { exact: true })).toBeVisible()
  }
})

test('expanding a row shows the outreach score and Edit / Delete', async ({ context, page }) => {
  await openTracker(context, page)
  const app = FIXTURE[0]
  const appRow = row(page, app.companyName)
  await appRow.getByRole('button', { name: 'Show details' }).click()
  await expect(appRow).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByText('Outreach score', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Edit', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Delete', exact: true })).toBeVisible()
})

test('Offer quick action sends one PUT with applicationStatus offer and updates the row', async ({ context, page }) => {
  const writes = await openTracker(context, page)
  // getQuickActions offers "Offer" only for an interviewing application whose outreach is finished.
  const app = FIXTURE.find(a => a.applicationStatus === 'interviewing' && ['replied', 'no_response', 'skipped'].includes(a.outreachStatus))
  if (!app) throw new Error('fixture has no application with an Offer quick action')
  const appRow = row(page, app.companyName)
  await expect(appRow.getByText('Interviewing', { exact: true })).toBeVisible()

  await appRow.getByRole('button', { name: 'Offer', exact: true }).click()

  await expect.poll(() => writes.length).toBeGreaterThan(0)
  expect(writes).toHaveLength(1)
  expect(writes[0].method).toBe('PUT')
  expect(writes[0].path).toBe(`/applications/${app.id}`)
  expect(writes[0].body).toMatchObject({ applicationStatus: 'offer' })
  // The stage word, not the (now removed) Offer quick action button.
  await expect(appRow.getByText('Offer', { exact: true }).and(page.locator(':not(button)'))).toBeVisible()
  await expect(appRow.getByRole('button', { name: 'Offer', exact: true })).toHaveCount(0)
})

test('board shows six columns with fixture counts and a card click opens its edit dialog', async ({ context, page }) => {
  const writes = await openTracker(context, page)
  await page.getByRole('button', { name: 'Board', exact: true }).click()

  // A column header reads "<label><count>"; the filter chips are buttons, so they are excluded.
  const headers = page.getByText(/^(Not Applied|Applied|Screening|Interviewing|Offer|Rejected)\s*\d+$/)
    .and(page.locator(':not(button)'))
  await expect(headers).toHaveCount(6)
  for (const [status, label] of Object.entries(STAGE_LABELS) as [Application['applicationStatus'], string][]) {
    await expect(headers.filter({ hasText: new RegExp(`^${label}\\s*${byStatus(status)}$`) })).toHaveCount(1)
  }

  const app = FIXTURE.find(a => a.applicationStatus === 'screening') ?? FIXTURE[0]
  await page.getByText(app.companyName, { exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Edit Application' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByLabel('Company name')).toHaveValue(app.companyName)
  await expect(dialog.getByLabel('Role title')).toHaveValue(app.roleTitle)
  expect(writes).toHaveLength(0)
})

test('Delete in the detail view sends one DELETE and removes the row', async ({ context, page }) => {
  const writes = await openTracker(context, page)
  const app = FIXTURE[2]
  const appRow = row(page, app.companyName)
  await appRow.getByRole('button', { name: 'Show details' }).click()
  await page.getByRole('button', { name: 'Delete', exact: true }).click()

  const confirm = page.getByRole('dialog', { name: 'Delete application?' })
  await expect(confirm).toBeVisible()
  await confirm.getByRole('button', { name: 'Delete', exact: true }).click()

  await expect(page.getByText(app.companyName, { exact: true })).toHaveCount(0)
  await expect.poll(() => writes.length).toBeGreaterThan(0)
  expect(writes).toEqual([{ method: 'DELETE', path: `/applications/${app.id}`, body: null }])
})

test('Outreach view: the first row title button opens the edit dialog from the keyboard', async ({ context, page }) => {
  const writes = await openTracker(context, page)
  await page.getByRole('button', { name: 'Outreach', exact: true }).click()

  const title = page.locator('.outreach-queue__title-btn').first()
  await expect(title).toBeVisible()
  const company = (await title.locator('.outreach-queue__company').textContent()) ?? ''
  const app = FIXTURE.find(a => a.companyName === company)
  if (!app) throw new Error(`no fixture application for ${company}`)

  await title.focus()
  await expect(title).toBeFocused()
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog', { name: 'Edit Application' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByLabel('Company name')).toHaveValue(app.companyName)
  expect(writes).toHaveLength(0)
})

test('Board view: a card title button opens the edit dialog from the keyboard', async ({ context, page }) => {
  const writes = await openTracker(context, page)
  await page.getByRole('button', { name: 'Board', exact: true }).click()

  const app = FIXTURE.find(a => a.applicationStatus === 'screening') ?? FIXTURE[0]
  const title = page.locator('.kanban__card-title-btn').filter({ hasText: app.companyName })
  await title.focus()
  await expect(title).toBeFocused()
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog', { name: 'Edit Application' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByLabel('Company name')).toHaveValue(app.companyName)
  expect(writes).toHaveLength(0)
})

test('Detail: a clickable application step is a button that sets the status from the keyboard', async ({ context, page }) => {
  const writes = await openTracker(context, page)
  const app = FIXTURE.find(a => a.applicationStatus === 'applied')
  if (!app) throw new Error('fixture has no applied application')
  await row(page, app.companyName).getByRole('button', { name: 'Show details' }).click()

  const pipeline = page.locator('.tracker-detail__timeline').first()
  const step = pipeline.locator('button.tracker-detail__timeline-step--clickable').first()
  const label = ((await step.textContent()) ?? '').trim()
  const status = (Object.entries(STAGE_LABELS) as [Application['applicationStatus'], string][])
    .find(([, text]) => text === label)?.[0]
  if (!status) throw new Error(`unknown step label ${label}`)

  await step.focus()
  await expect(step).toBeFocused()
  await page.keyboard.press('Enter')

  await expect.poll(() => writes.length).toBeGreaterThan(0)
  expect(writes[0].method).toBe('PUT')
  expect(writes[0].path).toBe(`/applications/${app.id}`)
  expect(writes[0].body).toMatchObject({ applicationStatus: status })
})

test('at 390px no step-bar arrow ends a line on its own', async ({ context, page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await openTracker(context, page)
  await row(page, FIXTURE[0].companyName).getByRole('button', { name: 'Show details' }).click()

  const arrows = page.locator('.tracker-detail__timeline-arrow')
  await expect(arrows.first()).toBeVisible()
  const offsets = await arrows.evaluateAll(nodes => nodes.map(arrow => {
    const next = arrow.nextElementSibling
    const a = arrow.getBoundingClientRect()
    const n = next?.getBoundingClientRect()
    return { hasStep: !!next?.classList.contains('tracker-detail__timeline-step'), dy: n ? Math.abs(n.top - a.top) : null, dyCenter: n ? Math.abs((n.top + n.height / 2) - (a.top + a.height / 2)) : null }
  }))
  expect(offsets.length).toBeGreaterThan(0)
  for (const o of offsets) {
    expect(o.hasStep).toBe(true)
    // Same line: the step's centre sits on the arrow's centre (the pill is taller than the glyph).
    expect(o.dyCenter).toBeLessThanOrEqual(2)
  }
})

// The backend stores a reply with whichever fields were filled in (M12).
const PARTIAL_RESPONSES: { name: string; response: object; lines: string[] | null; reply: string | null }[] = [
  { name: 'complete', response: { date: '2026-03-05', type: 'no_response', notes: 'Closed the loop' }, lines: ['No Response · Mar 5', 'Closed the loop'], reply: 'Reply: no response' },
  { name: 'no date', response: { type: 'negative', notes: 'Role was filled' }, lines: ['negative', 'Role was filled'], reply: 'Reply: negative' },
  { name: 'no type', response: { date: '2026-03-05', notes: 'Asked for a portfolio' }, lines: ['Mar 5', 'Asked for a portfolio'], reply: null },
  { name: 'no notes', response: { date: '2026-03-05', type: 'positive' }, lines: ['positive · Mar 5'], reply: 'Reply: positive' },
  { name: 'only notes', response: { notes: 'Will reply next week' }, lines: ['Will reply next week'], reply: null },
  { name: 'empty', response: {}, lines: null, reply: null },
]

for (const { name, response, lines, reply } of PARTIAL_RESPONSES) {
  test(`expanding a row with a partial reply shows only the stored parts: ${name}`, async ({ context, page }) => {
    const pageErrors: Error[] = []
    page.on('pageerror', error => pageErrors.push(error))
    const app = { ...FIXTURE[0], response } as Application
    await openTracker(context, page, [app])
    await row(page, app.companyName).getByRole('button', { name: 'Show details' }).click()

    await expect(page.getByText('Outreach score', { exact: true })).toBeVisible()
    expect(pageErrors).toEqual([])
    const block = page.locator('.tracker-detail__response')
    if (lines === null) {
      await expect(block).toHaveCount(0)
    } else {
      await expect(block.locator('> *')).toHaveText(lines)
    }
    const replies = page.locator('.tracker-card__status').getByText(/^Reply:/)
    if (reply === null) await expect(replies).toHaveCount(0)
    else await expect(replies).toHaveText(reply)
  })
}

// Saving from the Add / Edit dialog (S5). These routes are added after openTracker's,
// so they win for the methods they handle and fall back to it for the rest.
type Reply = { status: number; body: unknown } | 'network-error'

/** Answers each request of this method with the next reply; undefined falls back to the default route. */
async function scriptRoute(context: BrowserContext, method: string, ...replies: (Reply | Promise<Reply>)[]): Promise<{ calls: number }> {
  const seen = { calls: 0 }
  await context.route('https://api.qa.invalid/applications**', async route => {
    if (route.request().method() !== method) return route.fallback()
    const reply = await replies[seen.calls++]
    if (reply === undefined) return route.fallback()
    if (reply === 'network-error') return route.abort('failed')
    return route.fulfill({ status: reply.status, contentType: 'application/json', body: JSON.stringify(reply.body) })
  })
  return seen
}

function held(): { reply: Promise<Reply>; release: (reply: Reply) => void } {
  let release!: (reply: Reply) => void
  const reply = new Promise<Reply>(resolve => { release = resolve })
  return { reply, release }
}

async function openAddDialog(page: Page, company: string, role: string): Promise<Locator> {
  await page.getByRole('button', { name: 'Add application', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Add application' })
  await dialog.getByLabel('Company name').fill(company)
  await dialog.getByLabel('Role title').fill(role)
  await dialog.getByLabel('Notes', { exact: true }).fill('Synthetic note to keep')
  return dialog
}

async function openEditDialog(page: Page, app: Application): Promise<Locator> {
  await row(page, app.companyName).getByRole('button', { name: 'Show details' }).click()
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  return page.getByRole('dialog', { name: 'Edit Application' })
}

test('Add: the dialog waits for the request and cannot be submitted or dismissed meanwhile', async ({ context, page }) => {
  await openTracker(context, page)
  const pending = held()
  const posts = await scriptRoute(context, 'POST', pending.reply)
  const dialog = await openAddDialog(page, 'Northwind Synthetic', 'QA Engineer')
  await dialog.getByLabel('Role title').press('Enter')

  await expect.poll(() => posts.calls).toBe(1)
  await expect(dialog).toBeVisible()
  await expect(dialog.locator('button[type="submit"]')).toBeDisabled()
  await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeDisabled()
  await dialog.getByLabel('Role title').press('Enter')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(1)

  pending.release({ status: 200, body: { applicationId: 'qa-created-1', message: 'Application created' } })
  await expect(dialog).toHaveCount(0)
  await expect(row(page, 'Northwind Synthetic')).toHaveCount(1)
  expect(posts.calls).toBe(1)
})

test('Add: a rejected request keeps the dialog, its content and shows the reason; a retry can succeed', async ({ context, page }) => {
  await openTracker(context, page)
  const posts = await scriptRoute(context, 'POST', { status: 400, body: { errors: ['jobPostingUrl must be an http(s) URL'] } })
  const dialog = await openAddDialog(page, 'Northwind Synthetic', 'QA Engineer')
  const submit = dialog.locator('button[type="submit"]')
  await submit.click()

  await expect(dialog.getByRole('alert')).toHaveText('jobPostingUrl must be an http(s) URL')
  await expect(dialog.getByLabel('Company name')).toHaveValue('Northwind Synthetic')
  await expect(dialog.getByLabel('Role title')).toHaveValue('QA Engineer')
  await expect(dialog.getByLabel('Notes', { exact: true })).toHaveValue('Synthetic note to keep')
  await expect(row(page, 'Northwind Synthetic')).toHaveCount(0)

  await submit.click()
  await expect(dialog).toHaveCount(0)
  await expect(row(page, 'Northwind Synthetic')).toHaveCount(1)
  expect(posts.calls).toBe(2)
})

test('Add: a duplicate confirmed with "Add anyway" that fails returns to the filled form', async ({ context, page }) => {
  await openTracker(context, page)
  const posts = await scriptRoute(context, 'POST', { status: 500, body: { error: 'Internal server error' } })
  const dialog = await openAddDialog(page, FIXTURE[0].companyName, FIXTURE[0].roleTitle)
  await dialog.locator('button[type="submit"]').click()
  const confirm = page.getByRole('dialog', { name: 'Duplicate application?' })
  await expect(confirm).toBeVisible()
  expect(posts.calls).toBe(0)
  await confirm.getByRole('button', { name: 'Add anyway' }).click()

  await expect(confirm).toHaveCount(0)
  await expect(dialog.getByRole('alert')).toHaveText("Couldn't add the application. Check your connection and try again.")
  await expect(dialog.getByLabel('Notes', { exact: true })).toHaveValue('Synthetic note to keep')
  expect(posts.calls).toBe(1)
})

test('Edit: a rejected request keeps the edited form, shows the reason and restores the list', async ({ context, page }) => {
  await openTracker(context, page)
  const app = FIXTURE[0]
  const puts = await scriptRoute(context, 'PUT', { status: 400, body: { error: 'contact.email must be a string' } })
  const dialog = await openEditDialog(page, app)
  await dialog.getByLabel('Company name').fill('Renamed Synthetic')
  await dialog.locator('button[type="submit"]').click()

  const alert = dialog.getByRole('alert')
  await expect(alert).toHaveText('contact.email must be a string')
  await expect(alert).toBeInViewport()
  await expect(dialog.getByLabel('Company name')).toHaveValue('Renamed Synthetic')
  await expect(row(page, app.companyName)).toHaveCount(1)
  await expect(row(page, 'Renamed Synthetic')).toHaveCount(0)

  await dialog.locator('button[type="submit"]').click()
  await expect(dialog).toHaveCount(0)
  await expect(row(page, 'Renamed Synthetic')).toHaveCount(1)
  expect(puts.calls).toBe(2)
})

test('Edit: when the network is down the list still goes back to the saved values', async ({ context, page }) => {
  await openTracker(context, page)
  const app = FIXTURE[0]
  await scriptRoute(context, 'PUT', 'network-error')
  const reloads = await scriptRoute(context, 'GET', 'network-error')
  const dialog = await openEditDialog(page, app)
  await dialog.getByLabel('Company name').fill('Renamed Synthetic')
  await dialog.locator('button[type="submit"]').click()

  await expect(dialog.getByRole('alert')).toHaveText("Couldn't save the change. Check your connection and try again.")
  expect(reloads.calls).toBe(1)
  await expect(row(page, app.companyName)).toHaveCount(1)
  await expect(row(page, 'Renamed Synthetic')).toHaveCount(0)
  await expect(dialog.getByLabel('Company name')).toHaveValue('Renamed Synthetic')
})

// Clearing the contact while editing (M14). The backend removes it only for an explicit null.
const CONTACT = { name: 'Riley Synthetic', role: 'Recruiter', source: 'LinkedIn', email: 'riley@example.com' }
const WITH_CONTACT: Application = { ...FIXTURE[0], contact: CONTACT }

// The fields updateApplication removes when it gets null.
const REMOVABLE = ['contact', 'response', 'outreachDate', 'followUpDate', 'postingAgeWeeks', 'seniorityFit']

/** Stores PUTs the way updateApplication does: a missing key changes nothing, null removes the fields above. */
async function installStore(context: BrowserContext, app: Application): Promise<Record<string, unknown>[]> {
  let stored: Record<string, unknown> = toApi(app)
  const puts: Record<string, unknown>[] = []
  await context.route('https://api.qa.invalid/applications**', route => {
    const method = route.request().method()
    const json = (body: unknown) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
    if (method === 'GET') return json({ applications: [stored], count: 1 })
    if (method !== 'PUT') return route.fallback()
    const body = route.request().postDataJSON() as Record<string, unknown>
    puts.push(body)
    stored = { ...stored, ...body }
    for (const key of REMOVABLE) if (stored[key] === null) delete stored[key]
    return json({ message: 'Application updated', application: stored })
  })
  return puts
}

async function clearContact(dialog: Locator): Promise<void> {
  for (const label of ['Contact name', 'Contact role', 'Email', 'Source']) await dialog.getByLabel(label, { exact: true }).fill('')
}

test('Edit: clearing the contact sends null, updates the list and stays cleared after a reload', async ({ context, page }) => {
  await openTracker(context, page, [WITH_CONTACT])
  const puts = await installStore(context, WITH_CONTACT)
  await expect(page.getByText(CONTACT.email)).toHaveCount(1)
  const dialog = await openEditDialog(page, WITH_CONTACT)
  await clearContact(dialog)
  await dialog.locator('button[type="submit"]').click()
  await expect(dialog).toHaveCount(0)

  expect(puts).toHaveLength(1)
  expect(puts[0]).toHaveProperty('contact', null)
  await expect(page.getByText(CONTACT.name)).toHaveCount(0)
  await expect(page.getByText(CONTACT.email)).toHaveCount(0)

  // It is gone now, so a second edit has nothing to remove.
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await dialog.getByLabel('Notes', { exact: true }).fill('Synthetic second edit')
  await dialog.locator('button[type="submit"]').click()
  await expect(dialog).toHaveCount(0)
  expect(puts).toHaveLength(2)
  expect(puts[1]).not.toHaveProperty('contact')

  await page.reload()
  await expect(row(page, WITH_CONTACT.companyName)).toHaveCount(1)
  await expect(page.getByText(CONTACT.name)).toHaveCount(0)
})

test('Edit: contact null is not sent when there was no contact, or when it is kept', async ({ context, page }) => {
  const without: Application = { ...FIXTURE[0], contact: undefined }
  await openTracker(context, page, [without])
  let puts = await installStore(context, without)
  let dialog = await openEditDialog(page, without)
  await dialog.getByLabel('Notes', { exact: true }).fill('Synthetic edit')
  // Typed and emptied again: still nothing to remove.
  await dialog.getByRole('button', { name: /^Contact/ }).click()
  await dialog.getByLabel('Contact name').fill('Typo')
  await dialog.getByLabel('Contact name').fill('')
  await dialog.locator('button[type="submit"]').click()
  await expect(dialog).toHaveCount(0)
  expect(puts).toHaveLength(1)
  expect(puts[0]).not.toHaveProperty('contact')

  puts = await installStore(context, WITH_CONTACT)
  await page.reload()
  dialog = await openEditDialog(page, WITH_CONTACT)
  await dialog.getByLabel('Notes', { exact: true }).fill('Synthetic edit')
  await dialog.locator('button[type="submit"]').click()
  await expect(dialog).toHaveCount(0)
  expect(puts[0]).toHaveProperty('contact', CONTACT)
})

for (const { name, reload } of [{ name: 'the list reloads', reload: true }, { name: 'the reload fails too', reload: false }]) {
  test(`Edit: a failed save brings the cleared contact back when ${name}; a retry still sends null`, async ({ context, page }) => {
    await openTracker(context, page, [WITH_CONTACT])
    const puts = await installStore(context, WITH_CONTACT)
    await scriptRoute(context, 'PUT', { status: 500, body: { error: 'Internal server error' } })
    if (!reload) await scriptRoute(context, 'GET', 'network-error')
    const dialog = await openEditDialog(page, WITH_CONTACT)
    await clearContact(dialog)
    await dialog.locator('button[type="submit"]').click()

    await expect(dialog.getByRole('alert')).toHaveText("Couldn't save the change. Check your connection and try again.")
    await expect(page.locator('.tracker-detail__contact')).toContainText(CONTACT.name)
    await expect(dialog.getByLabel('Contact name')).toHaveValue('')

    await dialog.locator('button[type="submit"]').click()
    await expect(dialog).toHaveCount(0)
    expect(puts).toHaveLength(1)
    expect(puts[0]).toHaveProperty('contact', null)
    await expect(page.getByText(CONTACT.name)).toHaveCount(0)
  })
}

test('Add: a contact typed and cleared again is left out of the request', async ({ context, page }) => {
  const writes = await openTracker(context, page)
  const dialog = await openAddDialog(page, 'Northwind Synthetic', 'QA Engineer')
  await dialog.getByRole('button', { name: /^Contact/ }).click()
  await dialog.getByLabel('Contact name').fill('Typo')
  await dialog.getByLabel('Contact name').fill('')
  await dialog.locator('button[type="submit"]').click()
  await expect(dialog).toHaveCount(0)
  expect(writes).toHaveLength(1)
  expect(writes[0].body).not.toHaveProperty('contact')
})

for (const { name, response, summary } of [
  { name: 'with a date', response: { date: '2026-03-05', notes: 'Asked for a portfolio' }, summary: 'Mar 5' },
  { name: 'with notes only', response: { notes: 'Asked for a portfolio' }, summary: 'optional' },
]) {
  test(`Edit: the reply summary leaves out a missing type: ${name}`, async ({ context, page }) => {
    const app = { ...FIXTURE[0], response } as Application
    await openTracker(context, page, [app])
    const dialog = await openEditDialog(page, app)
    const header = dialog.getByRole('button', { name: /^Response/ })
    await expect(header).toContainText(summary)
    await expect(header).not.toContainText('undefined')
    await expect(header).not.toContainText('·')
  })
}

// A failed delete puts back only its own record, in its old place.

/** Holds every DELETE until its id is answered with a status. */
async function holdDeletes(context: BrowserContext): Promise<{ pending: () => string[]; answer: (id: string, status: number) => Promise<void> }> {
  const held = new Map<string, Route>()
  await context.route('https://api.qa.invalid/applications/**', (route, request) => {
    if (request.method() !== 'DELETE') return route.fallback()
    held.set(new URL(request.url()).pathname.split('/').pop() ?? '', route)
  })
  return {
    pending: () => [...held.keys()].sort(),
    answer: (id, status) => held.get(id)!.fulfill({
      status, contentType: 'application/json', body: JSON.stringify(status === 200 ? { message: 'Application deleted' } : { error: 'Internal server error' }),
    }),
  }
}

/** Fixture companies in the order the list shows them. */
async function shownCompanies(page: Page): Promise<string[]> {
  const text = await page.locator('.tracker-list').innerText()
  return FIXTURE.map(app => ({ name: app.companyName, at: text.indexOf(app.companyName) }))
    .filter(entry => entry.at >= 0)
    .sort((a, b) => a.at - b.at)
    .map(entry => entry.name)
}

async function bulkDelete(page: Page, apps: Application[]) {
  for (const app of apps) await row(page, app.companyName).getByRole('checkbox').check()
  await page.getByRole('button', { name: `Delete (${apps.length})`, exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: /^Delete/ }).click()
  for (const app of apps) await expectDeleting(page, app)
}

/** The record is still in the list, marked, and nothing on it can be used. */
async function expectDeleting(page: Page, app: Application): Promise<void> {
  const appRow = row(page, app.companyName)
  await expect(appRow.getByText('Deleting...', { exact: true })).toBeVisible()
  await expect(appRow).toHaveAttribute('aria-disabled', 'true')
  await expect(appRow.getByRole('checkbox')).toBeDisabled()
  await expect(appRow.getByRole('button')).toHaveCount(0)
}

/** The record is back to normal. */
async function expectRestored(page: Page, app: Application): Promise<void> {
  const appRow = row(page, app.companyName)
  await expect(appRow).toHaveCount(1)
  await expect(appRow.getByText('Deleting...')).toHaveCount(0)
  await expect(appRow).not.toHaveAttribute('aria-disabled', 'true')
  await expect(appRow.getByRole('checkbox')).toBeEnabled()
  await expect(appRow.getByRole('button', { name: 'Show details' })).toBeVisible()
}

/** Companies of the listed fixture ids removed from the original order. */
function without(order: string[], apps: Application[]): string[] {
  return order.filter(name => !apps.some(app => app.companyName === name))
}

test('Bulk delete: only the failed record comes back, in its old place, with the reason', async ({ context, page }) => {
  await openTracker(context, page)
  const order = await shownCompanies(page)
  const [first, failed, last] = [1, 2, 3].map(i => FIXTURE.find(app => app.companyName === order[i])!)
  const deletes = await holdDeletes(context)
  await bulkDelete(page, [first, failed, last])
  await expect.poll(deletes.pending).toEqual([first.id, failed.id, last.id].sort())
  expect(await shownCompanies(page)).toEqual(order)

  await deletes.answer(first.id, 200)
  await expect(row(page, first.companyName)).toHaveCount(0)
  await deletes.answer(failed.id, 500)
  await expectRestored(page, failed)
  await expectDeleting(page, last)
  await deletes.answer(last.id, 200)
  await expect(row(page, last.companyName)).toHaveCount(0)

  await expect(page.locator('.tracker-page').getByRole('alert')).toHaveText(
    `Couldn't delete ${failed.roleTitle} at ${failed.companyName}. Check your connection and try again.`)
  await expect.poll(() => shownCompanies(page)).toEqual(without(order, [first, last]))
})

for (const reversed of [false, true]) {
  test(`Bulk delete: two neighbours that both fail keep their order${reversed ? ' when answered in reverse' : ''}`, async ({ context, page }) => {
    await openTracker(context, page)
    const order = await shownCompanies(page)
    const pair = [1, 2].map(i => FIXTURE.find(app => app.companyName === order[i])!)
    const deletes = await holdDeletes(context)
    await bulkDelete(page, pair)
    await expect.poll(deletes.pending).toHaveLength(2)

    for (const app of reversed ? [...pair].reverse() : pair) {
      await deletes.answer(app.id, 500)
      await expectRestored(page, app)
    }
    expect(await shownCompanies(page)).toEqual(order)
  })
}

test('Delete: a failure keeps an edit made to another record in the meantime', async ({ context, page }) => {
  await openTracker(context, page)
  const order = await shownCompanies(page)
  const [deleted, edited] = [1, 2].map(i => FIXTURE.find(app => app.companyName === order[i])!)
  const deletes = await holdDeletes(context)
  await bulkDelete(page, [deleted])
  await expect.poll(deletes.pending).toEqual([deleted.id])

  const dialog = await openEditDialog(page, edited)
  await dialog.getByLabel('Role title').fill('Edited Synthetic Role')
  await dialog.locator('button[type="submit"]').click()
  await expect(dialog).toHaveCount(0)

  await deletes.answer(deleted.id, 500)
  await expectRestored(page, deleted)
  await expect(page.getByText('Edited Synthetic Role').first()).toBeVisible()
  expect(await shownCompanies(page)).toEqual(order)
})

test('Delete: a slow request keeps the record in place, marked and unusable, until the backend confirms', async ({ context, page }) => {
  await openTracker(context, page)
  const order = await shownCompanies(page)
  const app = FIXTURE.find(a => a.companyName === order[1])!
  const deletes = await holdDeletes(context)
  await expect(page.getByRole('button', { name: `All ${FIXTURE.length}` })).toBeVisible()
  await bulkDelete(page, [app])
  await expect.poll(deletes.pending).toEqual([app.id])

  await page.waitForTimeout(500)
  expect(await shownCompanies(page)).toEqual(order)
  await expect(page.getByRole('button', { name: `All ${FIXTURE.length - 1}` })).toBeVisible()
  await expect(page.getByText(/selected/)).toHaveCount(0)
  await row(page, app.companyName).click({ position: { x: 200, y: 12 }, force: true })
  await expect(page.locator('.tracker-detail')).toHaveCount(0)

  await deletes.answer(app.id, 200)
  await expect(row(page, app.companyName)).toHaveCount(0)
  expect(await shownCompanies(page)).toEqual(without(order, [app]))
})

test('Delete: a single failure restores the record and gives the backend reason', async ({ context, page }) => {
  await openTracker(context, page)
  const app = FIXTURE[2]
  await scriptRoute(context, 'DELETE', { status: 404, body: { error: 'Application not found' } })
  await row(page, app.companyName).getByRole('button', { name: 'Show details' }).click()
  await page.getByRole('button', { name: 'Delete', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click()

  const alert = page.locator('.tracker-page').getByRole('alert')
  await expect(alert).toHaveText(`Couldn't delete ${app.roleTitle} at ${app.companyName}. Application not found`)
  await expect(alert).toBeInViewport()
  await expectRestored(page, app)
  await expect(page.getByRole('button', { name: `All ${FIXTURE.length}` })).toBeVisible()
})

test('Delete: board, outreach, filters, reminders and export leave a record being deleted out of use', async ({ context, page }) => {
  // Overdue follow-up, worth outreach and open: it is in every view and in the reminders.
  const apps = FIXTURE.map(a => a.outreachStatus === 'sent' ? { ...a, companySize: 'startup' as const } : a)
  const app = apps.find(a => a.outreachStatus === 'sent')!
  await openTracker(context, page, apps)
  await expect(page.getByLabel('Follow-up reminders')).toContainText(app.companyName)
  await holdDeletes(context)
  await bulkDelete(page, [app])
  await expect(page.getByLabel('Follow-up reminders')).toHaveCount(0)

  await page.getByRole('button', { name: /^Needs follow-up/i }).click()
  await expect(page.getByRole('button', { name: /^Needs follow-up 0/i })).toBeVisible()
  await expectDeleting(page, app)
  await expect(page.getByRole('button', { name: 'CSV' })).toHaveCount(0)
  await page.getByRole('button', { name: /^All/ }).click()
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'CSV' }).click()
  const csv = readFileSync(await (await download).path(), 'utf8')
  expect(csv).toContain(FIXTURE[0].companyName)
  expect(csv).not.toContain(app.companyName)

  await page.getByRole('button', { name: 'Board', exact: true }).click()
  const card = page.locator('.kanban__card').filter({ hasText: app.companyName })
  await expect(card.getByText('Deleting...', { exact: true })).toBeVisible()
  await expect(card).toHaveAttribute('draggable', 'false')
  await expect(card.getByRole('button')).toHaveCount(0)
  await expect(page.locator('.kanban__column', { has: card }).locator('.kanban__column-count')).toHaveText(String(byStatus(app.applicationStatus) - 1))
  await card.click()
  await expect(page.getByRole('dialog')).toHaveCount(0)

  await page.getByRole('button', { name: 'Outreach', exact: true }).click()
  const item = page.locator('.outreach-queue__row').filter({ hasText: app.companyName })
  const rows = await page.locator('.outreach-queue__row').count()
  await expect(item.getByText('Deleting...', { exact: true })).toBeVisible()
  await expect(item.getByRole('button')).toHaveCount(0)
  await expect(page.locator('.outreach-queue__count')).toContainText(`${rows - 1} worth`)
  await item.click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

test('Delete: a failed edit elsewhere does not bring a deleted record back or undo another edit', async ({ context, page }) => {
  await openTracker(context, page)
  const order = await shownCompanies(page)
  const [deleted, kept, failing] = [1, 2, 3].map(i => FIXTURE.find(app => app.companyName === order[i])!)
  const deletes = await holdDeletes(context)
  await bulkDelete(page, [deleted])

  let dialog = await openEditDialog(page, kept)
  await dialog.getByLabel('Role title').fill('Edited Synthetic Role')
  await dialog.locator('button[type="submit"]').click()
  await expect(dialog).toHaveCount(0)
  await row(page, kept.companyName).getByRole('button', { name: 'Show details' }).click()

  // The failed save reloads the list; the stub still answers with the original records.
  await scriptRoute(context, 'PUT', { status: 500, body: {} })
  const reload = held()
  const gets = await scriptRoute(context, 'GET', reload.reply)
  dialog = await openEditDialog(page, failing)
  await dialog.getByLabel('Role title').fill('Never saved')
  await dialog.locator('button[type="submit"]').click()
  await expect.poll(() => gets.calls).toBe(1)
  await deletes.answer(deleted.id, 200)
  await expect(page.locator('.tracker-list').getByText(deleted.companyName)).toHaveCount(0)
  reload.release({ status: 200, body: { applications: FIXTURE.map(toApi), count: FIXTURE.length } })
  await expect(dialog.getByRole('alert')).toBeVisible()

  await expect(page.locator('.tracker-list').getByText(failing.roleTitle, { exact: true })).toHaveCount(1)
  await expect(page.locator('.tracker-list').getByText('Edited Synthetic Role')).toHaveCount(1)
  await expect(page.locator('.tracker-list').getByText(deleted.companyName)).toHaveCount(0)
})

// Clearing optional fields while editing: null goes out, only for what was cleared.
const FILLED: Application = {
  ...FIXTURE[0], outreachStatus: 'sent', outreachDate: '2026-03-02', followUpDate: '2026-03-09', postingAgeWeeks: 2, seniorityFit: 'mid',
  response: { date: '2026-03-05', type: 'negative', notes: 'Role was filled', nextStep: 'Ask again in June' },
}
const CLEARABLE = ['postingAgeWeeks', 'seniorityFit', 'outreachDate', 'followUpDate', 'response']

async function submit(dialog: Locator): Promise<void> {
  await dialog.locator('button[type="submit"]').click()
  await expect(dialog).toHaveCount(0)
}

test('Edit: clearing the optional fields sends null and they stay empty after a reload', async ({ context, page }) => {
  await openTracker(context, page, [FILLED])
  const puts = await installStore(context, FILLED)
  let dialog = await openEditDialog(page, FILLED)
  await dialog.getByLabel('Posting age').selectOption('')
  await dialog.getByLabel('Seniority fit').selectOption('')
  await dialog.getByLabel('Outreach date').fill('')
  await dialog.getByLabel('Follow-up due date').fill('')
  await dialog.getByLabel('Response type').selectOption({ label: 'No reply yet' })
  for (const label of ['Response date', 'Reply notes', 'Next step']) await dialog.getByLabel(label).fill('')
  await submit(dialog)
  expect(puts).toHaveLength(1)
  for (const key of CLEARABLE) expect(puts[0]).toHaveProperty(key, null)

  // Already gone: the next edit has nothing to remove.
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await dialog.getByLabel('Notes', { exact: true }).fill('Synthetic second edit')
  await submit(dialog)
  for (const key of CLEARABLE) expect(puts[1]).not.toHaveProperty(key)

  await page.reload()
  dialog = await openEditDialog(page, FILLED)
  for (const name of ['Company context', 'Outreach', 'Response']) {
    const header = dialog.getByRole('button', { name: new RegExp(`^${name}`) })
    if (await header.getAttribute('aria-expanded') === 'false') await header.click()
  }
  for (const label of ['Posting age', 'Seniority fit', 'Outreach date', 'Follow-up due date', 'Response type', 'Response date', 'Reply notes', 'Next step']) {
    await expect(dialog.getByLabel(label)).toHaveValue('')
  }
})

test('Edit: fields that were not cleared go out unchanged', async ({ context, page }) => {
  await openTracker(context, page, [FILLED])
  const puts = await installStore(context, FILLED)
  const dialog = await openEditDialog(page, FILLED)
  await dialog.getByLabel('Seniority fit').selectOption('')
  await submit(dialog)
  const { id, createdAt, updatedAt, outreachWorth, ...sent } = FILLED
  void id; void createdAt; void updatedAt; void outreachWorth
  expect(puts).toEqual([{ ...sent, seniorityFit: null }])
})

test('Add: no reply by default, and nothing empty goes out as null', async ({ context, page }) => {
  const writes = await openTracker(context, page)
  const dialog = await openAddDialog(page, 'Northwind Synthetic', 'QA Engineer')
  for (const name of ['Company context', 'Outreach', 'Response']) await dialog.getByRole('button', { name: new RegExp(`^${name}`) }).click()
  const type = dialog.getByLabel('Response type')
  await expect(type).toHaveValue('')
  await expect(type.locator('option')).toHaveText(['No reply yet', 'Positive', 'Negative', 'Referral', 'No Response'])
  await dialog.getByLabel('Posting age').selectOption({ index: 1 })
  await dialog.getByLabel('Posting age').selectOption('')
  await dialog.getByLabel('Outreach date').fill('2026-03-02')
  await dialog.getByLabel('Outreach date').fill('')
  await dialog.getByLabel('Reply notes').fill('Typo')
  await dialog.getByLabel('Reply notes').fill('')
  await submit(dialog)
  expect(writes).toHaveLength(1)
  for (const key of CLEARABLE) expect(writes[0].body).not.toHaveProperty(key)
  expect(Object.values(writes[0].body as object)).not.toContain(null)
})

for (const [label, value] of [['Response date', '2026-03-05'], ['Reply notes', 'Asked for a portfolio'], ['Next step', 'Send portfolio']]) {
  test(`Add: a reply with only "${label}" asks for its type and sends nothing`, async ({ context, page }) => {
    const writes = await openTracker(context, page)
    const dialog = await openAddDialog(page, 'Northwind Synthetic', 'QA Engineer')
    const header = dialog.getByRole('button', { name: /^Response/ })
    await header.click()
    await dialog.getByLabel(label).fill(value)
    // Collapsed on submit: it opens again with the message.
    await header.click()
    await dialog.locator('button[type="submit"]').click()

    await expect(dialog.getByRole('alert')).toHaveText('Choose a response type, or clear the other reply fields.')
    await expect(dialog.getByLabel('Response type')).toBeFocused()
    await expect(dialog.getByLabel(label)).toHaveValue(value)
    expect(writes).toEqual([])

    await dialog.getByLabel('Response type').selectOption('positive')
    await expect(dialog.getByRole('alert')).toHaveCount(0)
    await submit(dialog)
    expect(writes).toHaveLength(1)
    expect((writes[0].body as Application).response).toMatchObject({ type: 'positive' })
  })
}

test('Edit: an old reply without a type does not block other changes and is not sent', async ({ context, page }) => {
  const app = { ...FIXTURE[0], response: { notes: 'Asked for a portfolio' } } as Application
  await openTracker(context, page, [app])
  const puts = await installStore(context, app)
  const dialog = await openEditDialog(page, app)
  await dialog.getByLabel('Role title').fill('Edited Synthetic Role')
  await submit(dialog)
  expect(puts).toHaveLength(1)
  expect(puts[0]).not.toHaveProperty('response')
  await expect(page.locator('.tracker-detail__response')).toHaveText('Asked for a portfolio')
})

// Match %: whole numbers from 0 to 100, and never a silently changed value.
const MATCH_ERROR = 'Enter a whole number from 0 to 100.'

for (const text of ['72.5', '101', '-5', '7e1', 'abc']) {
  test(`Match %: "${text}" stays as typed, is explained and cannot be saved`, async ({ context, page }) => {
    const app = FIXTURE[0]
    await openTracker(context, page, [app])
    const puts = await installStore(context, app)
    const dialog = await openEditDialog(page, app)
    const input = dialog.getByLabel('Match %')
    await input.fill('')
    await input.pressSequentially(text)
    await expect(input).toHaveValue(text)
    await expect(dialog.getByRole('alert')).toHaveText(MATCH_ERROR)

    // The same with the section collapsed.
    await dialog.getByRole('button', { name: /^Match assessment/ }).click()
    await expect(input).toHaveCount(0)
    await dialog.locator('button[type="submit"]').click()
    await expect(input).toBeFocused()
    await expect(input).toHaveValue(text)
    await expect(dialog.getByRole('alert')).toHaveText(MATCH_ERROR)
    expect(puts).toEqual([])

    await input.fill('73')
    await expect(dialog.getByRole('alert')).toHaveCount(0)
    await submit(dialog)
    expect(puts[0].skillMatch).toEqual({ ...app.skillMatch, matchPercentage: 73 })
  })
}

test('at 390px the Match % message is in view while typing and after a refused save', async ({ context, page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await openTracker(context, page, [FIXTURE[0]])
  const dialog = await openEditDialog(page, FIXTURE[0])
  await dialog.getByLabel('Match %').fill('72.5')
  await expect(dialog.getByRole('alert')).toBeInViewport({ ratio: 1 })
  await dialog.getByRole('button', { name: /^Match assessment/ }).click()
  await dialog.locator('button[type="submit"]').click()
  await expect(dialog.getByRole('alert')).toBeInViewport({ ratio: 1 })
})

test('Match %: an old decimal does not block saving another field', async ({ context, page }) => {
  const app: Application = { ...FIXTURE[0], skillMatch: { ...FIXTURE[0].skillMatch, matchPercentage: 72.5 } }
  await openTracker(context, page, [app])
  const puts = await installStore(context, app)
  const dialog = await openEditDialog(page, app)
  await expect(dialog.getByLabel('Match %')).toHaveValue('72.5')
  await dialog.getByLabel('Role title').fill('Edited Synthetic Role')
  await submit(dialog)
  expect(puts).toHaveLength(1)
  expect(puts[0]).toMatchObject({ roleTitle: 'Edited Synthetic Role', skillMatch: { matchPercentage: 72.5 } })
})

test('a contact with only an email shows the email in every view', async ({ context, page }) => {
  const email = 'riley.synthetic@example.com'
  // Sent long ago with no reply: in the reminders, and in the outreach list.
  const app: Application = { ...FIXTURE.find(a => a.outreachStatus === 'sent')!, companySize: 'startup', contact: { name: '', role: 'Recruiter', source: '', email } }
  await openTracker(context, page, [app])

  await expect(row(page, app.companyName).getByText(email)).toHaveText(`${email}, Recruiter`)
  await expect(row(page, app.companyName).getByText(email)).toHaveCount(1)
  await expect(page.getByLabel('Follow-up reminders')).toContainText(`${app.companyName} (${email})`)
  await expect(page.getByText('No contact')).toHaveCount(0)

  await page.getByRole('button', { name: 'Board', exact: true }).click()
  await expect(page.locator('.kanban__card-contact')).toHaveText(email)

  await page.getByRole('button', { name: 'Outreach', exact: true }).click()
  await expect(page.locator('.outreach-queue__contact-line > *')).toHaveText([email, 'Recruiter'])
  await expect(page.getByRole('button', { name: 'Find contact' })).toHaveCount(0)
})

test('a failed save shows its error in the dialog only; a failed quick action shows it on the page', async ({ context, page }) => {
  await openTracker(context, page)
  await scriptRoute(context, 'POST', { status: 500, body: {} })
  await scriptRoute(context, 'PUT', { status: 500, body: {} }, { status: 500, body: {} })
  const error = "Couldn't save the change. Check your connection and try again."

  let dialog = await openAddDialog(page, 'Northwind Synthetic', 'QA Engineer')
  await dialog.locator('button[type="submit"]').click()
  await expect(dialog.getByRole('alert')).toBeVisible()
  await expect(page.getByText(/^Couldn't/)).toHaveCount(1)
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await page.getByRole('dialog', { name: 'Discard changes?' }).getByRole('button', { name: 'Discard' }).click()
  await expect(page.getByText(/^Couldn't/)).toHaveCount(0)

  dialog = await openEditDialog(page, FIXTURE[0])
  await dialog.getByLabel('Role title').fill('Edited Synthetic Role')
  await dialog.locator('button[type="submit"]').click()
  await expect(dialog.getByRole('alert')).toHaveText(error)
  await expect(page.getByText(error)).toHaveCount(1)
  await expect(dialog.getByLabel('Role title')).toHaveValue('Edited Synthetic Role')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await page.getByRole('dialog', { name: 'Discard changes?' }).getByRole('button', { name: 'Discard' }).click()

  await row(page, FIXTURE[0].companyName).getByRole('button', { name: 'Offer', exact: true }).click()
  await expect(page.locator('.tracker-page').getByRole('alert')).toHaveText(error)
})

test('the worth-outreach hints are the same before and after a reload', async ({ context, page }) => {
  // The backend stores outreachWorth: false for every record.
  const app: Application = { ...FIXTURE[0], applicationStatus: 'applied', outreachStatus: 'not_started', outreachWorth: false, response: undefined }
  await openTracker(context, page, [app])
  await installStore(context, app)
  const hint = page.locator('.tracker-quick-btn__hint')
  await expect(hint).toHaveText('Worth outreach')
  await row(page, app.companyName).getByRole('button', { name: 'Show details' }).click()
  const nudge = page.locator('.tracker-detail__step-hint').last()
  await expect(nudge).toHaveText('Worth outreach. Start now.')
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Edit Application' })
  await dialog.getByLabel('Notes', { exact: true }).fill('Synthetic edit')
  await submit(dialog)
  await expect(hint).toHaveText('Worth outreach')
  await expect(nudge).toHaveText('Worth outreach. Start now.')
})

// ── Empty states, success messages and saving a found contact ──

const VIEWS = ['list', 'board', 'outreach'] as const
const EMPTY_STATES = '.tracker-empty, .outreach-queue__empty'

/** Opens Tracker in a view without waiting for records, which may be pending, missing or refused. */
async function openView(context: BrowserContext, page: Page, view: typeof VIEWS[number], apps = FIXTURE): Promise<void> {
  await installTrackerRoutes(context, apps)
  await page.addInitScript(v => localStorage.setItem('tracker_view', v), view)
}

async function gotoTracker(page: Page): Promise<void> {
  await page.goto('/tracker')
  await expect(page.getByRole('heading', { name: 'Outreach Tracker' })).toBeVisible()
}

for (const view of VIEWS) {
  test(`${view}: no empty state while loading; "No applications yet" once an empty list has loaded`, async ({ context, page }) => {
    await openView(context, page, view, [])
    const list = held()
    await scriptRoute(context, 'GET', list.reply)
    await gotoTracker(page)
    await expect(page.getByText('Loading applications...')).toBeVisible()
    await expect(page.locator(EMPTY_STATES)).toHaveCount(0)
    await page.getByLabel(/^Search applications/).fill('anything')
    await expect(page.locator(EMPTY_STATES)).toHaveCount(0)
    await page.getByLabel(/^Search applications/).fill('')

    list.release({ status: 200, body: { applications: [], count: 0 } })
    await expect(page.getByRole('heading', { name: 'No applications yet' })).toBeVisible()
    await expect(page.locator(EMPTY_STATES)).toHaveCount(1)
    await expect(page.getByText('Loading applications...')).toHaveCount(0)
  })

  test(`${view}: a failed load shows only its error`, async ({ context, page }) => {
    await openView(context, page, view)
    await scriptRoute(context, 'GET', { status: 500, body: {} })
    await gotoTracker(page)
    await expect(page.getByRole('alert')).toHaveText("Couldn't load your applications. Refresh the page to try again.")
    await expect(page.locator(EMPTY_STATES)).toHaveCount(0)
    await page.getByLabel(/^Search applications/).fill('anything')
    await expect(page.locator(EMPTY_STATES)).toHaveCount(0)
  })

  test(`${view}: a search without results says so and suggests another search`, async ({ context, page }) => {
    await openView(context, page, view)
    await gotoTracker(page)
    await expect(page.getByText(FIXTURE[2].companyName, { exact: true })).toBeVisible()
    await page.getByLabel(/^Search applications/).fill('zzz no such company')
    const empty = page.locator(EMPTY_STATES)
    await expect(empty.getByRole('heading')).toHaveText(view === 'outreach' ? 'No matches' : 'No matching applications')
    await expect(empty).toContainText('Try a different search')
    await expect(page.getByText('No applications yet')).toHaveCount(0)
    await page.getByLabel(/^Search applications/).fill('')
    await expect(page.getByText(FIXTURE[2].companyName, { exact: true })).toBeVisible()
  })
}

for (const view of ['list', 'board'] as const) {
  test(`${view}: a filter without results keeps its text, with and without a matching search`, async ({ context, page }) => {
    const app = FIXTURE.find(a => a.applicationStatus !== 'rejected')!
    await openView(context, page, view, [app])
    await gotoTracker(page)
    await page.getByRole('button', { name: /^Rejected/ }).click()
    const empty = page.locator(EMPTY_STATES)
    await expect(empty).toHaveText(/^No matching applications\s*Try a different filter$/)
    // The search finds the record; the filter is what hides it.
    await page.getByLabel(/^Search applications/).fill(app.companyName)
    await expect(empty).toHaveText(/^No matching applications\s*Try a different filter$/)
  })
}

test('outreach: records that do not qualify keep the queue explanation', async ({ context, page }) => {
  await openView(context, page, 'outreach', [FIXTURE.find(a => a.applicationStatus === 'rejected')!])
  await gotoTracker(page)
  await expect(page.getByRole('heading', { name: 'Nothing to reach out to yet' })).toBeVisible()
})

/** Records every toast and card flash: a flash lasts 600 ms, too short to poll for. */
async function recordFeedback(page: Page): Promise<() => Promise<{ toasts: string[]; flashes: number }>> {
  await page.evaluate(() => {
    const seen = { toasts: [] as string[], flashes: 0 }
    Object.assign(window, { qaFeedback: seen })
    new MutationObserver(records => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node instanceof HTMLElement && node.matches('.tracker-toast')) seen.toasts.push(node.textContent?.trim() ?? '')
        }
        if (record.type === 'attributes' && (record.target as Element).matches('.tracker-card--flash')) seen.flashes++
      }
    }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] })
  })
  return () => page.evaluate(() => (window as unknown as { qaFeedback: { toasts: string[]; flashes: number } }).qaFeedback)
}

const APPLIED = FIXTURE.find(a => a.applicationStatus === 'applied')!
const REJECTED = FIXTURE.find(a => a.applicationStatus === 'rejected')!
const card = (page: Page, company: string) => page.locator('.kanban__card').filter({ hasText: company })
const column = (page: Page, label: string) => page.locator('.kanban__column').filter({ has: page.getByText(label, { exact: true }).and(page.locator('.kanban__column-title')) })

interface StageChange {
  name: string
  view: 'list' | 'board'
  app: Application
  act: (page: Page) => Promise<void>
  to: string
  toast: string
}
const inMenu = (company: string, item: string) => async (page: Page) => {
  await row(page, company).getByRole('button', { name: 'More actions' }).or(row(page, company).getByTitle('More actions')).first().click()
  await page.getByRole('menuitem', { name: item }).click()
}
const STAGE_CHANGES: StageChange[] = [
  { name: 'board select at 390px', view: 'board', app: APPLIED, to: 'Screening', toast: 'Moved to Screening',
    act: async page => {
      // The select replaces dragging on phones.
      await page.setViewportSize({ width: 390, height: 844 })
      await card(page, APPLIED.companyName).getByLabel('Application status').selectOption('screening')
    } },
  { name: 'board drag', view: 'board', app: APPLIED, to: 'Screening', toast: 'Moved to Screening',
    act: page => card(page, APPLIED.companyName).dragTo(column(page, 'Screening')) },
  { name: 'list quick action', view: 'list', app: FIXTURE[0], to: 'Offer', toast: `${FIXTURE[0].companyName}: Offer`,
    act: page => row(page, FIXTURE[0].companyName).getByRole('button', { name: 'Offer', exact: true }).click() },
  { name: 'mark as rejected', view: 'list', app: APPLIED, to: 'Rejected', toast: `${APPLIED.companyName}: Marked as rejected`,
    act: inMenu(APPLIED.companyName, 'Mark as rejected') },
  { name: 'reopen', view: 'list', app: REJECTED, to: 'Applied', toast: `${REJECTED.companyName}: Reopened`,
    act: inMenu(REJECTED.companyName, 'Reopen application') },
]

for (const change of STAGE_CHANGES) {
  for (const status of [200, 500]) {
    test(`${change.name}: ${status === 200 ? 'success is announced only after the save' : 'a failed save shows only the error and restores the stage'}`, async ({ context, page }) => {
      await openView(context, page, change.view)
      await gotoTracker(page)
      const save = held()
      const puts = await scriptRoute(context, 'PUT', save.reply)
      const feedback = await recordFeedback(page)
      const expectStage = (label: string) => change.view === 'board'
        ? expect(column(page, label).getByText(change.app.companyName, { exact: true })).toBeVisible()
        : expect(row(page, change.app.companyName).locator('.tracker-card__stage')).toHaveText(label)

      await expectStage(STAGE_LABELS[change.app.applicationStatus])
      await change.act(page)
      // The change shows at once, without a success message.
      await expectStage(change.to)
      await expect.poll(() => puts.calls).toBe(1)
      await page.waitForTimeout(300)
      expect(await feedback()).toEqual({ toasts: [], flashes: 0 })

      save.release(status === 200 ? { status, body: { application: toApi(change.app) } } : { status, body: {} })
      if (status === 200) {
        await expect.poll(async () => (await feedback()).toasts).toEqual([change.toast])
        // Board cards have no flash style.
        if (change.view === 'list') await expect.poll(async () => (await feedback()).flashes).toBeGreaterThan(0)
        await expectStage(change.to)
        await expect(page.getByRole('alert')).toHaveCount(0)
      } else {
        await expect(page.getByRole('alert')).toHaveText("Couldn't save the change. Check your connection and try again.")
        await expectStage(STAGE_LABELS[change.app.applicationStatus])
        await page.waitForTimeout(300)
        expect(await feedback()).toEqual({ toasts: [], flashes: 0 })
      }
    })
  }
}

test('Outreach: a found contact stays until its save succeeds and can be retried', async ({ context, page }) => {
  const app: Application = { ...FIXTURE.find(a => a.companyName === 'PixelForge')!, contact: undefined }
  await openView(context, page, 'outreach', [app])
  const found = { name: 'Riley Synthetic', role: 'Recruiter', email: 'riley@example.com', source: 'Synthetic lookup', lookupMethod: 'company' }
  await context.route('https://api.qa.invalid/outreach/find-contact', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ contact: found }),
  }))
  await gotoTracker(page)
  await page.getByRole('button', { name: 'Find contact' }).click()
  const review = page.locator('.outreach-queue__contact-review')
  const domain = review.getByLabel('Company domain')
  await domain.fill('synthetic.example.com')

  const first = held()
  const second = held()
  const puts = await scriptRoute(context, 'PUT', first.reply, second.reply)
  const expectSaving = async () => {
    const saving = review.getByRole('button', { name: 'Saving...' })
    await expect(saving).toBeDisabled()
    await saving.click({ force: true })
    await expect(review.getByRole('button', { name: 'Discard' })).toBeDisabled()
    await expect(review.getByRole('button', { name: 'Look up by domain' })).toBeDisabled()
    await expect(domain).toBeDisabled()
    await expect(review).toContainText(found.name)
  }

  await review.getByRole('button', { name: 'Save contact' }).dblclick()
  await expectSaving()
  expect(puts.calls).toBe(1)
  first.release({ status: 500, body: {} })

  await expect(page.getByRole('alert')).toHaveText("Couldn't save the change. Check your connection and try again.")
  await expect(review).toContainText(found.name)
  await expect(review).toContainText(found.email)
  await expect(domain).toHaveValue('synthetic.example.com')
  await expect(domain).toBeEnabled()

  await review.getByRole('button', { name: 'Save contact' }).click()
  await expectSaving()
  expect(puts.calls).toBe(2)
  second.release({ status: 200, body: { application: toApi(app) } })
  await expect(review).toHaveCount(0)
  await expect(page.locator('.outreach-queue__contact-saved-name')).toHaveText(found.name)
  await expect(page.getByRole('alert')).toHaveCount(0)
})

// ── Numbers that need a loaded list ──

const NUMBERS = '.tracker-filter__count, .tracker-rate'
const chipCounts = (view: typeof VIEWS[number]) => view === 'outreach' ? 0 : 6

/** Positions inside the page that the numbers could push around. */
async function barLayout(page: Page) {
  return page.evaluate(async () => {
    // Both blocks slide in when the page opens.
    const moving = [...document.querySelectorAll('.tracker-filterbar, .tracker-controls')].flatMap(el => el.getAnimations())
    await Promise.all(moving.map(animation => animation.finished))
    const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect()
    const bar = box('.tracker-filterbar')
    return {
      barHeight: bar.height,
      controlsBelow: box('.tracker-controls').top - bar.top,
      chips: [...document.querySelectorAll('.tracker-filter')].map(chip => chip.getBoundingClientRect().left),
    }
  })
}

for (const view of VIEWS) {
  for (const width of [1440, 390]) {
    test(`${view} at ${width}px: no numbers while loading, a real 0 once loaded, and nothing moves`, async ({ context, page }) => {
      await page.setViewportSize({ width, height: 900 })
      await openView(context, page, view, [])
      const list = held()
      await scriptRoute(context, 'GET', list.reply)
      await gotoTracker(page)
      await expect(page.getByText('Loading applications...')).toBeVisible()
      await expect(page.locator(NUMBERS).filter({ visible: true })).toHaveCount(0)
      if (view !== 'outreach') await expect(page.getByRole('button', { name: 'Worth outreach', exact: true })).toBeVisible()
      const loading = await barLayout(page)

      list.release({ status: 200, body: { applications: [], count: 0 } })
      await expect(page.locator('.tracker-rate')).toBeVisible()
      await expect(page.locator('.tracker-rate')).toHaveText('0 sent · 0% reply rate')
      const counts = page.locator('.tracker-filter__count').filter({ visible: true })
      await expect(counts).toHaveText(Array(chipCounts(view)).fill('0'))
      expect(await barLayout(page)).toEqual(loading)
    })
  }

  test(`${view}: no numbers after a failed load`, async ({ context, page }) => {
    await openView(context, page, view)
    await scriptRoute(context, 'GET', { status: 500, body: {} })
    await gotoTracker(page)
    await expect(page.getByRole('alert')).toBeVisible()
    await expect(page.locator(NUMBERS).filter({ visible: true })).toHaveCount(0)
  })

  test(`${view}: a loaded list shows its numbers`, async ({ context, page }) => {
    await openView(context, page, view)
    await gotoTracker(page)
    await expect(page.locator('.tracker-rate')).toBeVisible()
    await expect(page.locator('.tracker-rate')).toHaveText(/^[1-9]\d* sent · \d+% reply rate$/)
    await expect(page.locator('.tracker-filter__count').filter({ visible: true })).toHaveCount(chipCounts(view))
    if (view !== 'outreach') await expect(page.locator('.tracker-filter__count').first()).toHaveText(String(FIXTURE.length))
  })
}

// ── Why a contact lookup failed ──

const UNAVAILABLE = 'Lookup is unavailable. Please try again later.'
const THROTTLED = 'Too many requests. Try again in a minute.'
const LOOKUP_FAILURES: { name: string; reply: Reply; text: string }[] = [
  { name: '429 with a reason', reply: { status: 429, body: { error: 'Synthetic limit reason. Try again tomorrow.' } }, text: 'Synthetic limit reason. Try again tomorrow.' },
  { name: '409 with a reason', reply: { status: 409, body: { error: 'Synthetic busy reason. Try again soon.' } }, text: 'Synthetic busy reason. Try again soon.' },
  { name: '429 without a reason', reply: { status: 429, body: { message: 'Too Many Requests' } }, text: THROTTLED },
  { name: '429 with an empty body', reply: { status: 429, body: {} }, text: THROTTLED },
  { name: '429 with an error that is not text', reply: { status: 429, body: { error: { code: 1 } } }, text: THROTTLED },
  { name: '429 with an empty error', reply: { status: 429, body: { error: '' } }, text: THROTTLED },
  { name: '409 without a reason', reply: { status: 409, body: {} }, text: 'This lookup is already running. Try again in a few seconds.' },
  { name: '429 with a machine code', reply: { status: 429, body: { error: 'contact_lookup_limit_reached' } }, text: 'Daily contact lookup limit reached. Try again tomorrow.' },
  { name: '409 with an error that is not text', reply: { status: 409, body: { error: { code: 1 } } }, text: 'This lookup is already running. Try again in a few seconds.' },
  ...[400, 401, 403, 500, 502, 504].map(status => ({
    name: `${status}, whatever the body says`, reply: { status, body: { error: 'synthetic internal detail' } }, text: UNAVAILABLE,
  })),
  { name: 'network error', reply: 'network-error', text: UNAVAILABLE },
]

for (const { name, reply, text } of LOOKUP_FAILURES) {
  test(`Outreach lookup failure, ${name}: both buttons say why and can be used again`, async ({ context, page }) => {
    const app: Application = { ...FIXTURE.find(a => a.companyName === 'PixelForge')!, contact: undefined }
    await openView(context, page, 'outreach', [app])
    const notFound: Reply = { status: 404, body: { error: 'no contact found', lookupMethod: 'company' } }
    const replies: Reply[] = [reply, notFound, reply]
    await context.route('https://api.qa.invalid/outreach/find-contact', route => {
      const next = replies.shift()!
      if (next === 'network-error') return route.abort('failed')
      return route.fulfill({ status: next.status, contentType: 'application/json', body: JSON.stringify(next.body) })
    })
    await gotoTracker(page)
    const messages = page.locator('.outreach-queue__contact-msg')
    const find = page.getByRole('button', { name: 'Find contact' })
    await find.click()
    await expect(messages).toHaveText([text])

    // A 404 keeps its own text and offers the domain.
    await find.click()
    const missed = 'No contact found. The company name may have matched a different company, so try the company domain below.'
    await expect(messages).toHaveText([missed])
    await page.getByLabel('Company domain').fill('synthetic.example.com')
    const lookUp = page.getByRole('button', { name: 'Look up by domain' })
    await lookUp.click()
    await expect(messages).toHaveText([missed, text])
    await expect(lookUp).toBeEnabled()
  })
}
