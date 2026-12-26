#!/usr/bin/env python3
"""Offline tests for delete_user_data.py. Run: python3 ops/test_delete_user_data.py

The script runs for real against a fake `aws` command over in-memory stores. The fake
refuses any command it does not know, and no real process can be started from this file.
Manifests go to a temporary directory, never to ops/deletion-manifests/. All data is invented.

Not shown here: how AWS itself behaves (whether disabling moves UserLastModifiedDate,
whether a disabled user can be signed out, eventual consistency, IAM).
"""
import contextlib
import importlib.util
import io
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import types
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

sys.dont_write_bytecode = True


def _no_process(*a, **k):
    raise RuntimeError(f"a real process was about to start: {a}")


subprocess.Popen = os.system = _no_process

_spec = importlib.util.spec_from_file_location(
    "delete_user_data", Path(__file__).resolve().parent / "delete_user_data.py")
DEL = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(DEL)

ALICE, ALICE_SUB = "alice@example.test", "sub-alice"
BOB, BOB_SUB = "bob@example.test", "sub-bob"
PLUS, PLUS_SUB = "alice+jobs@example.test", "sub-plus"
SORT_KEY = {"Users": None, "ResumeAnalysis": "analysisId", "InterviewSessions": "sessionId",
            "ResumeApplications": "applicationId", "InterviewStartRequests": None}
PAGE = 2
HOUR = 3600
WAIT = HOUR + 600                  # the fake pool's ID tokens live 60 minutes

DISABLE = f"--email {ALICE} --disable"
ENABLE = f"--email {ALICE} --enable"
APPLY = f"--email {ALICE} --apply --delete-cognito-user --yes"
VERIFY = f"--email {ALICE} --verify"


class Clock:
    now = 0


class FakeDatetime(datetime):
    @classmethod
    def now(cls, tz=None):
        return cls.fromtimestamp(Clock.now, tz)


