import { siteConfig } from '../config/site';

// Sentinel raised by the Cognito Pre Sign-Up linking trigger
// (backend repo lambdas/preSignUpLink/lambda_function.py) after it links a
// first-time Google sign-in to an existing email/password account and aborts
// the duplicate signup.
// Cognito surfaces it in the OAuth error redirect as
// "PreSignUp failed with error LINKED_RETRY." — retrying the redirect once
// signs into the freshly linked account.
export const LINK_RETRY_SENTINEL = 'LINKED_RETRY';

// Raised by the same trigger when the Google or the existing account's email is
// unverified. A retry fails the same way until the email is verified.
export const EMAIL_NOT_VERIFIED_SENTINEL = 'EMAIL_NOT_VERIFIED';

function failureMessage(failureData: unknown): string {
  const err =
    failureData && typeof failureData === 'object' && 'error' in failureData
      ? (failureData as { error: unknown }).error
      : failureData;
  return err instanceof Error ? err.message : typeof err === 'string' ? err : '';
}

/**
 * True when a `signInWithRedirect_failure` Hub payload's data carries the
 * linking sentinel. Accepts the raw Hub `payload.data` (which wraps the
 * error as `{ error }`), a bare Error, or a string.
 */
export function isAccountLinkRetry(failureData: unknown): boolean {
  return failureMessage(failureData).includes(LINK_RETRY_SENTINEL);
}

/** Same payload shapes as isAccountLinkRetry. */
export function isEmailNotVerified(failureData: unknown): boolean {
  return failureMessage(failureData).includes(EMAIL_NOT_VERIFIED_SENTINEL);
}

/**
 * What the sign-in page shows for a failed Google redirect. The app has no way
 * to verify an email again after signup, hence the support address.
 */
export function oauthFailureMessage(failureData: unknown): string {
  return isEmailNotVerified(failureData)
    ? `Google sign-in was blocked because your email address isn't verified yet. Sign in with your email and password instead. If you still can't sign in, contact ${siteConfig.supportEmail} for help to verify your email.`
    : 'Google sign-in failed. Please try again.';
}
