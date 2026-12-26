#!/usr/bin/env python3
"""Account-deletion script, per account-deletion-runbook.md (same directory).

Purges every store that keys user content by identity:
  Users / ResumeAnalysis / InterviewSessions / ResumeApplications  (query by PK, both keys)
  InterviewStartRequests                                           (scan, requestKey prefix)
  s3://resume-app-uploads-wenhaohe                                 (identity prefixes)
and finally, only with --delete-cognito-user, the Cognito user itself.

Order is load-bearing (2026-07-23 incident): resolve + record identity FIRST, delete data,
delete Cognito LAST. See the runbook for why.

A live account is disabled first and deleted later: an ID token stays valid at API Gateway
until it expires, whatever Cognito says, so deleting before that lets the user's own open tab
write data back. --apply refuses until the wait is over.

Default is DRY RUN (enumerates, prints, writes nothing). --apply deletes. --verify is a
standalone read-only check that everything is gone. NO ROLLBACK EXISTS for --apply.

Usage:
  delete_user_data.py --email user@x.com                     # dry-run, resolves sub from Cognito
  delete_user_data.py --email user@x.com --disable           # block sign-in, starts the wait
  delete_user_data.py --email user@x.com --enable            # undo --disable, before --apply only
  delete_user_data.py --email user@x.com --apply             # delete data, keep Cognito user
  delete_user_data.py --email user@x.com --apply --delete-cognito-user   # full deletion
  delete_user_data.py --sub <dead-sub> --apply               # orphan cleanup (no Cognito user)
  delete_user_data.py --email user@x.com --verify            # 15 minutes after --apply or later
"""
import argparse
import datetime
import json
import math
import os
import subprocess
import sys

REGION = "us-east-1"
USER_POOL_ID = "us-east-1_7nPLOwl43"
UPLOADS_BUCKET = "resume-app-uploads-wenhaohe"
MANIFEST_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "deletion-manifests")

# --verify exit-code contract. The published 7-day deletion promise is evidenced
# by this exit code, so "not evidence" must never look like "evidence".
#   0  VERIFY PASS         — key set complete AND nothing found under it
#   1  VERIFY FAIL         — data still present under the keys that were checked
#   2  VERIFY INCONCLUSIVE — the run cannot support a conclusion: the key set is
#                            known-incomplete, the last --apply is too recent, a
#                            stored PDF was left for a person to judge, or the
#                            operator pointed --verify at a manifest belonging to
#                            a different identity

# --apply waits for the ID token lifetime (read from AWS) plus this. It also covers an
# upload link (300 s) handed out with the last valid token, and the analysis it starts (120 s).
TOKEN_MARGIN_SECONDS = 10 * 60
# --verify cannot conclude anything sooner than this after the last --apply.
VERIFY_WAIT_SECONDS = 15 * 60
MAX_DELETE_ROUNDS = 3
UNIT_SECONDS = {"seconds": 1, "minutes": 60, "hours": 3600, "days": 86400}
ENDED_SUBSCRIPTION_STATUSES = ("canceled", "incomplete_expired")

# table -> sort key attribute (None = partition key only)
TABLES = {
    "Users": None,
    "ResumeAnalysis": "analysisId",
    "InterviewSessions": "sessionId",
    "ResumeApplications": "applicationId",
}
START_REQUESTS_TABLE = "InterviewStartRequests"


def now():
    return datetime.datetime.now(datetime.timezone.utc).timestamp()


