import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const script = fileURLToPath(new URL('./configure-ubuntu-apt.sh', import.meta.url));

function fixture(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'beeftv-apt-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['sources.list.d', 'apt.conf.d', 'bin']) mkdirSync(join(root, dir));
  // Run the real edits on owned fixtures without invoking host sudo. BSD sed
  // needs an explicit empty backup suffix; CI executes the normal GNU form.
  writeFileSync(join(root, 'bin/sudo'), '#!/bin/bash\nif [[ "$1" == sed && "$(uname)" == Darwin ]]; then shift; shift; exec sed -i "" "$@"; fi\nexec "$@"\n', { mode: 0o755 });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(root, name), content);
  writeFileSync(join(root, 'bin/curl'), `#!/bin/bash
url="" output=""
while [[ $# -gt 0 ]]; do
  case "$1" in https://*) url="$1" ;; -o) shift; output="$1" ;; esac
  shift
done
[[ -n "$url" && -n "$output" ]] || exit 2
[[ "$FAIL_PROBES" != all ]] || exit 22
case "$url" in
  *azure.archive*) exit 28 ;;
  *princeton*/noble-security/InRelease) printf 'cached error' > "$output"; exit ;;
  *ocf*deb) printf 'not a deb' > "$output"; exit ;;
  *InRelease) pocket="$(basename "$(dirname "$url")")"; printf '%s\n' '-----BEGIN PGP SIGNED MESSAGE-----' "Suite: $pocket" > "$output" ;;
  *.deb) printf '!<arch>\n' > "$output" ;;
  *) exit 22 ;;
esac
`, { mode: 0o755 });
  const run = (env = {}) => spawnSync('bash', [script, root, 'noble'], {
    encoding: 'utf8', env: { ...process.env, PATH: join(root, 'bin') + ':' + process.env.PATH, ...env }
  });
  return { run, root, read: name => readFileSync(join(root, name), 'utf8') };
}

test('selects mirrors serving signed indexes for every pocket and a real package before rewriting Ubuntu sources', t => {
  const sources = 'Types: deb\nURIs: mirror+file:/etc/apt/apt-mirrors.txt\nSuites: noble noble-updates noble-security noble-backports\nComponents: main universe\nSigned-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg\n';
  const other = 'deb https://azureXarchive.ubuntu.com/ubuntu noble main\ndeb https://packages.microsoft.com/ubuntu/24.04/prod noble main\n';
  const f = fixture(t, {
    'sources.list.d/ubuntu.sources': sources,
    'sources.list': 'deb http://us-east-2.ec2.archive.ubuntu.com/ubuntu/ noble main\ndeb https://security.ubuntu.com/ubuntu noble-security main\n',
    'sources.list.d/other.list': other
  });
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  const uri = 'mirror+file:' + f.root + '/qisitv-ubuntu-mirrors.txt';
  assert.equal(f.read('sources.list.d/ubuntu.sources'), sources.replace('mirror+file:/etc/apt/apt-mirrors.txt', uri));
  assert.equal(f.read('sources.list'), `deb ${uri} noble main\ndeb ${uri} noble-security main\n`);
  assert.equal(f.read('sources.list.d/other.list'), other);
  const reachable = f.read('qisitv-ubuntu-mirrors.txt').trimEnd().split('\n');
  assert.deepEqual(reachable.map(line => line.split('\t')[0]).sort(), ['https://archive.ubuntu.com/ubuntu/', 'https://mirrors.edge.kernel.org/ubuntu/']);
  assert.deepEqual(reachable.map(line => line.split('\t')[1]), ['priority:1', 'priority:2']);
  assert.match(f.read('apt.conf.d/80beeftv-network'), /APT::Update::Error-Mode "any";/);
  assert.match(f.read('apt.conf.d/80beeftv-network'), /Acquire::https::Timeout "12";/);
});

test('leaves runner sources intact when no mirror passes the probes', t => {
  const sources = 'deb https://archive.ubuntu.com/ubuntu noble main\n';
  const f = fixture(t, { 'sources.list': sources });
  const result = f.run({ FAIL_PROBES: 'all' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /No Ubuntu mirror/);
  assert.equal(f.read('sources.list'), sources);
});

function checkHostedAptJobs(workflow, name) {
  let checked = 0;
  // A setup in another job cannot configure this runner. Container-only apt
  // commands have their own image repositories, not the hosted Azure mirrors.
  for (const job of workflow.split(/^  [\w-]+:\s*$/m).slice(1)) {
    const commands = [...job.matchAll(/\bsudo\s+apt(?:-get)?\s+(?:update|install)\b/g)];
    if (!commands.length) continue;
    const setup = job.search(/bash (?:\.\.\/)?scripts\/configure-ubuntu-apt\.sh/);
    assert.ok(setup >= 0 && commands.every(command => setup < command.index), `${name}: configure mirrors in the same job before hosted apt commands`);
    checked++;
  }
  return checked;
}

test('every job installing hosted Ubuntu dependencies configures mirrors before apt', () => {
  const directory = new URL('../.github/workflows/', import.meta.url);
  let checked = 0;
  for (const name of readdirSync(directory).filter(name => /\.ya?ml$/.test(name))) {
    checked += checkHostedAptJobs(readFileSync(new URL(name, directory), 'utf8'), name);
  }
  assert.ok(checked > 0, 'expected to check actual hosted Ubuntu dependency jobs');
});

test('mirror gate rejects missing, late and other-job setup without requiring apt on macOS or Windows', () => {
  const setup = '      - run: bash scripts/configure-ubuntu-apt.sh\n';
  const install = '      - run: sudo apt-get install -y ffmpeg\n';
  assert.throws(() => checkHostedAptJobs('jobs:\n  linux:\n' + install, 'missing'));
  assert.throws(() => checkHostedAptJobs('jobs:\n  linux:\n' + install + setup, 'late'));
  assert.throws(() => checkHostedAptJobs('jobs:\n  first:\n' + setup + '  second:\n' + install, 'other job'));
  assert.equal(checkHostedAptJobs('jobs:\n  linux:\n' + setup + install, 'configured'), 1);
  assert.equal(checkHostedAptJobs('jobs:\n  desktop:\n    runs-on: macos-latest\n      - run: ./scripts/build-qisitv-release.sh\n', 'macOS'), 0);
});
