import base64
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shlex
import shutil
import stat
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock


HERE = Path(__file__).parent
SPEC = importlib.util.spec_from_file_location("install_readonly", HERE / "install-readonly.py")
installer = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(installer)


def ssh_field(data):
    return len(data).to_bytes(4, "big") + data


def plain_key(last_byte=31):
    raw = ssh_field(b"ssh-ed25519") + ssh_field(bytes(range(31)) + bytes([last_byte]))
    return b"ssh-ed25519 " + base64.b64encode(raw)


class IsolatedHost:
    def __init__(self, root):
        self.root = root
        self.admin = (os.getuid(), os.getgid())
        self.users = {}
        self.owners = {}
        self.ended = []
        self.refuse_effective_rule = False
        self.checked = []

    def remember_owner(self, path, uid, gid):
        expected = (uid, gid)
        if self.owners.setdefault(path, expected) != expected:
            raise installer.InstallError("simulated ownership changed")

    def user(self, username):
        return self.users.get(username)

    def group(self, name):
        return self.users.get(name)

    def check_sshd(self, layout):
        self.checked.append(("sshd", layout.user))

    def add_user(self, layout, comment):
        fixture_id = 35000 + len(self.users)
        self.users[layout.user] = SimpleNamespace(pw_uid=fixture_id, pw_gid=fixture_id,
                                                  pw_name=layout.user, comment=comment)

    def verify_user(self, layout, user, comment):
        if user is None or user.comment != comment:
            raise installer.InstallError("simulated Unix identity drift")

    def user_groups(self, user):
        return set()

    def socket_owner(self, layout):
        number = 28001 if layout.company == "orgbravo" else 28002
        return SimpleNamespace(pw_uid=number, pw_gid=number, pw_name=layout.run_user)

    def check_socket_access(self, layout):
        self.checked.append(("socket", layout.run_user))

    def validate_rule(self, rule):
        self.checked.append(("sudoers", rule.read_text()))

    def check_sudo(self, layout):
        self.checked.append(("effective", layout.user))
        if self.refuse_effective_rule:
            raise installer.InstallError("simulated effective sudo mismatch")

    def end_sessions(self, uid):
        self.ended.append(uid)


class InstallTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        # tempfile may be accessed through /var, which is a symlink on macOS.
        self.root = Path(directory.name).resolve()
        for folder in ("etc/sudoers.d", "var/lib", "opt", "run"):
            (self.root / folder).mkdir(parents=True)
        self.host = IsolatedHost(self.root)
        native_directory = installer.directory
        native_publish = installer.publish
        native_regular = installer.regular

        def directory_as_fixture(path, uid, gid, mode, *, create=True):
            self.host.remember_owner(path, uid, gid)
            return native_directory(path, *self.host.admin, mode, create=create)

        def publish_as_fixture(path, data, owner, mode, *, validate=None):
            self.host.remember_owner(path, *owner)
            return native_publish(path, data, self.host.admin, mode, validate=validate)

        def read_as_fixture(path, *args, owner=None, **kwargs):
            if owner is not None:
                if owner != self.host.admin:
                    self.host.remember_owner(path, *owner)
                owner = self.host.admin
            return native_regular(path, *args, owner=owner, **kwargs)

        for name, fixture in (("directory", directory_as_fixture), ("publish", publish_as_fixture), ("regular", read_as_fixture)):
            patcher = mock.patch.object(installer, name, side_effect=fixture)
            patcher.start()
            self.addCleanup(patcher.stop)

        self.relay = self.root / "relay-source.py"
        self.relay.write_text("print('fixture')\n")
        self.key = self.root / "agent.pub"
        self.key.write_bytes(plain_key() + b" fixture comment\n")

    def args(self, company="orgbravo", account_id="9007199254740995"):
        return ["install", "--company", company, "--advertiser-id", account_id, "--app-id", "42",
                "--source-project-id", "101", "--source-promotion-id", "102", "--public-key", str(self.key),
                "--relay", str(self.relay)]

    def prepare(self, company="orgbravo", account_id="9007199254740995"):
        cli = installer.parse_args(self.args(company, account_id))
        layout = installer.Layout(company, account_id, self.root)
        deployment = installer.Deployment(layout, self.host, self.host.admin)
        return deployment, layout, installer.requested_files(cli, layout)

    def test_dry_run_uses_the_exact_scope_with_no_host_reads_or_writes(self):
        initial = set(self.root.rglob("*"))
        output = io.StringIO()
        with mock.patch.object(installer, "Ubuntu") as ubuntu, contextlib.redirect_stdout(output):
            self.assertEqual(installer.main(self.args()), 0)
            ubuntu.assert_not_called()
        plan = json.loads(output.getvalue())
        self.assertTrue(plan["dryRun"])
        self.assertEqual(plan["accountId"], "9007199254740995")
        self.assertEqual(plan["runUser"], "oe-q-orgbravo")
        self.assertEqual(plan["socket"], "/run/oe-delivery-orgbravo.sock")
        self.assertNotIn("public key", output.getvalue())
        self.assertEqual(set(self.root.rglob("*")), initial)

    def test_publishes_only_a_fixed_sudo_command_and_unprivileged_ssh_user(self):
        deployment, layout, files = self.prepare()
        identity = deployment.install(files)
        self.assertNotEqual(identity["uid"], identity["runUid"])
        self.assertEqual(json.loads(layout.policy.read_bytes()), {
            "version": 1, "company": "orgbravo", "accountId": "9007199254740995", "edition": "marketing",
            "appId": "42", "mode": "read", "sourceProjectId": "101", "sourcePromotionId": "102",
        })
        self.assertEqual(layout.keys.read_bytes(),
                         f'restrict,no-pty,command="{layout.command}" '.encode() + plain_key() + b"\n")
        self.assertEqual(layout.sudoers.read_text(),
                         f"{layout.user} ALL=(oe-q-orgbravo:oe-q-orgbravo) NOPASSWD: NOSETENV: {shlex.join(layout.relay_args)}\n")
        self.assertEqual(self.host.owners[layout.sudoers], self.host.admin)
        self.assertEqual(self.host.owners[layout.keys], (self.host.admin[0], identity["gid"]))
        self.assertEqual(self.host.owners[layout.policy], (self.host.admin[0], identity["runGid"]))
        self.assertEqual(self.host.owners[layout.state], (identity["runUid"], identity["runGid"]))
        modes = {layout.sudoers: 0o440, layout.keys: 0o640, layout.home: 0o750,
                 layout.keys.parent: 0o750, layout.relay: 0o644, layout.policy: 0o640, layout.state: 0o700}
        for path, mode in modes.items():
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), mode)
        self.assertEqual(subprocess.run([layout.shell, "-c", "/bin/sh"], check=False).returncode, 126)
        visudo = shutil.which("visudo")
        if visudo:
            self.assertEqual(subprocess.run([visudo, "-cf", layout.sudoers], capture_output=True).returncode, 0)

    def test_same_enrollment_is_idempotent_and_changed_input_is_refused(self):
        deployment, layout, files = self.prepare()
        first = deployment.install(files)
        inodes = {file: file.stat().st_ino for file in (layout.relay, layout.keys, layout.policy, layout.sudoers)}
        self.assertEqual(deployment.install(files), first)
        self.assertEqual({file: file.stat().st_ino for file in inodes}, inodes)
        self.key.write_bytes(plain_key(32) + b"\n")
        changed = installer.requested_files(installer.parse_args(self.args()), layout)
        with self.assertRaisesRegex(installer.InstallError, "differs"):
            deployment.install(changed)
        self.assertEqual(layout.keys.read_bytes(), files["key"])

    def test_failed_sudo_validation_leaves_no_key_and_retries_with_same_identity(self):
        deployment, layout, files = self.prepare()
        self.host.refuse_effective_rule = True
        with self.assertRaisesRegex(installer.InstallError, "effective sudo mismatch"):
            deployment.install(files)
        self.assertFalse(layout.keys.exists())
        self.assertFalse(layout.sudoers.exists())
        allocated = self.host.user(layout.user).pw_uid
        self.host.refuse_effective_rule = False
        self.assertEqual(deployment.install(files)["uid"], allocated)
        self.assertTrue(layout.keys.exists())

    def test_revokes_one_account_only_and_keeps_ledger(self):
        first, target, files = self.prepare()
        second, other, other_files = self.prepare("orgalpha", target.account_id)
        third, same_tenant, same_tenant_files = self.prepare("orgbravo", "9007199254741001")
        identity = first.install(files)
        shared_inode = target.relay.stat().st_ino
        second.install(other_files)
        third.install(same_tenant_files)
        self.assertEqual(target.relay.stat().st_ino, shared_inode)
        ledger = target.state / "relay.sqlite3"
        ledger.write_bytes(b"fixture ledger")
        self.assertTrue(first.uninstall()["changed"])
        self.assertEqual(ledger.read_bytes(), b"fixture ledger")
        self.assertTrue(target.policy.exists())
        self.assertFalse(target.keys.exists())
        self.assertFalse(target.sudoers.exists())
        self.assertTrue(other.keys.exists())
        self.assertTrue(other.sudoers.exists())
        self.assertTrue(same_tenant.keys.exists())
        self.assertTrue(same_tenant.sudoers.exists())
        self.assertFalse(first.uninstall()["changed"])
        self.assertEqual(self.host.ended, [identity["uid"], identity["uid"]])
        self.assertEqual(first.install(files), identity)
        self.assertEqual(ledger.read_bytes(), b"fixture ledger")
        self.assertEqual(target.relay.stat().st_ino, shared_inode)

    def test_shared_relay_version_conflict_does_not_register_a_new_account(self):
        first, target, files = self.prepare()
        first.install(files)
        original = self.relay.read_bytes()
        self.relay.write_text("print('different relay version')\n")
        second, newcomer, changed = self.prepare("orgbravo", "9007199254741001")
        with self.assertRaisesRegex(installer.InstallError, "refusing to replace"):
            second.install(changed)
        self.assertEqual(target.relay.read_bytes(), original)
        self.assertFalse(newcomer.manifest.exists())
        self.assertIsNone(self.host.user(newcomer.user))
        self.relay.write_bytes(original)
        second, newcomer, approved = self.prepare("orgbravo", "9007199254741001")
        second.install(approved)
        self.assertTrue(newcomer.keys.exists())

    def test_foreign_account_or_key_is_never_adopted(self):
        deployment, layout, files = self.prepare()
        self.host.users[layout.user] = SimpleNamespace(pw_uid=32001, pw_gid=32001)
        with self.assertRaisesRegex(installer.InstallError, "outside our enrollment"):
            deployment.install(files)
        self.assertFalse(layout.manifest.exists())
        del self.host.users[layout.user]
        deployment.install(files)
        layout.keys.write_bytes(b"foreign SSH entry\n")
        with self.assertRaisesRegex(installer.InstallError, "refusing to remove a key"):
            deployment.uninstall()
        self.assertEqual(layout.keys.read_bytes(), b"foreign SSH entry\n")
        self.assertTrue(layout.sudoers.exists())

    def test_rejects_options_private_files_and_out_of_range_ids(self):
        self.key.write_bytes(b"command=sh " + plain_key() + b"\n")
        with self.assertRaisesRegex(installer.InstallError, "valid, plain"):
            installer.public_key(self.key)
        with self.assertRaisesRegex(installer.InstallError, "ending in .pub"):
            installer.public_key(self.root / "absent.key")
        with self.assertRaisesRegex(installer.argparse.ArgumentTypeError, "int64"):
            installer.numeric_id("9223372036854775808")

    def test_effective_rule_refuses_any_additional_sudo_privilege(self):
        layout = installer.Layout("orgbravo", "9007199254740995")
        header = f"Matching Defaults entries\n\nUser {layout.user} may run the following commands on ubuntu:\n"
        rule = f"    (oe-q-orgbravo : oe-q-orgbravo) NOSETENV: NOPASSWD: {shlex.join(layout.relay_args)}\n"
        ubuntu = installer.Ubuntu()
        for listing in (rule, rule + rule):
            with mock.patch.object(ubuntu, "run", return_value=SimpleNamespace(stdout=header + listing)) as run:
                ubuntu.check_sudo(layout)
                self.assertEqual(run.call_count, 2)
                self.assertEqual(run.call_args.args[-len(layout.relay_args):], tuple(layout.relay_args))
        for extra in ("    (ALL : ALL) ALL\n", "        /bin/sh\n", rule.replace("NOSETENV:", "SETENV:")):
            with mock.patch.object(ubuntu, "run", return_value=SimpleNamespace(stdout=header + rule + rule + extra)):
                with self.assertRaisesRegex(installer.InstallError, "exactly one restricted"):
                    ubuntu.check_sudo(layout)


if __name__ == "__main__":
    unittest.main()
