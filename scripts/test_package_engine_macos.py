"""Exercise installer publication with a simulated disk-image tool on every OS."""
import hashlib
import importlib.util
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("package_engine", Path(__file__).with_name("package-engine-macos.py"))
packager = importlib.util.module_from_spec(spec)
spec.loader.exec_module(packager)


class DiskImageTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.output = Path(temp.name)
        self.volume = self.output / "volume"
        self.volume.mkdir()
        self.target = self.output / "qisiTV test.dmg"
        self.checksum = self.target.with_suffix(".dmg.sha256")

    def build(self, callback):
        with patch.object(subprocess, "run", side_effect=callback), patch("time.sleep"):
            packager.create_installer(self.volume, self.target)

    def test_busy_recovers_without_reusing_partial_image(self):
        builds = []
        verified = []

        def tool(args, **kwargs):
            self.assertTrue(kwargs["check"])
            candidate = Path(args[-1])
            self.assertFalse(self.target.exists())
            self.assertFalse(self.checksum.exists())
            if args[:2] == ["hdiutil", "create"]:
                self.assertNotIn("-quiet", args)
                self.assertNotIn("-ov", args)
                self.assertEqual(Path(args[args.index("-srcfolder") + 1]), self.volume)
                self.assertFalse(candidate.exists())
                builds.append(candidate)
                if len(builds) == 1:
                    candidate.write_bytes(b"partial")
                    raise subprocess.CalledProcessError(1, args, stderr="hdiutil: create failed - Resource busy")
                candidate.write_bytes(b"complete")
            else:
                self.assertEqual(args[:2], ["hdiutil", "verify"])
                self.assertEqual(candidate.read_bytes(), b"complete")
                verified.append(candidate)

        self.build(tool)
        self.assertEqual(len(builds), 2)
        self.assertEqual(verified, [builds[-1]])
        self.assertEqual(self.target.read_bytes(), b"complete")
        self.assertEqual(self.checksum.read_text(), hashlib.sha256(b"complete").hexdigest() + "  " + self.target.name + "\n")
        self.assertEqual(set(self.output.iterdir()), {self.volume, self.target, self.checksum})

    def test_exhausted_busy_or_permanent_errors_publish_nothing(self):
        for message, expected in [("Resource busy", 3), ("No space left on device", 1), ("Permission denied", 1), ("", 1)]:
            with self.subTest(message=message):
                attempts = []

                def fail(args, **kwargs):
                    attempts.append(args)
                    Path(args[-1]).write_bytes(b"partial")
                    raise subprocess.CalledProcessError(1, args, stderr=message)

                with self.assertRaises(subprocess.CalledProcessError):
                    self.build(fail)
                self.assertEqual(len(attempts), expected)
                self.assertEqual(set(self.output.iterdir()), {self.volume})

    def test_verify_failure_is_not_a_reason_to_retry(self):
        calls = []

        def fail_verify(args, **kwargs):
            calls.append(args[1])
            if args[1] == "create":
                Path(args[-1]).write_bytes(b"corrupt")
                return
            raise subprocess.CalledProcessError(1, args, stderr="Resource busy")

        with self.assertRaises(subprocess.CalledProcessError):
            self.build(fail_verify)
        self.assertEqual(calls, ["create", "verify"])
        self.assertEqual(set(self.output.iterdir()), {self.volume})

    def test_created_by_another_publisher_during_verify(self):
        for prior in (self.checksum, self.target):
            with self.subTest(name=prior.name):
                def race(args, **kwargs):
                    if args[1] == "create":
                        Path(args[-1]).write_bytes(b"new")
                    else:
                        prior.write_bytes(b"original")

                with self.assertRaises(FileExistsError):
                    self.build(race)
                self.assertEqual(prior.read_bytes(), b"original")
                self.assertEqual(set(self.output.iterdir()), {self.volume, prior})
                prior.unlink()

    def test_existing_and_dangling_destinations_are_reserved(self):
        for prior in (self.checksum, self.target):
            for dangling in (True, False):
                with self.subTest(name=prior.name, dangling=dangling):
                    if dangling:
                        prior.symlink_to(self.output / "missing")
                    else:
                        prior.write_bytes(b"prior")
                    with self.assertRaises(FileExistsError):
                        self.build(lambda *args, **kwargs: self.fail("unexpected call"))
                    self.assertEqual(prior.is_symlink(), dangling)
                    if not dangling:
                        self.assertEqual(prior.read_bytes(), b"prior")
                    prior.unlink()
