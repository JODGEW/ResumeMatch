import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'

import { expect, test, type Page, type Route } from '@playwright/test'

/**
 * What the user sees when a Google sign-in fails. The shared QA build bypasses
 * Cognito, so this spec builds the app once more with the bypass off and serves
 * it by interception. Cognito is mocked; every other request is aborted.
 */

const APP = 'https://app.qa.invalid'
const AUTH = 'https://auth.qa.invalid'
const CLIENT_ID = 'qasyntheticclient00000000000'
const GENERIC = 'Google sign-in failed. Please try again.'
const LINKED = 'PreSignUp failed with error LINKED_RETRY.'
const DIST = path.join('.qa-artifacts', 'runtime', process.env.QA_INVOCATION_ID ?? '', 'auth-dist')
const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' }

test.beforeAll(() => {
  test.setTimeout(120_000)
  const build = spawnSync(
    process.execPath,
    ['node_modules/vite/bin/vite.js', 'build', '--config', 'qa/browser/vite.qa.config.ts', '--outDir', path.resolve(DIST)],
    { env: { ...process.env, VITE_DEV_BYPASS: 'false' }, encoding: 'utf8' },
  )
  if (build.status !== 0) throw new Error(`auth build failed: ${build.stderr}`)
})

function jwt(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const now = Math.floor(Date.now() / 1000)
  return `${part({ alg: 'none' })}.${part({ iat: now, exp: now + 3600, ...claims })}.c2ln`
}

const TOKENS = {
  access_token: jwt({ sub: 'qa-sub', username: 'qa-user' }),
  id_token: jwt({ sub: 'qa-sub', 'cognito:username': 'qa-user', email: 'person@example.com', name: 'Test Person' }),
  refresh_token: 'qa-refresh',
}

interface Harness {
  /** Every sign-in screen or error that reached the DOM, even for one commit. */
  seen: string[]
  /** One entry per redirect to Google. */
  authorize: URL[]
}

async function open(
  page: Page,
  options: { signedIn?: boolean; onAuthorize?: (route: Route, url: URL) => unknown; onToken?: (route: Route) => unknown } = {},
): Promise<Harness> {
  const harness: Harness = { seen: [], authorize: [] }
  page.on('console', message => {
    const match = /^qa-seen:(.+)$/.exec(message.text())
    if (match) harness.seen.push(match[1])
  })
  await page.addInitScript(() => {
    const markers = { landing: '.landing-hero', login: '#password', alert: '[role="alert"]' }
    new MutationObserver(() => {
      for (const [name, selector] of Object.entries(markers)) {
        if (document.querySelector(selector)) console.log(`qa-seen:${name}`)
      }
    }).observe(document, { childList: true, subtree: true })
  })
  if (options.signedIn) {
    await page.addInitScript(([clientId, tokens]) => {
      const prefix = `CognitoIdentityServiceProvider.${clientId}`
      localStorage.setItem(`${prefix}.LastAuthUser`, 'qa-user')
      localStorage.setItem(`${prefix}.qa-user.accessToken`, tokens.access_token)
      localStorage.setItem(`${prefix}.qa-user.idToken`, tokens.id_token)
      localStorage.setItem(`${prefix}.qa-user.refreshToken`, tokens.refresh_token)
    }, [CLIENT_ID, TOKENS] as const)
  }

  await page.route('**/*', route => route.abort())
  await page.route('https://api.qa.invalid/**', route => route.fulfill({
    status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }, body: '[]',
  }))
  await page.route(`${APP}/**`, route => {
    const file = path.join(DIST, new URL(route.request().url()).pathname)
    const target = existsSync(file) && statSync(file).isFile() ? file : path.join(DIST, 'index.html')
    return route.fulfill({ status: 200, contentType: TYPES[path.extname(target)] ?? 'application/octet-stream', body: readFileSync(target) })
  })
  await page.route(`${AUTH}/oauth2/authorize**`, route => {
    const url = new URL(route.request().url())
    harness.authorize.push(url)
    return (options.onAuthorize ?? stayOnApp)(route, url)
  })
  await page.route(`${AUTH}/oauth2/token`, route => options.onToken?.(route))
  return harness
}

/** Leaves the app page in place, so what it shows while redirecting can be read. */
const stayOnApp = (route: Route) => route.fulfill({ status: 204 })

/** What Cognito does after Google: send the browser back to the app. */
function returnToApp(route: Route, params: Record<string, string>) {
  const target = `${APP}/?${new URLSearchParams(params)}`
  return route.fulfill({ status: 200, contentType: 'text/html', body: `<script>location.replace(${JSON.stringify(target)})</script>` })
}

function callback(description: string): string {
  return `${APP}/?${new URLSearchParams({ error: 'invalid_request', error_description: description })}`
}

async function expectLoginError(page: Page, message: string) {
  await expect(page.getByRole('alert')).toHaveText(message)
  await expect(page).toHaveURL(`${APP}/login`)
}