class Aws:
    """In-memory AWS behind the `aws` command line."""

    def __init__(self):
        self.tables = {name: [] for name in SORT_KEY}
        self.s3 = set()
        self.users = []
        self.clients = {"web": {"IdTokenValidity": 60, "TokenValidityUnits": {"IdToken": "minutes"}}}
        self.calls = []            # every write as (operation, options)
        self.crash_at = None       # fail the n-th write ...
        self.crash_after = False   # ... after it took effect
        self.after_write = None    # callback(operation, options)
        self.ignore_case = False
        self.denied = ()           # operations IAM refuses
        self.wire_dates = False    # AWS CLI v1 prints epoch numbers

    def user(self, name):
        return next(u for u in self.users if u["username"] == name)

    def set_enabled(self, name, enabled):
        self.user(name).update(enabled=enabled, modified=Clock.now)

    def command(self, cmd):
        assert cmd[0] == "aws" and cmd[-2:] == ["--region", "us-east-1"], cmd
        op, rest = cmd[2], cmd[3:-2]
        assert len(rest) % 2 == 0, cmd
        opt = dict(zip(rest[::2], rest[1::2]))
        assert opt.get("--user-pool-id", DEL.USER_POOL_ID) == DEL.USER_POOL_ID, cmd
        assert opt.get("--bucket", DEL.UPLOADS_BUCKET) == DEL.UPLOADS_BUCKET, cmd
        if op in self.denied:
            raise subprocess.CalledProcessError(254, cmd)
        read = getattr(self, "read_" + op.replace("-", "_"), None)
        if read:
            return read(opt)
        write = getattr(self, "write_" + op.replace("-", "_"))
        self.calls.append((op, opt))
        crash = self.crash_at == len(self.calls)
        if crash and not self.crash_after:
            raise subprocess.CalledProcessError(255, cmd)
        write(opt)
        if self.after_write:
            self.after_write(op, opt)
        if crash:
            raise subprocess.CalledProcessError(255, cmd)
        return {}

    @staticmethod
    def page(rows, start):
        start = int(start or 0)
        return rows[start:start + PAGE], str(start + PAGE) if start + PAGE < len(rows) else None

    def rows(self, opt, match):
        start = json.loads(opt.get("--exclusive-start-key", '{"at": 0}'))["at"]
        rows, more = self.page([r for r in self.tables[opt["--table-name"]] if match(r)], start)
        return {"Items": [{k: {"S": v} for k, v in r.items()} for r in rows],
                **({"LastEvaluatedKey": {"at": more}} if more else {})}

    def read_query(self, opt):
        assert opt["--key-condition-expression"] == "userId = :u"
        value = json.loads(opt["--expression-attribute-values"])[":u"]["S"]
        return self.rows(opt, lambda r: r["userId"] == value)

    def read_scan(self, opt):
        assert opt["--filter-expression"] == "begins_with(requestKey, :p)"
        value = json.loads(opt["--expression-attribute-values"])[":p"]["S"]
        return self.rows(opt, lambda r: r["requestKey"].startswith(value))

    def read_list_objects_v2(self, opt):
        keys, more = self.page(sorted(k for k in self.s3 if k.startswith(opt["--prefix"])),
                               opt.get("--continuation-token"))
        return {"Contents": [{"Key": k} for k in keys],
                **({"NextContinuationToken": more} if more else {})}

    def show(self, u):
        date = u["modified"] if self.wire_dates else \
            datetime.fromtimestamp(u["modified"], timezone.utc).isoformat()
        return {"Username": u["username"], "Enabled": u["enabled"], "UserLastModifiedDate": date}

    def read_list_users(self, opt):
        attr, value = re.fullmatch(r'(email|sub) = "(.*)"', opt["--filter"]).groups()
        fold = str.lower if self.ignore_case else str
        return {"Users": [{**self.show(u), "Attributes": [{"Name": "sub", "Value": u["sub"]},
                                                          {"Name": "email", "Value": u["email"]}]}
                          for u in self.users if fold(u[attr]) == fold(value)]}

    def read_admin_get_user(self, opt):
        return self.show(self.user(opt["--username"]))

    def read_list_user_pool_clients(self, opt):
        ids, more = self.page(sorted(self.clients), opt.get("--next-token"))
        return {"UserPoolClients": [{"ClientId": i} for i in ids],
                **({"NextToken": more} if more else {})}

    def read_describe_user_pool_client(self, opt):
        return {"UserPoolClient": self.clients[opt["--client-id"]]}

    def write_delete_item(self, opt):
        key = {k: v["S"] for k, v in json.loads(opt["--key"]).items()}
        table = self.tables[opt["--table-name"]]
        sk = SORT_KEY[opt["--table-name"]]
        assert sk is None or sk in key, key
        table[:] = [r for r in table if any(r[k] != v for k, v in key.items())]

    def write_delete_object(self, opt):
        self.s3.discard(opt["--key"])

    def write_admin_delete_user(self, opt):
        self.users.remove(self.user(opt["--username"]))

    def write_admin_disable_user(self, opt):
        self.set_enabled(opt["--username"], False)

    def write_admin_enable_user(self, opt):
        self.set_enabled(opt["--username"], True)

    def write_admin_user_global_sign_out(self, opt):
        # Worst case: assume AWS refuses this for a disabled user.
        if not self.user(opt["--username"])["enabled"]:
            raise subprocess.CalledProcessError(254, "sign-out")
        self.user(opt["--username"])["sessions"] = 0


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="delete-user-data-test-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.reset()
        for name, value in (
                ("datetime", types.SimpleNamespace(datetime=FakeDatetime, timezone=timezone)),
                ("subprocess", types.SimpleNamespace(
                    check_output=lambda cmd: json.dumps(self.aws.command(cmd)).encode(),
                    run=lambda cmd, check, stdout: self.aws.command(cmd), DEVNULL=None))):
            patch = mock.patch.object(DEL, name, value)
            patch.start()
            self.addCleanup(patch.stop)

    def reset(self):
        """A fresh world: Alice and two neighbours, one with a similar email."""
        shutil.rmtree(os.path.join(self.tmp, "manifests"), True)
        DEL.MANIFEST_DIR = os.path.join(self.tmp, "manifests")
        Clock.now = datetime(2026, 10, 5, 12, tzinfo=timezone.utc).timestamp()
        self.aws = Aws()
        for name, sub, email in (("u-alice", ALICE_SUB, ALICE), ("u-bob", BOB_SUB, BOB),
                                 ("u-plus", PLUS_SUB, PLUS)):
            self.aws.users.append({"username": name, "sub": sub, "email": email,
                                   "enabled": True, "modified": Clock.now - 99999, "sessions": 2})
        for owner in (ALICE, ALICE_SUB, BOB, BOB_SUB, PLUS, PLUS_SUB):
            self.fill(owner)
        self.neighbours = self.left(BOB, BOB_SUB, PLUS, PLUS_SUB)

    def fill(self, owner):
        """Something in every store, more than one page each."""
        t = self.aws.tables
        for n in range(3):
            self.add_analysis(owner, f"a{n}")
            t["InterviewSessions"].append({"userId": owner, "sessionId": f"s{n}"})
            t["ResumeApplications"].append({"userId": owner, "applicationId": f"p{n}"})
            t["InterviewStartRequests"].append({"requestKey": f"{owner}#r{n}"})
        t["Users"].append({"userId": owner, "plan": "free", "subscriptionStatus": "inactive"})

    def add_analysis(self, owner, aid, prefix=None):
        key = f"{prefix or owner}/{aid}/resume.pdf"
        self.aws.tables["ResumeAnalysis"].append({"userId": owner, "analysisId": aid, "s3Key": key})
        self.aws.s3.add(key)

    def left(self, *owners):
        """Everything still stored for these identities, contents included."""
        found = [(name, json.dumps(r, sort_keys=True)) for name, rows in self.aws.tables.items()
                 for r in rows if (r.get("userId") or r["requestKey"].split("#")[0]) in owners]
        found += [("S3", k) for k in self.aws.s3 if k.split("/")[0] in owners]
        found += [("Cognito", json.dumps(u, sort_keys=True)) for u in self.aws.users
                  if u["email"] in owners]
        return sorted(found)

    def run_script(self, line, typed=None):
        """Returns (exit code, output). `typed` answers the prompt; None = no prompt expected."""
        Clock.now += 1             # manifest names have one-second resolution
        self.prompts = []

        def answer(prompt):
            self.prompts.append(prompt)
            assert typed is not None, f"unexpected prompt: {prompt}"
            if isinstance(typed, BaseException):
                raise typed
            return typed

        out, code = io.StringIO(), 0
        with mock.patch.object(sys, "argv", ["delete_user_data.py", *shlex.split(line)]), \
                mock.patch("builtins.input", answer), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            try:
                DEL.main()
            except SystemExit as e:
                code = e.code if isinstance(e.code, int) else 0 if e.code is None else 1
                if isinstance(e.code, str):
                    print(e.code)
        return code, out.getvalue()

    def files(self, start=""):
        d = DEL.MANIFEST_DIR
        return sorted(n for n in os.listdir(d) if n.startswith(start)) if os.path.isdir(d) else []

    def ops(self):
        return [op for op, _ in self.aws.calls]

    def ready(self):
        """Disable Alice and let the wait pass."""
        code, out = self.run_script(DISABLE, "DISABLE")
        assert code == 0, out
        Clock.now += WAIT + 1

    def deleted(self):
        self.ready()
        code, out = self.run_script(APPLY)
        assert code == 0, out

    def orphan(self):
        """Alice's Cognito user is already gone."""
        self.aws.users = [u for u in self.aws.users if u["email"] != ALICE]

    def assertVerdict(self, line, code, verdict):
        got, out = self.run_script(line)
        last = next((x for x in out.splitlines() if x.startswith("VERIFY ")), "no verdict")
        self.assertEqual((got, last.split(" — ")[0]), (code, "VERIFY " + verdict), out)
        return out


