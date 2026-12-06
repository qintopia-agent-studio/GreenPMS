import json
from pathlib import Path
import sys
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import reconciliation_mount as mount
from common import ReleaseError
from server import atomic_json
from test_server import DeployerFixture

BASE = b'services:\n  app:\n    image: node\n  wecom-worker:\n    image: node\n'


class MountTransactionTests(unittest.TestCase):
    def setUp(self):
        self.fixture = DeployerFixture()
        self.addCleanup(self.fixture.close)
        self.d = self.fixture.deployer
        self.path = self.fixture.compose_file
        self.path.write_bytes(BASE)
        initial = json.loads(self.d.state_file.read_bytes())
        initial["configurationSha256"] = self.d.config_hash()
        atomic_json(self.d.state_file, initial)
        self.initial = self.d.state()
        self.env = self.fixture.env_file.read_bytes()
        self.inode = self.fixture.env_file.stat().st_ino

        def mock_model(_deployer, _release, path):
            data = Path(path).read_bytes()
            app = {"image": "node"}
            if mount.ENTRY in data:
                app["volumes"] = [{"source": mount.DIRECTORY, "target": mount.DIRECTORY,
                                   "type": "bind", "read_only": True}]
            return {"services": {"app": app, "wecom-worker": {"image": "node"}}}

        for key, value in (("model", Mock(side_effect=mock_model)), ("switch_app", Mock()),
                           ("check_socket", Mock()), ("check_host_socket", Mock()),
                           ("root_owned", Mock())):
            mock = patch.object(mount, key, value)
            setattr(self, key, mock.start())
            self.addCleanup(mock.stop)

    def test_install_idempotency_and_byte_preservation(self):
        self.assertTrue(mount.configure(self.d)["changed"])
        self.assertFalse(mount.configure(self.d)["changed"])
        self.assertEqual(self.path.read_bytes(), mount.candidate(BASE))
        after = self.d.state()
        self.assertEqual({**after, "configurationSha256": self.initial["configurationSha256"]}, self.initial)
        self.assertEqual((self.fixture.env_file.stat().st_ino, self.fixture.env_file.read_bytes()), (self.inode, self.env))
        self.switch_app.assert_called_once()

    def test_failure_restores_compose_and_recorded_state(self):
        self.check_socket.side_effect = ReleaseError("socket failed")
        with self.assertRaisesRegex(ReleaseError, "socket failed"):
            mount.configure(self.d)
        self.assertEqual(self.d.state(), self.initial)
        self.assertEqual(self.path.read_bytes(), BASE)
        self.assertFalse(self.d.journal.exists())
        self.assertEqual(self.switch_app.call_count, 2)

    def test_recovery_after_commit_preserves_mount(self):
        with patch.object(self.d, "audit", side_effect=[None, KeyboardInterrupt()]), patch.object(mount, "recover", side_effect=KeyboardInterrupt()):
            with self.assertRaises(KeyboardInterrupt):
                mount.configure(self.d)
        self.d.recover()
        self.assertTrue(mount.ENTRY in self.path.read_bytes())
        self.assertEqual(self.d.state()["current"], self.initial["current"])
        self.assertFalse(self.d.journal.exists())

    def test_changed_env_or_external_edit_is_not_adopted(self):
        with patch.object(mount, "recover", side_effect=KeyboardInterrupt()):
            self.switch_app.side_effect = KeyboardInterrupt()
            with self.assertRaises(KeyboardInterrupt):
                mount.configure(self.d)
        self.fixture.env_file.write_bytes(b"unexpected")
        with self.assertRaisesRegex(ReleaseError, "drift"):
            self.d.recover()
        self.assertTrue(self.d.journal.exists())

    def test_refuses_prepared_release_and_unrelated_service_change(self):
        prepared = self.d.directory / "database-prepared.json"
        prepared.touch()
        with self.assertRaisesRegex(ReleaseError, "in progress"):
            mount.configure(self.d)
        prepared.unlink()
        self.model.side_effect = [{"services":{"app":{}}}, {"services":{"app":{"volumes":[{
            "type":"bind","source":mount.DIRECTORY,"target":mount.DIRECTORY,"read_only":True}]}, "other":{}}}]
        with self.assertRaisesRegex(ReleaseError, "changes more"):
            mount.configure(self.d)
        self.switch_app.assert_not_called()
        self.assertEqual(self.path.read_bytes(), BASE)

    def test_conflicting_mount_is_rejected(self):
        for name, value in (("type", "volume"), ("read_only", False), ("source", "/etc")):
            v = {"type":"bind","source":mount.DIRECTORY,"target":mount.DIRECTORY,"read_only":True}
            v[name] = value
            with self.subTest(name=name), self.assertRaisesRegex(ReleaseError, "conflicting"):
                mount.remove_mount({"services": {"app": {"volumes": [v]}}})

    def test_existing_unrelated_volumes_preserved(self):
        original = BASE.replace(b"    image: node\n", b"    image: node\n    volumes:\n      - demo:/data\n", 1)
        self.assertEqual(mount.candidate(original).replace(mount.ENTRY, b""), original)
