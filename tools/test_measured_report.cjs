'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { assemble, verify, render } = require('./measured-report.cjs');

const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const bytes = value => JSON.stringify(canonical(value), null, 2) + '\n';
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const put = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes(value)); };
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const startTime = '2026-11-27T00:00:00Z';
const endTime = '2026-11-27T00:00:01Z';
function root(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'measured-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function sums(dir) {
  const result = {};
  function walk(current) {
    for (const item of fs.readdirSync(current, { withFileTypes: true })) {
      const file = path.join(current, item.name);
      if (item.isDirectory()) walk(file);
      else result[path.relative(dir, file)] = digest(fs.readFileSync(file));
    }
  }
  walk(dir); return result;
}
function entry(executionId, profile, names) {
  return { id: executionId, profile, filter: 'selected', consumer: 'local-wasmtime', artifactRole: 'candidate',
    lane: profile, workflowRun: 'fixture', workflowAttempt: 1, source: { revision: 'a'.repeat(40) },
    runner: { component: 'full-no-logging' }, inputs: {}, toolchain: { producerNode: 'fixture' },
    behaviorCases: names.filter(name => name !== 'import'),
    cases: names.map(name => ({ id: name, runnerName: `runner::${name}`, fixture: 'offline/test.js',
      classification: name === 'skip' ? 'known gap' : 'runnable', skipReason: name === 'skip' ? 'not implemented' : null,
      coverage: name === 'import' ? 'import' : 'unclassified', timeoutSeconds: 10, maxAttempts: 2 })) };
}
function setup(bundle, entries, selection = entries.map(item => item.id)) {
  put(path.join(bundle, 'plan.json'), { schemaVersion: 1, executions: entries });
  put(path.join(bundle, 'selection.json'), selection);
  for (const item of entries) {
    const dir = path.join(bundle, 'executions', item.id); fs.mkdirSync(dir, { recursive: true });
    if (item.profile !== 'bundled') for (let i = 0; i < item.cases.length; i++) put(path.join(dir, 'inventory', `${i}.json`), item.cases[i]);
  }
}
function capture(bundle, item, histories, componentBytes = item.id) {
  const dir = path.join(bundle, 'executions', item.id);
  const identity = digest(bytes(item));
  put(path.join(dir, 'run-start.json'), { identity, toolchain: item.toolchain, startedAt: startTime });
  fs.writeFileSync(path.join(dir, 'component.wasm'), componentBytes);
  put(path.join(dir, 'component.json'), { identity, algorithm: 'sha256', digest: digest(componentBytes), features: item.runner.component });
  for (const [caseId, history] of Object.entries(histories)) for (let index = 0; index < history.length; index++) {
    const outcome = history[index]; const binding = { identity, caseId, ordinal: index + 1 };
    const attempt = path.join(dir, 'attempts', caseId, String(index + 1));
    const phase = outcome === 'blocked' ? 'host-control' : 'guest';
    put(path.join(attempt, 'start.json'), { ...binding, startedAt: startTime });
    put(path.join(attempt, 'phase-0001-start.json'), { ...binding, phase, startedAt: startTime });
    if (outcome === 'not-run') continue;
    const reason = outcome === 'pass' ? '' : `${outcome} fixture`;
    put(path.join(attempt, 'phase-0001-finish.json'), { ...binding, phase, outcome: outcome === 'blocked' ? 'fail' : outcome, reason, finishedAt: endTime });
    fs.writeFileSync(path.join(attempt, 'phase-0001-stdout.txt'), `raw ${caseId} ${index + 1}`);
    fs.writeFileSync(path.join(attempt, 'phase-0001-stderr.txt'), '');
    put(path.join(attempt, 'finish.json'), { ...binding, outcome, reason, failedPhase: outcome === 'pass' ? null : phase, finishedAt: endTime });
  }
  if (item.profile !== 'bundled') put(path.join(dir, 'ctrf.json'), { results: { tests: item.cases.flatMap(current => {
    const outcome = histories[current.id]?.at(-1);
    if (!outcome || outcome === 'not-run') return current.classification === 'runnable' ? [] : [{ name: current.runnerName, status: 'skipped' }];
    return [{ name: current.runnerName, status: outcome === 'pass' ? 'passed' : 'failed' }];
  }) } });
  put(path.join(dir, 'run-finish.json'), { identity, outcome: 'fail', finishedAt: endTime });
  put(path.join(dir, 'evidence.json'), sums(dir));
}