class FullFlow(Base):
    def test_whole_procedure_removes_only_the_target_user(self):
        code, out = self.run_script(f"--email {ALICE}")
        self.assertEqual((code, self.aws.calls, self.files()), (0, [], []), "dry run wrote something")
        self.assertIn("not disabled", out)
        self.ready()
        self.assertEqual(self.run_script(f"--email {ALICE} --apply --delete-cognito-user", "DELETE")[0], 0)
        self.assertEqual(self.left(ALICE, ALICE_SUB), [])
        Clock.now += 15 * 60
        out = self.assertVerdict(VERIFY, 0, "PASS")
        self.assertIn(f"rows=0 s3_objects=0 keys_checked=2 ({ALICE}, {ALICE_SUB}) "
                      f"cognito=checked, absent", out)
        self.assertEqual(self.left(BOB, BOB_SUB, PLUS, PLUS_SUB), self.neighbours)

    def test_cognito_user_goes_last(self):
        self.deleted()
        self.assertEqual(self.ops()[-1], "admin-delete-user")
        self.assertEqual(self.ops().count("admin-delete-user"), 1)

    def test_only_one_mode_at_a_time_and_disable_takes_only_an_email(self):
        for line in (f"{APPLY} --verify", f"{DISABLE} --apply", f"{DISABLE} --enable",
                     f"{DISABLE} --yes", f"{DISABLE} --force", f"{ENABLE} --sub x",
                     f"--sub {ALICE_SUB} --disable", f"--email {ALICE} --manifest x"):
            self.assertEqual(self.run_script(line)[0], 2, line)
        self.assertEqual(self.aws.calls, [])