for (const description of ['access_denied', 'PreSignUp failed with error LINK_LOOKUP_FAILED.']) {
  test(`a failed Google sign-in lands on the sign-in page with the reason: ${description}`, async ({ page }) => {
    const { seen, authorize } = await open(page)
    await page.goto(callback(description))
    await expectLoginError(page, GENERIC)
    expect(authorize).toHaveLength(0)
    expect(seen).not.toContain('landing')

    // The redirect happens once; the home page stays reachable.
    await page.getByRole('link', { name: 'ResumeMatch' }).first().click()
    await expect(page.locator('.landing-hero')).toBeVisible()
    await expect(page).toHaveURL(`${APP}/`)
  })
}

test('an unverified email gets its own message with the support address', async ({ page }) => {
  await open(page)
  await page.goto(callback('PreSignUp failed with error EMAIL_NOT_VERIFIED.'))
  await expect(page.getByRole('alert')).toContainText("isn't verified")
  await expect(page.getByRole('alert')).toContainText('support@resumematchapp.com')
  await expect(page).toHaveURL(`${APP}/login`)
})

test('a failed code exchange lands on the sign-in page with the reason', async ({ page }) => {
  await open(page, {
    onAuthorize: (route, url) => returnToApp(route, { code: 'qa-code', state: url.searchParams.get('state') ?? '' }),
    onToken: route => route.fulfill({
      status: 400, contentType: 'application/json', headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }, body: '{"error":"invalid_grant"}',
    }),
  })
  await page.goto(`${APP}/login`)
  await page.getByRole('button', { name: 'Continue with Google' }).click()
  await expectLoginError(page, GENERIC)
})

test('the account-link retry runs once and shows neither the sign-in page nor an error on the way', async ({ page }) => {
  const { seen, authorize } = await open(page, { onAuthorize: stayOnApp })
  await page.goto(callback(LINKED), { waitUntil: 'commit' })
  await expect.poll(() => authorize.length).toBe(1)
  await expect(page.getByText('Finishing sign-in...')).toBeVisible()
  expect(seen).toEqual([])
})

test('a second link failure is final: no further retry, and the reason is shown', async ({ page }) => {
  const { authorize } = await open(page, {
    onAuthorize: route => returnToApp(route, { error: 'invalid_request', error_description: LINKED }),
  })
  await page.goto(callback(LINKED), { waitUntil: 'commit' })
  await expectLoginError(page, GENERIC)
  expect(authorize).toHaveLength(1)
})

test('a retry that cannot start is final and shows the reason', async ({ page }) => {
  const { authorize } = await open(page)
  // signInWithRedirect needs random bytes for its state parameter.
  await page.addInitScript(() => {
    Crypto.prototype.getRandomValues = () => { throw new Error('qa: no random source') }
  })
  await page.goto(callback(LINKED))
  await expectLoginError(page, GENERIC)
  expect(authorize).toHaveLength(0)
})

for (const description of ['access_denied', LINKED]) {
  test(`a failure while already signed in keeps the session and shows no error: ${description}`, async ({ page }) => {
    const { seen, authorize } = await open(page, { signedIn: true })
    await page.goto(callback(description))
    await expect(page).toHaveURL(`${APP}/upload`)
    await expect(page.getByRole('button', { name: 'Analyze Resume' })).toBeVisible()
    expect(seen).toEqual([])
    expect(authorize).toHaveLength(0)
  })
}

test('the old error goes away when Google sign-in is started again', async ({ page }) => {
  const { authorize } = await open(page, { onAuthorize: stayOnApp })
  await page.goto(callback('access_denied'))
  await expect(page.getByRole('alert')).toBeVisible()
  await page.getByRole('button', { name: 'Continue with Google' }).click()
  await expect.poll(() => authorize.length).toBe(1)
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('the old error goes away when another sign-in is started', async ({ page }) => {
  await open(page)
  await page.route('https://cognito-idp.us-east-1.amazonaws.com/**', () => undefined)
  await page.goto(callback('access_denied'))
  await expect(page.getByRole('alert')).toBeVisible()
  await page.getByRole('button', { name: /Just looking/ }).click()
  await expect(page.getByText('Signing in...')).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('a successful Google sign-in after a failure opens the app without the old error', async ({ page }) => {
  await open(page, {
    onAuthorize: (route, url) => returnToApp(route, { code: 'qa-code', state: url.searchParams.get('state') ?? '' }),
    onToken: route => route.fulfill({
      status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }, body: JSON.stringify(TOKENS),
    }),
  })
  await page.goto(callback('access_denied'))
  await page.getByRole('button', { name: 'Continue with Google' }).click()
  await page.waitForURL(`${APP}/upload`)
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('leaving the Google page without an answer does not pull the user off the page they opened', async ({ page }) => {
  await open(page)
  await page.addInitScript(clientId => {
    localStorage.setItem(`CognitoIdentityServiceProvider.${clientId}.inflightOAuth`, 'true')
  }, CLIENT_ID)
  await page.goto(`${APP}/privacy`)
  await expect(page.getByRole('heading', { name: 'Privacy Policy' })).toBeVisible()
  // Amplify clears its marker when it reports the cancelled attempt.
  await expect.poll(() => page.evaluate(() => Object.keys(localStorage).filter(key => key.endsWith('.inflightOAuth')))).toEqual([])
  await expect(page).toHaveURL(`${APP}/privacy`)
})