test('six outcomes, flaky denominator, import limits and profile identities survive public assembly', t => {
  const bundle = root(t);
  const api = entry('api-run', 'api', ['same', 'flaky', 'failure', 'skip', 'timed', 'blocked', 'interrupted', 'import']);
  const installed = entry('installed-run', 'installed', ['same']);
  const missing = entry('missing-lane', 'bundled', ['same']);
  setup(bundle, [api, installed, missing]);
  capture(bundle, api, { same: ['pass'], flaky: ['fail', 'pass'], failure: ['fail'], timed: ['timeout'],
    blocked: ['blocked'], interrupted: ['not-run'], import: ['pass'] });
  capture(bundle, installed, { same: ['pass'] });
  const report = assemble(bundle); verify(bundle);
  assert.equal(report.complete, false);
  assert.deepEqual(report.totals, { selected: 10, pass: 4, fail: 1, skip: 1, timeout: 1, blocked: 1, 'not-run': 2,
    flakyPasses: 1, nonFlakyPasses: 3, properlyImplemented: 2, properlyImplementedPercent: 20, attempts: 9 });
  const flaky = report.executions.find(item => item.id === 'api-run').cases.find(item => item.id === 'flaky');
  assert.equal(flaky.outcome, 'pass'); assert.equal(flaky.flaky, true); assert.equal(flaky.qualified, false);
  assert.deepEqual(flaky.attempts.map(item => item.outcome), ['fail', 'pass']);
  assert.notDeepEqual(report.executions[0].cases.find(item => item.id === 'same').key,
    report.executions[1].cases.find(item => item.id === 'same').key);
  const markdown = render(JSON.parse(fs.readFileSync(path.join(bundle, 'report.json'))));
  assert.match(markdown, /Properly implemented\*: 2\/10 \(20%\)/);
  assert.match(markdown, /\| flaky \| behavior \| false \| pass \| true \| 2 \|/);
  assert.equal(fs.readFileSync(path.join(bundle, 'report.md'), 'utf8'), markdown);
  const first = fs.readFileSync(path.join(bundle, 'report.json'));
  const manifest = read(path.join(bundle, 'plan.json'));
  manifest.executions.reverse();
  put(path.join(bundle, 'plan.json'), manifest);
  const evidence = path.join(bundle, 'executions/api-run/attempts');
  for (const name of fs.readdirSync(evidence).reverse()) {
    fs.renameSync(path.join(evidence, name), path.join(evidence, `${name}.move`));
    fs.renameSync(path.join(evidence, `${name}.move`), path.join(evidence, name));
  }
  assemble(bundle);
  assert.deepEqual(fs.readFileSync(path.join(bundle, 'report.json')), first);
  assert.equal(fs.readFileSync(path.join(bundle, 'report.md'), 'utf8'), markdown);
});

test('selected lanes reject overlapping case keys without collapsing distinct profiles or artifacts', t => {
  for (const variant of ['overlap', 'flaky-overlap', 'disjoint', 'profile', 'component']) {
    const bundle = root(t);
    const left = entry('left', 'bundled', ['shared', 'left-only']);
    const right = entry('right', variant === 'profile' ? 'installed' : 'bundled',
      variant === 'disjoint' ? ['right-only'] : ['shared']);
    right.lane = 'another-lane';
    setup(bundle, [left, right]);
    capture(bundle, left, { shared: ['pass'], 'left-only': ['pass'] }, 'same component');
    capture(bundle, right, { [right.cases[0].id]: variant === 'flaky-overlap' ? ['fail', 'pass'] : ['pass'] },
      variant === 'component' ? 'different component' : 'same component');
    if (variant.endsWith('overlap')) {
      assert.throws(() => assemble(bundle), /overlapping selected case key/);
      put(path.join(bundle, 'report.json'), {});
      fs.writeFileSync(path.join(bundle, 'report.md'), '');
      put(path.join(bundle, 'checksums.json'), sums(bundle));
      assert.throws(() => verify(bundle), /overlapping selected case key/);
      put(path.join(bundle, 'selection.json'), ['right']);
      const selected = assemble(bundle); verify(bundle);
      assert.equal(selected.totals.selected, 1);
      assert.equal(selected.totals.properlyImplemented, variant === 'flaky-overlap' ? 0 : 1);
      assert.equal(selected.executions.length, 2, 'unselected evidence stays retained');
    } else {
      const report = assemble(bundle); verify(bundle);
      assert.equal(report.totals.selected, 3);
      assert.equal(report.totals.properlyImplemented, 3);
      assert.equal(report.complete, true);
    }
  }
});

test('unbuilt artifacts retain separate incomplete inventories without duplicating the same planned artifact', t => {
  for (const variant of ['role', 'source', 'features', 'toolchain', 'runner', 'same']) {
    const bundle = root(t);
    const left = entry('left', 'installed', ['shared', 'left-only']);
    const right = entry('right', 'installed', ['shared']); right.lane = 'another-lane';
    if (variant === 'role') right.artifactRole = 'baseline';
    if (variant === 'source') right.source.revision = 'b'.repeat(40);
    if (variant === 'features') right.runner.component = 'full-no-logging-golem-typescript';
    if (variant === 'toolchain') right.toolchain.rustc = 'different compiler';
    if (variant === 'runner') right.runner.host = 'another host';
    setup(bundle, [left, right]);
    if (variant === 'same') {
      assert.throws(() => assemble(bundle), /overlapping selected case key/);
    } else {
      const report = assemble(bundle); verify(bundle);
      assert.equal(report.complete, false);
      assert.equal(report.totals.selected, 3);
      assert.equal(report.totals['not-run'], 3);
      assert.equal(report.totals.attempts, 0);
      assert.equal(report.totals.properlyImplemented, 0);
      assert.notDeepEqual(report.executions[0].cases.find(item => item.id === 'shared').key,
        report.executions[1].cases.find(item => item.id === 'shared').key);
    }
  }
});

