# Account-deletion runbook

Operational procedure behind the published promise: *"email support and your account and all
stored data are deleted within 7 days"* (landing FAQ, privacy policy §4, prepared launch
answers). Written 2026-07-25 and proven the same day end-to-end on a real throwaway account
(register → analyze → interview → tracker entry → delete → verify all zero). The disable-first
procedure below was run in full on real AWS on 2026-12-26 with a throwaway account: `VERIFY PASS`.
Not tested: that a page left open really cannot write any more after the 70 minutes.

**Script:** [`ops/delete_user_data.py`](./delete_user_data.py). Dry-run by default. `--disable`
blocks sign-in, `--enable` undoes that, `--apply` deletes, `--verify` is a standalone read-only
post-deletion check. **Tests:** `python3 ops/test_delete_user_data.py` (offline, no AWS).

`ops/deletion-manifests/` is gitignored because its files contain user data; never commit them:

- `disable-<sub>.json`, written by `--disable`: who, and when each step finished. `--apply`
  measures the wait from it, so run every step from the same checkout.
- `manifest-<time>.json`, written by `--apply` *before* it deletes anything. It is the only record
  of the user's `sub` that survives the Cognito deletion. `--verify` reads the purge keys back out
  of all manifests of the person. Losing them makes every later `--verify` for that user
  `INCONCLUSIVE`, whatever `--email` and `--sub` you pass.

---

## ⚠️ Irreversibility

**There is no rollback.** DynamoDB PITR does not restore individual items, S3 versioning is not
enabled on the uploads bucket, and a deleted Cognito user cannot be re-created with the same
`sub`. **The point of no return is typing `DELETE` in step 4.** Before it, `--enable`
undoes everything except a subscription you canceled in Stripe. Therefore:

- Always dry-run first; the manifest is the only complete record of what existed.
- Never run `--apply` against a key you have not enumerated with a dry-run in the same sitting.

## Why the order matters

An earlier incident (2026-07-23): the Cognito user was deleted *first*, which destroyed the only
email→sub mapping — the sub-keyed rows became undiscoverable orphans. Hence the hard rules,
all enforced by the script:

1. **Resolve and record email + sub + username BEFORE touching anything.**
2. **Purge BOTH identity keys.** The sub migration copies rows; the same person's data exists
   under the email key and the sub key. Deleting one leaves the other orphaned.
3. **Data first, Cognito user LAST.**
4. **Disable first, delete after the last ID token has expired.** Disabling stops new tokens, but
   API Gateway only checks signature and expiry, so an ID token issued a minute earlier keeps
   working until it expires and an open tab can write data back. `--apply` refuses while a live
   Cognito user is not disabled, or was disabled less than *ID token lifetime + 10 minutes* ago.
   The lifetime is read from the app clients in AWS (the longest one counts); if it cannot be
   read, `--apply` refuses.

## Data inventory

All user content lives in (verified 2026-07-25; account `325611188595`, region `us-east-1`,
user pool `us-east-1_7nPLOwl43`):

| Store | Keying | Deletion path |
|---|---|---|
| `Users` | PK `userId` (email and/or sub) | script |
| `ResumeAnalysis` | PK `userId`, SK `analysisId` (incl. `counter#` rate-limit rows) | script |
| `InterviewSessions` | PK `userId`, SK `sessionId` (incl. `counter#` rows) | script |
| `ResumeApplications` | PK `userId`, SK `applicationId` | script |
| `InterviewStartRequests` | PK `requestKey` = `{userId}#{clientRequestId}`, 1h TTL | script (scan) |
| `ResumeCache` | content-hash key, 48h TTL (+≤48h TTL lag) | **not per-user deletable**; expires ≤4 days < the 7-day promise — compliant by TTL |
| `ContactCache` | company/domain key | contact rows hold no per-user data; daily-limit rows hold an irreversible user digest and that day's lookup count, no email, 48h TTL; out of scope |
| S3 `resume-app-uploads-wenhaohe` | `{userId}/{analysisId}/{fileName}` | script (purged-prefix rule, see below) |
| CloudWatch Lambda logs | may contain email userId + resume-derived fragments | not per-user deletable; 90-day retention, disclosed in privacy §5. **Every new Lambda must set 90-day retention at creation** (see CLAUDE.md) |
| Stripe | customer metadata | manual, Stripe dashboard, only if the Users row has a `stripeCustomerId`. The script prints the IDs and refuses `--apply` while a subscription is live; it never calls Stripe |
| Deepgram | interview audio in transit | not stored by us; nothing to delete |

