import axios from 'axios';
import client from './client';
import { extractApiErrorMessage } from './errors';

/**
 * How the Lambda resolved the company. "domain" is an exact lookup; "company"
 * is fuzzy name matching against Hunter's org index and can hit a different
 * company with a similar name (or nobody), so the UI treats it with caution.
 */
export type LookupMethod = 'domain' | 'company';

/**
 * A contact returned by the enrichment proxy. The shape is aligned to the
 * Application.contact block so a hit can be written straight back with
 * updateApplication(id, { contact }).
 */
export interface FoundContact {
  name: string;
  role: string;
  email?: string;
  linkedinUrl?: string;
  source: string;
  lookupMethod: LookupMethod;
  /**
   * Hunter's per-email verification status, passed through as-is ("valid",
   * "invalid", "accept_all", "unknown"), or null when Hunter omits it.
   * Optional defensively; every v3 payload carries both fields.
   */
  verificationStatus?: string | null;
  /** True when the domain accepts mail for any address, so no individual email there can be verified. */
  domainAcceptAll?: boolean;
}

/**
 * Discriminated result of a lookup that ran to completion. A not-found still
 * carries the lookup method: "nothing under that fuzzy name" and "nothing at
 * that exact domain" call for different UI (the former gets a domain retry).
 */
export type FindContactResult =
  | { found: true; contact: FoundContact }
  | { found: false; lookupMethod: LookupMethod };

/**
 * Wire contract for POST /outreach/find-contact.
 *
 *   Request:  { applicationId, companyName, domain? }
 *   200:      { contact: FoundContact }   a contact was found
 *   404:      { error, lookupMethod }     the lookup ran but found nobody
 *             (the defined not found signal, annotated with which branch ran)
 *   409:      { error }   the same lookup is already running
 *   429:      { error }   the caller's daily lookups are used up
 *             (older deployments send neither 409 nor 429)
 *   other:    any other status, or a network failure, means the lookup itself
 *             is unavailable, which the caller surfaces separately from
 *             "not found"
 *
 * The Hunter or Apollo secret lives only in the Lambda behind this route, the
 * same way the Deepgram secret lives behind /interview/deepgram-token. The
 * frontend only ever calls our own API Gateway route through the shared client
 * (x-api-key plus the Cognito Bearer token), so no third party key is shipped
 * to the browser. Identity is derived server side from the JWT, so no userId is
 * sent here.
 */

interface FindContactResponse {
  contact: FoundContact;
}

/** A 404 is the agreed "lookup ran, found nobody" signal, distinct from a failure. */
function isNotFound(err: unknown): boolean {
  return axios.isAxiosError(err) && err.response?.status === 404;
}

// The failures the user can act on. The copy stands in when the body's reason can't be shown.
const EXPLAINED_FAILURES = new Map([
  [409, 'This lookup is already running. Try again in a few seconds.'],
  [429, 'Daily contact lookup limit reached. Try again tomorrow.'],
]);

/**
 * What to show when findContact throws. Only 409 and 429 explain themselves; the
 * bodies of all other failures are technical and never reach the user.
 */
export function lookupErrorMessage(err: unknown): string {
  const response = axios.isAxiosError(err) ? err.response : undefined;
  const fallback = response && EXPLAINED_FAILURES.get(response.status);
  if (!fallback) return 'Lookup is unavailable. Please try again later.';
  // Only `error` is ours: API Gateway puts its own text under `message`.
  const { error } = (response.data ?? {}) as { error?: unknown };
  // Our daily limit always says why in `error`, so a 429 without it is the gateway's throttle.
  if (response.status === 429 && (typeof error !== 'string' || !error)) {
    return 'Too many requests. Try again in a minute.';
  }
  if (typeof error !== 'string') return fallback;
  return extractApiErrorMessage({ response: { status: response.status, data: { error } } }, fallback);
}

/**
 * Parameters for findContact.
 *
 * companyName is the clean value from the Application record. The Lambda needs
 * it because the ResumeAnalysis table has no company attribute: the company
 * only appears in free text, sometimes after an "@" in jobTitle and often not
 * at all, so the server cannot reconstruct it. applicationId is passed for log
 * correlation only; the Lambda does not key on it. domain is sent only when the
 * Application already has one, and is omitted otherwise.
 */
export interface FindContactParams {
  applicationId: string;
  companyName: string;
  domain?: string;
}

/**
 * Ask the enrichment proxy to find a hiring contact for an application.
 *
 * Returns { found: true, contact } on a hit, or { found: false, lookupMethod }
 * when the lookup ran but found nobody (HTTP 404, the defined not found
 * signal). Throws on any other failure; lookupErrorMessage gives the text for it.
 */
export async function findContact(params: FindContactParams): Promise<FindContactResult> {
  if (!params.companyName) {
    throw new Error('companyName is required');
  }
  try {
    const { data } = await client.post<FindContactResponse>(
      '/outreach/find-contact',
      params,
    );
    return { found: true, contact: data.contact };
  } catch (err) {
    if (isNotFound(err)) {
      const body = (axios.isAxiosError(err) ? err.response?.data : undefined) as
        | { lookupMethod?: LookupMethod }
        | undefined;
      // The Lambda reports which branch ran on the 404 body. Fall back to the
      // same derivation it uses (domain wins when supplied) in case an older
      // deployment omits the field.
      return { found: false, lookupMethod: body?.lookupMethod || (params.domain ? 'domain' : 'company') };
    }
    throw err;
  }
}