test('selected mixed built/unbuilt cases reject planned overlap in either order without overriding built digests', t => {
  for (const variant of ['built-first', 'unbuilt-first', 'both-built', 'different-toolchain', 'different-source', 'disjoint']) {
    const bundle = root(t);
    const left = entry('left', 'bundled', ['shared']);
    const right = entry('right', 'bundled', [variant === 'disjoint' ? 'other' : 'shared']);
    right.lane = 'another-lane';
    if (variant === 'different-toolchain') right.toolchain.rustc = 'different compiler';
    if (variant === 'different-source') right.source.revision = 'b'.repeat(40);
    setup(bundle, [left, right]);
    if (variant === 'unbuilt-first') capture(bundle, right, { shared: ['pass'] });
    else capture(bundle, left, { shared: ['pass'] });
    if (variant === 'both-built') capture(bundle, right, { shared: ['pass'] });
    if (variant === 'built-first' || variant === 'unbuilt-first') {
      assert.throws(() => assemble(bundle), /overlapping planned case key with unbuilt component/);
    } else {
      const report = assemble(bundle); verify(bundle);
      assert.equal(report.totals.selected, 2);
      assert.equal(report.totals.pass, variant === 'both-built' ? 2 : 1);
      assert.equal(report.complete, variant === 'both-built');
    }
  }
});

test('a selected missing workflow rerun never borrows earlier green cases', t => {
  const bundle = root(t);
  const old = entry('old', 'bundled', ['same']); const latest = entry('latest', 'bundled', ['same']);
  latest.workflowAttempt = 2;
  setup(bundle, [old, latest], ['latest']); capture(bundle, old, { same: ['pass'] });
  const report = assemble(bundle); verify(bundle);
  assert.equal(report.executions.find(item => item.id === 'old').totals.pass, 1);
  assert.equal(report.totals.pass, 0); assert.equal(report.totals['not-run'], 1);
  assert.equal(report.totals.selected, 1); assert.equal(report.complete, false);

  const interrupted = root(t); const retry = entry('retry', 'bundled', ['same']);
  setup(interrupted, [retry]); capture(interrupted, retry, { same: ['not-run', 'pass'] });
  const recovered = assemble(interrupted); verify(interrupted);
  assert.equal(recovered.totals.flakyPasses, 1); assert.equal(recovered.totals.properlyImplemented, 0);
  assert.equal(recovered.complete, false, 'a missing earlier completion remains incomplete');
});

test('a failed shared preparation is blocked even after compilation; interruption stays not-run', t => {
  const bundle = root(t); const item = entry('compile-failure', 'api', ['same']); setup(bundle, [item]);
  const dir = path.join(bundle, 'executions', item.id); const identity = digest(bytes(item));
  put(path.join(dir, 'run-start.json'), { identity, toolchain: item.toolchain, startedAt: startTime });
  put(path.join(dir, 'component.json'), { identity, algorithm: 'sha256', digest: digest(item.id), features: item.runner.component });
  const phase = 'component-prepare';
  put(path.join(dir, 'prerequisites/prepare/start.json'), { identity, phase, startedAt: startTime });
  put(path.join(dir, 'prerequisites/prepare/finish.json'), { identity, phase, outcome: 'fail', reason: 'engine creation failed', finishedAt: endTime });
  put(path.join(dir, 'run-finish.json'), { identity, outcome: 'fail', exitCode: 101, finishedAt: endTime });
  fs.writeFileSync(path.join(dir, 'harness-stderr.txt'), 'Failed to compile node-compat-runner');
  put(path.join(dir, 'evidence.json'), sums(dir));
  const report = assemble(bundle); verify(bundle);
  assert.equal(report.totals.blocked, 1); assert.equal(report.totals.fail, 0);
  assert.equal(report.totals.pass, 0); assert.equal(report.totals.attempts, 0);
  fs.rmSync(path.join(dir, 'evidence.json'));
  fs.rmSync(path.join(dir, 'prerequisites/prepare/finish.json'));
  const interrupted = assemble(bundle);
  assert.equal(interrupted.totals['not-run'], 1); assert.equal(interrupted.totals.blocked, 0);
  assert.equal(interrupted.complete, false);
});

test('only explicitly declared behavior assertions qualify, and declarations reject unknown/import-only cases', t => {
  const bundle = root(t); const item = entry('surface', 'bundled', ['surface', 'assertions']);
  item.behaviorCases = ['assertions'];
  setup(bundle, [item]); capture(bundle, item, { surface: ['pass'], assertions: ['pass'] });
  const report = assemble(bundle); verify(bundle);
  assert.equal(report.totals.pass, 2); assert.equal(report.totals.properlyImplemented, 1);
  assert.equal(report.totals.properlyImplementedPercent, 50);
  assert.equal(report.executions[0].cases.find(item => item.id === 'surface').qualified, false);
  item.behaviorCases = ['unknown']; put(path.join(bundle, 'plan.json'), { schemaVersion: 1, executions: [item] });
  assert.throws(() => assemble(bundle), /behavior declaration/);
  item.cases[1].coverage = 'import'; item.behaviorCases = ['assertions'];
  put(path.join(bundle, 'plan.json'), { schemaVersion: 1, executions: [item] });
  assert.throws(() => assemble(bundle), /behavior declaration/);
});

