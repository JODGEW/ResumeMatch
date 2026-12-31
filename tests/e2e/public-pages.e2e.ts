import { expect, test, type Page } from '@playwright/test'

/**
 * Responsive + theme coverage for the three public, backend-free pages.
 * These render without a session, so the only external request to neutralise is
 * the Google Fonts stylesheet.
 */

const PATHS = ['/support', '/privacy', '/terms'] as const
const THEMES = ['light', 'dark'] as const
const WIDTHS = [320, 390, 768, 1280, 1920] as const

/** Matches the `max-width: 767px` chip-row breakpoint in LegalLayout.css. */
const CHIP_ROW_MAX_WIDTH = 767
/** Matches `.legal-nav__inner { height: 64px }`. */
const NAV_HEIGHT = 64

async function openPage(page: Page, path: string, theme: string, width: number): Promise<void> {
  await page.setViewportSize({ width, height: 800 })
  await page.addInitScript(value => {
    window.localStorage.setItem('theme', value)
  }, theme)
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({
    status: 200,
    contentType: 'text/css; charset=utf-8',
    body: '',
  }))
  await page.goto(path)
  await expect(page.locator('h1')).toBeVisible()
}

for (const path of PATHS) {
  for (const theme of THEMES) {
    for (const width of WIDTHS) {
      test(`${path} renders at ${width}px in ${theme} theme`, async ({ page }) => {
        await openPage(page, path, theme, width)

        // The resolved theme reaches the DOM before paint via index.html.
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme)

        // No page may scroll sideways at any width.
        const overflow = await page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
        }))
        expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 1)

        // Exactly one TOC entry is marked current, and it is a real link.
        const current = page.locator('.legal-toc nav a[aria-current="true"]')
        await expect(current).toHaveCount(1)

        // The dark CTA panel and its decoration render on every page.
        await expect(page.locator('.legal-cta__card')).toBeVisible()
        await expect(page.locator('.legal-cta__glow')).toHaveCount(1)
        await expect(page.locator('.legal-cta__hairline')).toHaveCount(1)
      })
    }
  }
}

for (const path of PATHS) {
  for (const width of WIDTHS) {
    test(`${path} keeps the section nav on screen while scrolling at ${width}px`, async ({ page }) => {
      await openPage(page, path, 'light', width)

      const toc = page.locator('.legal-toc')
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight / 2))
      // Let the scrollspy's rAF settle before measuring.
      await page.waitForTimeout(250)

      await expect(toc).toBeVisible()
      const box = await toc.boundingBox()
      expect(box).not.toBeNull()

      if (width <= CHIP_ROW_MAX_WIDTH) {
        // Chip row: pinned directly under the nav, opaque, full-bleed.
        expect(Math.round(box!.y)).toBe(NAV_HEIGHT)
        expect(Math.round(box!.width)).toBe(width)
        const styles = await toc.evaluate(element => {
          const computed = getComputedStyle(element)
          return {
            position: computed.position,
            flexDirection: getComputedStyle(element.querySelector('nav')!).flexDirection,
            background: computed.backgroundColor,
          }
        })
        expect(styles.position).toBe('sticky')
        expect(styles.flexDirection).toBe('row')
        // Opaque: an rgba() with alpha < 1 would let content show through.
        expect(styles.background).not.toContain('rgba')
      } else {
        // Desktop keeps the vertical sidebar within the content gutters.
        expect(box!.y).toBeGreaterThanOrEqual(0)
        const flexDirection = await toc.locator('nav').evaluate(
          element => getComputedStyle(element).flexDirection,
        )
        expect(flexDirection).toBe('column')
      }
    })
  }
}

/* ── Top navigation (RM-35) ─────────────────────────── */

const NAV_LINKS = [
  { name: 'Support', path: '/support' },
  { name: 'Privacy', path: '/privacy' },
  { name: 'Terms', path: '/terms' },
] as const
/** Matches the `max-width: 900px` menu breakpoint in LegalLayout.css. */
const MENU_MAX_WIDTH = 900
const MIN_TAP_SIZE = 44

const openMenuButton = (page: Page) => page.getByRole('button', { name: 'Open navigation menu' })
const closeMenuButton = (page: Page) => page.getByRole('button', { name: 'Close navigation menu' })
const mobileMenu = (page: Page) => page.locator('#legal-mobile-nav')