class Disable(Base):
    def test_records_identity_and_time_signs_out_and_deletes_nothing(self):
        before = self.aws.tables["Users"][:], set(self.aws.s3)
        code, out = self.run_script(DISABLE, "DISABLE")
        self.assertEqual(code, 0, out)
        self.assertEqual(self.ops(), ["admin-user-global-sign-out", "admin-disable-user"])
        alice = self.aws.user("u-alice")
        self.assertEqual((alice["enabled"], alice["sessions"]), (False, 0))
        self.assertEqual((self.aws.tables["Users"], self.aws.s3), before)
        record = json.loads(Path(DEL.MANIFEST_DIR, f"disable-{ALICE_SUB}.json").read_text())
        self.assertEqual((record["email"], record["sub"], record["username"]),
                         (ALICE, ALICE_SUB, "u-alice"))
        self.assertEqual(record["events"][-1], {"event": "disabled", "at": "2026-10-05T12:00:01Z"})
        self.assertIn("Wait 70 min", out)
        self.assertEqual(self.left(BOB, BOB_SUB, PLUS, PLUS_SUB), self.neighbours)

    def test_wrong_confirmation_changes_nothing(self):
        for typed in ("", "disable", "yes", "DELETE", EOFError()):
            self.assertEqual(self.run_script(DISABLE, typed)[0], 1)
        self.assertEqual((self.aws.calls, self.files()), ([], []))

    def test_repeating_keeps_the_clock_and_writes_nothing(self):
        self.run_script(DISABLE, "DISABLE")
        Clock.now += 30 * 60
        calls = len(self.aws.calls)
        code, out = self.run_script(DISABLE)          # no prompt either
        self.assertEqual((code, len(self.aws.calls)), (0, calls))
        self.assertIn("Wait 40 min", out)

    def test_failure_at_any_step_then_rerun(self):
        for crash_after in (False, True):
            for step in (1, 2):
                self.reset()
                self.aws.crash_at, self.aws.crash_after = step, crash_after
                with self.assertRaises(subprocess.CalledProcessError):
                    self.run_script(DISABLE, "DISABLE")
                self.aws.crash_at = None
                # An unfinished --disable never lets --apply through, however old it is.
                Clock.now += 10 * WAIT
                before = self.left(ALICE, ALICE_SUB)
                self.assertEqual(self.run_script(APPLY)[0], 1)
                self.assertEqual(self.left(ALICE, ALICE_SUB), before)
                # The rerun finishes and the wait starts from the rerun.
                self.assertEqual(self.run_script(DISABLE, "DISABLE")[0], 0, (step, crash_after))
                self.assertFalse(self.aws.user("u-alice")["enabled"])
                self.assertIn("Wait 70 min", self.run_script(APPLY)[1])

    def test_sign_out_that_fails_for_a_console_disabled_user(self):
        """Not known whether AWS allows it. If not: nothing counts, and --enable is the way out."""
        self.aws.set_enabled("u-alice", False)
        with self.assertRaises(subprocess.CalledProcessError):
            self.run_script(DISABLE, "DISABLE")
        Clock.now += 10 * WAIT
        self.assertIn("no finished --disable is recorded", self.run_script(APPLY)[1])
        self.assertEqual(self.run_script(ENABLE, "ENABLE")[0], 0)
        self.assertEqual(self.run_script(DISABLE, "DISABLE")[0], 0)
        self.assertIn("Wait 70 min", self.run_script(APPLY)[1])

    def test_accepted_but_not_effective_is_not_recorded_as_done(self):
        with mock.patch.object(Aws, "write_admin_disable_user", lambda *a: None):
            self.assertEqual(self.run_script(DISABLE, "DISABLE")[0], 1)
        Clock.now += 10 * WAIT
        self.assertEqual(self.run_script(APPLY)[0], 1)

    def test_unknown_or_differently_spelled_email(self):
        for ignore_case in (False, True):
            self.aws.ignore_case = ignore_case
            self.assertEqual(self.run_script("--email Alice@Example.test --disable")[0], 1)
        self.assertEqual((self.aws.calls, self.files()), ([], []))

    def test_every_account_with_the_email_is_disabled(self):
        self.aws.users.append({"username": "Google_1", "sub": "sub-g", "email": ALICE,
                               "enabled": True, "modified": 0, "sessions": 1})
        self.ready()
        self.assertFalse(self.aws.user("Google_1")["enabled"])
        self.assertEqual(self.run_script(APPLY)[0], 0)
        self.assertEqual({u["username"] for u in self.aws.users}, {"u-bob", "u-plus"})


