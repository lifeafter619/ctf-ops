"""Verify and atomically install console attachments without extracting tar paths."""
import hashlib
import json
import os
import pathlib
import re
import stat
import sys
import tarfile
import tempfile
from contextlib import contextmanager


def regular(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError('remote file must be a regular, unlinked file: ' + path.name)
    return True


def prepare(root, name, owner):
    base = pathlib.Path(root).expanduser().resolve(strict=True) / 'tasks'
    task = base / name
    if base.is_symlink() or task.is_symlink() or task.parent != base or name in ('.', '..'):
        raise ValueError('unsafe remote task directory')
    task.mkdir(parents=True, exist_ok=True)
    marker = task / '.ctf-ops-owner'
    if regular(marker):
        if marker.read_text(encoding='utf-8') != owner:
            raise ValueError('remote directory belongs to another challenge')
    else:
        if any(task.iterdir()):
            raise ValueError('remote directory contains existing files')
        with marker.open('x', encoding='utf-8') as file:
            file.write(owner)
    return task


def validate(manifest):
    if not isinstance(manifest, list) or len(manifest) > 10000:
        raise ValueError('invalid attachment manifest')
    names = set()
    for item in manifest:
        name = item.get('name', '')
        if not isinstance(name, str) or not name or '/' in name or '\\' in name or name in ('.', '..', '.ctf-ops-owner') or name.startswith('.ctf-upload-') or '\x00' in name:
            raise ValueError('unsafe attachment name')
        if name in names or not isinstance(item.get('size'), int) or item['size'] < 0 or not re.fullmatch(r'[0-9a-f]{64}', item.get('sha256', '')):
            raise ValueError('invalid attachment metadata')
        names.add(name)
    return manifest


def digest(file):
    result = hashlib.sha256()
    while chunk := file.read(1024 * 1024):
        result.update(chunk)
    return result.hexdigest()


def needed(task, manifest):
    result = []
    for item in validate(manifest):
        target = task / item['name']
        same = regular(target) and target.stat().st_size == item['size']
        if same:
            with target.open('rb') as file:
                same = digest(file) == item['sha256']
        result.append('0' if same else '1')
    return ''.join(result)


def receive(task, stream):
    with tarfile.open(fileobj=stream, mode='r|') as archive, tempfile.TemporaryDirectory(prefix='.ctf-upload-', dir=task) as stage:
        first = archive.next()
        if not first or not first.isfile() or not re.fullmatch(r'\.ctf-upload-[a-zA-Z0-9-]+\.json', first.name) or first.size > 2 * 1024 * 1024:
            raise ValueError('missing attachment manifest')
        manifest = validate(json.load(archive.extractfile(first)))
        pending = {item['name']: item for item in manifest}
        staged = []
        while entry := archive.next():
            item = pending.pop(entry.name, None)
            if not item or not entry.isfile() or entry.size != item['size']:
                raise ValueError('unexpected archive entry')
            target = task / entry.name
            regular(target)
            temporary = pathlib.Path(stage) / entry.name
            hashed = hashlib.sha256()
            with archive.extractfile(entry) as source, temporary.open('xb') as output:
                while chunk := source.read(1024 * 1024):
                    output.write(chunk)
                    hashed.update(chunk)
                output.flush()
                os.fsync(output.fileno())
            if hashed.hexdigest() != item['sha256']:
                raise ValueError('attachment SHA-256 mismatch: ' + entry.name)
            staged.append((temporary, target))
        if pending:
            raise ValueError('incomplete attachment archive')
        # Verify the whole batch before exposing any of its files to the agent.
        for temporary, target in staged:
            regular(target)
            os.replace(temporary, target)


@contextmanager
def file_lock(path):
    regular(path)
    with path.open('a+b') as lock:
        if os.name == 'nt':
            import msvcrt
            if path.stat().st_size == 0:
                lock.write(b'0'); lock.flush()
            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            yield
        finally:
            if os.name == 'nt':
                lock.seek(0); msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(lock, fcntl.LOCK_UN)


def resume(task, item, operation, stream=None, offset=0):
    validate([item])
    target = task / item['name']
    name_id = hashlib.sha256(item['name'].lower().encode()).hexdigest()
    identity = hashlib.sha256(json.dumps([item['name'], item['size'], item['sha256']]).encode()).hexdigest()
    part = task / ('.ctf-upload-' + name_id + '-' + identity + '.part')
    # Keep the lock inode: unlinking it would let a second process lock a different inode.
    with file_lock(task / ('.ctf-upload-' + name_id + '.lock')):
        regular(target); regular(part)
        if operation in ('cancel', 'reset'):
            part.unlink(missing_ok=True)
            return {'offset': 0}
        if operation == 'check':
            if regular(target) and target.stat().st_size == item['size']:
                with target.open('rb') as file:
                    if digest(file) == item['sha256']:
                        part.unlink(missing_ok=True)
                        return {'done': True, 'offset': item['size']}
            if regular(part) and part.stat().st_size > item['size']:
                part.unlink()
            if regular(part):
                with part.open('rb') as file:
                    size, hashed = part.stat().st_size, digest(file)
                if size == item['size'] and hashed == item['sha256']:
                    regular(target); os.replace(part, target)
                    return {'done': True, 'offset': size}
                return {'offset': size, 'sha256': hashed}
            return {'offset': 0, 'sha256': hashlib.sha256(b'').hexdigest()}
        if operation != 'write':
            raise ValueError('unknown resume operation')
        actual = part.stat().st_size if regular(part) else 0
        if actual != offset or offset < 0 or offset > item['size']:
            raise ValueError('remote upload offset changed; retry check')
        # Only one content identity per destination retains bytes.
        for old in task.glob('.ctf-upload-' + name_id + '-*.part'):
            if old != part:
                regular(old); old.unlink()
        hashed = hashlib.sha256()
        if offset:
            with part.open('rb') as prefix:
                while chunk := prefix.read(1024 * 1024):
                    hashed.update(chunk)
        with part.open('ab') as output:
            try:
                while chunk := stream.read(1024 * 1024):
                    actual += len(chunk)
                    if actual > item['size']:
                        raise ValueError('remote upload exceeds expected size')
                    output.write(chunk)
                    hashed.update(chunk)
            finally:
                output.flush(); os.fsync(output.fileno())
        if actual != item['size']:
            raise ValueError('remote upload interrupted; partial retained')
        if hashed.hexdigest() != item['sha256']:
            part.unlink()
            raise ValueError('remote attachment SHA-256 mismatch')
        regular(target); os.replace(part, target)
        return {'done': True, 'offset': item['size']}


if __name__ == '__main__':
    mode, root, name, owner = sys.argv[1:5]
    task = prepare(root, name, owner)
    if mode == '--check':
        print(needed(task, json.load(sys.stdin)))
    elif mode == '--receive':
        receive(task, sys.stdin.buffer)
    elif mode.startswith('--resume-'):
        print(json.dumps(resume(task, json.loads(sys.argv[5]), mode[len('--resume-'):], sys.stdin.buffer,
                                int(sys.argv[6]) if len(sys.argv) > 6 else 0)), flush=True)
    else:
        raise ValueError('unknown attachment operation')