test('corruption, duplicate attempts, contradictions and identity mixing are rejected', async t => {
  const base = root(t); const item = entry('run', 'bundled', ['same']);
  setup(base, [item]); capture(base, item, { same: ['pass'] }); assemble(base); verify(base);
  for (const [name, change] of [
    ['checksum', dir => fs.appendFileSync(path.join(dir, 'attempts/same/1/phase-0001-stdout.txt'), 'corrupt')],
    ['duplicate', dir => fs.cpSync(path.join(dir, 'attempts/same/1'), path.join(dir, 'attempts/same/copy'), { recursive: true })],
    ['contradiction', dir => { const file = path.join(dir, 'attempts/same/1/phase-0001-finish.json'); put(file, { ...read(file), outcome: 'fail' }); }],
    ['mixing', dir => { const file = path.join(dir, 'component.json'); put(file, { ...read(file), identity: 'different' }); }],
    ['unknown', dir => { const file = path.join(dir, 'attempts/same/1/start.json'); put(file, { ...read(file), caseId: 'unknown' }); }],
    ['missing-log', dir => fs.rmSync(path.join(dir, 'attempts/same/1/phase-0001-stdout.txt'))],
    ['ctrf-conflict', dir => put(path.join(dir, 'ctrf.json'), { results: { tests: [{ name: 'runner::same', status: 'failed' }] } })],
    ['ctrf-malformed', dir => fs.writeFileSync(path.join(dir, 'ctrf.json'), '{')],
    ['toolchain-drift', dir => { const file = path.join(dir, 'run-start.json'); put(file, { ...read(file), toolchain: { producerNode: 'other' } }); }],
    ['component-bytes', dir => fs.writeFileSync(path.join(dir, 'component.wasm'), 'wrong component')],
  ]) await t.test(name, child => {
    const copy = root(child); fs.cpSync(base, copy, { recursive: true });
    const dir = path.join(copy, 'executions/run');
    if (name !== 'checksum') fs.rmSync(path.join(dir, 'evidence.json'));
    change(dir);
    assert.throws(() => assemble(copy));
    assert.throws(() => verify(copy));
  });
});

// Exercise the public producer in a disposable checkout. External build/runtime commands
// are controlled, but plan/run, manifests, publication, drift checks and rendering are real.
function producer(t, api = false) {
  const dir = root(t);
  const trackedFiles = [];
  const write = (file, value) => {
    const destination = path.join(dir, file); fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, value);
    trackedFiles.push(file);
  };
  for (const file of ['Cargo.toml', 'Cargo.lock', 'tools/dev-test.sh', 'tests/common/measured.rs',
    'tests/common/mod.rs', 'tests/node_compat.rs', 'tests/runtime/node_modules_apps.rs',
    'crates/wasm-rquickjs/skeleton/Cargo.toml_', 'crates/wasm-rquickjs/skeleton/Cargo.lock',
    'tests/node_modules_apps/config.jsonc', 'tests/node_modules_apps/apps/demo/test.js',
    'tests/node_modules_apps/apps/demo/results.md',
    'tests/libraries/ajv/test-01-basic.js', 'tests/libraries/ajv/test-02-references.js',
    'tests/libraries/ajv/package.json']) write(file, 'fixture');
  write('tools/measured-report.cjs', fs.readFileSync(path.join(__dirname, 'measured-report.cjs')));
  if (api) for (const [file, value] of Object.entries({ 'suite/NODE_VERSION': '26.13.1',
    'suite/parallel/test.js': 'assertions', 'suite/common/helper.mjs': 'original helper',
    'suite/trace_events/extra.js': 'additional setup input',
    'config.jsonc': '{}', 'vendor.sh': 'fixture' })) write(`tests/node_compat/${file}`, value);
  const stub = `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const args = process.argv.slice(2), command = path.basename(process.argv[1]);
const root = ${JSON.stringify(dir)};
if (args.includes('--version')) { console.log(command + (process.env.STUB_VERSION || '-1')); process.exit(0); }
if (command === 'git') {
  if (args[0] === 'rev-parse') console.log('a'.repeat(40));
  else if (args[0] === 'check-ignore') {
    if (process.env.STUB_IGNORE_ERROR) { console.error('fatal: ignore inspection failed'); process.exit(128); }
    if (process.env.STUB_IGNORED_PREFIX) process.exit(args.at(-1).startsWith(process.env.STUB_IGNORED_PREFIX) ? 0 : 1);
    process.exit(process.env.STUB_BUNDLE_NOT_IGNORED ? 1 : 0);
  } else if (args[0] === 'ls-files') {
    if (args.includes('--others')) {
      process.stdout.write(process.env.STUB_UNTRACKED_SOURCE || ''); process.exit(0);
    }
    const prefix = args.at(-1);
    process.stdout.write(${JSON.stringify(trackedFiles)}.filter(file => file.startsWith(prefix)).join('\\0'));
  }
} else if (command === 'bash' && args.includes('--list')) {
  const filter = process.env.WASM_RQUICKJS_MEASURE_FILTER, api = args.includes('node_compat');
  const name = (api ? 'node_compat::gen_node_compat_tests::' : 'runtime::node_modules_apps::gen_node_modules_app_tests::') + filter;
  const inventory = path.join(process.env.WASM_RQUICKJS_MEASURE_DIR,'inventory'); fs.mkdirSync(inventory,{recursive:true});
  if (api) fs.writeFileSync(path.join(process.env.WASM_RQUICKJS_MEASURE_DIR,'input-roots.json'),
    JSON.stringify(['tests/node_compat/suite/common','tests/node_compat/suite/trace_events']));
  fs.writeFileSync(path.join(inventory,'case.json'),JSON.stringify({id:filter,runnerName:name,
    fixture:api?'parallel/test.js':'demo/test.js',classification:'runnable',skipReason:null,
    coverage:'unclassified',maxAttempts:1,timeoutSeconds:10}));
  console.log(name); if (filter === 'unmeasured') console.log('node_compat::static_test');
} else if (command === 'wasm-rquickjs') {
  const output = args[args.indexOf('--output')+1]; fs.mkdirSync(output,{recursive:true});
  fs.writeFileSync(path.join(output,'Cargo.toml'),'[package]\\nname = "lib-ajv"\\n[lib]\\n');
} else if (command === 'cargo' && args.includes('--target')) {
  const manifest = fs.readFileSync('Cargo.toml','utf8');
  const name = manifest.match(/\\[lib\\]\\n(?:name = "([^"]+)"\\n)?/)[1] || 'lib_ajv';
  const output = path.join(root,'target/wasm32-wasip2/debug'); fs.mkdirSync(output,{recursive:true});
  if (!process.env.STUB_MISSING_OUTPUT) fs.writeFileSync(path.join(output,name+'.wasm'),'component:'+name);
  if (process.env.STUB_FAIL_BUILD) process.exit(17);
} else if (command === 'wasmtime') {
  // A subsequent fixture replaces the old shared-world output before invocation.
  fs.writeFileSync(path.join(root,'target/wasm32-wasip2/debug/lib_ajv.wasm'),'another fixture');
  const component = args.at(-1);
  assert(!component.includes('/target/'), 'must execute retained component');
  assert(fs.readFileSync(component,'utf8').startsWith('component:measured_'), 'must publish execution-specific output');
  console.log(process.env.STUB_GUEST_OUTPUT || JSON.stringify('PASS: isolated component'));
}
`;
  for (const command of ['git', 'bash', 'cargo', 'rustc', 'node', 'npm', 'wasmtime']) {
    write(`bin/${command}`, stub); fs.chmodSync(path.join(dir, 'bin', command), 0o755);
  }
  write('target/debug/wasm-rquickjs', stub); fs.chmodSync(path.join(dir, 'target/debug/wasm-rquickjs'), 0o755);
  const call = (args, env = {}) => spawnSync(process.execPath, [path.join(dir, 'tools/measured-report.cjs'), ...args],
    { cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: path.join(dir, 'bin'), ...env } });
  return { dir, write, call, bundle: path.join(dir, 'bundle') };
}