def iso(ts):
    return datetime.datetime.fromtimestamp(ts, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_time(value):
    """Epoch seconds from a manifest timestamp, an ISO time or AWS CLI v1's number."""
    if isinstance(value, (int, float)):
        return float(value)
    try:
        t = datetime.datetime.strptime(value, "%Y%m%dT%H%M%SZ").replace(tzinfo=datetime.timezone.utc)
    except ValueError:
        t = datetime.datetime.fromisoformat(value.replace("Z", "+00:00"))
    if t.tzinfo is None:
        raise ValueError(f"time without a zone: {value}")
    return t.timestamp()


def minutes(seconds):
    return f"{math.ceil(seconds / 60)} min"


def write_json(path, data):
    """Replace the file in one step: a crash never leaves half a manifest."""
    os.makedirs(MANIFEST_DIR, exist_ok=True)
    with open(path + ".tmp", "w") as f:
        json.dump(data, f, indent=2)
    os.replace(path + ".tmp", path)


def confirm(word, prompt):
    try:
        typed = input(f"Type {word} to {prompt}: ")
    except EOFError:
        typed = ""
    if typed.strip() != word:
        sys.exit("Not confirmed; nothing changed.")


def aws(*args):
    out = subprocess.check_output(["aws", *args, "--region", REGION])
    return json.loads(out) if out.strip() else {}


def aws_write(*args):
    subprocess.run(["aws", *args, "--region", REGION], check=True,
                   stdout=subprocess.DEVNULL)


def cognito_users_by(attr, value):
    resp = aws("cognito-idp", "list-users", "--user-pool-id", USER_POOL_ID,
               "--filter", f'{attr} = "{value}"')
    users = []
    for u in resp.get("Users", []):
        attrs = {a["Name"]: a["Value"] for a in u["Attributes"]}
        users.append({"username": u["Username"], "sub": attrs.get("sub"),
                      "email": attrs.get("email")})
    return users


def resolve(email, keys, may_continue):
    """Look up every key in Cognito. Returns (purge keys, live users by username).

    Adds the sub of any user found by email. A live user whose own email is not among the
    keys is somebody else's account, or this one spelled differently: stop.
    """
    keys = list(dict.fromkeys(keys))
    live = {}
    for key in list(keys):
        users = cognito_users_by("email" if "@" in key else "sub", key)
        if not users and key == email:
            print(f"Cognito user NOT found for {email} (orphan-cleanup mode)")
        for u in users:
            if u["username"] not in live:
                print(f"Cognito user FOUND  email={u['email']} sub={u['sub']} "
                      f"username={u['username']}")
            live[u["username"]] = u
            if u["sub"] and u["sub"] not in keys:
                keys.append(u["sub"])
    for u in live.values():
        if u["email"] not in keys:
            print(f"*** DANGER: a key belongs to LIVE Cognito user {u['email']} "
                  f"({u['username']}), whose email key is NOT among the keys given.")
            if not may_continue:
                sys.exit("Aborting. If this is the right person, use the email exactly as "
                         "shown above. Re-run with --force only if you are certain.")
    return keys, live


# ---- Disable first, delete later ----
# One record per account, disable-<sub>.json: identity plus a list of events. Only a last
# event of "disabled" starts the wait, so a run that stopped halfway never counts.

def record_path(user):
    return os.path.join(MANIFEST_DIR, f"disable-{user['sub']}.json")


def load_record(user):
    if not os.path.exists(record_path(user)):
        return None
    with open(record_path(user)) as f:
        return json.load(f)


def add_event(user, event):
    record = load_record(user) or {**user, "events": []}
    record["events"].append({"event": event, "at": iso(now())})
    write_json(record_path(user), record)


def last_event(user):
    record = load_record(user)
    return record["events"][-1] if record else {"event": None}


def get_user(user):
    return aws("cognito-idp", "admin-get-user", "--user-pool-id", USER_POOL_ID,
               "--username", user["username"])


def set_enabled(user, enabled):
    aws_write("cognito-idp", "admin-enable-user" if enabled else "admin-disable-user",
              "--user-pool-id", USER_POOL_ID, "--username", user["username"])
    if get_user(user).get("Enabled") is not enabled:
        sys.exit(f"AWS accepted the request but {user['username']} does not show "
                 f"Enabled={enabled}. Run the same command again.")


def id_token_seconds():
    """Longest ID token lifetime of any app client: a token may come from any of them."""
    clients, token = [], None
    while True:
        cmd = ["cognito-idp", "list-user-pool-clients", "--user-pool-id", USER_POOL_ID]
        if token:
            cmd += ["--next-token", token]
        resp = aws(*cmd)
        clients += [c["ClientId"] for c in resp["UserPoolClients"]]
        token = resp.get("NextToken")
        if not token:
            break
    lifetimes = []
    for client_id in clients:
        client = aws("cognito-idp", "describe-user-pool-client", "--user-pool-id", USER_POOL_ID,
                     "--client-id", client_id)["UserPoolClient"]
        # Hours is what the API documents for a missing unit. A missing value is not guessed.
        unit = (client.get("TokenValidityUnits") or {}).get("IdToken") or "hours"
        value = client.get("IdTokenValidity")
        if not value:
            raise ValueError(f"app client {client_id} reports no IdTokenValidity")
        lifetimes.append(value * UNIT_SECONDS[unit])
    return max(lifetimes)


def why_not_ready(user):
    """None when --apply may delete this live user's data, else the reason it may not."""
    try:
        info = get_user(user)
        if info.get("Enabled") is not False:
            return "the account is not disabled. Run --disable first."
        event = last_event(user)
        if event["event"] != "disabled":
            return ("no finished --disable is recorded in this checkout, so the wait cannot be "
                    "measured. Run --disable (safe to repeat).")
        # The later of the two: AWS also moves its date when somebody re-enabled and
        # disabled the account in the console after our record was written.
        start = max(parse_time(event["at"]), parse_time(info["UserLastModifiedDate"]))
        ready = start + id_token_seconds() + TOKEN_MARGIN_SECONDS
    except Exception as e:  # anything unreadable means "do not delete"
        return f"could not read the account state or the ID token lifetime ({type(e).__name__}: {e})."
    if now() <= ready:
        return (f"tokens issued before the account was disabled may still work. "
                f"Wait {minutes(ready - now())} more, until {iso(ready)}.")
    return None


def require_ready(live):
    problems = [f"{u['email']} ({u['username']}): {why}"
                for u in live.values() if (why := why_not_ready(u))]
    if problems:
        sys.exit("\nREFUSED, nothing deleted.\n" + "\n".join(problems))


def disable(live):
    if not live:
        sys.exit("No such Cognito user, nothing to disable. Check the spelling and the "
                 "upper/lower case of the email.")
    todo = [u for u in live.values()
            if last_event(u)["event"] != "disabled" or get_user(u).get("Enabled") is not False]
    if todo:
        confirm("DISABLE", f"block sign-in for {', '.join(u['email'] for u in todo)} "
                           f"(no data is deleted)")
    for u in todo:
        # Sign out, then disable. Disabling revokes the tokens of anyone who signed in
        # between the two, and AWS does not document signing out a disabled user, so a
        # rerun that finds both done does not repeat it.
        both_done = (last_event(u)["event"] == "signed_out"
                     and get_user(u).get("Enabled") is False)
        if not both_done:
            add_event(u, "disable_started")
            aws_write("cognito-idp", "admin-user-global-sign-out",
                      "--user-pool-id", USER_POOL_ID, "--username", u["username"])
            add_event(u, "signed_out")
            set_enabled(u, False)
        add_event(u, "disabled")
        print(f"disabled {u['email']} ({u['username']}), record: {record_path(u)}")
    for u in live.values():
        print(f"{u['email']}: disabled since {last_event(u)['at']}. No data was deleted.")
        print(f"  --apply: {why_not_ready(u) or 'ready now.'}")


def enable(live):
    if not live:
        sys.exit("No such Cognito user, nothing to enable.")
    todo = []
    for u in live.values():
        if last_event(u)["event"] in (None, "enabled"):
            if get_user(u).get("Enabled") is True:
                print(f"{u['email']} ({u['username']}) is already enabled.")
                continue
            sys.exit(f"REFUSED: {u['username']} was not disabled by this script. Find out why it "
                     f"is disabled, then use the AWS console.")
        applied, unreadable = load_manifests([u["sub"]])
        if applied or unreadable:
            sys.exit(f"REFUSED: --apply has already run for this account, or a manifest cannot be "
                     f"read, so data may be gone: {', '.join([*applied, *unreadable])}. If the "
                     f"account must work again anyway, enable it in the AWS console.")
        todo.append(u)
    if todo:
        confirm("ENABLE", f"allow sign-in again for {', '.join(u['email'] for u in todo)}")
    for u in todo:
        add_event(u, "enable_started")
        set_enabled(u, True)
        add_event(u, "enabled")
        print(f"enabled {u['email']} ({u['username']}). They have to sign in again. "
              f"Deleting later needs a new --disable and a new wait.")


def query_rows(table, key):
    items, start_key = [], None
    while True:
        cmd = ["dynamodb", "query", "--table-name", table,
               "--key-condition-expression", "userId = :u",
               "--expression-attribute-values", json.dumps({":u": {"S": key}})]
        if start_key:
            cmd += ["--exclusive-start-key", json.dumps(start_key)]
        resp = aws(*cmd)
        items += resp.get("Items", [])
        start_key = resp.get("LastEvaluatedKey")
        if not start_key:
            return items


def scan_start_requests(key):
    items, start_key = [], None
    while True:
        cmd = ["dynamodb", "scan", "--table-name", START_REQUESTS_TABLE,
               "--filter-expression", "begins_with(requestKey, :p)",
               "--expression-attribute-values", json.dumps({":p": {"S": key + "#"}})]
        if start_key:
            cmd += ["--exclusive-start-key", json.dumps(start_key)]
        resp = aws(*cmd)
        items += resp.get("Items", [])
        start_key = resp.get("LastEvaluatedKey")
        if not start_key:
            return items


def list_s3(prefix):
    keys, token = [], None
    while True:
        cmd = ["s3api", "list-objects-v2", "--bucket", UPLOADS_BUCKET,
               "--prefix", prefix]
        if token:
            cmd += ["--continuation-token", token]
        resp = aws(*cmd)
        keys += [o["Key"] for o in resp.get("Contents", [])]
        token = resp.get("NextContinuationToken")
        if not token:
            return keys


def stripe_ids(row):
    """The Stripe side of a Users row, or None. No Stripe call: this is what we stored."""
    def text(name):
        return row.get(name, {}).get("S", "")
    customer, subscription = text("stripeCustomerId"), text("stripeSubscriptionId")
    if not customer and not subscription:
        return None
    status = text("subscriptionStatus")
    # A Sprint is a one-time payment: its row says "active" without any subscription.
    live = (status not in ENDED_SUBSCRIPTION_STATUSES if subscription
            else status in ("active", "trialing", "past_due") and "sprint" not in text("plan"))
    return {"userId": text("userId"), "customer": customer, "subscription": subscription,
            "status": status, "live": live}


def refuse_live_subscription(plan, skip):
    live = [s for s in plan["stripe"] if s["live"]]
    if live and not skip:
        sys.exit("\nREFUSED: subscription still live: "
                 + ", ".join(f"{s['subscription'] or '(no id stored)'} ({s['status'] or 'no status'}, "
                             f"customer {s['customer'] or 'unknown'})" for s in live)
                 + "\nCancel it in Stripe first, or the person keeps being charged. The Users row "
                   "shows it a few seconds later.\nIf Stripe says it is already canceled, re-run with "
                   "--skip-stripe-check.")


def enumerate_all(purge_keys):
    """Everything currently stored under the given identity keys."""
    plan = {"tables": {}, "start_requests": [], "s3_objects": [], "s3_foreign": [],
            "stripe": []}
    stored_s3_keys = []
    for table, sk in TABLES.items():
        for key in purge_keys:
            rows = query_rows(table, key)
            entries = []
            for it in rows:
                sk_val = it.get(sk, {}).get("S", "") if sk else ""
                entries.append(sk_val)
                if table == "Users" and stripe_ids(it):
                    plan["stripe"].append(stripe_ids(it))
                if table == "ResumeAnalysis":
                    s3k = it.get("s3Key", {}).get("S", "")
                    if s3k:
                        stored_s3_keys.append(s3k)
            plan["tables"].setdefault(table, {})[key] = entries
    for key in purge_keys:
        plan["start_requests"] += [it["requestKey"]["S"] for it in scan_start_requests(key)]

    s3_set = set()
    for key in purge_keys:
        s3_set.update(list_s3(key + "/"))
    # Stored s3Key pointers: only delete objects living under a purged identity prefix.
    # A pointer into a non-purged prefix belongs to a live identity (e.g. a sub-twin row
    # pointing at the live email account's PDF) — flag it, never delete it.
    for s3k in stored_s3_keys:
        owner = s3k.split("/", 1)[0]
        if owner in purge_keys:
            s3_set.add(s3k)
        else:
            plan["s3_foreign"].append(s3k)
    plan["s3_objects"] = sorted(s3_set)
    return plan


def count(plan):
    rows = sum(len(e) for by_key in plan["tables"].values() for e in by_key.values())
    return rows + len(plan["start_requests"]), len(plan["s3_objects"])


def print_plan(plan, purge_keys, verb):
    for table in TABLES:
        for key in purge_keys:
            entries = plan["tables"].get(table, {}).get(key, [])
            print(f"{table:22s} {key} : {len(entries)} row(s)")
            for e in entries:
                print(f"    {verb} {table} userId={key}" + (f" sk={e}" if e else ""))
    print(f"{START_REQUESTS_TABLE:22s} (prefix scan) : {len(plan['start_requests'])} row(s)")
    for rk in plan["start_requests"]:
        print(f"    {verb} requestKey={rk}")
    print(f"s3://{UPLOADS_BUCKET}   : {len(plan['s3_objects'])} object(s)")
    for k in plan["s3_objects"]:
        print(f"    {verb} {k}")
    if plan["s3_foreign"]:
        print("\n*** NOT deleted — stored s3Key pointers into NON-purged identity prefixes")
        print("*** (these objects belong to a live identity; see runbook edge cases):")
        for k in plan["s3_foreign"]:
            print(f"    KEEP {k}")
    if plan["stripe"]:
        print("\n*** Stripe: handle this in the Stripe dashboard BEFORE deleting. The script never")
        print("*** calls Stripe, and the Users row holding these IDs is about to go:")
        for s in plan["stripe"]:
            print(f"    customer={s['customer'] or '-'} subscription={s['subscription'] or '-'} "
                  f"status={s['status'] or '-'}{'  <-- STILL LIVE' if s['live'] else ''}")
    return count(plan)


def read_manifest(path):
    with open(path) as f:
        data = json.load(f)
    if not isinstance(data["purge_keys"], list):
        raise ValueError("purge_keys is not a list")
    data["plan"]["s3_foreign"]
    apply_time(data)
    return data


def apply_time(data):
    """When this --apply last deleted something. Old manifests only know when it started."""
    return max(parse_time(data[k]) for k in ("timestamp", "last_delete_at") if data.get(k))


def load_manifests(keys, explicit_path=None):
    """Every manifest of this person: {path: data}, plus the paths that cannot be read.

    WHY THIS EXISTS: --apply writes the manifest BEFORE deleting anything, then
    deletes the Cognito user LAST. --verify runs after that, so Cognito can no longer
    resolve the sub. The manifest is the only record of those keys that outlives the
    Cognito user, so --verify reads it instead of re-deriving them.

    ALL of them, not the newest: a second --apply runs without the Cognito user, so its
    manifest lists the email only, and reading just that one forgets the sub. Manifests
    belong together when they share a key, directly or through another manifest.
    """
    keys = {k for k in keys if k}
    found, others, unreadable = {}, {}, []
    if explicit_path:
        try:
            data = read_manifest(explicit_path)
        except (OSError, ValueError, KeyError, TypeError) as e:
            print(f"Cannot read --manifest {explicit_path}: {e}", file=sys.stderr)
            sys.exit(2)
        # An explicit path is what a human reaches for under time pressure, and a
        # mistyped one would verify this user against ANOTHER user's key set, i.e. a
        # false PASS with this user's real sub never queried. The operator proves
        # kinship by naming at least one key the manifest records.
        #
        # Intersection, not equality, and not "every supplied key": an operator may
        # legitimately name extra keys beyond the manifest, and a pure orphan-sub purge
        # records no email at all, so demanding --email here would make that shape
        # permanently unverifiable.
        if not keys & set(data["purge_keys"]):
            print(f"--manifest {explicit_path} lists none of the identity keys you "
                  f"supplied ({sorted(keys)}) in purge_keys "
                  f"(it lists: {data['purge_keys']}).", file=sys.stderr)
            print("Refusing to verify one identity against another's manifest — that "
                  "would report a false PASS.", file=sys.stderr)
            sys.exit(2)
        found[explicit_path] = data
        keys |= set(data["purge_keys"])
    for name in sorted(os.listdir(MANIFEST_DIR)) if os.path.isdir(MANIFEST_DIR) else []:
        if name.startswith("manifest-") and name.endswith(".json"):
            path = os.path.join(MANIFEST_DIR, name)
            try:
                others[path] = read_manifest(path)
            except (OSError, ValueError, KeyError, TypeError):
                unreadable.append(path)
    while True:
        related = [p for p, d in others.items() if p not in found and keys & set(d["purge_keys"])]
        if not related:
            return found, unreadable
        for p in related:
            found[p] = others[p]
            keys |= set(others[p]["purge_keys"])


def verify(email, subs, explicit_path):
    supplied = [k for k in [email, *subs] if k]
    manifests, unreadable = load_manifests(supplied, explicit_path)
    # UNION, not override: naming one of two subs does not un-delete the other. Extra
    # keys an operator adds are simply queried too; this mode is read-only.
    recorded = [k for data in manifests.values() for k in data["purge_keys"]]
    for path in manifests:
        print(f"Manifest: {path}")
    if manifests:
        recovered = [k for k in dict.fromkeys(recorded) if k not in supplied]
        print(f"  keys recovered from manifest: {recovered or '(none beyond the ones given)'}")
    purge_keys, live = resolve(email, supplied + recorded, may_continue=True)
    print_keys(purge_keys)

    plan = enumerate_all(purge_keys)
    rows, objs = print_plan(plan, purge_keys, "FOUND")
    # PDFs a deleted row pointed at, outside the purged prefixes. The rows are gone, so
    # only the manifests still know about them.
    plans = [p for data in manifests.values() for p in [data["plan"], *data.get("later_plans", [])]]
    foreign = sorted({k for p in plans for k in p["s3_foreign"]
                      if k.split("/", 1)[0] not in purge_keys and k in list_s3(k)})

    clean = rows == 0 and objs == 0 and not live
    summary = (f"rows={rows} s3_objects={objs} "
               f"keys_checked={len(purge_keys)} ({', '.join(purge_keys)}) "
               f"cognito=checked, {'STILL PRESENT' if live else 'absent'}")

    doubts = []
    if not manifests:
        doubts.append("No manifest records an --apply for these keys. Either nothing was deleted, "
                      "the email or sub is misspelled (upper/lower case counts), or the manifest "
                      "is on another machine: pass it with --manifest.")
    elif all("@" in k for k in purge_keys):
        doubts.append("Only the email is known: no manifest and no --sub names this person's sub, so "
                      "rows keyed by it were never looked for. A misspelled email looks the same. "
                      "Add --sub if you can find it.")
    doubts += [f"Cannot read {p}. It may hold more keys of this person." for p in unreadable]
    doubts += [f"Still stored: s3://{UPLOADS_BUCKET}/{k}. A deleted row pointed at it, but it is "
               f"under an identity that was not purged. Decide by hand (runbook, edge cases)."
               for k in foreign]
    wait = max((apply_time(d) for d in manifests.values()), default=0) + VERIFY_WAIT_SECONDS - now()
    if wait > 0:
        doubts.append(f"The last --apply was less than {minutes(VERIFY_WAIT_SECONDS)} ago. An old "
                      f"upload link works for 300 s and a running analysis for 120 s, so data can "
                      f"still arrive. "
                      f"Wait {minutes(wait)} more, then run --verify again.")
        if not clean:
            doubts.append("Something IS still present, see above. If it is still there after the "
                          "wait, --verify will say FAIL.")
    # Residue is a definite failure whatever else is in doubt, except right after --apply.
    elif not clean:
        print(f"\nVERIFY FAIL — {summary}")
        sys.exit(1)
    if doubts:
        print(f"\nVERIFY INCONCLUSIVE — {summary}")
        for d in doubts:
            print(f"*** {d}")
        print("*** This run is NOT evidence of deletion and must not be filed as one.")
        sys.exit(2)
    print(f"\nVERIFY PASS — {summary}")


def print_keys(purge_keys):
    print(f"\nIdentity keys ({len(purge_keys)}):")
    for k in purge_keys:
        print(f"  {k}")
    print()


def delete_plan(plan, purge_keys):
    for k in plan["s3_objects"]:
        aws_write("s3api", "delete-object", "--bucket", UPLOADS_BUCKET, "--key", k)
        print(f"deleted s3://{UPLOADS_BUCKET}/{k}")

    for table, sk in TABLES.items():
        if table == "Users":
            continue  # Users rows go last among tables — data first
        for key in purge_keys:
            for e in plan["tables"][table][key]:
                dk = {"userId": {"S": key}}
                if sk:
                    dk[sk] = {"S": e}
                aws_write("dynamodb", "delete-item", "--table-name", table,
                          "--key", json.dumps(dk))
                print(f"deleted {table} userId={key}" + (f" sk={e}" if e else ""))
    for rk in plan["start_requests"]:
        aws_write("dynamodb", "delete-item", "--table-name", START_REQUESTS_TABLE,
                  "--key", json.dumps({"requestKey": {"S": rk}}))
        print(f"deleted {START_REQUESTS_TABLE} requestKey={rk}")
    for key in purge_keys:
        for _ in plan["tables"]["Users"][key]:
            aws_write("dynamodb", "delete-item", "--table-name", "Users",
                      "--key", json.dumps({"userId": {"S": key}}))
            print(f"deleted Users userId={key}")


def apply(plan, purge_keys, cognito_matches, args):
    """Manifest first, then S3, then rows, Cognito LAST."""
    ts = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    mpath = os.path.join(MANIFEST_DIR, f"manifest-{ts}.json")
    if os.path.exists(mpath):
        sys.exit(f"{mpath} already exists; nothing deleted. Run the command again.")
    manifest = {"timestamp": ts, "purge_keys": purge_keys, "cognito": cognito_matches,
                "plan": plan, "later_plans": []}
    write_json(mpath, manifest)
    print(f"\nManifest written: {mpath}")

    try:
        for _ in range(MAX_DELETE_ROUNDS):
            delete_plan(plan, purge_keys)
            plan = enumerate_all(purge_keys)
            if not any(count(plan)):
                break
            print("\n*** Listed everything again: more data is there now.")
            print_plan(plan, purge_keys, "FOUND")
            manifest["later_plans"].append(plan)
            write_json(mpath, manifest)
            refuse_live_subscription(plan, args.skip_stripe_check)
        else:
            sys.exit(f"\nERROR: data is still there after {MAX_DELETE_ROUNDS} rounds, listed above. "
                     f"Something keeps writing. The Cognito user was NOT deleted. Find the writer, "
                     f"then run --apply again.")
        if args.delete_cognito_user:
            for u in cognito_matches:
                aws_write("cognito-idp", "admin-delete-user", "--user-pool-id", USER_POOL_ID,
                          "--username", u["username"])
                print(f"deleted Cognito user {u['username']} ({u['email']})")
    finally:
        manifest["last_delete_at"] = iso(now())
        write_json(mpath, manifest)

    print(f"\nDone. Wait {minutes(VERIFY_WAIT_SECONDS)}, then run --verify (see the runbook).")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--email")
    ap.add_argument("--sub", action="append", default=[])
    mode = ap.add_mutually_exclusive_group()
    mode.add_argument("--disable", action="store_true",
                      help="block sign-in and revoke sessions; deletes nothing")
    mode.add_argument("--enable", action="store_true",
                      help="undo --disable, only while --apply has not run")
    mode.add_argument("--apply", action="store_true")
    mode.add_argument("--verify", action="store_true")
    ap.add_argument("--manifest",
                    help="a manifest to read on --verify besides the ones in deletion-manifests/")
    ap.add_argument("--delete-cognito-user", action="store_true")
    ap.add_argument("--force", action="store_true",
                    help="proceed even if a purge key belongs to a live Cognito user "
                         "whose email is not being purged")
    ap.add_argument("--skip-stripe-check", action="store_true",
                    help="--apply even though the Users row shows a live subscription")
    ap.add_argument("--yes", action="store_true", help="skip the typed confirmation on --apply")
    args = ap.parse_args()

    if not args.email and not args.sub:
        ap.error("need --email and/or --sub")
    if args.manifest and not args.verify:
        ap.error("--manifest only applies to --verify")
    if (args.disable or args.enable) and (not args.email or args.sub or args.force or args.yes
                                          or args.delete_cognito_user or args.skip_stripe_check):
        ap.error("--disable and --enable take --email and nothing else")

    if args.verify:
        return verify(args.email, args.sub, args.manifest)

    # ---- Step 1: resolve identity before anything else ----
    purge_keys, live = resolve(args.email, [k for k in [args.email, *args.sub] if k], args.force)
    if args.disable:
        return disable(live)
    if args.enable:
        return enable(live)
    cognito_matches = [u for u in live.values() if args.email and u["email"] == args.email]
    if args.delete_cognito_user and not cognito_matches:
        sys.exit("--delete-cognito-user set but no Cognito user has exactly this email; aborting.")
    if args.apply:
        require_ready(live)
    print_keys(purge_keys)

    # ---- Step 2: enumerate ----
    plan = enumerate_all(purge_keys)
    rows, objs = print_plan(plan, purge_keys, "DELETE " if args.apply else "would delete")
    print(f"\nTOTAL: {rows} DynamoDB row(s), {objs} S3 object(s), "
          f"Cognito user(s): {len(cognito_matches) if args.delete_cognito_user else 0} to delete")

    if not rows and not objs and not live:
        print("\nNothing found under these keys, and no Cognito user. If you expected data, check the "
              "spelling and the upper/lower case of the email.")
        if args.apply:
            # A manifest here would let a later --verify "confirm" a misspelled email.
            sys.exit("Nothing was deleted and no manifest was written.")
    if not args.apply:
        for u in live.values():
            print(f"\n--apply for {u['email']}: {why_not_ready(u) or 'ready now.'}")
        print("\nDRY RUN — nothing written. Re-run with --apply to delete. NO ROLLBACK.")
        return

    refuse_live_subscription(plan, args.skip_stripe_check)
    if not args.yes:
        confirm("DELETE", f"permanently destroy the {rows} rows / {objs} objects above")
        require_ready(live)  # the prompt may have been open for hours

    # ---- Step 3: apply ----
    apply(plan, purge_keys, cognito_matches, args)


if __name__ == "__main__":
    main()
