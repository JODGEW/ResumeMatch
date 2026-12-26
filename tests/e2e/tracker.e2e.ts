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
  await page.getByRole('button', { name: 'Add Application', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Add Application' })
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
  await expect(dialog.getByRole('alert')).toHaveText('Failed to add application')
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

  await expect(dialog.getByRole('alert')).toHaveText('Failed to update application')
  expect(reloads.calls).toBe(1)
  await expect(row(page, app.companyName)).toHaveCount(1)
  await expect(row(page, 'Renamed Synthetic')).toHaveCount(0)
  await expect(dialog.getByLabel('Company name')).toHaveValue('Renamed Synthetic')
})

// Clearing the contact while editing (M14). The backend removes it only for an explicit null.
const CONTACT = { name: 'Riley Synthetic', role: 'Recruiter', source: 'LinkedIn', email: 'riley@example.com' }
const WITH_CONTACT: Application = { ...FIXTURE[0], contact: CONTACT }

/** Stores PUTs the way updateApplication does: a missing key changes nothing, contact null removes it. */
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
    if (stored.contact === null) delete stored.contact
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

    await expect(dialog.getByRole('alert')).toHaveText('Failed to update application')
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

/** Fixture companies in the order the page shows them. */
async function shownCompanies(page: Page): Promise<string[]> {
  const text = await page.locator('body').innerText()
  return FIXTURE.map(app => ({ name: app.companyName, at: text.indexOf(app.companyName) }))
    .filter(entry => entry.at >= 0)
    .sort((a, b) => a.at - b.at)
    .map(entry => entry.name)
}

async function bulkDelete(page: Page, apps: Application[]) {
  for (const app of apps) await row(page, app.companyName).getByRole('checkbox').check()
  await page.getByRole('button', { name: `Delete (${apps.length})`, exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: /^Delete/ }).click()
  for (const app of apps) await expect(row(page, app.companyName)).toHaveCount(0)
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

  await deletes.answer(first.id, 200)
  await deletes.answer(failed.id, 500)
  await expect(row(page, failed.companyName)).toHaveCount(1)
  await deletes.answer(last.id, 200)

  await expect(page.getByText('Failed to delete application')).toBeVisible()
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
      await expect(row(page, app.companyName)).toHaveCount(1)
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
  await expect(row(page, deleted.companyName)).toHaveCount(1)
  await expect(page.getByText('Edited Synthetic Role').first()).toBeVisible()
  expect(await shownCompanies(page)).toEqual(order)
})