test('bundled public runs decode WAVE strings rather than JSON or raw quoted text', t => {
  const p = producer(t);
  const outputs = [String.raw`"PASS: it\'s ok"`, String.raw`"PASS: \u{1f680}\t\"quoted\"\\tail"`,
    String.raw`"FAIL: it\'s not ok"`, String.raw`"PASS: \q"`];
  for (let i = 0; i < outputs.length; i++) {
    const id = `wave-${i}`;
    assert.equal(p.call(['plan', p.bundle, id, 'bundled', 'ajv/test-01-basic.js']).status, 0);
    const result = p.call(['run', p.bundle, id], { STUB_GUEST_OUTPUT: outputs[i] });
    assert.equal(result.status, i < 2 ? 0 : 1, result.stderr);
    if (i === 1) {
      const finish = read(path.join(p.bundle, `executions/${id}/attempts/bundled/0001/phase-0007-finish.json`));
      assert.equal(finish.returned, 'PASS: 🚀\t"quoted"\\tail');
    }
  }
});

test('disjoint same-lane fixtures are selected together while overlapping reruns remain explicit', t => {
  const p = producer(t);
  for (const [id, fixture] of [['basic', 'test-01-basic.js'], ['references', 'test-02-references.js'], ['rerun', 'test-01-basic.js']]) {
    assert.equal(p.call(['plan', p.bundle, id, 'bundled', `ajv/${fixture}`]).status, 0);
    assert.equal(p.call(['run', p.bundle, id]).status, 0);
  }
  assert.deepEqual(read(path.join(p.bundle, 'selection.json')), ['basic', 'references']);
  assert.equal(p.call(['select', p.bundle, 'basic', 'references']).status, 0);
  const assembled = p.call(['assemble', p.bundle]); assert.equal(assembled.status, 0, assembled.stderr);
  assert.equal(p.call(['verify', p.bundle]).status, 0);
  const report = read(path.join(p.bundle, 'report.json'));
  assert.equal(report.complete, true); assert.equal(report.totals.selected, 2); assert.equal(report.totals.pass, 2);
  assert.equal(p.call(['select', p.bundle, 'basic', 'rerun']).status, 0);
  const overlapping = p.call(['assemble', p.bundle]);
  assert.equal(overlapping.status, 1, 'overlap must fail even with different built digests');
  assert.match(overlapping.stderr, /overlapping selected cases for one lane/);
});