/**
 * The QA build seeds a dev user, so pages open signed in. Sign out in the app
 * shell, then move through the History API: a reload would seed the user again.
 * See openSignedOut in landing.e2e.ts.
 */
async function openSignedOut(page: Page, path: string, width: number): Promise<void> {
  await openPage(page, '/upload', 'light', 1280)
  await page.getByRole('button', { name: 'Sign out' }).first().click()
  await page.setViewportSize({ width, height: 800 })
  await page.evaluate(target => {
    window.history.pushState({}, '', target)
    window.dispatchEvent(new PopStateEvent('popstate'))
  }, path)
  await expect(page).toHaveURL(url => url.pathname === path)
  await expect(page.locator('.legal-nav .legal-btn--ghost')).toHaveText('Sign in')
}

for (const current of NAV_LINKS) {
  test(`${current.path} desktop nav links to all three pages and marks itself current`, async ({ page }) => {
    await openPage(page, current.path, 'light', 1280)

    const nav = page.getByRole('navigation', { name: 'Help and legal' })
    await expect(nav.getByRole('link')).toHaveText(NAV_LINKS.map(link => link.name))
    for (const link of NAV_LINKS) {
      await expect(nav.getByRole('link', { name: link.name })).toHaveAttribute('href', link.path)
    }

    const marked = nav.locator('a[aria-current="page"]')
    await expect(marked).toHaveText([current.name])
    // Not colour alone: only the current page is underlined.
    await expect(marked).toHaveCSS('text-decoration-line', 'underline')
    await expect(nav.locator('a:not([aria-current])').first()).toHaveCSS('text-decoration-line', 'none')
  })
}

