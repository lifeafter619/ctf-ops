"""Atomic remote attachment checks, using only disposable local directories."""
import hashlib
import importlib.util
import io
import json
import pathlib
import tarfile
import tempfile
import unittest
from unittest import mock


class AttachmentTests(unittest.TestCase):
    def setUp(self):
        file = pathlib.Path(__file__).resolve().parents[1] / 'remote' / 'attachments.py'
        self.assertTrue(file.is_file(), 'remote attachment verification helper must exist')
        spec = importlib.util.spec_from_file_location('attachments', file)
        self.helper = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.helper)
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = pathlib.Path(self.temp.name)
        self.task = self.helper.prepare(self.root, 'fixture', 'c_fixture')

    def archive(self, files, corrupt=False):
        manifest = [{'name': name, 'size': len(data), 'sha256': hashlib.sha256(data).hexdigest()} for name, data in files]
        stream = io.BytesIO()
        with tarfile.open(fileobj=stream, mode='w') as archive:
            for name, data in [('.ctf-upload-fixture.json', json.dumps(manifest).encode()), *files]:
                entry = tarfile.TarInfo(name); entry.size = len(data)
                archive.addfile(entry, io.BytesIO(b'x' * len(data) if corrupt and not name.endswith('.json') else data))
        stream.seek(0)
        return stream, manifest

    def test_verified_transfer_and_unchanged_check(self):
        data = bytes(range(256)) * 8192
        archive, manifest = self.archive([('input.bin', data), ('AGENTS.md', b'rules')])
        self.assertEqual(self.helper.needed(self.task, manifest), '11')
        self.helper.receive(self.task, archive)
        self.assertEqual((self.task / 'input.bin').read_bytes(), data)
        self.assertEqual(self.helper.needed(self.task, manifest), '00')
        (self.task / 'input.bin').write_bytes(b'x' * len(data))
        self.assertEqual(self.helper.needed(self.task, manifest), '10', 'same-sized remote changes must be detected')

    def test_corrupt_transfer_preserves_previous_files(self):
        (self.task / 'input.bin').write_bytes(b'original')
        archive, _ = self.archive([('input.bin', b'new bytes')], corrupt=True)
        with self.assertRaises(ValueError): self.helper.receive(self.task, archive)
        self.assertEqual((self.task / 'input.bin').read_bytes(), b'original')
        self.assertEqual(sorted(p.name for p in self.task.iterdir()), ['.ctf-ops-owner', 'input.bin'])

    def test_truncated_transfer_preserves_previous_files(self):
        (self.task / 'input.bin').write_bytes(b'original')
        archive, _ = self.archive([('input.bin', b'x' * 100000)])
        with self.assertRaises((ValueError, tarfile.TarError)):
            self.helper.receive(self.task, io.BytesIO(archive.getvalue()[:2500]))
        self.assertEqual((self.task / 'input.bin').read_bytes(), b'original')

    def test_unsafe_paths_and_hardlinks_are_refused(self):
        archive, manifest = self.archive([('../escape.bin', b'bad')])
        with self.assertRaises(ValueError): self.helper.needed(self.task, manifest)
        with self.assertRaises(ValueError): self.helper.receive(self.task, archive)
        outside = self.root / 'outside'; outside.write_bytes(b'keep')
        (self.task / 'input.bin').hardlink_to(outside)
        archive, manifest = self.archive([('input.bin', b'replace')])
        with self.assertRaises(ValueError): self.helper.needed(self.task, manifest)
        with self.assertRaises(ValueError): self.helper.receive(self.task, archive)
        self.assertEqual(outside.read_bytes(), b'keep')

    def test_existing_unowned_or_different_owned_directories_are_refused(self):
        with self.assertRaises(ValueError): self.helper.prepare(self.root, 'fixture', 'other')
        other = self.root / 'tasks' / 'other'; other.mkdir(); (other / 'evidence').touch()
        with self.assertRaises(ValueError): self.helper.prepare(self.root, 'other', 'c_other')

    def test_interrupted_stream_resumes_verified_prefix_and_preserves_old_file(self):
        self.assertTrue(hasattr(self.helper, 'resume'), 'remote resumable receiver must exist')
        data = b'abcdef' * 100000
        item = {'name': 'input.bin', 'size': len(data), 'sha256': hashlib.sha256(data).hexdigest()}
        (self.task / 'input.bin').write_bytes(b'old')
        state = self.helper.resume(self.task, item, 'check')
        self.assertEqual(state['offset'], 0)
        with self.assertRaises(ValueError): self.helper.resume(self.task, item, 'write', io.BytesIO(data[:123456]), 0)
        self.assertEqual((self.task / 'input.bin').read_bytes(), b'old')
        state = self.helper.resume(self.task, item, 'check')
        self.assertEqual(state['offset'], 123456)
        self.assertEqual(state['sha256'], hashlib.sha256(data[:123456]).hexdigest())
        with self.assertRaises(ValueError): self.helper.resume(self.task, item, 'write', io.BytesIO(data), 0)
        self.helper.resume(self.task, item, 'write', io.BytesIO(data[123456:]), 123456)
        self.assertEqual((self.task / 'input.bin').read_bytes(), data)
        self.assertTrue(self.helper.resume(self.task, item, 'check')['done'])

    def test_bad_remote_bytes_reset_partial_and_cancel_is_scoped(self):
        self.assertTrue(hasattr(self.helper, 'resume'), 'remote resumable receiver must exist')
        item = {'name': 'input.bin', 'size': 3, 'sha256': hashlib.sha256(b'new').hexdigest()}
        (self.task / 'input.bin').write_bytes(b'old')
        with self.assertRaises(ValueError): self.helper.resume(self.task, item, 'write', io.BytesIO(b'bad'), 0)
        self.assertEqual(self.helper.resume(self.task, item, 'check')['offset'], 0)
        self.helper.resume(self.task, item, 'cancel')
        self.assertEqual((self.task / 'input.bin').read_bytes(), b'old')

    def test_complete_remote_partial_recovers_after_interrupted_install(self):
        item = {'name': 'input.bin', 'size': 3, 'sha256': hashlib.sha256(b'new').hexdigest()}
        with mock.patch.object(self.helper.os, 'replace', side_effect=OSError('interrupted install')):
            with self.assertRaises(OSError): self.helper.resume(self.task, item, 'write', io.BytesIO(b'new'), 0)
        self.assertTrue(self.helper.resume(self.task, item, 'check').get('done'))
        self.assertEqual((self.task / 'input.bin').read_bytes(), b'new')


if __name__ == '__main__':
    unittest.main()