**S3 safety rule (prevents the one irreversible foot-gun):** the script deletes only objects
under a *purged* identity prefix. A row's stored `s3Key` can point into another identity's
prefix (e.g. an orphaned sub-twin row pointing at a live re-registered email account's PDF) —
those are flagged `KEEP`, never deleted. If a sub belongs to a live Cognito user whose email is
not being purged, the script aborts unless `--force`.

## Procedure

| Step | Command | Wait before the next step | Can it be undone? |
|---|---|---|---|
| 1 | dry run | none | nothing changed |
| 2 | `--disable` | ID token lifetime + 10 min (70 min for a 60 min lifetime); the script prints it | yes, `--enable` |
| 3 | Stripe, by hand, only if step 1 printed IDs | until the Users row shows it, usually seconds | not a canceled subscription |
| 4 | `--apply --delete-cognito-user` | 15 min | **no** |
| 5 | `--verify` | — | read-only |

Allow about 1.5 hours in total. Every step is safe to repeat after a failure: run the same
command again.

```bash
cd ops
```

**1. Dry run.** Read-only, resolves email → sub and prints every row and object.

```bash
python3 delete_user_data.py --email user@example.com
```

Expect `Cognito user FOUND`, the list, the Stripe IDs if there are any, then:

```
--apply for user@example.com: the account is not disabled. Run --disable first.
DRY RUN — nothing written. Re-run with --apply to delete. NO ROLLBACK.
```

`Cognito user NOT found` for somebody who has an account means the email is misspelled. Upper and
lower case count. Stop and find the exact spelling.

**2. Disable.** Signs the user out everywhere, blocks sign-in, deletes nothing. Type `DISABLE`.

```bash
python3 delete_user_data.py --email user@example.com --disable
```

```
disabled user@example.com (<username>), record: …/deletion-manifests/disable-<sub>.json
user@example.com: disabled since 2026-10-05T12:00:02Z. No data was deleted.
  --apply: tokens issued before the account was disabled may still work. Wait 70 min more, until 2026-10-05T13:10:02Z.
```

Repeating it does not restart the wait, so use it to see how long is left. If somebody enables the
account in between, or an earlier `--disable` stopped halfway, the wait starts again.

*Changed their mind?* Before step 4 only. Type `ENABLE`:

```bash
python3 delete_user_data.py --email user@example.com --enable
```

Expect `enabled user@example.com …`. They have to sign in again. Refused once `--apply` has started,
and for accounts this script did not disable.

**3. Stripe.** Only if step 1 printed IDs. In the Stripe dashboard, cancel a live subscription
*immediately* (not at period end), then delete the customer. Do it now: the IDs leave the database
in step 4 (the manifest keeps a copy). Run step 1 again; `STILL LIVE` must be gone. If it stays
although Stripe says canceled, add `--skip-stripe-check` to step 4.

**4. Delete. No way back.** Type `DELETE`.

```bash
python3 delete_user_data.py --email user@example.com --apply --delete-cognito-user
```

```
Manifest written: …/deletion-manifests/manifest-<time>.json
deleted s3://… , deleted ResumeAnalysis … , … , deleted Users …
deleted Cognito user <username> (user@example.com)
Done. Wait 15 min, then run --verify (see the runbook).
```

- `REFUSED, nothing deleted.` says why and how many minutes are left.
- After deleting, the script lists everything again and deletes what appeared meanwhile, at most
  three rounds. `ERROR: data is still there after 3 rounds` means something keeps writing. The
  Cognito user is kept in that case. Find the writer, then run step 4 again.
- `--yes` skips the prompt; only for non-interactive runs.
- Without `--delete-cognito-user` the data goes and the account stays, disabled. `--enable` refuses
  after that; enable it in the AWS console if it must work again.

**5. Verify.** Read-only, 15 minutes later. An upload link works for 300 s and an analysis runs for
at most 120 s, so an earlier result proves nothing and is always `INCONCLUSIVE`.

```bash
python3 delete_user_data.py --email user@example.com --verify
```

```
VERIFY PASS — rows=0 s3_objects=0 keys_checked=2 (<email>, <sub>) cognito=checked, absent
```

`Manifest: …` and `keys recovered from manifest: […]` appear above it, and the exit code is 0.
`keys_checked` must list EVERY key the manifests recorded — that is the point of the line.

### AWS permissions

The person running the script needs, in `us-east-1`:

| Resource | Actions |
|---|---|
| user pool `us-east-1_7nPLOwl43` | `cognito-idp:ListUsers`, `AdminGetUser`, `ListUserPoolClients`, `DescribeUserPoolClient`, `AdminUserGlobalSignOut`, `AdminDisableUser`, `AdminEnableUser`, `AdminDeleteUser` |
| tables `Users`, `ResumeAnalysis`, `InterviewSessions`, `ResumeApplications` | `dynamodb:Query`, `dynamodb:DeleteItem` |
| table `InterviewStartRequests` | `dynamodb:Scan`, `dynamodb:DeleteItem` |
| bucket `resume-app-uploads-wenhaohe` | `s3:ListBucket`, and `s3:DeleteObject` on its objects |

Missing Cognito read permissions make `--apply` refuse. A missing delete permission stops it
halfway: fix it and run step 4 again.

### `--verify` exit codes

The exit code, not the wording, is what the audit trail rests on:

| code | verdict | meaning |
| --- | --- | --- |
| `0` | `VERIFY PASS` | key set complete **and** nothing found under it |
| `1` | `VERIFY FAIL` | data still present under the keys that were checked |
| `2` | `VERIFY INCONCLUSIVE` | the run cannot support a conclusion, see below |

The lines starting with `***` give the reason for exit 2:

- the last `--apply` was less than 15 minutes ago (whatever was found);
- no manifest records an `--apply` for these keys: nothing was deleted, the email or sub is
  misspelled, or the manifest is on another machine (`--manifest <path>`);
- only the email is known and no sub, so sub-keyed rows were never looked for: add `--sub`;
- a manifest cannot be read;
- a PDF that a deleted row pointed at is still stored under an identity that was not purged;
- `--manifest` pointed at a different identity's manifest (this one prints no `VERIFY` line).

Exit 2 is the one to watch: it prints `rows=0` like a pass does, because nothing *was* found
under the keys it managed to check. It is **not** evidence of deletion and must not be filed as
such. An exit code without any `VERIFY` line (for example an AWS error) is no verdict either.

Keep the user's deletion-request email and the `VERIFY PASS` output together — that is the
audit trail for the 7-day promise. File the whole `VERIFY` line, not just the word `PASS`:
`keys_checked` and `cognito=` are what make it self-describing months later.

## Edge cases

- **Orphan cleanup (Cognito user already gone):** pass the dead keys explicitly via `--email`
  and/or `--sub`; the script notes "orphan-cleanup mode". `--delete-cognito-user` errors. No
  `--disable` and no wait: there is no account left to sign in with. When nothing is found, no
  manifest is written.
- **PDF left under another identity (`KEEP` in the plan, `Still stored` on verify):** a row of the
  purged sub pointed into the prefix of an email that was not purged. If that email has no account
  any more, purge it too (`--email <email> --apply`). If a new account uses the email, compare the
  analysis ID in the path with that account's rows; when it is not theirs, delete the one object by
  hand. `--verify` passes once the object is gone.
- **`--force`:** only skips the check for keys of another live account. That account still has to be
  disabled and waited for.
- **Email since re-registered by a new account:** the email key belongs to the *live* account.
  Purge only `--sub <old-sub>`; do not pass the email. The S3 prefix rule protects the live
  account's files automatically.
- **Deleted user tries to sign in afterwards:** Cognito anti-enumeration returns the generic
  "Incorrect username or password" — expected, and desirable (the login page cannot be used to
  probe whether an email ever existed).

## Re-validation recipe (run after any change to identity handling or storage layout)

1. Register a throwaway account; run one analysis (real PDF), one short interview, add one
   tracker application.
2. Dry-run: expect 1 Users row, the three content rows, `counter#` rows, 1 idempotency row,
   1 S3 object — and nothing else.
3. Leave the app open in a tab, `--disable`, then `--enable`: signing in works again. `--disable`
   once more. Check that the printed wait matches the ID token lifetime in the Cognito console,
   and that `--apply` refuses before it is over. Signing in must fail.
4. After the wait `--apply --delete-cognito-user`, 15 minutes later `--verify` → PASS (exit 0).
   PASS asserts two things at once: nothing remains, **and** the key set checked covered every key
   the manifests recorded — confirm `keys_checked` lists them all. An `INCONCLUSIVE` (exit 2) here
   means the recipe did not actually re-validate anything.
5. Delete promptly — a lingering test account skews user counts.