class Enable(Base):
    def test_restores_the_account_and_a_later_deletion_waits_again(self):
        self.ready()
        self.assertEqual(self.run_script(ENABLE, "ENABLE")[0], 0)
        self.assertTrue(self.aws.user("u-alice")["enabled"])
        self.assertIn("not disabled", self.run_script(APPLY)[1])
        self.run_script(DISABLE, "DISABLE")
        self.assertIn("Wait 70 min", self.run_script(APPLY)[1])
        self.assertEqual(self.run_script(ENABLE, "ENABLE")[0], 0)
        self.assertEqual(self.run_script(ENABLE)[0], 0, "repeating is harmless")

    def test_wrong_confirmation_changes_nothing(self):
        self.ready()
        calls = len(self.aws.calls)
        self.assertEqual(self.run_script(ENABLE, "enable")[0], 1)
        self.assertEqual(len(self.aws.calls), calls)
        self.assertEqual(self.run_script(APPLY)[0], 0, "the wait still counts")

    def test_failure_then_rerun(self):
        for crash_after in (False, True):
            self.reset()
            self.ready()
            self.aws.crash_at, self.aws.crash_after = len(self.aws.calls) + 1, crash_after
            with self.assertRaises(subprocess.CalledProcessError):
                self.run_script(ENABLE, "ENABLE")
            self.assertEqual(self.run_script(APPLY)[0], 1, "a started --enable voids the wait")
            self.assertEqual(self.run_script(ENABLE, "ENABLE")[0], 0)
            self.assertTrue(self.aws.user("u-alice")["enabled"])

    def test_undoes_a_disable_that_stopped_halfway(self):
        self.aws.crash_at, self.aws.crash_after = 2, True
        with self.assertRaises(subprocess.CalledProcessError):
            self.run_script(DISABLE, "DISABLE")
        self.assertEqual(self.run_script(ENABLE, "ENABLE")[0], 0)
        self.assertTrue(self.aws.user("u-alice")["enabled"])

    def test_refused_once_apply_has_started(self):
        self.ready()
        self.aws.crash_at = len(self.aws.calls) + 3
        with self.assertRaises(subprocess.CalledProcessError):
            self.run_script(APPLY)
        code, out = self.run_script(ENABLE)
        self.assertEqual(code, 1)
        self.assertIn("already run", out)
        self.assertFalse(self.aws.user("u-alice")["enabled"])

    def test_declined_apply_does_not_block_it(self):
        self.ready()
        self.assertEqual(self.run_script(f"--email {ALICE} --apply", "no")[0], 1)
        self.assertEqual(self.run_script(ENABLE, "ENABLE")[0], 0)

    def test_an_earlier_account_with_the_same_email_does_not_block_it(self):
        self.deleted()
        self.aws.users.append({"username": "u-new", "sub": "sub-new", "email": ALICE,
                               "enabled": True, "modified": Clock.now, "sessions": 1})
        self.ready()
        self.assertEqual(self.run_script(ENABLE, "ENABLE")[0], 0)

    def test_refused_when_somebody_else_disabled_the_account(self):
        self.aws.set_enabled("u-alice", False)
        self.assertEqual(self.run_script(ENABLE)[0], 1)
        self.assertFalse(self.aws.user("u-alice")["enabled"])


class ApplyGate(Base):
    def refused(self, line=APPLY):
        before, manifests = self.left(ALICE, ALICE_SUB), self.files("manifest-")
        calls = len(self.aws.calls)
        code, out = self.run_script(line)
        self.assertEqual((code, self.left(ALICE, ALICE_SUB)), (1, before), out)
        self.assertEqual((len(self.aws.calls), self.files("manifest-")), (calls, manifests), out)
        return out

    def test_live_user_must_be_disabled(self):
        self.assertIn("not disabled", self.refused())
        self.assertIn("not disabled", self.refused(f"--email {ALICE} --apply --yes"))
        self.assertIn("not disabled", self.refused(f"--sub {ALICE_SUB} --apply --yes --force"))

    def test_waits_for_the_token_lifetime_plus_ten_minutes(self):
        self.run_script(DISABLE, "DISABLE")
        disabled = Clock.now
        Clock.now = disabled + 20 * 60 - 1
        self.assertIn("Wait 50 min", self.refused())
        Clock.now = disabled + WAIT - 1               # exactly at the limit is not "more than"
        self.refused()
        self.assertEqual(self.run_script(APPLY)[0], 0)

    def test_lifetime_comes_from_aws_and_the_longest_client_counts(self):
        self.aws.clients.update({
            "a": {"IdTokenValidity": 300, "TokenValidityUnits": {"IdToken": "seconds"}},
            "z": {"IdTokenValidity": 2, "TokenValidityUnits": {"IdToken": "hours"}}})
        self.run_script(DISABLE, "DISABLE")
        self.assertIn("Wait 130 min", self.refused())
        self.aws.clients["z"] = {"IdTokenValidity": 1, "TokenValidityUnits": {"IdToken": "days"}}
        self.assertIn("Wait 1450 min", self.refused())
        self.aws.clients["z"] = {"IdTokenValidity": 5}     # documented default unit: hours
        self.assertIn("Wait 310 min", self.refused())

    def test_unreadable_lifetime_or_state_refuses(self):
        self.ready()
        good = self.aws.clients
        for clients in ({}, {"web": {}}, {"web": {"IdTokenValidity": 0}}, {**good, "z": {}},
                        {"web": {"IdTokenValidity": 1, "TokenValidityUnits": {"IdToken": "weeks"}}}):
            self.aws.clients = clients
            self.assertIn("could not read", self.refused())
        self.aws.clients = good
        for op in ("list-user-pool-clients", "describe-user-pool-client", "admin-get-user"):
            self.aws.denied = (op,)
            self.assertIn("could not read", self.refused())
        self.aws.denied = ()
        self.assertEqual(self.run_script(APPLY)[0], 0)

    def test_damaged_record_refuses(self):
        self.ready()
        Path(DEL.MANIFEST_DIR, f"disable-{ALICE_SUB}.json").write_text("{")
        self.assertIn("could not read", self.refused())

    def test_disabled_in_the_console_without_a_record_refuses(self):
        self.aws.set_enabled("u-alice", False)
        Clock.now += 10 * WAIT
        self.assertIn("no finished --disable is recorded", self.refused())

    def test_enabled_and_disabled_again_in_the_console_restarts_the_wait(self):
        for self.aws.wire_dates in (False, True):
            self.ready()
            self.aws.set_enabled("u-alice", True)
            self.assertIn("not disabled", self.refused())
            self.aws.set_enabled("u-alice", False)
            self.assertIn("Wait 70 min", self.refused())
            self.aws.set_enabled("u-alice", True)

    def test_enabled_while_the_prompt_was_open(self):
        self.ready()
        before = self.left(ALICE_SUB)
        real = DEL.confirm

        def slow(*a):
            real(*a)
            self.aws.set_enabled("u-alice", True)

        with mock.patch.object(DEL, "confirm", slow):
            code, _ = self.run_script(f"--email {ALICE} --apply", "DELETE")
        self.assertEqual((code, self.left(ALICE_SUB), self.files("manifest-")), (1, before, []))

    def test_wrong_confirmation_deletes_nothing_and_leaves_no_manifest(self):
        self.ready()
        before = self.left(ALICE, ALICE_SUB)
        for typed in ("", "delete", "yes", "DISABLE", EOFError()):
            self.assertEqual(self.run_script(f"--email {ALICE} --apply", typed)[0], 1)
        self.assertEqual((self.left(ALICE, ALICE_SUB), self.files("manifest-")), (before, []))

    def test_a_key_of_another_live_user_aborts(self):
        self.ready()
        bob = self.left(BOB, BOB_SUB)
        out = self.refused(f"--email {ALICE} --sub {BOB_SUB} --apply --yes")
        self.assertIn("DANGER", out)
        self.assertEqual(self.left(BOB, BOB_SUB), bob)

    def test_orphan_cleanup_needs_no_disable(self):
        self.orphan()
        self.aws.denied = ("admin-get-user", "list-user-pool-clients", "describe-user-pool-client")
        self.assertEqual(self.run_script(f"--email {ALICE} --sub {ALICE_SUB} --apply --yes")[0], 0)
        self.assertEqual(self.left(ALICE, ALICE_SUB), [])
        self.assertEqual(self.left(BOB, BOB_SUB, PLUS, PLUS_SUB), self.neighbours)