test('public planning rejects non-ignored in-checkout bundles before producing evidence', t => {
  const p = producer(t);
  const planned = p.call(['plan', p.bundle, 'location', 'bundled', 'ajv/test-01-basic.js'], { STUB_BUNDLE_NOT_IGNORED: '1' });
  assert.equal(planned.status, 1);
  assert.match(planned.stderr, /bundle must be outside the checkout or git-ignored/);
  assert(!fs.existsSync(p.bundle), 'reject the location before writing evidence');
  assert.equal(p.call(['plan', p.bundle, 'was-ignored', 'bundled', 'ajv/test-01-basic.js']).status, 0);
  const run = p.call(['run', p.bundle, 'was-ignored'], { STUB_BUNDLE_NOT_IGNORED: '1' });
  assert.equal(run.status, 1); assert.match(run.stderr, /bundle must be outside the checkout or git-ignored/);
  assert(!fs.existsSync(path.join(p.bundle, 'executions/was-ignored/run-start.json')));
  const outside = root(t);
  const external = p.call(['plan', outside, 'external', 'bundled', 'ajv/test-01-basic.js'], { STUB_BUNDLE_NOT_IGNORED: '1' });
  assert.equal(external.status, 0, external.stderr);
  assert.equal(p.call(['run', outside, 'external'], { STUB_BUNDLE_NOT_IGNORED: '1' }).status, 0);
  assert.equal(p.call(['assemble', outside]).status, 0);
  assert.equal(p.call(['verify', outside]).status, 0);
});

test('public bundle preflight checks physical destinations through symlink ancestors', t => {
  const p = producer(t), outside = root(t);
  const alias = path.join(outside, 'checkout'); fs.symlinkSync(p.dir, alias, 'dir');
  for (const suffix of ['bundle', 'missing/parents/bundle']) {
    const bundle = path.join(alias, suffix);
    const result = p.call(['plan', bundle, 'alias', 'bundled', 'ajv/test-01-basic.js'], { STUB_BUNDLE_NOT_IGNORED: '1' });
    assert.equal(result.status, 1); assert.match(result.stderr, /bundle must be outside the checkout or git-ignored/);
    assert(!fs.existsSync(path.join(p.dir, suffix)), 'alias must not bypass rejection before writes');
  }
  const external = path.join(outside, 'external'); fs.mkdirSync(external);
  const internalAlias = path.join(p.dir, 'external'); fs.symlinkSync(external, internalAlias, 'dir');
  const result = p.call(['plan', path.join(internalAlias, 'bundle'), 'external', 'bundled', 'ajv/test-01-basic.js'],
    { STUB_BUNDLE_NOT_IGNORED: '1' });
  assert.equal(result.status, 0, result.stderr);

  fs.mkdirSync(path.join(p.dir, 'src')); fs.mkdirSync(path.join(p.dir, 'tmp'));
  fs.symlinkSync(path.join(p.dir, 'src'), path.join(p.dir, 'tmp/link'), 'dir');
  const env = { STUB_IGNORED_PREFIX: `tmp${path.sep}` }, bundle = path.join(p.dir, 'tmp/link/bundle');
  const rejected = p.call(['plan', bundle, 'reverse', 'bundled', 'ajv/test-01-basic.js'], env);
  assert.equal(rejected.status, 1); assert.match(rejected.stderr, /bundle must be outside the checkout or git-ignored/);
  assert(!fs.existsSync(path.join(p.dir, 'src/bundle')), 'ignored logical parent must not exempt physical destination');
  assert.equal(p.call(['plan', path.join(p.dir, 'src/bundle'), 'reverse', 'bundled', 'ajv/test-01-basic.js']).status, 0);
  const run = p.call(['run', bundle, 'reverse'], env);
  assert.equal(run.status, 1); assert.match(run.stderr, /bundle must be outside the checkout or git-ignored/);
  assert(!fs.existsSync(path.join(p.dir, 'src/bundle/executions/reverse/run-start.json')));
  const ignored = p.call(['plan', path.join(p.dir, 'tmp/ignored'), 'ignored', 'bundled', 'ajv/test-01-basic.js'], env);
  assert.equal(ignored.status, 0, ignored.stderr);
});

test('public bundle preflight rejects alternate-case checkout aliases before writes', t => {
  const p = producer(t);
  const alias = path.join(path.dirname(p.dir), path.basename(p.dir).toUpperCase());
  if (!fs.existsSync(alias)) { t.skip('requires a case-insensitive filesystem'); return; }
  const env = { STUB_BUNDLE_NOT_IGNORED: '1' };
  for (const checkout of [p.dir, alias]) for (const suffix of ['bundle', 'missing/parents/bundle']) {
    const result = p.call(['plan', path.join(checkout, suffix), 'case-alias', 'bundled', 'ajv/test-01-basic.js'], env);
    assert.equal(result.status, 1); assert.match(result.stderr, /bundle must be outside the checkout or git-ignored/);
    assert(!fs.existsSync(path.join(p.dir, suffix)), 'case alias must reject before creating evidence');
  }
  assert.equal(p.call(['plan', p.bundle, 'was-ignored', 'bundled', 'ajv/test-01-basic.js']).status, 0);
  const run = p.call(['run', path.join(alias, 'bundle'), 'was-ignored'], env);
  assert.equal(run.status, 1); assert.match(run.stderr, /bundle must be outside the checkout or git-ignored/);
  assert(!fs.existsSync(path.join(p.bundle, 'executions/was-ignored/run-start.json')));
});