test('signed-out nav sends the primary button to signup and Sign in to login', async ({ page }) => {
  await openSignedOut(page, '/privacy', 1280)

  const header = page.locator('.legal-nav')
  await expect(header.getByRole('link', { name: 'Analyze my resume' })).toHaveAttribute('href', '/signup')
  await expect(header.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login')

  await page.setViewportSize({ width: 390, height: 800 })
  await openMenuButton(page).click()
  await expect(mobileMenu(page).getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login')
})

test('signed-in nav sends the primary button and Open app to upload', async ({ page }) => {
  await openPage(page, '/privacy', 'light', 1280)

  const header = page.locator('.legal-nav')
  await expect(header.getByRole('link', { name: 'Analyze my resume' })).toHaveAttribute('href', '/upload')
  await expect(header.getByRole('link', { name: 'Open app' })).toHaveAttribute('href', '/upload')

  await page.setViewportSize({ width: 390, height: 800 })
  await openMenuButton(page).click()
  await expect(mobileMenu(page).getByRole('link', { name: 'Open app' })).toHaveAttribute('href', '/upload')
})

test('nav links give way to the menu button at 900px', async ({ page }) => {
  await openPage(page, '/privacy', 'light', MENU_MAX_WIDTH + 1)
  const links = page.locator('.legal-nav__links')
  const menuButton = page.locator('.legal-nav__menu-btn')
  await expect(links).toBeVisible()
  await expect(menuButton).toBeHidden()

  await page.setViewportSize({ width: MENU_MAX_WIDTH, height: 800 })
  await expect(links).toBeHidden()
  await expect(menuButton).toBeVisible()
})

test('menu button opens and closes the menu', async ({ page }) => {
  await openPage(page, '/privacy', 'light', 390)
  await expect(mobileMenu(page)).toHaveCount(0)
  await expect(openMenuButton(page)).toHaveAttribute('aria-expanded', 'false')
  await expect(openMenuButton(page)).toHaveAttribute('aria-controls', 'legal-mobile-nav')

  await openMenuButton(page).click()
  await expect(closeMenuButton(page)).toHaveAttribute('aria-expanded', 'true')
  await expect(mobileMenu(page)).toBeVisible()
  await expect(mobileMenu(page).locator('a[aria-current="page"]')).toHaveText(['Privacy'])

  await closeMenuButton(page).click()
  await expect(openMenuButton(page)).toHaveAttribute('aria-expanded', 'false')
  await expect(mobileMenu(page)).toHaveCount(0)
})

for (const link of [NAV_LINKS[2], NAV_LINKS[1]]) {
  const kind = link.path === '/privacy' ? 'the current page' : 'another page'
  test(`choosing ${kind} in the menu goes there and closes it`, async ({ page }) => {
    await openPage(page, '/privacy', 'light', 390)
    await openMenuButton(page).click()
    await mobileMenu(page).getByRole('link', { name: link.name }).click()

    await expect(page).toHaveURL(url => url.pathname === link.path)
    await expect(mobileMenu(page)).toHaveCount(0)
    await expect(openMenuButton(page)).toHaveAttribute('aria-expanded', 'false')
  })
}

test('menu button and menu items are at least 44px tap targets', async ({ page }) => {
  await openPage(page, '/privacy', 'light', 390)
  await openMenuButton(page).click()

  const button = await closeMenuButton(page).boundingBox()
  expect(button!.width).toBeGreaterThanOrEqual(MIN_TAP_SIZE)
  expect(button!.height).toBeGreaterThanOrEqual(MIN_TAP_SIZE)

  const items = await mobileMenu(page).locator('a, button').all()
  expect(items).toHaveLength(5) // three pages, Open app, theme
  for (const item of items) {
    expect((await item.boundingBox())!.height).toBeGreaterThanOrEqual(MIN_TAP_SIZE)
  }
})

test('sign-in, theme and the long button label fold away on phones', async ({ page }) => {
  await openPage(page, '/privacy', 'light', 641)
  // Hidden, never removed: landing.e2e.ts reads the auth state from it.
  const action = page.locator('.legal-nav .legal-btn--ghost')
  const toggle = page.locator('.legal-nav .theme-toggle')
  const cta = page.locator('.legal-nav').getByRole('link', { name: 'Analyze my resume' })
  await expect(action).toBeVisible()

  await page.setViewportSize({ width: 640, height: 800 })
  await expect(action).toBeHidden()
  await expect(action).toHaveCount(1)

  await page.setViewportSize({ width: 481, height: 800 })
  await expect(toggle).toBeVisible()
  expect(await cta.innerText()).toBe('Analyze my resume')

  await page.setViewportSize({ width: 480, height: 800 })
  await expect(toggle).toBeHidden()
  await expect(toggle).toHaveCount(1)
  expect(await cta.innerText()).toBe('Analyze')

  await openMenuButton(page).click()
  await mobileMenu(page).getByRole('button', { name: 'Dark Mode' }).click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
})

test('open menu covers the section nav without moving the page', async ({ page }) => {
  await openPage(page, '/privacy', 'light', 390)
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight / 2))
  const toc = page.locator('.legal-toc')
  await expect.poll(async () => Math.round((await toc.boundingBox())!.y)).toBe(NAV_HEIGHT)

  const measure = () => page.evaluate(() => ({
    contentTop: document.querySelector('.legal-sections')!.getBoundingClientRect().top,
    pageHeight: document.documentElement.scrollHeight,
    navHeight: document.querySelector('.legal-nav__inner')!.getBoundingClientRect().height,
  }))
  const before = await measure()
  expect(before.navHeight).toBe(NAV_HEIGHT)

  await openMenuButton(page).click()
  await expect(mobileMenu(page)).toBeVisible()
  expect(await measure()).toEqual(before)

  const box = (await toc.boundingBox())!
  const menuOnTop = await page.evaluate(
    ([x, y]) => document.elementFromPoint(x, y)?.closest('#legal-mobile-nav') != null,
    [box.x + box.width / 2, box.y + box.height / 2],
  )
  expect(menuOnTop).toBe(true)
  const background = await mobileMenu(page).evaluate(element => getComputedStyle(element).backgroundColor)
  expect(background).not.toContain('rgba')
})

test('open menu fits a 320px screen and scrolls when the screen is short', async ({ page }) => {
  await openPage(page, '/privacy', 'light', 320)
  await openMenuButton(page).click()
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }))
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth)

  await page.setViewportSize({ width: 320, height: 200 })
  const lastItem = mobileMenu(page).getByRole('button', { name: 'Dark Mode' })
  await expect(lastItem).not.toBeInViewport()
  await mobileMenu(page).hover()
  await page.mouse.wheel(0, 400)
  await expect(lastItem).toBeInViewport({ ratio: 1 })
  expect(await page.evaluate(() => window.scrollY)).toBe(0)
})