class ApplyRounds(Base):
    def write_during(self, times):
        """A new analysis lands at the end of each of the first `times` rounds."""
        self.late = 0

        def after_write(op, opt):
            end_of_first_round = opt.get("--table-name") == "Users" and ALICE_SUB in opt["--key"]
            end_of_later_round = op == "delete-item" and "late" in opt["--key"]
            if (end_of_first_round or end_of_later_round) and self.late < times:
                self.late += 1
                self.add_analysis(ALICE, f"late{self.late}")

        self.aws.after_write = after_write

    def test_data_that_appears_during_deletion_is_deleted_too(self):
        for times in (1, 2):
            self.reset()
            self.ready()
            self.write_during(times)
            code, out = self.run_script(APPLY)
            self.assertEqual((code, self.late), (0, times), out)
            self.assertEqual(self.left(ALICE, ALICE_SUB), [])
            manifest = json.loads(Path(DEL.MANIFEST_DIR, self.files("manifest-")[0]).read_text())
            self.assertEqual(len(manifest["later_plans"]), times)
            self.assertIn("late1", json.dumps(manifest["later_plans"]))

    def test_gives_up_loudly_after_three_rounds_and_keeps_the_cognito_user(self):
        self.ready()
        self.write_during(99)
        code, out = self.run_script(APPLY)
        self.assertEqual((code, self.late), (1, 3))
        self.assertIn("still there after 3 rounds", out)
        self.assertNotIn("admin-delete-user", self.ops())
        self.aws.after_write = None
        Clock.now += 15 * 60
        self.assertVerdict(VERIFY, 1, "FAIL")
        self.assertEqual(self.run_script(APPLY)[0], 0, "a rerun finishes")
        self.assertEqual(self.left(ALICE, ALICE_SUB), [])

    def test_failure_at_any_write_then_rerun(self):
        for crash_after in (False, True):
            step = 0
            while True:
                step += 1
                self.reset()
                self.ready()
                self.aws.crash_at, self.aws.crash_after = len(self.aws.calls) + step, crash_after
                try:
                    self.run_script(APPLY)
                    break
                except subprocess.CalledProcessError:
                    pass
                self.aws.crash_at = None
                if self.left(ALICE, ALICE_SUB):
                    self.assertEqual(self.run_script(VERIFY)[0], 2)
                    Clock.now += 15 * 60
                    self.assertVerdict(VERIFY, 1, "FAIL")
                    self.assertEqual(self.run_script(APPLY)[0], 0, step)
                self.assertEqual(self.left(ALICE, ALICE_SUB), [])
                Clock.now += 15 * 60
                self.assertVerdict(VERIFY, 0, "PASS")
                self.assertEqual(self.left(BOB, BOB_SUB, PLUS, PLUS_SUB), self.neighbours)
            self.assertEqual(step, 34)                # 33 writes: 6 PDFs, 26 rows, 1 user