test('public bundle preflight terminates at missing Windows drive and UNC roots', t => {
  const p = producer(t);
  // Exercise the public API with win32 path semantics and no existing ancestors,
  // not a native Windows filesystem. Isolate the controlled builtins in a child.
  const script = `
const fs = require('node:fs'), path = require('node:path');
const [file, operation, bundle] = process.argv.slice(1), api = require(file);
Object.assign(path, { resolve: path.win32.resolve, dirname: path.win32.dirname, basename: path.win32.basename });
fs.existsSync = () => false;
fs.mkdirSync = () => { throw new Error('unexpected evidence write'); };
try {
  if (operation === 'plan') api.plan(bundle, 'missing-root', 'bundled', 'ajv/test-01-basic.js');
  else api.run(bundle, 'missing-root');
} catch (error) { console.error(error.message); process.exitCode = 1; }
`;
  for (const bundle of [String.raw`Z:\missing\bundle`, String.raw`\\unreachable\share\missing\bundle`]) {
    for (const operation of ['plan', 'run']) {
      const result = spawnSync(process.execPath, ['-e', script, path.join(p.dir, 'tools/measured-report.cjs'), operation, bundle],
        { cwd: p.dir, encoding: 'utf8', timeout: 2000 });
      assert.ifError(result.error);
      assert.equal(result.status, 1); assert.match(result.stderr, /bundle has no existing ancestor/);
      assert(!fs.existsSync(p.bundle));
    }
  }
});

