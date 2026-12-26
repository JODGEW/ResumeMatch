import { expect, test, type BrowserContext, type Page } from '@playwright/test'

/** Limits the Upload page enforces before anything is sent. All data is synthetic. */

async function openUpload(context: BrowserContext, page: Page, lastResume: object | null): Promise<string[]> {
  const posts: string[] = []
  await context.route(url => url.hostname !== '127.0.0.1', route => {
    const request = route.request()
    if (request.method() === 'POST') posts.push(new URL(request.url()).pathname)
    if (new URL(request.url()).pathname === '/user/last-resume') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ lastResume }) })
    }
    return route.abort()
  })
  await page.goto('/upload')
  return posts
}

const LAST_RESUME = { analysisId: 'qa-existing-1', fileName: 'qa-synthetic-existing-resume.pdf', uploadedAt: '2026-01-14T12:00:00Z' }

test('a job description over the limit keeps the pasted text, shows count and limit, and cannot be submitted', async ({ context, page }) => {
  const posts = await openUpload(context, page, LAST_RESUME)
  await expect(page.getByText(LAST_RESUME.fileName)).toBeVisible()
  const jd = page.getByRole('textbox', { name: 'Job Description' })
  const submit = page.getByRole('button', { name: 'Analyze Resume' })

  await jd.fill('x'.repeat(20_001))
  await expect(jd).toHaveValue('x'.repeat(20_001))
  await expect(page.locator('.upload-count')).toContainText('20,001 / 20,000 characters')
  await expect(jd).toHaveAttribute('aria-invalid', 'true')
  await expect(submit).toBeDisabled()
  await expect(page.locator('.upload-footer__hint')).toHaveText('Shorten the job description to 20,000 characters or fewer to continue')
  expect(posts).toEqual([])

  await jd.fill('x'.repeat(20_000))
  await expect(page.locator('.upload-count')).toHaveText('1 words · 20,000 characters')
  await expect(submit).toBeEnabled()
})

test('the job description limit counts characters the way the backend does', async ({ context, page }) => {
  await openUpload(context, page, LAST_RESUME)
  await expect(page.getByText(LAST_RESUME.fileName)).toBeVisible()
  const jd = page.getByRole('textbox', { name: 'Job Description' })
  const submit = page.getByRole('button', { name: 'Analyze Resume' })

  // 20,000 emoji are 40,000 UTF-16 units but 20,000 characters to Python's len().
  await jd.fill('🚀'.repeat(20_000))
  await expect(page.locator('.upload-count')).toHaveText('1 words · 20,000 characters')
  await expect(submit).toBeEnabled()
  await jd.fill('🚀'.repeat(20_001))
  await expect(submit).toBeDisabled()
})

test('an empty file is refused when it is picked, with the reason', async ({ context, page }) => {
  await openUpload(context, page, null)
  const input = page.getByLabel('Resume PDF file')
  await input.setInputFiles({ name: 'qa-empty.pdf', mimeType: 'application/pdf', buffer: Buffer.alloc(0) })
  await expect(page.locator('.dropzone__error')).toHaveText('This file is empty (0 bytes). Choose another PDF.')
  await expect(page.getByText('qa-empty.pdf')).toHaveCount(0)

  // The smallest non-empty file still goes through.
  await input.setInputFiles({ name: 'qa-one-byte.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%') })
  await expect(page.getByText('qa-one-byte.pdf')).toBeVisible()
  await expect(page.locator('.dropzone__error')).toHaveCount(0)
})

test('the file picker and the support page state the page limit', async ({ context, page }) => {
  await openUpload(context, page, null)
  await expect(page.locator('.dropzone__hint').last()).toHaveText('PDF only, up to 5 MB and 5 pages')
  await page.goto('/support')
  await expect(page.locator('.support-qa__item').filter({ hasText: 'Which file types can I upload?' }))
    .toContainText('PDF resumes, up to 5 MB and 5 pages.')
})

test('"What we score" lists only what the analysis scores', async ({ context, page }) => {
  await openUpload(context, page, LAST_RESUME)
  await expect(page.locator('.upload-scored__item')).toHaveText([
    'Technical skills & tools vs. the role', 'Keyword coverage', 'Experience & seniority fit', 'Soft skills',
  ])
})
