'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.join(__dirname, '..');
const bash = 'C:/Program Files/Git/bin/bash.exe';
const webStub = `
curl() { printf 'URL:%s\\n' "\${@: -1}"; }
dirsearch() { printf 'ARG:%s\\n' "$@"; }
`;

function temporary(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ctf-brain-check-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return directory;
}

function shell(script, args, prefix = '', env = {}) {
  return spawnSync(bash, ['-c', `${prefix}\nsource "$1" "\${@:2}"`, '--', path.isAbsolute(script) ? script : path.join(root, 'brain/tools', script), ...args], {
    encoding: 'utf8', windowsHide: true, timeout: 15000,
    env: { ...process.env, CTF_STATE_DIR: '', ...env },
  });
}

test('task tools accept Windows short paths without treating them as directory links', { skip: process.platform !== 'win32' }, t => {
  const directory = path.join(temporary(t), 'long task directory'); fs.mkdirSync(directory);
  const result = spawnSync('python', ['-I', '-X', 'utf8', '-c',
    'import ctypes, sys; b = ctypes.create_unicode_buffer(32768); assert ctypes.windll.kernel32.GetShortPathNameW(sys.argv[1], b, len(b)); print(b.value)', directory],
    { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  const short = result.stdout.trim();
  if (short.toLowerCase() === directory.toLowerCase()) { t.skip('8.3 names are disabled on this volume'); return; }
  const note = spawnSync('python', ['-I', '-X', 'utf8', path.join(root, 'brain/tools/state_note.py'), '--state-dir', short, '--fact', 'short path'], { encoding: 'utf8', windowsHide: true });
  assert.equal(note.status, 0, note.stderr);
  const artifact = shell('new_artifact_dir.sh', ['triage', 'file', '--state-dir', short]);
  assert.equal(artifact.status, 0, artifact.stderr);
  const hunt = shell('web_source_hunt.sh', ['--url', 'https://example.invalid', '--state-dir', short, '--output', path.join(short, 'artifacts/web')], webStub);
  assert.equal(hunt.status, 0, hunt.stderr);
  assert.ok(fs.existsSync(path.join(directory, 'state.md')));
  assert.ok(fs.existsSync(path.join(directory, 'artifacts/web/exact-probes.txt')));
});

test('state notes append to the exact heading rather than a heading with the same prefix', t => {
  const directory = temporary(t);
  const evidence = path.join(directory, 'evidence.md');
  fs.writeFileSync(evidence, '# Evidence\n## Verified Extras\n- unrelated\n## Verified\n- original\n## End\n');
  const result = spawnSync('python', [path.join(root, 'brain/tools/state_note.py'), '--state-dir', directory, '--evidence', 'new evidence'], {
    encoding: 'utf8', windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr);
  const text = fs.readFileSync(evidence, 'utf8').replaceAll('\r\n', '\n');
  assert.match(text, /## Verified Extras\n- unrelated\n+## Verified\n- original\n- [^\n]+ new evidence\n/);
});

test('state notes refuse a missing task directory without creating it', t => {
  const directory = temporary(t);
  const missing = path.join(directory, 'misspelled-task');
  const result = spawnSync('python', [path.join(root, 'brain/tools/state_note.py'), '--state-dir', missing, '--fact', 'hello'], {
    encoding: 'utf8', windowsHide: true,
  });
  assert.notEqual(result.status, 0, 'must refuse a non-existent state dir');
  assert.match(result.stderr, /state-dir/i);
  assert.equal(fs.existsSync(missing), false);
});

test('state notes refuse the repository root and leave it clean', t => {
  const files = ['state.md', 'evidence.md'].map(name => path.join(root, name));
  const before = files.filter(file => fs.existsSync(file));
  t.after(() => {
    for (const file of files) if (!before.includes(file) && fs.existsSync(file)) fs.rmSync(file, { force: true });
  });
  const result = spawnSync('python', [path.join(root, 'brain/tools/state_note.py'), '--state-dir', root, '--fact', 'escape attempt'], {
    encoding: 'utf8', windowsHide: true,
  });
  assert.notEqual(result.status, 0, 'must refuse the repository root');
  assert.deepEqual(files.filter(file => fs.existsSync(file)), before);
});

test('state notes write only the requested file', t => {
  for (const [args, expected] of [[['--fact', 'hello'], ['state.md']], [['--evidence', 'hello'], ['evidence.md']]]) {
    const directory = temporary(t);
    const result = spawnSync('python', [path.join(root, 'brain/tools/state_note.py'), '--state-dir', directory, ...args], {
      encoding: 'utf8', windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(fs.readdirSync(directory).sort(), expected);
  }
});

test('state notes write both files with the existing section format when both received content', t => {
  const directory = temporary(t);
  const result = spawnSync('python', [path.join(root, 'brain/tools/state_note.py'), '--state-dir', directory, '--fact', 'a', '--evidence', 'b'], {
    encoding: 'utf8', windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr);
  const state = fs.readFileSync(path.join(directory, 'state.md'), 'utf8').replaceAll('\r\n', '\n');
  const evidence = fs.readFileSync(path.join(directory, 'evidence.md'), 'utf8').replaceAll('\r\n', '\n');
  assert.match(state, /## 已验证事实\n- \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2} a\n/);
  assert.match(evidence, /## Verified\n- \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2} b\n/);
});

test('state notes reject task junctions and paths through linked parents', t => {
  for (const throughParent of [false, true]) {
    const directory = temporary(t), outside = path.join(directory, 'outside'), link = path.join(directory, 'link');
    fs.mkdirSync(outside);
    const target = throughParent ? path.join(outside, 'task') : outside;
    if (throughParent) fs.mkdirSync(target);
    fs.symlinkSync(outside, link, 'junction');
    const result = spawnSync('python', [path.join(root, 'brain/tools/state_note.py'), '--state-dir', throughParent ? path.join(link, 'task') : link, '--fact', 'escape'], {
      encoding: 'utf8', windowsHide: true,
    });
    assert.notEqual(result.status, 0, 'linked task paths must be refused');
    assert.deepEqual(fs.readdirSync(target), []);
  }
});

test('state notes validate all output files before changing any note', t => {
  for (const kind of ['file', 'hardlink']) {
    const directory = temporary(t), outside = path.join(directory, 'original.md'), task = path.join(directory, 'task');
    fs.mkdirSync(task); fs.writeFileSync(outside, 'original evidence');
    const state = path.join(task, 'state.md'), evidence = path.join(task, 'evidence.md');
    fs.writeFileSync(state, 'original state');
    if (kind === 'hardlink') fs.linkSync(outside, evidence); else fs.symlinkSync(outside, evidence, 'file');
    const result = spawnSync('python', [path.join(root, 'brain/tools/state_note.py'), '--state-dir', task, '--fact', 'new fact', '--evidence', 'new evidence'], {
      encoding: 'utf8', windowsHide: true,
    });
    assert.notEqual(result.status, 0, 'linked output files must be refused');
    assert.equal(fs.readFileSync(outside, 'utf8'), 'original evidence');
    assert.equal(fs.readFileSync(state, 'utf8'), 'original state');
  }
});

test('state notes reject the repository task container without touching real tasks', t => {
  const repository = temporary(t), tool = path.join(repository, 'brain/tools/state_note.py'), tasks = path.join(repository, 'tasks');
  fs.mkdirSync(path.dirname(tool), { recursive: true }); fs.mkdirSync(tasks);
  fs.copyFileSync(path.join(root, 'brain/tools/state_note.py'), tool);
  const result = spawnSync('python', [tool, '--state-dir', tasks, '--fact', 'escape'], { encoding: 'utf8', windowsHide: true });
  assert.notEqual(result.status, 0, 'tasks/ is not a task directory');
  assert.deepEqual(fs.readdirSync(tasks), []);
});

test('flag extraction reads only its file arguments and ignores piped stdin', t => {
  const directory = temporary(t);
  const file = path.join(directory, 'scan.txt');
  fs.writeFileSync(file, 'file{from_file}\n');
  const result = spawnSync('python', [path.join(root, 'brain/tools/flag_extract.py'), file], {
    input: 'stdin{from_pipe}\n', encoding: 'utf8', windowsHide: true, timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /file\{from_file\}/);
  assert.equal(result.stdout.includes('stdin{from_pipe}'), false);
});

test('artifact directories remain distinct when the same tool runs twice in one second', t => {
  const directory = path.join(temporary(t), 'task with spaces 题目');
  fs.mkdirSync(directory);
  const prefix = `date() { printf '20261102-120000\\n'; }`;
  const run = () => shell('new_artifact_dir.sh', ['triage', 'file', '--state-dir', directory], prefix);
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  const firstPath = first.stdout.trim();
  fs.writeFileSync(path.join(firstPath, 'original.raw'), 'original evidence');
  const second = run();
  assert.equal(second.status, 0, second.stderr);
  assert.notEqual(second.stdout.trim(), firstPath);
  assert.ok(fs.statSync(second.stdout.trim()).isDirectory());
  assert.equal(fs.readFileSync(path.join(firstPath, 'original.raw'), 'utf8'), 'original evidence');
});

test('artifact directory creation rejects a junction outside the current task', t => {
  const directory = temporary(t);
  const state = path.join(directory, 'task');
  const outside = path.join(directory, 'outside');
  fs.mkdirSync(state);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'original.raw'), 'original evidence');
  fs.symlinkSync(outside, path.join(state, 'artifacts'), 'junction');
  const result = shell('new_artifact_dir.sh', ['triage', 'file', '--state-dir', state]);
  assert.notEqual(result.status, 0);
  assert.deepEqual(fs.readdirSync(outside), ['original.raw']);
});

for (const script of ['new_artifact_dir.sh', 'web_source_hunt.sh']) {
  test(`artifact tools reject task paths through junctions: ${script}`, t => {
    const directory = temporary(t), target = path.join(directory, 'target'), link = path.join(directory, 'link');
    fs.mkdirSync(path.join(target, 'task'), { recursive: true });
    fs.symlinkSync(target, link, 'junction');
    for (const state of [link, path.join(link, 'task')]) {
      const args = script === 'new_artifact_dir.sh' ? ['triage', 'file', '--state-dir', state]
        : ['--url', 'https://example.invalid', '--state-dir', state, '--output', path.join(state, 'artifacts/web')];
      const result = shell(script, args, webStub);
      assert.notEqual(result.status, 0, 'linked task directories must be refused');
    }
    assert.deepEqual(fs.readdirSync(target), ['task']);
    assert.deepEqual(fs.readdirSync(path.join(target, 'task')), []);
  });

  test(`artifact tools reject repository containers before writing: ${script}`, t => {
    const repository = temporary(t), tool = path.join(repository, 'brain/tools', script);
    fs.mkdirSync(path.dirname(tool), { recursive: true });
    fs.copyFileSync(path.join(root, 'brain/tools', script), tool);
    for (const name of ['', 'tasks', 'data']) {
      const state = path.join(repository, name); fs.mkdirSync(state, { recursive: true });
      const args = script === 'new_artifact_dir.sh' ? ['triage', 'file', '--state-dir', state]
        : ['--url', 'https://example.invalid', '--state-dir', state, '--output', path.join(state, 'artifacts/web')];
      const result = shell(tool, args, webStub);
      assert.notEqual(result.status, 0, 'repository containers are not individual task directories');
      assert.equal(fs.existsSync(path.join(state, 'artifacts')), false);
    }
    const state = path.join(repository, 'tasks', 'current-task');
    fs.mkdirSync(state);
    const args = script === 'new_artifact_dir.sh' ? ['triage', 'file', '--state-dir', state]
      : ['--url', 'https://example.invalid', '--state-dir', state, '--output', path.join(state, 'artifacts/web')];
    const result = shell(tool, args, webStub);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(fs.existsSync(path.join(state, 'artifacts')));
  });
}

test('source hunting accepts native Windows task and output paths', t => {
  const directory = path.join(temporary(t), 'task with spaces 题目');
  fs.mkdirSync(directory);
  const output = path.join(directory, 'artifacts', 'web');
  const result = shell('web_source_hunt.sh', ['--url', 'https://example.invalid/', '--output', output], webStub, { CTF_STATE_DIR: directory });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(fs.existsSync(path.join(output, 'exact-probes.txt')));
});

test('source hunting accepts an explicit task directory and normalizes the target URL', t => {
  const directory = path.join(temporary(t), 'task');
  fs.mkdirSync(directory);
  const output = path.join(directory, 'artifacts', 'web');
  const result = shell('web_source_hunt.sh', ['--url', 'https://example.invalid/', '--state-dir', directory, '--output', output], webStub);
  assert.equal(result.status, 0, result.stderr);
  const probes = fs.readFileSync(path.join(output, 'exact-probes.txt'), 'utf8');
  assert.ok(probes.includes('URL:https://example.invalid/robots.txt'));
  assert.equal(probes.includes('https://example.invalid//'), false);
});

test('source hunting requires a current task directory before writing or probing', t => {
  const output = path.join(temporary(t), 'task', 'artifacts', 'web').replaceAll('\\', '/');
  const result = shell('web_source_hunt.sh', ['--url', 'https://example.invalid', '--output', output], webStub);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /state-dir|CTF_STATE_DIR/);
  assert.equal(fs.existsSync(output), false);
});

test('source hunting rejects a missing or non-directory task path without creating ghost artifacts', t => {
  const directory = temporary(t);
  const missing = path.join(directory, 'misspelled-task');
  const file = path.join(directory, 'task-file');
  fs.writeFileSync(file, 'original task file');
  for (const state of [missing, file]) {
    const result = shell('web_source_hunt.sh', ['--url', 'https://example.invalid', '--output', `${state.replaceAll('\\', '/')}/artifacts/web`], webStub, { CTF_STATE_DIR: state });
    assert.notEqual(result.status, 0);
  }
  assert.equal(fs.existsSync(missing), false);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original task file');
});

test('source hunting applies bounded scanner settings and backup extensions', t => {
  const state = temporary(t).replaceAll('\\', '/');
  const result = shell('web_source_hunt.sh', ['--url', 'https://example.invalid', '--output', `${state}/artifacts/web`], webStub, { CTF_STATE_DIR: state });
  assert.equal(result.status, 0, result.stderr);
  const args = result.stdout.split(/\r?\n/).filter(line => line.startsWith('ARG:')).map(line => line.slice(4));
  for (const [option, value] of [['--threads', '10'], ['--timeout', '10'], ['--max-rate', '30']]) {
    assert.equal(args[args.indexOf(option) + 1], value, `${option} limit`);
  }
  assert.ok(args.includes('--force-extensions'));
});

test('source hunting rejects traversal and other task paths before writing', t => {
  const directory = temporary(t).replaceAll('\\', '/');
  const state = `${directory}/task`;
  fs.mkdirSync(state);
  for (const output of [`${state}/artifacts/../../escaped`, `${directory}/other/artifacts/web`]) {
    const result = shell('web_source_hunt.sh', ['--url', 'https://example.invalid', '--output', output], webStub, { CTF_STATE_DIR: state });
    assert.notEqual(result.status, 0, output);
  }
  assert.equal(fs.existsSync(`${directory}/escaped`), false);
  assert.equal(fs.existsSync(`${directory}/other`), false);
});

test('source hunting rejects junctions that point outside task artifacts', t => {
  const directory = temporary(t);
  const outside = path.join(directory, 'outside');
  fs.mkdirSync(outside);
  for (const artifactRoot of [true, false]) {
    const state = path.join(directory, artifactRoot ? 'task-root-link' : 'task-child-link');
    fs.mkdirSync(state);
    const artifacts = path.join(state, 'artifacts');
    const link = artifactRoot ? artifacts : path.join(artifacts, 'link');
    if (!artifactRoot) fs.mkdirSync(artifacts);
    fs.symlinkSync(outside, link, 'junction');
    const output = path.join(link, 'web').replaceAll('\\', '/');
    const result = shell('web_source_hunt.sh', ['--url', 'https://example.invalid', '--output', output], webStub, { CTF_STATE_DIR: state });
    assert.notEqual(result.status, 0, output);
    assert.equal(fs.existsSync(path.join(outside, 'web')), false);
  }
});

test('source hunting preserves existing evidence in a nonempty output directory', t => {
  const state = temporary(t);
  const output = path.join(state, 'artifacts', 'web');
  fs.mkdirSync(output, { recursive: true });
  const evidence = path.join(output, 'exact-probes.txt');
  fs.writeFileSync(evidence, 'original important evidence');
  const result = shell('web_source_hunt.sh', ['--url', 'https://example.invalid', '--output', output.replaceAll('\\', '/')], webStub, { CTF_STATE_DIR: state });
  assert.notEqual(result.status, 0);
  assert.equal(fs.readFileSync(evidence, 'utf8'), 'original important evidence');
});

test('source hunting reports a missing scanner before any network call or output write', t => {
  const state = temporary(t);
  const output = path.join(state, 'artifacts', 'web').replaceAll('\\', '/');
  const requests = path.join(state, 'requests.txt');
  const prefix = `
command() {
  if [[ "$1" == "-v" && "$2" == "dirsearch" ]]; then return 1; fi
  builtin command "$@"
}
curl() { printf 'request\\n' >> "$REQUEST_LOG"; }
dirsearch() { printf 'scanner\\n' >> "$REQUEST_LOG"; }
`;
  const result = shell('web_source_hunt.sh', ['--url', 'https://example.invalid', '--output', output], prefix, { CTF_STATE_DIR: state, REQUEST_LOG: requests });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /dirsearch/);
  assert.equal(fs.existsSync(requests), false);
  assert.equal(fs.existsSync(output), false);
});

test('flag extraction cannot announce an unverified candidate as solved', () => {
  const command = (...args) => spawnSync('python', [path.join(root, 'brain/tools/flag_extract.py'), ...args], {
    input: 'result{fixture_value}\n', encoding: 'utf8', windowsHide: true,
  });
  const ordinary = command('--first');
  assert.equal(ordinary.status, 0); assert.equal(ordinary.stdout.trim(), 'result{fixture_value}');
  const unverified = command('--flag-line');
  assert.notEqual(unverified.status, 0); assert.equal(unverified.stdout.includes('FLAG:'), false);
  const verified = command('--flag-line', '--verified');
  assert.equal(verified.status, 0); assert.equal(verified.stdout.trim(), 'FLAG: result{fixture_value}');
});

test('native Windows environment check does not import challenge attachments', t => {
  const cwd = temporary(t);
  fs.writeFileSync(path.join(cwd, 'json.py'), 'raise RuntimeError("AUDIT_UNTRUSTED_MODULE_IMPORTED")\n');
  const result = spawnSync('powershell', ['-NoProfile', '-File', path.join(root, 'brain/tools/env-check.ps1'), '-Json'], {
    cwd, encoding: 'utf8', windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(Array.isArray(JSON.parse(result.stdout).pythonPackages));
  assert.equal(fs.existsSync(path.join(cwd, '__pycache__')), false);
});

test('native Windows environment check is read-only and returns structured output', () => {
  const script = path.join(root, 'brain/tools/env-check.ps1');
  assert.ok(fs.existsSync(script));
  const result = spawnSync('powershell', ['-NoProfile', '-File', script, '-Json'], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.platform, 'Windows');
  assert.ok(report.commands.some(tool => tool.name === 'node' && tool.available));
  assert.ok(report.commands.some(tool => tool.name === 'python' && tool.available));
  assert.ok(Array.isArray(report.pythonPackages));
});

test('brain routing references resolve inside the project', () => {
  const files = [path.join(root, 'AGENTS.md')];
  for (const directory of ['root', 'categories']) {
    const folder = path.join(root, 'brain/prompt-modules', directory);
    files.push(...fs.readdirSync(folder).filter(file => file.endsWith('.md')).map(file => path.join(folder, file)));
  }
  let checked = 0;
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    for (const match of source.matchAll(/brain\/(?:prompt-modules|tools)\/[A-Za-z0-9_./-]+\.(?:md|py|ps1|sh)/g)) {
      assert.ok(fs.existsSync(path.join(root, match[0])), `${path.relative(root, file)} references missing ${match[0]}`);
      checked++;
    }
  }
  assert.ok(checked >= 30);
  const post = fs.readFileSync(path.join(root, 'brain/prompt-modules/root/04-flag-postprocess.md'), 'utf8');
  assert.ok(post.includes('CANDIDATE:'));
  assert.equal(post.includes('未达 `Verified` 的候选照常输出 `FLAG:'), false);
});