test('public bundle preflight distinguishes Git failures from not-ignored paths', t => {
  for (const missing of [false, true]) {
    const p = producer(t);
    if (missing) fs.unlinkSync(path.join(p.dir, 'bin/git'));
    const result = p.call(['plan', p.bundle, 'git-error', 'bundled', 'ajv/test-01-basic.js'], { STUB_IGNORE_ERROR: '1' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, missing ? /git check-ignore failed:.*ENOENT/ : /git check-ignore failed:.*fatal: ignore inspection failed/);
    assert(!fs.existsSync(p.bundle));
  }
});

test('public planning and execution reject untracked build sources', t => {
  const p = producer(t);
  assert.equal(p.call(['plan', p.bundle, 'clean', 'bundled', 'ajv/test-01-basic.js']).status, 0);
  const env = { STUB_UNTRACKED_SOURCE: 'crates/wasm-rquickjs/skeleton/src/extra.rs' };
  const plan = p.call(['plan', p.bundle, 'dirty', 'bundled', 'ajv/test-01-basic.js'], env);
  assert.equal(plan.status, 1); assert.match(plan.stderr, /untracked build sources/);
  const run = p.call(['run', p.bundle, 'clean'], env);
  assert.equal(run.status, 1); assert.match(run.stderr, /untracked build sources/);
  assert(!fs.existsSync(path.join(p.bundle, 'executions/clean/run-start.json')));
});

test('public plan/run isolates bundled outputs, survives old locks, and does not require the API suite', t => {
  const p = producer(t);
  fs.mkdirSync(path.join(p.dir, 'tmp/measured-bundled-build.lock'), { recursive: true });
  for (const id of ['first', 'second']) {
    assert.equal(p.call(['plan', p.bundle, id, 'bundled', 'ajv/test-01-basic.js']).status, 0);
    // API-suite changes cannot invalidate an unrelated package plan.
    p.write('tests/node_compat/suite/NODE_VERSION', id);
    const result = p.call(['run', p.bundle, id]); assert.equal(result.status, 0, result.stderr);
  }
  const first = fs.readFileSync(path.join(p.bundle, 'executions/first/component.wasm'));
  const second = fs.readFileSync(path.join(p.bundle, 'executions/second/component.wasm'));
  assert.notDeepEqual(first, second);
  assert.equal(p.call(['assemble', p.bundle]).status, 0);
  assert.equal(p.call(['verify', p.bundle]).status, 0);
  const report = read(path.join(p.bundle, 'report.json'));
  assert.equal(report.executions.length, 2); assert(report.executions.every(item => item.cases[0].outcome === 'pass'));
  assert.equal(report.totals.properlyImplemented, 0, 'undeclared passes never qualify');
  assert.match(fs.readFileSync(path.join(p.bundle, 'report.md'), 'utf8'), /unclassified \| false \| pass/);
  assert.equal(p.call(['plan', p.bundle, 'failed', 'bundled', 'ajv/test-01-basic.js']).status, 0);
  assert.equal(p.call(['run', p.bundle, 'failed'], { STUB_FAIL_BUILD: '1' }).status, 1);
  assert(!fs.existsSync(path.join(p.bundle, 'executions/failed/component.wasm')), 'failed builds must not publish');
  const finish = read(path.join(p.bundle, 'executions/failed/attempts/bundled/0001/finish.json'));
  assert.equal(finish.outcome, 'blocked'); assert.equal(finish.failedPhase, 'component-build');
  const failedBuild = read(path.join(p.bundle, 'executions/failed/attempts/bundled/0001/phase-0006-finish.json'));
  assert.equal(failedBuild.exitCode, 17); assert.equal(failedBuild.publicationError, null);

  assert.equal(p.call(['plan', p.bundle, 'missing-output', 'bundled', 'ajv/test-01-basic.js']).status, 0);
  assert.equal(p.call(['run', p.bundle, 'missing-output'], { STUB_MISSING_OUTPUT: '1' }).status, 1);
  const publication = read(path.join(p.bundle, 'executions/missing-output/attempts/bundled/0001/phase-0006-finish.json'));
  assert.equal(publication.exitCode, 0, 'publication errors must preserve the actual successful build exit');
  assert.equal(publication.error, null); assert.match(publication.publicationError, /ENOENT/);
  assert.equal(p.call(['select', p.bundle, 'missing-output']).status, 0);
  assert.equal(p.call(['assemble', p.bundle]).status, 0);
  assert.equal(p.call(['verify', p.bundle]).status, 0);
  const missing = read(path.join(p.bundle, 'report.json'));
  assert.equal(missing.totals.blocked, 1); assert.equal(missing.totals.pass, 0);
  assert.match(missing.executions.find(item => item.id === 'missing-output').cases[0].reason, /ENOENT/);
});

test('installed public plan/run refuses copied inputs absent from its retained inventory', t => {
  const p = producer(t);
  assert.equal(p.call(['plan', p.bundle, 'clean', 'installed', 'case']).status, 0);
  assert.equal(fs.readFileSync(path.join(p.bundle, 'executions/clean/inputs/tests/node_modules_apps/apps/demo/results.md'), 'utf8'), 'fixture');
  assert.equal(p.call(['run', p.bundle, 'clean']).status, 0, 'tracked fixture still runs');
  assert.equal(p.call(['plan', p.bundle, 'before-extra', 'installed', 'case']).status, 0);
  p.write('tests/node_modules_apps/apps/demo/helpers/extra.js', 'exports.answer = 1;');
  const plan = p.call(['plan', p.bundle, 'extra-at-plan', 'installed', 'case']);
  assert.equal(plan.status, 1); assert.match(plan.stderr, /uncaptured installed fixture input/);
  p.write('tests/node_modules_apps/apps/demo/helpers/extra.js', 'exports.answer = 999;');
  const run = p.call(['run', p.bundle, 'before-extra']);
  assert.equal(run.status, 1); assert.match(run.stderr, /uncaptured installed fixture input/);
  assert(!fs.existsSync(path.join(p.bundle, 'executions/before-extra/run-start.json')));
  assert(!read(path.join(p.bundle, 'plan.json')).executions.some(item => item.id === 'extra-at-plan'));
});

test('public plan/run requires only profile tools and rejects drift or unmeasured selection before invocation', t => {
  const p = producer(t, true);
  assert.equal(p.call(['plan', p.bundle, 'drift', 'api', 'case']).status, 0);
  const drift = p.call(['run', p.bundle, 'drift'], { STUB_VERSION: '-changed' });
  assert.equal(drift.status, 1); assert.match(drift.stderr, /toolchain changed/);
  assert(!fs.existsSync(path.join(p.bundle, 'executions/drift/run-start.json')));
  assert.equal(p.call(['plan', p.bundle, 'input', 'api', 'case']).status, 0);
  p.write('tests/node_compat/suite/common/helper.mjs', 'changed helper');
  const changed = p.call(['run', p.bundle, 'input']);
  assert.equal(changed.status, 1); assert.match(changed.stderr, /fixture input changed/);
  assert(!fs.existsSync(path.join(p.bundle, 'executions/input/run-start.json')));
  assert.equal(p.call(['plan', p.bundle, 'new-root', 'api', 'case']).status, 0);
  p.write('tests/node_compat/suite/trace_events/extra.js', 'changed additional setup input');
  const extra = p.call(['run', p.bundle, 'new-root']);
  assert.equal(extra.status, 1); assert.match(extra.stderr, /fixture input changed/);
  assert(!fs.existsSync(path.join(p.bundle, 'executions/new-root/run-start.json')));
  assert.equal(p.call(['plan', p.bundle, 'bad', 'api', 'unmeasured']).status, 1);
  assert.equal(p.call(['plan', p.bundle, 'tag', 'api', ':tag:shard0']).status, 1);
  fs.rmSync(path.join(p.dir, 'bin/npm')); fs.rmSync(path.join(p.dir, 'bin/wasmtime'));
  assert.equal(p.call(['plan', p.bundle, 'minimal', 'api', 'case']).status, 0, 'API needs neither npm nor CLI Wasmtime');
  fs.rmSync(path.join(p.dir, 'tests/node_compat/suite'), { recursive: true });
  // Restore npm only: installed execution needs neither vendored API files nor the Wasmtime CLI.
  fs.copyFileSync(path.join(p.dir, 'bin/node'), path.join(p.dir, 'bin/npm'));
  fs.chmodSync(path.join(p.dir, 'bin/npm'), 0o755);
  assert.equal(p.call(['plan', p.bundle, 'installed', 'installed', 'case']).status, 0);
  const installed = p.call(['run', p.bundle, 'installed']); assert.equal(installed.status, 0, installed.stderr);
});