class Verify(Base):
    def test_misspelled_email_never_passes(self):
        wrong = "Alice@Example.test"
        self.assertEqual(self.run_script(f"--email {wrong} --apply --yes")[0], 1)
        self.assertEqual((self.files(), self.aws.calls), ([], []))
        Clock.now += HOUR
        self.assertVerdict(f"--email {wrong} --verify", 2, "INCONCLUSIVE")
        # Naming a sub as well used to be enough for a PASS.
        self.assertVerdict(f"--email {wrong} --sub sub-allice --verify", 2, "INCONCLUSIVE")

    def test_misspelled_email_that_matches_a_stray_row_does_not_pass(self):
        """The purge finds one row, so a manifest is written, but the person's data stays."""
        wrong = "Alice@Example.test"
        self.aws.tables["Users"].append({"userId": wrong})
        self.assertEqual(self.run_script(f"--email {wrong} --apply --yes")[0], 0)
        Clock.now += 15 * 60
        self.assertIn("Only the email is known",
                      self.assertVerdict(f"--email {wrong} --verify", 2, "INCONCLUSIVE"))

    def test_misspelled_email_in_a_pool_that_ignores_case(self):
        self.aws.ignore_case = True
        self.assertEqual(self.run_script("--email Alice@Example.test --apply --yes")[0], 1)
        self.assertEqual(self.files(), [])
        self.assertVerdict("--email Alice@Example.test --verify", 1, "FAIL")

    def test_all_manifests_of_a_person_are_merged(self):
        self.deleted()
        self.add_analysis(ALICE, "late")
        self.assertEqual(self.run_script(f"--email {ALICE} --apply --yes")[0], 0)
        self.assertEqual(len(self.files("manifest-")), 2)
        self.add_analysis(ALICE_SUB, "late")          # only the older manifest knows this key
        Clock.now += 15 * 60
        for line in (VERIFY, f"{VERIFY} --manifest "
                     + os.path.join(DEL.MANIFEST_DIR, self.files("manifest-")[1])):
            out = self.assertVerdict(line, 1, "FAIL")
            self.assertIn("sk=late", out)

    def test_manifests_are_joined_through_each_other_but_not_across_people(self):
        self.orphan()
        self.fill("sub-old")
        self.run_script(f"--sub sub-old --sub {ALICE_SUB} --apply --yes")
        self.run_script(f"--email {ALICE} --sub {ALICE_SUB} --apply --yes")
        self.aws.users = []
        self.run_script(f"--email {BOB} --sub {BOB_SUB} --apply --yes")
        Clock.now += 15 * 60
        out = self.assertVerdict(VERIFY, 0, "PASS")
        self.assertIn("keys_checked=3 ", out)
        self.assertIn("sub-old", out)
        self.assertNotIn(BOB, out)

    def test_unreadable_manifest_is_not_ignored(self):
        self.deleted()
        Clock.now += 15 * 60
        for text in ("{", "[]", '{"purge_keys": []}',
                     '{"purge_keys": [], "plan": {"s3_foreign": []}, "timestamp": "soon"}'):
            Path(DEL.MANIFEST_DIR, "manifest-x.json").write_text(text)
            self.assertIn("manifest-x.json", self.assertVerdict(VERIFY, 2, "INCONCLUSIVE"))

    def test_manifest_of_somebody_else_is_refused(self):
        self.deleted()
        path = os.path.join(DEL.MANIFEST_DIR, self.files("manifest-")[0])
        code, out = self.run_script(f"--email {BOB} --verify --manifest {path}")
        self.assertEqual(code, 2)
        self.assertNotIn("VERIFY PASS", out)
        self.assertEqual(self.run_script(f"{VERIFY} --manifest {path}x")[0], 2)

    def test_pdf_outside_the_purged_prefix_blocks_pass_until_it_is_gone(self):
        self.orphan()
        self.aws.tables = {name: [] for name in SORT_KEY}
        self.add_analysis(ALICE_SUB, "x1", prefix=ALICE)
        self.assertEqual(self.run_script(f"--sub {ALICE_SUB} --apply --yes")[0], 0)
        Clock.now += 15 * 60
        out = self.assertVerdict(f"--sub {ALICE_SUB} --verify", 2, "INCONCLUSIVE")
        self.assertIn(f"{ALICE}/x1/resume.pdf", out)
        self.aws.s3.discard(f"{ALICE}/x1/resume.pdf")
        self.assertVerdict(f"--sub {ALICE_SUB} --verify", 0, "PASS")

    def test_inconclusive_for_fifteen_minutes_after_the_last_apply(self):
        self.ready()
        # The run itself takes 10 minutes: the wait counts from its end.
        self.aws.after_write = lambda op, opt: op == "admin-delete-user" and setattr(
            Clock, "now", Clock.now + 600)
        self.run_script(APPLY)
        end = Clock.now
        self.assertIn("Wait 15 min", self.assertVerdict(VERIFY, 2, "INCONCLUSIVE"))
        Clock.now = end + 14 * 60
        self.add_analysis(ALICE, "late")              # residue does not change the verdict yet
        out = self.assertVerdict(VERIFY, 2, "INCONCLUSIVE")
        self.assertIn("Something IS still present", out)
        Clock.now = end + 15 * 60
        self.assertVerdict(VERIFY, 1, "FAIL")
        self.run_script(f"--email {ALICE} --apply --yes")
        self.assertVerdict(VERIFY, 2, "INCONCLUSIVE")
        Clock.now += 15 * 60
        self.assertVerdict(VERIFY, 0, "PASS")

    def test_residue_in_any_single_store_fails(self):
        for store in (*SORT_KEY, "S3", "Cognito"):
            for owner in (ALICE, ALICE_SUB):
                self.reset()
                self.deleted()
                Clock.now += 15 * 60
                if store == "S3":
                    self.aws.s3.add(f"{owner}/late/resume.pdf")
                elif store == "Cognito":
                    self.aws.users.append({"username": "u2", "sub": ALICE_SUB, "enabled": True,
                                           "email": owner if "@" in owner else "new@example.test",
                                           "modified": 0})
                elif store == "InterviewStartRequests":
                    self.aws.tables[store].append({"requestKey": f"{owner}#late"})
                else:
                    self.aws.tables[store].append({"userId": owner, SORT_KEY[store] or "x": "late"})
                self.assertVerdict(VERIFY, 1, "FAIL")

    def test_manifest_from_before_this_version_still_works(self):
        self.aws.tables = {name: [] for name in SORT_KEY}
        self.aws.s3.clear()
        self.orphan()
        os.makedirs(DEL.MANIFEST_DIR)
        Path(DEL.MANIFEST_DIR, "manifest-20260801T000000Z.json").write_text(json.dumps({
            "timestamp": "20260801T000000Z", "purge_keys": [ALICE, ALICE_SUB], "cognito": [],
            "plan": {"tables": {}, "start_requests": [], "s3_objects": [], "s3_foreign": []}}))
        self.assertVerdict(VERIFY, 0, "PASS")


