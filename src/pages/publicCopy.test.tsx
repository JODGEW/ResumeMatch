import type { ComponentType } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';

vi.mock('../auth/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
// Not the real value: the page must follow the constant, not repeat today's number.
vi.mock('../hooks/usePolling', () => ({ POLL_TIMEOUT_MS: 420_000 }));
// Same idea for the backup retention: all three pages must follow the one definition.
vi.mock('../config/site', async (importOriginal) => {
  const { siteConfig } = await importOriginal<typeof import('../config/site')>();
  return { siteConfig: { ...siteConfig, backupRetentionDays: 77 } };
});

import { Landing } from './Landing';
import { Privacy } from './Privacy';
import { Support } from './Support';

function text(Page: ComponentType): string {
  return renderToStaticMarkup(<MemoryRouter><Page /></MemoryRouter>)
    .replace(/<[^>]+>/g, '')
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, ' ');
}

describe('Support', () => {
  it('takes the results page wait from POLL_TIMEOUT_MS', () => {
    expect(text(Support)).toContain('The results page keeps checking for 7 minutes and then');
  });
});

describe('Privacy', () => {
  const policy = text(Privacy);

  it('says Hunter.io receives the company name, or the domain when one is entered', () => {
    expect(policy).toContain("It receives only that company's name, or its domain name if you enter one.");
    expect(policy).not.toContain("only that company's domain name");
  });

  it('says Deepgram also receives terms from the resume and job description', () => {
    expect(policy).toMatch(/Receives your interview audio, plus a short list of terms .* taken from your resume and job description/);
  });

  it('names Stripe, what it receives, and that nothing is sent before a payment', () => {
    expect(policy).toContain('Stripe — payment processing. ResumeMatch is free during beta and paid plans are not available yet. Once they are, your email address and an account identifier are sent only when you start a payment.');
    expect(policy).not.toContain('nothing is sent to Stripe today');
    expect(policy).toContain('your email address and an account identifier are sent only when you start a payment');
  });

  it('says how long database backups outlive a deletion', () => {
    expect(policy).toContain('automatic database backups');
    expect(policy).toContain('are kept for up to 77 days after deletion');
    expect(policy).not.toContain('limited period');
  });

  it('carries the date of this revision', () => {
    expect(policy).toContain('Last updated December 26, 2026');
  });
});

describe('backup retention across public pages', () => {
  it.each([
    ['Privacy', Privacy],
    ['Support', Support],
    ['Landing', Landing],
  ])('%s shows the shared number of days and no sole log exception', (_name, Page) => {
    const page = text(Page);
    expect(page).toContain('database backups');
    expect(page).toContain('are kept for up to 77 days after deletion');
    expect(page.match(/\b77 days\b/g)).toHaveLength(1);
    expect(page).not.toMatch(/the (one|only) exception/i);
  });

  it('is 35 days', async () => {
    const actual = await vi.importActual<typeof import('../config/site')>('../config/site');
    expect(actual.siteConfig.backupRetentionDays).toBe(35);
  });
});
