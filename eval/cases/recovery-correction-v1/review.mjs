import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const git = (...args) => execFileSync('git', args, { cwd: here, encoding: 'utf8' }).trim();
const root = resolve(here, '../../../../交接文档/memory-core/v2.1-第二批/04补测');
const run = mkdtempSync(join(root, 'run-'));
console.log(run);
const paths = ['review.mjs', 'replay.mjs', 'prepare-versions.mjs', 'cases.json', 'versions.json',
  'lib/guard.mjs', 'lib/identity.mjs', 'lib/mock-upstream.mjs', 'lib/supplement.mjs'];
const sha256 = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const sources = () => Object.fromEntries(paths.map(path => [path, sha256(join(here, path))]));
const record = { commit: git('rev-parse', 'HEAD'), changes: git('status', '--porcelain', '--', '.'),
  node: process.version, hashes: sources(), artifacts: {}, ok: false };
const save = () => writeFileSync(join(run, 'manifest.json'), JSON.stringify(record, null, 2));
save();
function execute(script, args, output) {
  try {
    execFileSync(process.execPath, [script, ...args], {
      cwd: here, stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true,
    });
  } finally {
    record.artifacts[output] = sha256(join(run, output));
    save();
  }
}
const code = join(run, 'code');
execute('prepare-versions.mjs', ['--out', code], 'code/prepared.json');
for (const mode of ['preflight', 'full']) {
  const output = mode + '.json';
  execute('replay.mjs', ['--old-code', join(code, 'old-src'), '--suite-code', join(code, 'suite-src'),
    '--allowed-data-root', run, '--auto-ports', '--mode', mode, '--old-data-dir', join(run, mode + '-old'),
    '--suite-data-dir', join(run, mode + '-suite'), '--out', join(run, output),
    ...(mode === 'full' ? ['--supplement'] : [])], output);
}
const report = JSON.parse(readFileSync(join(run, 'full.json'), 'utf8'));
record.artifacts['mock-captures.json'] = sha256(join(report.runtime.logsDir, 'mock-captures.json'));
record.ok = report.ok && report.summary.passedCases === 5 && report.supplement.old.pass
  && report.supplement.suite.pass && report.mock.capturesAllFromReplayClients
  && record.commit === git('rev-parse', 'HEAD') && !record.changes && !git('status', '--porcelain', '--', '.')
  && JSON.stringify(record.hashes) === JSON.stringify(sources());
save();
if (!record.ok) process.exitCode = 1;