class Stripe(Base):
    def user_row(self, **fields):
        self.aws.tables["Users"] = [r for r in self.aws.tables["Users"] if r["userId"] != ALICE]
        self.aws.tables["Users"].append({"userId": ALICE, **fields})

    def test_live_subscription_refuses_until_skipped(self):
        self.ready()
        for status in ("active", "trialing", "past_due", "unpaid", "paused", "new_status", None):
            self.user_row(plan="pro_monthly", stripeCustomerId="cus_1", stripeSubscriptionId="sub_1",
                          **({"subscriptionStatus": status} if status else {}))
            before = self.left(ALICE, ALICE_SUB)
            code, out = self.run_script(APPLY)
            self.assertEqual((code, self.left(ALICE, ALICE_SUB), self.files("manifest-")),
                             (1, before, []), status)
            self.assertIn("sub_1", out)
        self.assertEqual(self.run_script(f"{APPLY} --skip-stripe-check")[0], 0)
        self.assertEqual(self.left(ALICE, ALICE_SUB), [])

    def test_ids_are_shown_and_kept_but_do_not_block_without_a_live_subscription(self):
        for fields in ({"subscriptionStatus": "canceled", "plan": "free"},
                       {"subscriptionStatus": "canceled", "stripeSubscriptionId": "sub_1"},
                       {"subscriptionStatus": "active", "plan": "pro_sprint"}):   # one-time payment
            self.reset()
            self.user_row(stripeCustomerId="cus_1", **fields)
            self.assertIn("cus_1", self.run_script(f"--email {ALICE}")[1])
            self.ready()
            code, out = self.run_script(APPLY)
            self.assertEqual(code, 0, out)
            self.assertIn("handle this in the Stripe dashboard", out)
            self.assertIn("cus_1", Path(DEL.MANIFEST_DIR, self.files("manifest-")[0]).read_text())

    def test_active_customer_without_a_stored_subscription_id_refuses(self):
        self.ready()
        self.user_row(stripeCustomerId="cus_1", subscriptionStatus="active", plan="pro_monthly")
        self.assertEqual(self.run_script(APPLY)[0], 1)

    def test_accounts_without_stripe_are_not_affected(self):
        self.user_row(plan="pro_monthly", subscriptionStatus="grandfathered")
        self.assertNotIn("Stripe", self.run_script(f"--email {ALICE}")[1])

    def test_subscription_that_appears_during_deletion_stops_the_next_round(self):
        self.ready()
        self.aws.after_write = lambda op, opt: "Users" in opt.values() and ALICE_SUB in opt["--key"] \
            and self.user_row(stripeCustomerId="cus_2", stripeSubscriptionId="sub_2",
                              subscriptionStatus="active")
        code, out = self.run_script(APPLY)
        self.assertEqual(code, 1)
        self.assertIn("sub_2", out)
        self.assertNotIn("admin-delete-user", self.ops())


if __name__ == "__main__":
    unittest.main()
