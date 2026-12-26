import { describe, it, expect } from 'vitest';
import { siteConfig } from '../config/site';
import {
  EMAIL_NOT_VERIFIED_SENTINEL,
  isAccountLinkRetry,
  isEmailNotVerified,
  LINK_RETRY_SENTINEL,
  oauthFailureMessage,
} from './oauthLinking';

// Cognito wraps the Lambda's exception message in the OAuth error_description;
// pin the observed wrapped form so a trigger-side rename breaks this test.
const COGNITO_WRAPPED = 'PreSignUp failed with error LINKED_RETRY.';

describe('isAccountLinkRetry', () => {
  it('pins the sentinel shared with backend lambdas/preSignUpLink/lambda_function.py', () => {
    expect(LINK_RETRY_SENTINEL).toBe('LINKED_RETRY');
    expect(COGNITO_WRAPPED).toContain(LINK_RETRY_SENTINEL);
  });

  it('matches the Hub failure payload shape ({ error })', () => {
    expect(isAccountLinkRetry({ error: new Error(COGNITO_WRAPPED) })).toBe(true);
  });

  it('matches a bare Error or string', () => {
    expect(isAccountLinkRetry(new Error(COGNITO_WRAPPED))).toBe(true);
    expect(isAccountLinkRetry(COGNITO_WRAPPED)).toBe(true);
  });

  it('rejects unrelated OAuth failures', () => {
    expect(isAccountLinkRetry({ error: new Error('invalid_grant') })).toBe(false);
    expect(isAccountLinkRetry(new Error('User cancelled the flow'))).toBe(false);
  });

  it('rejects empty/absent payloads', () => {
    expect(isAccountLinkRetry(undefined)).toBe(false);
    expect(isAccountLinkRetry(null)).toBe(false);
    expect(isAccountLinkRetry({})).toBe(false);
  });
});

const NOT_VERIFIED_WRAPPED = 'PreSignUp failed with error EMAIL_NOT_VERIFIED.';

describe('isEmailNotVerified', () => {
  it('pins the marker shared with backend lambdas/preSignUpLink/lambda_function.py', () => {
    expect(EMAIL_NOT_VERIFIED_SENTINEL).toBe('EMAIL_NOT_VERIFIED');
  });

  it('matches the Hub payload, a bare Error and a string', () => {
    expect(isEmailNotVerified({ error: new Error(NOT_VERIFIED_WRAPPED) })).toBe(true);
    expect(isEmailNotVerified(new Error(NOT_VERIFIED_WRAPPED))).toBe(true);
    expect(isEmailNotVerified(NOT_VERIFIED_WRAPPED)).toBe(true);
  });

  it('is never confused with the link retry', () => {
    expect(isAccountLinkRetry(NOT_VERIFIED_WRAPPED)).toBe(false);
    expect(isEmailNotVerified(COGNITO_WRAPPED)).toBe(false);
  });
});

describe('oauthFailureMessage', () => {
  it('explains an unverified email instead of asking for a retry', () => {
    const message = oauthFailureMessage({ error: new Error(NOT_VERIFIED_WRAPPED) });
    expect(message).toMatch(/isn't verified/);
    expect(message).toMatch(/verify your email/i);
    expect(message).toMatch(/email and password/);
    expect(message).not.toMatch(/try again/i);
  });

  it('gives the support address for an unverified email, since the app cannot verify it again', () => {
    expect(oauthFailureMessage(NOT_VERIFIED_WRAPPED)).toContain(siteConfig.supportEmail);
    expect(oauthFailureMessage('access_denied')).not.toContain(siteConfig.supportEmail);
  });

  it('keeps the existing message for every other failure', () => {
    for (const data of [COGNITO_WRAPPED, 'PreSignUp failed with error LINK_LOOKUP_FAILED.', { error: new Error('invalid_grant') }, undefined]) {
      expect(oauthFailureMessage(data)).toBe('Google sign-in failed. Please try again.');
    }
  });
});
