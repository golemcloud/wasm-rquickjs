import assert from 'node:assert';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

// Pure builtin discovery must also work during pre-initialization and retain
// the same runtime-local object after the component is restored.
const bootstrapDiscoveredPath = process.getBuiltinModule('path');

export async function testBuiltinDiscovery(testCase) {
    const processModule = await import('node:process');
    const get = processModule.getBuiltinModule;
    assert.strictEqual(get, processModule.default.getBuiltinModule);
    assert.strictEqual(get, process.getBuiltinModule);
    assert.strictEqual(get.length, 1);
    const module = get('module');
    const require = createRequire(import.meta.url);
    assert.strictEqual(bootstrapDiscoveredPath, get('node:path'));

    if (testCase === 0) {
        let coercions = 0;
        const coercible = {
            toString() { coercions += 1; return 'fs'; },
            [Symbol.toPrimitive]() { coercions += 1; return 'fs'; },
        };
        for (const value of [undefined, null, 1, false, [], {}, () => {}, Symbol('id'),
            new String('fs'), coercible]) {
            assert.throws(() => get(value), { code: 'ERR_INVALID_ARG_TYPE' });
        }
        assert.strictEqual(coercions, 0);
        for (const id of ['missing', './fs', 'fs/', 'NODE:fs', 'node:node:fs',
            'internal/util', 'node:internal/util', '__wasm_rquickjs_builtin/fs_native',
            'node:__wasm_rquickjs_builtin/fs_native', 'toString', '__proto__',
            'constructor', 'node:__proto__', 'test', 'sqlite', 'sea']) {
            assert.strictEqual(get(id), undefined, id);
        }
        for (const id of ['fs', 'module', 'process', 'sys', 'assert/strict', 'path/posix',
            'path/win32', 'fs/promises', 'stream/promises', '_stream_readable',
            '_stream_writable', '_stream_duplex', '_stream_transform', '_stream_passthrough']) {
            assert.strictEqual(get(id), require(id), id);
            assert.strictEqual(get('node:' + id), get(id), id);
        }
        for (const id of ['node:test', 'node:sqlite']) {
            assert.strictEqual(get(id), require(id), id);
        }
        // Package probes retain the absent SEA fallback and discover the same
        // supported codec APIs as the ordinary zlib module.
        assert.strictEqual(get('node:sea'), undefined);
        assert.strictEqual(get('node:sea')?.isSea() ?? false, false);
        const zlib = get('node:zlib');
        assert.strictEqual(zlib, require('zlib'));
        assert.strictEqual(typeof zlib.zstdCompressSync, 'function');
        assert.strictEqual(typeof zlib.gzipSync, 'function');
    } else if (testCase === 1) {
        const originalLoad = module._load;
        const originalResolve = module._resolveFilename;
        const originalRequire = globalThis.require;
        const previousEntry = require.cache.punycode;
        const fake = {};
        const hookError = new Error('builtin discovery traversed a loader hook');
        const unexpected = () => { throw hookError; };
        try {
            require.cache.punycode = { exports: fake };
            assert.strictEqual(require('punycode'), fake);
            module._load = unexpected;
            assert.throws(() => require('node:os'), error => error === hookError);
            module._load = originalLoad;
            module._resolveFilename = unexpected;
            module._load = unexpected;
            globalThis.require = unexpected;
            const punycode = get('node:punycode');
            assert.notStrictEqual(punycode, fake);
            assert.strictEqual(punycode.toASCII('mañana.com'), 'xn--maana-pta.com');
            assert.strictEqual(get('punycode'), punycode);
            assert.strictEqual(get('not-a-builtin'), undefined);
        } finally {
            module._load = originalLoad;
            module._resolveFilename = originalResolve;
            if (originalRequire === undefined) delete globalThis.require;
            else globalThis.require = originalRequire;
            if (previousEntry === undefined) delete require.cache.punycode;
            else require.cache.punycode = previousEntry;
        }
        module.register('data:text/javascript,' + encodeURIComponent(
            'export function resolve(id) {\n' +
            '  if (id === "discovery-hook-control") return {\n' +
            '    url: "data:text/javascript,export default 1", shortCircuit: true };\n' +
            '  throw new Error("unexpected resolve hook");\n' +
            '}\n' +
            'export function load() { throw new Error("unexpected load hook"); }',
        ), import.meta.url);
        await assert.rejects(import('node:os'), /unexpected resolve hook/);
        await assert.rejects(import('discovery-hook-control'), /unexpected load hook/);
        const querystring = get('node:querystring');
        assert.strictEqual(querystring.stringify({ answer: 42 }), 'answer=42');
        assert.strictEqual(querystring, get('querystring'));
        assert.strictEqual(typeof get('node:_stream_readable').from, 'function');
    } else if (testCase === 2) {
        const originalConsole = globalThis.console;
        const originalLog = originalConsole.log;
        const replacementLog = function replacementLog() {};
        const replacementGlobal = {};
        try {
            originalConsole.log = replacementLog;
            globalThis.console = replacementGlobal;
            const found = get('node:console');
            assert.strictEqual(found, originalConsole);
            assert.strictEqual(get('console'), found);
            assert.strictEqual(require('console'), found);
            assert.strictEqual(found.log, replacementLog);
            assert.strictEqual(globalThis.console, replacementGlobal);
            assert.strictEqual(Object.hasOwn(replacementGlobal, 'Console'), false);
            const bare = await import('console');
            const canonical = await import('node:console');
            assert.strictEqual(bare.default, originalConsole);
            assert.strictEqual(canonical.default, originalConsole);
            assert.strictEqual(bare.log, replacementLog);
            assert.strictEqual(canonical.log, replacementLog);
        } finally {
            originalConsole.log = originalLog;
            globalThis.console = originalConsole;
            module.syncBuiltinESMExports();
        }
    } else if (testCase === 3) {
        const namespace = await import('node:fs');
        const original = namespace.readFileSync;
        const replacement = function replacementReadFileSync() {};
        const found = get('fs');
        try {
            found.readFileSync = replacement;
            assert.strictEqual(get('node:fs').readFileSync, replacement);
            assert.strictEqual(require('fs'), found);
            assert.strictEqual(namespace.readFileSync, original);
            module.syncBuiltinESMExports();
            assert.strictEqual(namespace.readFileSync, replacement);
        } finally {
            found.readFileSync = original;
            module.syncBuiltinESMExports();
        }
        const vm = get('vm');
        assert.strictEqual(vm.runInNewContext('process.getBuiltinModule("path")', { process }),
            get('path'));
    } else if (testCase === 4) {
        const { runJavaScript } = await import('wasm-rquickjs:execution');
        const parent = get('path');
        parent.discoveryParentMarker = true;
        try {
            const first = await runJavaScript({ source: `
                const { getBuiltinModule, default: processModule } = await import('node:process');
                if (getBuiltinModule !== processModule.getBuiltinModule ||
                    getBuiltinModule !== process.getBuiltinModule) throw new Error('process identity');
                const path = getBuiltinModule('path');
                if (path.discoveryParentMarker !== undefined) throw new Error('parent cache leaked');
                path.discoveryJobMarker = true;
                return path === (await import('node:path')).default;
            ` });
            assert.strictEqual(first.value, true);
            const second = await runJavaScript({ source: `
                const path = process.getBuiltinModule('node:path');
                return path.discoveryJobMarker === undefined &&
                    path.discoveryParentMarker === undefined;
            ` });
            assert.strictEqual(second.value, true);
            assert.strictEqual(parent.discoveryJobMarker, undefined);
        } finally {
            delete parent.discoveryParentMarker;
        }
    } else if (testCase === 5) {
        const util = get('util');
        const original = util.format;
        const canonical = await import('node:util');
        const first = function firstFormat() {};
        const second = function secondFormat() {};
        try {
            util.format = first;
            const alias = await import('node:sys');
            assert.notStrictEqual(alias, canonical);
            assert.strictEqual(alias.default, util);
            assert.strictEqual(alias.format, first);
            assert.strictEqual(canonical.format, original);
            assert.strictEqual(await import('sys'), alias);
            util.format = second;
            module.syncBuiltinESMExports();
            assert.strictEqual(alias.format, second);
            assert.strictEqual(canonical.format, second);
        } finally {
            util.format = original;
            module.syncBuiltinESMExports();
        }
    } else if (testCase === 6) {
        const stream = get('stream');
        for (const [id, property, names] of [
            ['_stream_readable', 'Readable', ['ReadableState', '_fromList', 'from', 'fromWeb', 'toWeb', 'wrap']],
            ['_stream_writable', 'Writable', ['WritableState', 'fromWeb', 'toWeb']],
            ['_stream_duplex', 'Duplex', ['from', 'fromWeb', 'toWeb']],
            ['_stream_transform', 'Transform', []],
            ['_stream_passthrough', 'PassThrough', []],
        ]) {
            assert.strictEqual(module.builtinModules.includes(id), true, id);
            const value = get(id);
            assert.strictEqual(value, stream[property], id);
            assert.strictEqual(require(id), value, id);
            const namespace = await import('node:' + id);
            assert.strictEqual(await import(id), namespace, id);
            assert.strictEqual(namespace.default, value, id);
            assert.deepStrictEqual(Object.keys(namespace).sort(), ['default', ...names].sort(), id);
            for (const name of names) assert.strictEqual(namespace[name], value[name], id + '.' + name);
        }
    } else if (testCase === 7) {
        const stream = get('stream');
        const readable = get('_stream_readable');
        const originalFrom = readable.from;
        const originalWritable = stream.Writable;
        const replacementWritable = Object.assign(function ReplacementWritable() {}, originalWritable);
        const firstFrom = function firstFrom() {};
        const secondFrom = function secondFrom() {};
        try {
            stream.Readable = function ReplacementReadable() {};
            assert.strictEqual(get('_stream_readable'), readable);
            assert.strictEqual(require('node:_stream_readable'), readable);
            // A not-yet-loaded alias captures the current constructor once.
            stream.Writable = replacementWritable;
            assert.strictEqual(get('_stream_writable'), replacementWritable);
            stream.Writable = originalWritable;
            assert.strictEqual(get('_stream_writable'), replacementWritable);
            readable.from = firstFrom;
            const namespace = await import('node:_stream_readable');
            assert.strictEqual(namespace.default, readable);
            assert.strictEqual(namespace.from, firstFrom);
            readable.from = secondFrom;
            module.syncBuiltinESMExports();
            assert.strictEqual(namespace.from, secondFrom);
        } finally {
            stream.Readable = readable;
            stream.Writable = originalWritable;
            readable.from = originalFrom;
            module.syncBuiltinESMExports();
        }
    } else if ((testCase >= 8 && testCase <= 10) || testCase === 13) {
        const stream = get('stream');
        const original = stream.Readable;
        const replacement = function Replacement() {};
        const getterError = new Error('alias static getter failed');
        let reads = 0;
        const getter = () => {
            reads += 1;
            if (testCase === 10 || testCase === 13) throw getterError;
            return 'tracked-from';
        };
        Object.defineProperty(replacement, 'from', {
            get: getter, enumerable: true, configurable: true,
        });
        const keys = Object.keys(replacement);
        stream.Readable = replacement;
        try {
            if (testCase === 8 || testCase === 10) {
                assert.strictEqual(get('_stream_readable'), replacement);
                assert.strictEqual(require('node:_stream_readable'), replacement);
                assert.strictEqual(reads, 0);
            }
            if (testCase === 10 || testCase === 13) {
                await assert.rejects(import('node:_stream_readable'), error => error === getterError);
            } else {
                const namespace = await import('node:_stream_readable');
                assert.strictEqual(namespace.default, replacement);
                assert.strictEqual(namespace.from, 'tracked-from');
            }
            assert.strictEqual(reads, 1);
            assert.deepStrictEqual(Object.keys(replacement), keys);
            assert.strictEqual(Object.hasOwn(replacement, 'fromWeb'), false);
            assert.strictEqual(Object.getOwnPropertyDescriptor(replacement, 'from').get, getter);
            assert.strictEqual(get('_stream_readable'), replacement);
            assert.strictEqual(reads, 1);
        } finally {
            stream.Readable = original;
        }
    } else if (testCase === 11) {
        const stream = get('stream');
        const original = Object.getOwnPropertyDescriptor(stream, 'Readable');
        const loadError = new Error('alias constructor load failed');
        Object.defineProperty(stream, 'Readable', {
            get() { throw loadError; }, configurable: true,
        });
        try {
            assert.throws(() => get('_stream_readable'), error => error === loadError);
        } finally {
            Object.defineProperty(stream, 'Readable', original);
        }
    } else if (testCase === 12) {
        const util = get('util');
        const format = Object.getOwnPropertyDescriptor(util, 'format');
        const inspect = Object.getOwnPropertyDescriptor(util, 'inspect');
        let reads = 0;
        delete util.format;
        Object.defineProperty(util, 'inspect', {
            get() { reads += 1; return inspect.value; },
            enumerable: true, configurable: true,
        });
        try {
            assert.strictEqual(get('sys'), util);
            assert.strictEqual(require('node:sys'), util);
            assert.strictEqual(reads, 0);
            assert.strictEqual(Object.hasOwn(util, 'format'), false);
            const namespace = await import('node:sys');
            assert.strictEqual(namespace.default, util);
            assert.strictEqual(namespace.inspect, inspect.value);
            assert.strictEqual(reads, 1);
            assert.strictEqual(Object.hasOwn(util, 'format'), false);
        } finally {
            Object.defineProperty(util, 'format', format);
            Object.defineProperty(util, 'inspect', inspect);
            module.syncBuiltinESMExports();
        }
    } else if (testCase === 14) {
        const originalConsole = globalThis.console;
        const log = Object.getOwnPropertyDescriptor(originalConsole, 'log');
        const warn = Object.getOwnPropertyDescriptor(originalConsole, 'warn');
        let reads = 0;
        Object.defineProperty(originalConsole, 'log', {
            get() { reads += 1; return log.value; },
            enumerable: true, configurable: true,
        });
        delete originalConsole.warn;
        try {
            assert.strictEqual(get('console'), originalConsole);
            assert.strictEqual(require('node:console'), originalConsole);
            assert.strictEqual(reads, 0);
            assert.strictEqual(Object.hasOwn(originalConsole, 'warn'), false);
            const namespace = await import('node:console');
            assert.strictEqual(namespace.default, originalConsole);
            assert.strictEqual(namespace.log, log.value);
            assert.strictEqual(reads, 1);
            assert.strictEqual(Object.hasOwn(originalConsole, 'warn'), false);
        } finally {
            Object.defineProperty(originalConsole, 'log', log);
            Object.defineProperty(originalConsole, 'warn', warn);
            module.syncBuiltinESMExports();
        }
    } else {
        throw new Error('unknown discovery test case');
    }
    return true;
}

async function expectImportError(specifier, code) {
    let thrown = false;
    try {
        await import(specifier);
    } catch (error) {
        thrown = true;
        assert.strictEqual(error && error.code, code, error && error.stack ? error.stack : String(error));
    }
    if (!thrown) {
        throw new Error(`Expected import(${specifier}) to throw ${code}`);
    }
}

async function expectImportRejectsMessage(specifier, pattern) {
    let thrown = false;
    try {
        await import(specifier);
    } catch (error) {
        thrown = true;
        assert.match(String(error && error.message), pattern, error && error.stack ? `${error.message}\n${error.stack}` : String(error));
    }
    if (!thrown) {
        throw new Error(`Expected import(${specifier}) to reject`);
    }
}

async function expectImportRejectsCode(specifier, code) {
    let thrown = false;
    try {
        await import(specifier);
    } catch (error) {
        thrown = true;
        assert.strictEqual(error && error.code, code, error && error.stack ? error.stack : String(error));
    }
    if (!thrown) {
        throw new Error(`Expected import(${specifier}) to reject with ${code}`);
    }
}

function writeImportEntry(path, specifier) {
    fs.writeFileSync(path, `export default await import(${JSON.stringify(specifier)});`);
}

export const testRustBridgeGlobalsNonReplaceable = () => {
    for (const name of [
        '__wasm_rquickjs_register_import_attr_rewrite',
        '__wasm_rquickjs_discard_import_attr_rewrite',
        '__wasm_rquickjs_register_loader_source_url',
        '__wasm_rquickjs_lookup_loader_source_url',
        '__wasm_rquickjs_build_loader_cjs_facade',
        '__wasm_rquickjs_analyze_module_source',
        '__wasm_rquickjs_prepare_cjs_source',
        '__wasm_rquickjs_module_has_exec_argv_flag',
        '__wasm_rquickjs_classify_module_specifier',
        '__wasm_rquickjs_split_module_package_name',
        '__wasm_rquickjs_import_meta_resolve_package',
        '__wasm_rquickjs_import_meta_resolve_path',
        '__wasm_rquickjs_loader_default_resolve_package',
        '__wasm_rquickjs_with_cjs_module_probe_session',
        '__wasm_rquickjs_get_cjs_module_probe_session_hit_count',
        '__wasm_rquickjs_reset_cjs_module_probe_session_hit_count',
        '__wasm_rquickjs_set_cjs_module_probe_session_enabled',
        '__wasm_rquickjs_cjs_resolve_package_exports',
        '__wasm_rquickjs_cjs_resolve_package_fallback',
        '__wasm_rquickjs_package_global_conditions',
        '__wasm_rquickjs_require_esm_graph_resolve_package',
    ]) {
        const original = globalThis[name];
        const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
        assert.strictEqual(typeof original, 'function', name);
        assert.strictEqual(descriptor.value, original, name);
        assert.strictEqual(descriptor.writable, false, name);
        assert.strictEqual(descriptor.configurable, false, name);

        assert.throws(() => {
            globalThis[name] = () => 'replaced';
        }, TypeError, name);
        assert.throws(() => {
            Object.defineProperty(globalThis, name, { value: () => 'redefined' });
        }, TypeError, name);
        assert.strictEqual(globalThis[name], original, name);
    }
    const withProbeSession = globalThis.__wasm_rquickjs_with_cjs_module_probe_session;
    assert.strictEqual(withProbeSession(() => 42), 42);
    const probeSessionError = new Error('scoped probe-session error');
    assert.throws(
        () => withProbeSession(() => { throw probeSessionError; }),
        (error) => error === probeSessionError,
    );
    const originalExecArgv = process.execArgv;
    try {
        process.execArgv = [Symbol('ignored'), { toString: () => '--bridge-flag=value' }];
        assert.strictEqual(globalThis.__wasm_rquickjs_module_has_exec_argv_flag('--bridge-flag'), true);
        const growingExecArgv = [{
            toString: () => {
                growingExecArgv.push('--bridge-flag=late');
                return '--other-flag';
            },
        }];
        process.execArgv = growingExecArgv;
        assert.strictEqual(globalThis.__wasm_rquickjs_module_has_exec_argv_flag('--bridge-flag'), true);
        const replacingExecArgv = [{
            toString: () => {
                process.execArgv = { 1: '--bridge-flag=array-like', length: 2 };
                return '--other-flag';
            },
        }];
        process.execArgv = replacingExecArgv;
        assert.strictEqual(globalThis.__wasm_rquickjs_module_has_exec_argv_flag('--bridge-flag'), true);
        const coercionError = new Error('execArgv coercion');
        process.execArgv = [{ toString: () => { throw coercionError; } }];
        assert.throws(
            () => globalThis.__wasm_rquickjs_module_has_exec_argv_flag('--bridge-flag'),
            (error) => error === coercionError,
        );
        const getterError = new Error('execArgv getter');
        const throwingArray = [];
        Object.defineProperty(throwingArray, 0, { get: () => { throw getterError; } });
        throwingArray.length = 1;
        process.execArgv = throwingArray;
        assert.throws(
            () => globalThis.__wasm_rquickjs_module_has_exec_argv_flag('--bridge-flag'),
            (error) => error === getterError,
        );
    } finally {
        process.execArgv = originalExecArgv;
    }
    return true;
};

export const testModuleBridgeGlobalsNonReplaceable = () => {
    for (const name of [
        '__wasm_rquickjs_with_suppressed_module_require_diagnostics',
        '__wasm_rquickjs_import_attr_read_options',
        '__wasm_rquickjs_import_attr_prepare_from_options',
        '__wasm_rquickjs_import_attr_prepare',
        '__wasm_rquickjs_import_attr_prepare_for_base',
        '__wasm_rquickjs_import_attr_prepare_for_base_parsed',
        '__wasm_rquickjs_import_attr_dynamic_import',
        '__wasm_rquickjs_import_attr_dynamic_import_parsed',
        '__wasm_rquickjs_cjs_facade_has_own',
        '__wasm_rquickjs_load_cjs_esm_facade_default',
        '__wasm_rquickjs_load_commonjs_loader_source',
    ]) {
        const original = globalThis[name];
        const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
        assert.strictEqual(typeof original, 'function', name);
        assert.strictEqual(descriptor.value, original, name);
        assert.strictEqual(descriptor.writable, false, name);
        assert.strictEqual(descriptor.configurable, false, name);

        assert.throws(() => {
            globalThis[name] = () => 'replaced';
        }, TypeError, name);
        assert.throws(() => {
            Object.defineProperty(globalThis, name, { value: () => 'redefined' });
        }, TypeError, name);
        assert.strictEqual(globalThis[name], original, name);
    }

    const original = globalThis.__wasm_rquickjs_with_suppressed_module_require_diagnostics;
    let ran = false;
    assert.strictEqual(original(() => {
        ran = true;
        return 'ok';
    }), 'ok');
    assert.strictEqual(ran, true);
    assert.strictEqual(
        Object.prototype.hasOwnProperty.call(globalThis, '__wasm_rquickjs_suppress_module_require_diagnostics'),
        false,
    );
    return true;
};

export const testImportMetaResolve = async () => {
    const appDir = '/import-meta-resolve-app';
    const entryUrl = `${pathToFileURL(`${appDir}/entry.mjs`).href}`;
    fs.mkdirSync(`${appDir}/node_modules/pkg-dir`, { recursive: true });
    fs.mkdirSync(`${appDir}/node_modules/exports-pkg`, { recursive: true });
    for (const [name, exportsValue] of [
        ['primitive-exports-false', false],
        ['primitive-exports-true', true],
        ['primitive-exports-number', 1],
        ['primitive-exports-null', null],
    ]) {
        fs.mkdirSync(`${appDir}/node_modules/${name}`, { recursive: true });
        fs.writeFileSync(`${appDir}/node_modules/${name}/package.json`, JSON.stringify({
            exports: exportsValue,
            main: 'main.mjs',
        }));
        fs.writeFileSync(`${appDir}/node_modules/${name}/main.mjs`, 'export default true;');
    }

    const metaDescriptors = Object.getOwnPropertyDescriptors(import.meta);
    for (const [name, expected] of [
        ['url', import.meta.url],
        ['resolve', import.meta.resolve],
    ]) {
        assert.strictEqual(metaDescriptors[name].value, expected);
        assert.strictEqual(metaDescriptors[name].writable, true);
        assert.strictEqual(metaDescriptors[name].enumerable, true);
        assert.strictEqual(metaDescriptors[name].configurable, true);
    }
    assert.strictEqual(import.meta.resolve.length, 1);
    assert.strictEqual(import.meta.resolve('./local.mjs', entryUrl), `${pathToFileURL(`${appDir}/local.mjs`).href}`);
    assert.strictEqual(import.meta.resolve('./local.mjs', new URL(entryUrl)), `${pathToFileURL(`${appDir}/local.mjs`).href}`);
    assert.strictEqual(import.meta.resolve('./local.mjs', undefined), new URL('./local.mjs', import.meta.url).href);
    assert.throws(() => import.meta.resolve('./local.mjs', null), { code: 'ERR_INVALID_ARG_TYPE' });
    assert.throws(() => import.meta.resolve('./local.mjs', { href: entryUrl }), { code: 'ERR_INVALID_ARG_TYPE' });
    assert.strictEqual(import.meta.resolve('./sp ce.mjs', entryUrl), `${pathToFileURL(`${appDir}/sp ce.mjs`).href}`);
    assert.strictEqual(import.meta.resolve('./sp%20ce.mjs', entryUrl), `${pathToFileURL(`${appDir}/sp ce.mjs`).href}`);
    assert.strictEqual(import.meta.resolve(`${appDir}/sp ce.mjs`, entryUrl), `${pathToFileURL(`${appDir}/sp ce.mjs`).href}`);
    assert.strictEqual(import.meta.resolve(`${appDir}/sp%20ce.mjs`, entryUrl), `${pathToFileURL(`${appDir}/sp ce.mjs`).href}`);
    assert.strictEqual(import.meta.resolve('./local.mjs', `${pathToFileURL(`${appDir}/`).href}`), `${pathToFileURL(`${appDir}/local.mjs`).href}`);
    assert.strictEqual(import.meta.resolve('node:fs', entryUrl), 'node:fs');
    assert.strictEqual(import.meta.resolve('fs', entryUrl), 'node:fs');
    assert.strictEqual(import.meta.resolve('node:_http_agent', entryUrl), 'node:_http_agent');
    assert.strictEqual(import.meta.resolve('_http_agent', entryUrl), 'node:_http_agent');
    assert.strictEqual(import.meta.resolve('node:test', entryUrl), 'node:test');
    assert.strictEqual(import.meta.resolve('node:sqlite', entryUrl), 'node:sqlite');
    assert.throws(() => import.meta.resolve('test', entryUrl), { code: 'ERR_MODULE_NOT_FOUND' });
    assert.throws(() => import.meta.resolve('sqlite', entryUrl), { code: 'ERR_MODULE_NOT_FOUND' });
    assert.strictEqual(import.meta.resolve('pkg-dir/', entryUrl), `${pathToFileURL(`${appDir}/node_modules/pkg-dir/`).href}`);
    assert.strictEqual(import.meta.resolve('pkg-dir/', `${pathToFileURL(`${appDir}/`).href}`), `${pathToFileURL(`${appDir}/node_modules/pkg-dir/`).href}`);
    assert.strictEqual(import.meta.resolve('primitive-exports-false/', entryUrl), `${pathToFileURL(`${appDir}/node_modules/primitive-exports-false/`).href}`);
    assert.strictEqual(import.meta.resolve('primitive-exports-true/', entryUrl), `${pathToFileURL(`${appDir}/node_modules/primitive-exports-true/`).href}`);
    assert.strictEqual(import.meta.resolve('primitive-exports-number/', entryUrl), `${pathToFileURL(`${appDir}/node_modules/primitive-exports-number/`).href}`);
    assert.strictEqual(import.meta.resolve('primitive-exports-null/', entryUrl), `${pathToFileURL(`${appDir}/node_modules/primitive-exports-null/`).href}`);
    assert.throws(() => import.meta.resolve('does-not-exist', entryUrl), { code: 'ERR_MODULE_NOT_FOUND' });
    const realGlobalThis = globalThis;
    const originalGlobalThisProperty = globalThis.globalThis;
    try {
        globalThis.globalThis = {};
        assert.strictEqual(import.meta.resolve('node:fs', entryUrl), 'node:fs');
        assert.strictEqual(import.meta.resolve('./local.mjs', entryUrl), `${pathToFileURL(`${appDir}/local.mjs`).href}`);
        assert.strictEqual(import.meta.resolve('pkg-dir/', entryUrl), `${pathToFileURL(`${appDir}/node_modules/pkg-dir/`).href}`);
    } finally {
        realGlobalThis.globalThis = originalGlobalThisProperty;
    }
    assert.throws(() => import.meta.resolve('./relative.mjs', 'data:text/javascript,'), { code: 'ERR_UNSUPPORTED_RESOLVE_REQUEST' });
    assert.throws(() => import.meta.resolve('../relative.mjs', 'data:text/javascript,'), { code: 'ERR_UNSUPPORTED_RESOLVE_REQUEST' });
    assert.throws(() => import.meta.resolve('does-not-exist', 'data:text/javascript,'), { code: 'ERR_UNSUPPORTED_RESOLVE_REQUEST' });

    const resolvedFromData = await import('data:text/javascript,export default import.meta.resolve("http://example.com/value")');
    assert.strictEqual(resolvedFromData.default, 'http://example.com/value');
    assert.strictEqual(import.meta.resolve('mailto:test@example.com', entryUrl), 'mailto:test@example.com');
    assert.strictEqual(import.meta.resolve('urn:isbn:123', entryUrl), 'urn:isbn:123');
    assert.strictEqual(import.meta.resolve('blob:https://example.com/id', entryUrl), 'blob:https://example.com/id');
    assert.strictEqual(import.meta.resolve('foo:bar', entryUrl), 'foo:bar');
    const fileResolvedFromData = await import('data:text/javascript,export default import.meta.resolve("file:///tmp/value.mjs")');
    assert.strictEqual(fileResolvedFromData.default, 'file:///tmp/value.mjs');
    await expectImportRejectsCode(
        'data:text/javascript,export default import.meta.resolve("does-not-exist")',
        'ERR_UNSUPPORTED_RESOLVE_REQUEST',
    );

    fs.writeFileSync(`${appDir}/package.json`, JSON.stringify({
        type: 'module',
        imports: {
            '#local': './local-import.mjs',
        },
    }));
    fs.writeFileSync(`${appDir}/local-import.mjs`, 'export default "local";');
    fs.writeFileSync(`${appDir}/node_modules/exports-pkg/package.json`, JSON.stringify({
        type: 'module',
        exports: {
            '.': './main.mjs',
            './feature': './feature.mjs',
            './blocked': null,
        },
    }));
    fs.writeFileSync(`${appDir}/node_modules/exports-pkg/main.mjs`, 'export default "main";');
    fs.writeFileSync(`${appDir}/node_modules/exports-pkg/feature.mjs`, 'export default "feature";');
    fs.writeFileSync(`${appDir}/entry.mjs`, `
        export const packageRoot = import.meta.resolve('exports-pkg');
        export const packageFeature = import.meta.resolve('exports-pkg/feature');
        export const packageImport = import.meta.resolve('#local');
        export const metaDescriptors = Object.getOwnPropertyDescriptors(import.meta);
        export const resolveLength = import.meta.resolve.length;
        export let blockedCode;
        try {
            import.meta.resolve('exports-pkg/blocked');
        } catch (error) {
            blockedCode = error && error.code;
        }
        export let blockedSlashCode;
        try {
            import.meta.resolve('exports-pkg/');
        } catch (error) {
            blockedSlashCode = error && error.code;
        }
    `);

    const packageResolve = await import(`${appDir}/entry.mjs`);
    assert.strictEqual(packageResolve.packageRoot, `${pathToFileURL(`${appDir}/node_modules/exports-pkg/main.mjs`).href}`);
    assert.strictEqual(packageResolve.packageFeature, `${pathToFileURL(`${appDir}/node_modules/exports-pkg/feature.mjs`).href}`);
    assert.strictEqual(packageResolve.packageImport, `${pathToFileURL(`${appDir}/local-import.mjs`).href}`);
    assert.strictEqual(packageResolve.resolveLength, 1);
    for (const [name, expected] of [
        ['url', `${pathToFileURL(`${appDir}/entry.mjs`).href}`],
        ['filename', `${appDir}/entry.mjs`],
        ['dirname', appDir],
    ]) {
        assert.strictEqual(packageResolve.metaDescriptors[name].value, expected);
        assert.strictEqual(packageResolve.metaDescriptors[name].writable, true);
        assert.strictEqual(packageResolve.metaDescriptors[name].enumerable, true);
        assert.strictEqual(packageResolve.metaDescriptors[name].configurable, true);
    }
    assert.strictEqual(typeof packageResolve.metaDescriptors.resolve.value, 'function');
    assert.strictEqual(packageResolve.metaDescriptors.resolve.writable, true);
    assert.strictEqual(packageResolve.metaDescriptors.resolve.enumerable, true);
    assert.strictEqual(packageResolve.metaDescriptors.resolve.configurable, true);
    assert.strictEqual(packageResolve.blockedCode, 'ERR_PACKAGE_PATH_NOT_EXPORTED');
    assert.strictEqual(packageResolve.blockedSlashCode, 'ERR_PACKAGE_PATH_NOT_EXPORTED');
    return true;
};

export const testEsmPackageMapEdgeCases = async () => {
    try {
        fs.mkdirSync('/esm-package-map-edge-app/node_modules/exported-pkg', { recursive: true });
        fs.writeFileSync('/esm-package-map-edge-app/outside.mjs', 'export default { escaped: true };');
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/exported-pkg/package.json', JSON.stringify({
            type: 'module',
            main: './main.mjs',
            exports: {
                './public': './public.mjs',
                './encoded-target': './sp%20ce.mjs',
                './double-encoded-dot-target': './%252e%252e/main.mjs',
                './double-encoded-dot-file-target': './sub/%252e%252e.mjs',
                './encoded-slash-target': './a%2Fb.mjs',
                './backslash-target': './backslash\\entry.mjs',
                './backslash-dot-target': './backslash\\..\\public.mjs',
                './root-directory': './',
                './deprecated-double': './/public.mjs',
                './pattern-slash*': './subpath*.mjs',
                './multi/*': './src/*.mjs',
                './multi/x*y*': './wrong.mjs',
                './trailing-pattern-slash*': './trailing-pattern-slash*index.mjs',
                './folder-pattern*': './folder-pattern*index.mjs',
                './tamper-pattern*': './tamper-pattern*index.mjs',
                './tamper-require*': './tamper-require*index.cjs',
                './shared-warning*': {
                    import: './shared-warning*index.mjs',
                    require: './shared-warning*index.cjs',
                },
                './suppressed-pattern*': './suppressed-pattern*index.mjs',
                './suppressed-require*': './suppressed-require*index.cjs',
                './throwing-pattern*': './throwing-pattern*index.mjs',
                './condition-order': {
                    default: './default.mjs',
                    import: './import.mjs',
                },
                './escape': './../outside.mjs',
                './nested-escape': './sub/../../outside.mjs',
                './node-modules-target': './sub/../node_modules/other/index.mjs',
                './dot-segment-target': './sub/../public.mjs',
                './encoded-dot-target': './%2e%2e/outside.mjs',
                './blocked-null': null,
                './blocked-false': false,
                './array-fallback': [
                    { browser: './browser.mjs' },
                    './public.mjs',
                ],
                './array-blocked': [
                    null,
                    './public.mjs',
                ],
                './array-empty-fallback': [
                    [],
                    './public.mjs',
                ],
                './array-false-fallback': [
                    false,
                    './public.mjs',
                ],
                './condition-array-empty': {
                    node: [],
                    default: './public.mjs',
                },
                './condition-array-false': {
                    node: [false],
                    default: './public.mjs',
                },
                './array-missing-first': [
                    './missing.mjs',
                    './public.mjs',
                ],
                './array-root-first': [
                    './',
                    './public.mjs',
                ],
                './array-invalid-fallback': [
                    '../outside.mjs',
                    './public.mjs',
                ],
                './condition-no-match-fallback': {
                    node: { browser: './browser.mjs' },
                    default: './public.mjs',
                },
                './numeric-nested': {
                    node: { 0: './public.mjs' },
                    default: './public.mjs',
                },
                './directory': './subdir',
                './symlink-directory': './linked-subdir',
                './no-ext': './real',
            },
            imports: {
                '#double-encoded-dot-target': './%252e%252e/main.mjs',
                '#double-encoded-dot-file-target': './sub/%252e%252e.mjs',
                '#encoded-slash-target': './a%2Fb.mjs',
            },
        }));
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/exported-pkg/main.mjs', 'export default { main: true };');
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/exported-pkg/private.mjs', 'export default { private: true };');
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/exported-pkg/public.mjs', 'export default { public: true };');
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/exported-pkg/sp ce.mjs', 'export default { encoded: true };');
        fs.mkdirSync('/esm-package-map-edge-app/node_modules/exported-pkg/backslash', { recursive: true });
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/exported-pkg/backslash/entry.mjs', 'export default { backslash: true };');
        fs.mkdirSync('/esm-package-map-edge-app/node_modules/exported-pkg/%2e%2e', { recursive: true });
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/exported-pkg/%2e%2e/main.mjs', 'export default { doubleEncodedDot: true };');
        fs.mkdirSync('/esm-package-map-edge-app/node_modules/exported-pkg/sub', { recursive: true });
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/exported-pkg/sub/%2e%2e.mjs', 'export default { doubleEncodedDotFile: true };');
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/exported-pkg/default.mjs', 'export default { condition: "default" };');
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/exported-pkg/import.mjs', 'export default { condition: "import" };');
        fs.mkdirSync('/esm-package-map-edge-app/node_modules/exported-pkg/trailing-pattern-slash', { recursive: true });
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/exported-pkg/trailing-pattern-slash/index.mjs', 'export default { trailingPattern: true };');
        fs.mkdirSync('/esm-package-map-edge-app/node_modules/exported-pkg/tamper-pattern-slash', { recursive: true });
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/exported-pkg/tamper-pattern-slash/index.mjs', 'export default { tamperPattern: true };');
        fs.mkdirSync('/esm-package-map-edge-app/node_modules/exported-pkg/tamper-require-slash', { recursive: true });
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/exported-pkg/tamper-require-slash/index.cjs', 'module.exports = { tamperRequire: true };');
        fs.mkdirSync('/esm-package-map-edge-app/node_modules/exported-pkg/shared-warning-slash', { recursive: true });
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/exported-pkg/shared-warning-slash/index.mjs', 'export default { sharedWarning: "esm" };');
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/exported-pkg/shared-warning-slash/index.cjs', 'module.exports = { sharedWarning: "cjs" };');
        fs.mkdirSync('/esm-package-map-edge-app/node_modules/exported-pkg/suppressed-pattern-slash', { recursive: true });
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/exported-pkg/suppressed-pattern-slash/index.mjs', 'export default { suppressedPattern: true };');
        fs.mkdirSync('/esm-package-map-edge-app/node_modules/exported-pkg/suppressed-require-slash', { recursive: true });
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/exported-pkg/suppressed-require-slash/index.cjs', 'module.exports = { suppressedRequire: true };');
        fs.mkdirSync('/esm-package-map-edge-app/node_modules/exported-pkg/throwing-pattern-slash', { recursive: true });
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/exported-pkg/throwing-pattern-slash/index.mjs', 'export default { throwingPattern: true };');
        fs.mkdirSync('/esm-package-map-edge-app/node_modules/exported-pkg/folder-pattern/foo', { recursive: true });
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/exported-pkg/folder-pattern/foo/index.mjs', 'export default { folderPattern: true };');
        fs.mkdirSync('/esm-package-map-edge-app/node_modules/exported-pkg/subpath/dir1', { recursive: true });
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/exported-pkg/subpath/dir1/dir1.mjs', 'export default { patternSlash: true };');
        fs.mkdirSync('/esm-package-map-edge-app/node_modules/exported-pkg/src', { recursive: true });
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/exported-pkg/src/xAyB.mjs', 'export default { singlePattern: true };');
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/exported-pkg/src/xQy*.mjs', 'export default { multiplePattern: true };');
        fs.mkdirSync('/esm-package-map-edge-app/node_modules/exported-pkg/subdir', { recursive: true });
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/exported-pkg/subdir/index.mjs', 'export default { directory: true };');
        fs.symlinkSync(
            'subdir',
            '/esm-package-map-edge-app/node_modules/exported-pkg/linked-subdir',
        );
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/exported-pkg/real.mjs', 'export default { extensionFallback: true };');
        fs.mkdirSync('/esm-package-map-edge-app/node_modules/root-export-pkg', { recursive: true });
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/root-export-pkg/package.json', JSON.stringify({
            type: 'module',
            exports: './',
        }));

        fs.writeFileSync('/esm-package-map-edge-app/entry.mjs', [
            'export const publicValue = (await import("exported-pkg/public")).default;',
            'export const encodedTarget = (await import("exported-pkg/encoded-target")).default;',
            'export const backslashTarget = (await import("exported-pkg/backslash-target")).default;',
            'export const doubleEncodedDotTarget = (await import("exported-pkg/double-encoded-dot-target")).default;',
            'export const doubleEncodedDotFileTarget = (await import("exported-pkg/double-encoded-dot-file-target")).default;',
            'export const conditionOrder = (await import("exported-pkg/condition-order")).default;',
            'export const arrayFallback = (await import("exported-pkg/array-fallback")).default;',
            'export const arrayInvalidFallback = (await import("exported-pkg/array-invalid-fallback")).default;',
            'export const conditionNoMatchFallback = (await import("exported-pkg/condition-no-match-fallback")).default;',
            'export const singlePattern = (await import("exported-pkg/multi/xAyB")).default;',
            'export const multiplePattern = (await import("exported-pkg/multi/xQy*")).default;',
        ].join('\n'));

        const entry = await import('/esm-package-map-edge-app/entry.mjs');
        assert.deepStrictEqual(entry.publicValue, { public: true });
        assert.deepStrictEqual(entry.encodedTarget, { encoded: true });
        assert.deepStrictEqual(entry.backslashTarget, { backslash: true });
        assert.deepStrictEqual(entry.doubleEncodedDotTarget, { doubleEncodedDot: true });
        assert.deepStrictEqual(entry.doubleEncodedDotFileTarget, { doubleEncodedDotFile: true });
        assert.deepStrictEqual(entry.conditionOrder, { condition: 'default' });
        assert.deepStrictEqual(entry.arrayFallback, { public: true });
        for (const [name, specifier] of [
            ['array-blocked', 'exported-pkg/array-blocked'],
            ['array-empty-fallback', 'exported-pkg/array-empty-fallback'],
            ['array-false-fallback', 'exported-pkg/array-false-fallback'],
        ]) {
            const entryPath = `/esm-package-map-edge-app/${name}.mjs`;
            fs.writeFileSync(entryPath, `export { default } from ${JSON.stringify(specifier)};`);
            const value = await import(entryPath);
            assert.deepStrictEqual(value.default, { public: true });
        }
        assert.deepStrictEqual(entry.arrayInvalidFallback, { public: true });
        assert.deepStrictEqual(entry.conditionNoMatchFallback, { public: true });
        assert.deepStrictEqual(entry.singlePattern, { singlePattern: true });
        assert.deepStrictEqual(entry.multiplePattern, { multiplePattern: true });
        writeImportEntry(
            '/esm-package-map-edge-app/backslash-dot-target-entry.mjs',
            'exported-pkg/backslash-dot-target',
        );
        await expectImportError(
            '/esm-package-map-edge-app/backslash-dot-target-entry.mjs',
            'ERR_INVALID_PACKAGE_TARGET',
        );
        writeImportEntry(
            '/esm-package-map-edge-app/symlink-directory-entry.mjs',
            'exported-pkg/symlink-directory',
        );
        await expectImportError(
            '/esm-package-map-edge-app/symlink-directory-entry.mjs',
            'ERR_UNSUPPORTED_DIR_IMPORT',
        );
        writeImportEntry(
            '/esm-package-map-edge-app/numeric-nested.mjs',
            'exported-pkg/numeric-nested',
        );
        await expectImportRejectsMessage(
            '/esm-package-map-edge-app/numeric-nested.mjs',
            /"exports" cannot contain numeric property keys\./,
        );
        for (const [name, specifier] of [
            ['condition-array-empty', 'exported-pkg/condition-array-empty'],
        ]) {
            const entryPath = `/esm-package-map-edge-app/${name}.mjs`;
            writeImportEntry(entryPath, specifier);
            await expectImportRejectsCode(entryPath, 'ERR_PACKAGE_PATH_NOT_EXPORTED');
        }
        for (const [name, specifier] of [
            ['blocked-false', 'exported-pkg/blocked-false'],
            ['condition-array-false', 'exported-pkg/condition-array-false'],
        ]) {
            const entryPath = `/esm-package-map-edge-app/${name}.mjs`;
            writeImportEntry(entryPath, specifier);
            await expectImportRejectsCode(entryPath, 'ERR_INVALID_PACKAGE_TARGET');
        }

        fs.mkdirSync('/esm-package-map-edge-app/extensionless-directory', { recursive: true });
        fs.writeFileSync('/esm-package-map-edge-app/extensionless-directory/index', 'module.exports = "must-not-load";');
        const extensionlessRequire = createRequire('/esm-package-map-edge-app/extensionless-entry.cjs');
        assert.throws(
            () => extensionlessRequire('./extensionless-directory'),
            { code: 'MODULE_NOT_FOUND' },
        );

        fs.mkdirSync('/esm-package-map-edge-app/node_modules/outer', { recursive: true });
        fs.mkdirSync('/esm-package-map-edge-app/node_modules/node_modules/forbidden-pkg', {
            recursive: true,
        });
        fs.writeFileSync(
            '/esm-package-map-edge-app/node_modules/node_modules/forbidden-pkg/index.js',
            'module.exports = "must-not-resolve";',
        );
        const nestedNodeModulesRequire = createRequire(
            '/esm-package-map-edge-app/node_modules/outer/index.js',
        );
        assert.throws(
            () => nestedNodeModulesRequire('forbidden-pkg'),
            { code: 'MODULE_NOT_FOUND' },
        );

        assert.strictEqual(Object.prototype.hasOwnProperty.call(globalThis, '__wasm_rquickjs_emit_package_deprecation_warning'), false);

        const genericDeprecationWarnings = [];
        const onGenericDeprecationWarning = (warning) => {
            if (warning.code === 'DEP0155' && warning.message === 'generic dep0155') {
                genericDeprecationWarnings.push(warning);
            }
        };
        process.on('warning', onGenericDeprecationWarning);
        try {
            const suppliedWarning = new Error('supplied warning');
            const originalSuppliedWarningStack = suppliedWarning.stack;
            suppliedWarning.name = 'CustomWarning';
            process.emitWarning(suppliedWarning);
            process.emitWarning('generic dep0155', 'DeprecationWarning', 'DEP0155');
            process.emitWarning('generic dep0155', 'DeprecationWarning', 'DEP0155');
            await new Promise((resolve) => process.nextTick(resolve));
            assert.strictEqual(suppliedWarning.stack, originalSuppliedWarningStack);
        } finally {
            process.removeListener('warning', onGenericDeprecationWarning);
        }
        assert.strictEqual(genericDeprecationWarnings.length, 2);

        const packageWarnings = [];
        const onPackageWarning = (warning) => packageWarnings.push(warning);
        process.on('warning', onPackageWarning);
        const originalNoDeprecation = process.noDeprecation;
        const originalNoDeprecationDescriptor = Object.getOwnPropertyDescriptor(process, 'noDeprecation');
        const originalEmitWarning = process.emitWarning;
        const originalBoolean = globalThis.Boolean;
        try {
            writeImportEntry('/esm-package-map-edge-app/deprecated-double-subpath.mjs', 'exported-pkg/deprecated-double');
            writeImportEntry('/esm-package-map-edge-app/pattern-slash-subpath.mjs', 'exported-pkg/pattern-slash/dir1/dir1');
            writeImportEntry('/esm-package-map-edge-app/trailing-pattern-slash-subpath.mjs', 'exported-pkg/trailing-pattern-slash/');
            writeImportEntry('/esm-package-map-edge-app/trailing-pattern-slash-subpath-duplicate.mjs', 'exported-pkg/trailing-pattern-slash/');
            writeImportEntry('/esm-package-map-edge-app/folder-pattern-trailing-subpath.mjs', 'exported-pkg/folder-pattern/foo/');
            writeImportEntry('/esm-package-map-edge-app/tamper-pattern-slash-subpath.mjs', 'exported-pkg/tamper-pattern-slash/');
            writeImportEntry('/esm-package-map-edge-app/suppressed-pattern-slash-subpath.mjs', 'exported-pkg/suppressed-pattern-slash/');
            writeImportEntry('/esm-package-map-edge-app/suppressed-pattern-slash-subpath-after.mjs', 'exported-pkg/suppressed-pattern-slash/');
            writeImportEntry('/esm-package-map-edge-app/throwing-pattern-slash-subpath.mjs', 'exported-pkg/throwing-pattern-slash/');
            writeImportEntry('/esm-package-map-edge-app/shared-warning-subpath.mjs', 'exported-pkg/shared-warning-slash/');
            globalThis.__wasm_rquickjs_suppress_package_deprecation_warnings = 100;
            globalThis.__wasm_rquickjs_package_deprecation_warnings = {
                'DEP0155:/esm-package-map-edge-app/node_modules/exported-pkg:./tamper-pattern-slash/': true,
            };
            globalThis.__wasm_rquickjs_emit_package_deprecation_warning = () => {
                throw new Error('userland package warning helper must not be called');
            };
            try {
                process.noDeprecation = 'yes';
                process.emitWarning = undefined;
                globalThis.Boolean = () => {
                    throw new Error('userland Boolean must not be used for noDeprecation coercion');
                };
                assert.strictEqual(
                    import.meta.resolve(
                        'exported-pkg/suppressed-pattern-slash/',
                        pathToFileURL('/esm-package-map-edge-app/suppressed-resolve-parent.mjs').href,
                    ),
                    'file:///esm-package-map-edge-app/node_modules/exported-pkg/suppressed-pattern-slash/index.mjs',
                );
                const requireSuppressed = createRequire('/esm-package-map-edge-app/suppressed-require-entry.cjs');
                assert.deepStrictEqual(requireSuppressed('exported-pkg/suppressed-require-slash/'), { suppressedRequire: true });
            } finally {
                process.noDeprecation = originalNoDeprecation;
                process.emitWarning = originalEmitWarning;
                globalThis.Boolean = originalBoolean;
            }
            Object.defineProperty(process, 'noDeprecation', {
                configurable: true,
                get() {
                    throw new Error('noDeprecation getter failed');
                },
            });
            await assert.rejects(
                () => import('/esm-package-map-edge-app/throwing-pattern-slash-subpath.mjs'),
                /noDeprecation getter failed/,
            );
            Object.defineProperty(process, 'noDeprecation', originalNoDeprecationDescriptor || {
                configurable: true,
                enumerable: true,
                writable: true,
                value: originalNoDeprecation,
            });
            process.emitWarning = () => {
                throw new Error('package warning emit failed');
            };
            const requireThrowingWarning = createRequire('/esm-package-map-edge-app/shared-warning-require-entry.cjs');
            assert.throws(
                () => requireThrowingWarning('exported-pkg/shared-warning-slash/'),
                /package warning emit failed/,
            );
            assert.deepStrictEqual(
                (await import('/esm-package-map-edge-app/shared-warning-subpath.mjs')).default.default,
                { sharedWarning: 'esm' },
            );
            process.emitWarning = function emitWarningWithProcessThis(...args) {
                assert.strictEqual(this, process);
                return originalEmitWarning.apply(this, args);
            };
            assert.deepStrictEqual((await import('/esm-package-map-edge-app/deprecated-double-subpath.mjs')).default.default, { public: true });
            assert.deepStrictEqual((await import('/esm-package-map-edge-app/pattern-slash-subpath.mjs')).default.default, { patternSlash: true });
            assert.deepStrictEqual((await import('/esm-package-map-edge-app/trailing-pattern-slash-subpath.mjs')).default.default, { trailingPattern: true });
            assert.deepStrictEqual((await import('/esm-package-map-edge-app/trailing-pattern-slash-subpath-duplicate.mjs')).default.default, { trailingPattern: true });
            assert.deepStrictEqual((await import('/esm-package-map-edge-app/folder-pattern-trailing-subpath.mjs')).default.default, { folderPattern: true });
            assert.deepStrictEqual((await import('/esm-package-map-edge-app/tamper-pattern-slash-subpath.mjs')).default.default, { tamperPattern: true });
            assert.deepStrictEqual((await import('/esm-package-map-edge-app/suppressed-pattern-slash-subpath-after.mjs')).default.default, { suppressedPattern: true });
            const require = createRequire('/esm-package-map-edge-app/require-entry.cjs');
            assert.deepStrictEqual(require('exported-pkg/tamper-require-slash/'), { tamperRequire: true });
            await new Promise((resolve) => process.nextTick(resolve));
        } finally {
            delete globalThis.__wasm_rquickjs_suppress_package_deprecation_warnings;
            delete globalThis.__wasm_rquickjs_package_deprecation_warnings;
            delete globalThis.__wasm_rquickjs_emit_package_deprecation_warning;
            Object.defineProperty(process, 'noDeprecation', originalNoDeprecationDescriptor || {
                configurable: true,
                enumerable: true,
                writable: true,
                value: originalNoDeprecation,
            });
            process.emitWarning = originalEmitWarning;
            globalThis.Boolean = originalBoolean;
            process.removeListener('warning', onPackageWarning);
        }
        assert.deepStrictEqual(packageWarnings.map((warning) => warning.code), ['DEP0166', 'DEP0166', 'DEP0155', 'DEP0155', 'DEP0155', 'DEP0155', 'DEP0155']);
        assert.match(packageWarnings[0].stack, /DeprecationWarning: Use of deprecated double slash/);
        assert.match(packageWarnings[0].message, /package\.json imported from \/esm-package-map-edge-app\/deprecated-double-subpath\.mjs\./);
        assert.match(packageWarnings[1].message, /matched to "\.\/pattern-slash\*"/);
        assert.match(packageWarnings[1].message, /package\.json imported from \/esm-package-map-edge-app\/pattern-slash-subpath\.mjs\./);
        assert.match(packageWarnings[2].stack, /DeprecationWarning: Use of deprecated trailing slash pattern mapping/);
        assert.match(packageWarnings[2].message, /package\.json imported from \/esm-package-map-edge-app\/trailing-pattern-slash-subpath\.mjs\./);
        assert.match(packageWarnings[3].message, /folder-pattern\/foo\//);
        assert.match(packageWarnings[3].message, /package\.json imported from \/esm-package-map-edge-app\/folder-pattern-trailing-subpath\.mjs\./);
        assert.match(packageWarnings[4].message, /tamper-pattern-slash\//);
        assert.match(packageWarnings[4].message, /package\.json imported from \/esm-package-map-edge-app\/tamper-pattern-slash-subpath\.mjs\./);
        assert.match(packageWarnings[5].message, /suppressed-pattern-slash\//);
        assert.match(packageWarnings[5].message, /package\.json imported from \/esm-package-map-edge-app\/suppressed-pattern-slash-subpath-after\.mjs\./);
        assert.match(packageWarnings[6].message, /tamper-require-slash\//);
        assert.match(packageWarnings[6].message, /package\.json\./);

        fs.mkdirSync('/esm-package-map-edge-app/node_modules/no-exports-warn', { recursive: true });
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/no-exports-warn/package.json', JSON.stringify({
            type: 'module',
        }));
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/no-exports-warn/index.js', 'export default { indexFallback: true };');
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/no-exports-warn/foo.js', 'export default { exactSubpath: true };');
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/no-exports-warn/sp ce.js', 'export default { encodedSpace: true };');
        fs.mkdirSync('/esm-package-map-edge-app/node_modules/no-exports-warn/dir', { recursive: true });
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/no-exports-warn/dir/index.js', 'export default { directorySubpath: true };');
        fs.mkdirSync('/esm-package-map-edge-app/node_modules/main-extension-warn', { recursive: true });
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/main-extension-warn/package.json', JSON.stringify({
            type: 'module',
            main: 'index',
        }));
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/main-extension-warn/index.js', 'export default { mainExtensionFallback: true };');
        fs.mkdirSync('/esm-package-map-edge-app/node_modules/main-directory-warn/dir', { recursive: true });
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/main-directory-warn/package.json', JSON.stringify({
            type: 'module',
            main: 'dir',
        }));
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/main-directory-warn/dir/index.js', 'export default { mainDirectoryFallback: true };');
        fs.mkdirSync('/esm-package-map-edge-app/node_modules/no-exports-mjs-only', { recursive: true });
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/no-exports-mjs-only/package.json', JSON.stringify({
            type: 'module',
        }));
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/no-exports-mjs-only/index.mjs', 'export default { indexFallback: true };');
        fs.mkdirSync('/esm-package-map-edge-app/node_modules/main-extension-mjs-only', { recursive: true });
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/main-extension-mjs-only/package.json', JSON.stringify({
            type: 'module',
            main: 'index',
        }));
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/main-extension-mjs-only/index.mjs', 'export default { mainExtensionFallback: true };');
        fs.mkdirSync('/esm-package-map-edge-app/node_modules/no-package-mjs-only', { recursive: true });
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/no-package-mjs-only/index.mjs', 'export default { indexFallback: true };');
        fs.mkdirSync('/esm-package-map-edge-app/node_modules/default-main-mjs-only', { recursive: true });
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/default-main-mjs-only/package.json', JSON.stringify({
            main: 'index',
        }));
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/default-main-mjs-only/index.mjs', 'export default { mainExtensionFallback: true };');
        fs.mkdirSync('/esm-package-map-edge-app/node_modules/commonjs-main-mjs-only', { recursive: true });
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/commonjs-main-mjs-only/package.json', JSON.stringify({
            type: 'commonjs',
            main: 'index',
        }));
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/commonjs-main-mjs-only/index.mjs', 'export default { mainExtensionFallback: true };');
        fs.mkdirSync('/esm-package-map-edge-app/node_modules/no-exports-native-only', { recursive: true });
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/no-exports-native-only/package.json', JSON.stringify({
            type: 'module',
        }));
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/no-exports-native-only/index.node', 'not a native addon');

        const fallbackWarnings = [];
        const onFallbackWarning = (warning) => fallbackWarnings.push(warning);
        process.on('warning', onFallbackWarning);
        try {
            writeImportEntry('/esm-package-map-edge-app/no-exports-warn-entry.mjs', 'no-exports-warn');
            writeImportEntry('/esm-package-map-edge-app/no-exports-exact-subpath.mjs', 'no-exports-warn/foo.js');
            writeImportEntry('/esm-package-map-edge-app/no-exports-encoded-space-subpath.mjs', 'no-exports-warn/sp%20ce.js');
            writeImportEntry('/esm-package-map-edge-app/main-extension-warn-entry.mjs', 'main-extension-warn');
            writeImportEntry('/esm-package-map-edge-app/main-directory-warn-entry.mjs', 'main-directory-warn');
            assert.deepStrictEqual((await import('/esm-package-map-edge-app/no-exports-warn-entry.mjs')).default.default, { indexFallback: true });
            assert.deepStrictEqual((await import('/esm-package-map-edge-app/no-exports-exact-subpath.mjs')).default.default, { exactSubpath: true });
            assert.deepStrictEqual((await import('/esm-package-map-edge-app/no-exports-encoded-space-subpath.mjs')).default.default, { encodedSpace: true });
            assert.deepStrictEqual((await import('/esm-package-map-edge-app/main-extension-warn-entry.mjs')).default.default, { mainExtensionFallback: true });
            assert.deepStrictEqual((await import('/esm-package-map-edge-app/main-directory-warn-entry.mjs')).default.default, { mainDirectoryFallback: true });
            await new Promise((resolve) => process.nextTick(resolve));
        } finally {
            process.removeListener('warning', onFallbackWarning);
        }
        assert.deepStrictEqual(fallbackWarnings.map((warning) => warning.code), ['DEP0151', 'DEP0151', 'DEP0151']);
        assert.match(fallbackWarnings[0].message, /no-exports-warn\/ resolving the main entry point "index\.js", imported from \/esm-package-map-edge-app\/no-exports-warn-entry\.mjs\.\nDefault "index" lookups/);
        assert.match(fallbackWarnings[1].message, /main-extension-warn\/ has a "main" field set to "index".*resolved file at "index\.js", imported from \/esm-package-map-edge-app\/main-extension-warn-entry\.mjs\.\nAutomatic extension resolution/);
        assert.match(fallbackWarnings[2].message, /main-directory-warn\/ has a "main" field set to "dir".*resolved file at "dir\/index\.js", imported from \/esm-package-map-edge-app\/main-directory-warn-entry\.mjs\.\nAutomatic extension resolution/);

        writeImportEntry('/esm-package-map-edge-app/no-exports-mjs-only-entry.mjs', 'no-exports-mjs-only');
        writeImportEntry('/esm-package-map-edge-app/main-extension-mjs-only-entry.mjs', 'main-extension-mjs-only');
        writeImportEntry('/esm-package-map-edge-app/no-package-mjs-only-entry.mjs', 'no-package-mjs-only');
        writeImportEntry('/esm-package-map-edge-app/default-main-mjs-only-entry.mjs', 'default-main-mjs-only');
        writeImportEntry('/esm-package-map-edge-app/commonjs-main-mjs-only-entry.mjs', 'commonjs-main-mjs-only');
        writeImportEntry('/esm-package-map-edge-app/no-exports-native-only-entry.mjs', 'no-exports-native-only');
        writeImportEntry('/esm-package-map-edge-app/no-exports-missing-subpath.mjs', 'no-exports-warn/missing');
        writeImportEntry('/esm-package-map-edge-app/no-exports-no-ext-subpath.mjs', 'no-exports-warn/foo');
        writeImportEntry('/esm-package-map-edge-app/no-exports-dir-subpath.mjs', 'no-exports-warn/dir');
        writeImportEntry('/esm-package-map-edge-app/no-exports-encoded-slash-subpath.mjs', 'no-exports-warn/a%2Fb.js');
        writeImportEntry('/esm-package-map-edge-app/no-exports-encoded-backslash-subpath.mjs', 'no-exports-warn/a%5Cb.js');
        writeImportEntry('/esm-package-map-edge-app/missing-root.mjs', 'exported-pkg');
        writeImportEntry('/esm-package-map-edge-app/private-subpath.mjs', 'exported-pkg/private.mjs');
        writeImportEntry('/esm-package-map-edge-app/escape-subpath.mjs', 'exported-pkg/escape');
        writeImportEntry('/esm-package-map-edge-app/nested-escape-subpath.mjs', 'exported-pkg/nested-escape');
        writeImportEntry('/esm-package-map-edge-app/node-modules-target-subpath.mjs', 'exported-pkg/node-modules-target');
        writeImportEntry('/esm-package-map-edge-app/dot-segment-target-subpath.mjs', 'exported-pkg/dot-segment-target');
        writeImportEntry('/esm-package-map-edge-app/encoded-dot-target-subpath.mjs', 'exported-pkg/encoded-dot-target');
        writeImportEntry('/esm-package-map-edge-app/encoded-slash-target-subpath.mjs', 'exported-pkg/encoded-slash-target');
        writeImportEntry('/esm-package-map-edge-app/blocked-null-subpath.mjs', 'exported-pkg/blocked-null');
        writeImportEntry('/esm-package-map-edge-app/blocked-false-subpath.mjs', 'exported-pkg/blocked-false');
        writeImportEntry('/esm-package-map-edge-app/array-missing-first-subpath.mjs', 'exported-pkg/array-missing-first');
        writeImportEntry('/esm-package-map-edge-app/root-directory-subpath.mjs', 'exported-pkg/root-directory');
        writeImportEntry('/esm-package-map-edge-app/array-root-first-subpath.mjs', 'exported-pkg/array-root-first');
        writeImportEntry('/esm-package-map-edge-app/directory-subpath.mjs', 'exported-pkg/directory');
        writeImportEntry('/esm-package-map-edge-app/no-ext-subpath.mjs', 'exported-pkg/no-ext');
        writeImportEntry('/esm-package-map-edge-app/root-export-pkg-entry.mjs', 'root-export-pkg');

        await expectImportError('/esm-package-map-edge-app/no-exports-mjs-only-entry.mjs', 'ERR_MODULE_NOT_FOUND');
        await expectImportError('/esm-package-map-edge-app/main-extension-mjs-only-entry.mjs', 'ERR_MODULE_NOT_FOUND');
        await expectImportError('/esm-package-map-edge-app/no-package-mjs-only-entry.mjs', 'ERR_MODULE_NOT_FOUND');
        await expectImportError('/esm-package-map-edge-app/default-main-mjs-only-entry.mjs', 'ERR_MODULE_NOT_FOUND');
        await expectImportError('/esm-package-map-edge-app/commonjs-main-mjs-only-entry.mjs', 'ERR_MODULE_NOT_FOUND');
        await expectImportError('/esm-package-map-edge-app/no-exports-native-only-entry.mjs', 'ERR_UNKNOWN_FILE_EXTENSION');
        await expectImportError('/esm-package-map-edge-app/no-exports-missing-subpath.mjs', 'ERR_MODULE_NOT_FOUND');
        await expectImportError('/esm-package-map-edge-app/no-exports-no-ext-subpath.mjs', 'ERR_MODULE_NOT_FOUND');
        await expectImportError('/esm-package-map-edge-app/no-exports-dir-subpath.mjs', 'ERR_UNSUPPORTED_DIR_IMPORT');
        await expectImportError('/esm-package-map-edge-app/no-exports-encoded-slash-subpath.mjs', 'ERR_INVALID_MODULE_SPECIFIER');
        await expectImportError('/esm-package-map-edge-app/no-exports-encoded-backslash-subpath.mjs', 'ERR_INVALID_MODULE_SPECIFIER');
        await expectImportError('/esm-package-map-edge-app/missing-root.mjs', 'ERR_PACKAGE_PATH_NOT_EXPORTED');
        await expectImportError('/esm-package-map-edge-app/private-subpath.mjs', 'ERR_PACKAGE_PATH_NOT_EXPORTED');
        await expectImportError('/esm-package-map-edge-app/escape-subpath.mjs', 'ERR_INVALID_PACKAGE_TARGET');
        await expectImportError('/esm-package-map-edge-app/nested-escape-subpath.mjs', 'ERR_INVALID_PACKAGE_TARGET');
        await expectImportError('/esm-package-map-edge-app/node-modules-target-subpath.mjs', 'ERR_INVALID_PACKAGE_TARGET');
        await expectImportError('/esm-package-map-edge-app/dot-segment-target-subpath.mjs', 'ERR_INVALID_PACKAGE_TARGET');
        await expectImportError('/esm-package-map-edge-app/encoded-dot-target-subpath.mjs', 'ERR_INVALID_PACKAGE_TARGET');
        await expectImportError('/esm-package-map-edge-app/encoded-slash-target-subpath.mjs', 'ERR_INVALID_MODULE_SPECIFIER');
        await expectImportError('/esm-package-map-edge-app/blocked-null-subpath.mjs', 'ERR_PACKAGE_PATH_NOT_EXPORTED');
        await expectImportError('/esm-package-map-edge-app/blocked-false-subpath.mjs', 'ERR_INVALID_PACKAGE_TARGET');
        await expectImportError('/esm-package-map-edge-app/array-missing-first-subpath.mjs', 'ERR_MODULE_NOT_FOUND');
        await expectImportError('/esm-package-map-edge-app/root-directory-subpath.mjs', 'ERR_UNSUPPORTED_DIR_IMPORT');
        await expectImportError('/esm-package-map-edge-app/array-root-first-subpath.mjs', 'ERR_UNSUPPORTED_DIR_IMPORT');
        await expectImportError('/esm-package-map-edge-app/directory-subpath.mjs', 'ERR_UNSUPPORTED_DIR_IMPORT');
        await expectImportError('/esm-package-map-edge-app/no-ext-subpath.mjs', 'ERR_MODULE_NOT_FOUND');
        await expectImportError('/esm-package-map-edge-app/root-export-pkg-entry.mjs', 'ERR_UNSUPPORTED_DIR_IMPORT');
        const requireRootDirectory = createRequire('/esm-package-map-edge-app/root-directory-require.cjs');
        assert.throws(() => requireRootDirectory('exported-pkg/root-directory'), { code: 'MODULE_NOT_FOUND' });
        assert.throws(() => requireRootDirectory('exported-pkg/array-root-first'), { code: 'MODULE_NOT_FOUND' });
        assert.throws(() => requireRootDirectory('root-export-pkg'), { code: 'MODULE_NOT_FOUND' });
        const requireNoExportsSubpath = createRequire('/esm-package-map-edge-app/cjs-package-subpath-entry.cjs');
        assert.deepStrictEqual(requireNoExportsSubpath('no-exports-warn/foo.js').default, { exactSubpath: true });
        assert.deepStrictEqual(requireNoExportsSubpath('no-exports-warn/foo').default, { exactSubpath: true });
        assert.deepStrictEqual(requireNoExportsSubpath('no-exports-warn/dir').default, { directorySubpath: true });
        assert.throws(() => requireNoExportsSubpath('no-exports-warn/sp%20ce.js'), { code: 'MODULE_NOT_FOUND' });
        assert.throws(() => requireNoExportsSubpath('no-exports-warn/a%2Fb.js'), { code: 'MODULE_NOT_FOUND' });
        assert.deepStrictEqual(requireNoExportsSubpath('exported-pkg/double-encoded-dot-target').default, { doubleEncodedDot: true });
        assert.deepStrictEqual(requireNoExportsSubpath('exported-pkg/double-encoded-dot-file-target').default, { doubleEncodedDotFile: true });
        assert.throws(() => requireNoExportsSubpath('exported-pkg/encoded-slash-target'), { code: 'ERR_INVALID_MODULE_SPECIFIER' });
        fs.mkdirSync('/esm-package-map-edge-app/node_modules/invalid-json-pkg', { recursive: true });
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/invalid-json-pkg/package.json', '{ invalid json');
        fs.writeFileSync('/esm-package-map-edge-app/import-invalid-json-pkg.mjs', 'import "invalid-json-pkg";');
        assert.throws(
            () => requireNoExportsSubpath('invalid-json-pkg'),
            (error) => {
                assert.strictEqual(error.code, 'ERR_INVALID_PACKAGE_CONFIG');
                assert.match(error.message, /Invalid package config \/esm-package-map-edge-app\/node_modules\/invalid-json-pkg\/package\.json\./);
                assert.doesNotMatch(error.message, /while importing/);
                return true;
            },
        );
        assert.throws(
            () => requireNoExportsSubpath.resolve('invalid-json-pkg'),
            (error) => {
                assert.strictEqual(error.code, 'ERR_INVALID_PACKAGE_CONFIG');
                assert.match(error.message, /Invalid package config \/esm-package-map-edge-app\/node_modules\/invalid-json-pkg\/package\.json\./);
                assert.doesNotMatch(error.message, /while importing/);
                return true;
            },
        );
        await assert.rejects(
            () => import('/esm-package-map-edge-app/import-invalid-json-pkg.mjs'),
            (error) => {
                assert.strictEqual(error.code, 'ERR_INVALID_PACKAGE_CONFIG');
                assert.match(error.message, /Invalid package config \/esm-package-map-edge-app\/node_modules\/invalid-json-pkg\/package\.json while importing "invalid-json-pkg" from \/esm-package-map-edge-app\/import-invalid-json-pkg\.mjs\./);
                return true;
            },
        );

        fs.writeFileSync('/esm-package-map-edge-app/node_modules/exported-pkg/imports-double-encoded-entry.mjs', [
            'export const doubleEncodedDotTarget = (await import("#double-encoded-dot-target")).default;',
            'export const doubleEncodedDotFileTarget = (await import("#double-encoded-dot-file-target")).default;',
            'export let encodedSlashCode;',
            'try { await import("#encoded-slash-target"); } catch (error) { encodedSlashCode = error && error.code; }',
        ].join('\n'));
        const importsDoubleEncodedEntry = await import('/esm-package-map-edge-app/node_modules/exported-pkg/imports-double-encoded-entry.mjs');
        assert.deepStrictEqual(importsDoubleEncodedEntry.doubleEncodedDotTarget, { doubleEncodedDot: true });
        assert.deepStrictEqual(importsDoubleEncodedEntry.doubleEncodedDotFileTarget, { doubleEncodedDotFile: true });
        assert.strictEqual(importsDoubleEncodedEntry.encodedSlashCode, 'ERR_INVALID_MODULE_SPECIFIER');
        const requireExportedPackage = createRequire('/esm-package-map-edge-app/node_modules/exported-pkg/entry.cjs');
        assert.deepStrictEqual(requireExportedPackage('#double-encoded-dot-target').default, { doubleEncodedDot: true });
        assert.deepStrictEqual(requireExportedPackage('#double-encoded-dot-file-target').default, { doubleEncodedDotFile: true });
        assert.throws(() => requireExportedPackage('#encoded-slash-target'), { code: 'ERR_INVALID_MODULE_SPECIFIER' });

        fs.mkdirSync('/package-import-validation-no-map', { recursive: true });
        fs.writeFileSync('/package-import-validation-no-map/package.json', JSON.stringify({ type: 'module' }));
        fs.writeFileSync('/package-import-validation-no-map/imports-trailing-slash-entry.mjs', 'export default await import("#foo/");');
        fs.writeFileSync('/package-import-validation-no-map/imports-missing-entry.mjs', 'export default await import("#foo");');
        await expectImportError('/package-import-validation-no-map/imports-trailing-slash-entry.mjs', 'ERR_INVALID_MODULE_SPECIFIER');
        await assert.rejects(
            () => import('/package-import-validation-no-map/imports-missing-entry.mjs'),
            (error) => {
                assert.strictEqual(error.code, 'ERR_PACKAGE_IMPORT_NOT_DEFINED');
                assert.strictEqual(
                    error.message,
                    'Package import specifier "#foo" is not defined in package /package-import-validation-no-map/package.json imported from /package-import-validation-no-map/imports-missing-entry.mjs',
                );
                return true;
            },
        );
        const requireNoImportsMap = createRequire('/package-import-validation-no-map/entry.cjs');
        assert.throws(() => requireNoImportsMap('#foo'), { code: 'MODULE_NOT_FOUND' });
        assert.throws(() => requireNoImportsMap('#foo/'), { code: 'MODULE_NOT_FOUND' });
        fs.mkdirSync('/package-import-validation-no-scope', { recursive: true });
        fs.writeFileSync(
            '/package-import-validation-no-scope/imports-missing-entry.mjs',
            'export default await import("#foo");',
        );
        await assert.rejects(
            () => import('/package-import-validation-no-scope/imports-missing-entry.mjs'),
            (error) => {
                assert.strictEqual(error.code, 'ERR_PACKAGE_IMPORT_NOT_DEFINED');
                assert.strictEqual(
                    error.message,
                    'Package import specifier "#foo" is not defined imported from /package-import-validation-no-scope/imports-missing-entry.mjs',
                );
                return true;
            },
        );
        fs.mkdirSync('/package-import-validation-with-map', { recursive: true });
        fs.writeFileSync('/package-import-validation-with-map/package.json', JSON.stringify({ type: 'module', imports: {} }));
        const requireWithImportsMap = createRequire('/package-import-validation-with-map/entry.cjs');
        assert.throws(() => requireWithImportsMap('#foo'), { code: 'ERR_PACKAGE_IMPORT_NOT_DEFINED' });
        assert.throws(() => requireWithImportsMap('#foo/'), { code: 'ERR_INVALID_MODULE_SPECIFIER' });

        fs.mkdirSync('/esm-package-map-edge-app/node_modules/external-pkg', { recursive: true });
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/external-pkg/package.json', JSON.stringify({
            type: 'module',
            exports: './index.mjs',
        }));
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/external-pkg/index.mjs', 'export default { external: true };');
        fs.mkdirSync('/esm-package-map-edge-app/node_modules/dep', { recursive: true });
        fs.writeFileSync('/esm-package-map-edge-app/package.json', JSON.stringify({
            imports: {
                '#app-alias': './app-alias.mjs',
                '#external': 'external-pkg',
                '#external-encoded-slash': 'missing-external/a%2Fb',
                '#external-encoded-backslash': 'missing-external/a%5Cb',
                '#relative-encoded-slash': './a%2Fb.js',
                '#relative-encoded-backslash': './a%5Cb.js',
                '#root-directory': './',
                '#builtin': 'node:fs',
                '#false-target': false,
                '#array-false-fallback': [
                    false,
                    './app-alias.mjs',
                ],
                '#condition-array-empty': {
                    node: [],
                    default: './app-alias.mjs',
                },
                '#numeric-nested': {
                    node: { 0: './app-alias.mjs' },
                    default: './app-alias.mjs',
                },
            },
        }));
        fs.writeFileSync('/esm-package-map-edge-app/app-alias.mjs', 'export default { appAlias: true };');
        fs.writeFileSync('/esm-package-map-edge-app/imports-entry.mjs', [
            'import external from "#external";',
            'export default external;',
        ].join('\n'));
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/dep/package.json', JSON.stringify({
            type: 'module',
            exports: './index.js',
        }));
        fs.writeFileSync('/esm-package-map-edge-app/node_modules/dep/index.js', [
            'import appAlias from "#app-alias";',
            'export default appAlias;',
        ].join('\n'));
        fs.writeFileSync('/esm-package-map-edge-app/imports-boundary-entry.mjs', 'export default await import("dep");');

        const importsEntry = await import('/esm-package-map-edge-app/imports-entry.mjs');
        assert.deepStrictEqual(importsEntry.default, { external: true });
        fs.writeFileSync(
            '/esm-package-map-edge-app/imports-array-false.mjs',
            'export { default } from "#array-false-fallback";',
        );
        const importsArrayFalse = await import('/esm-package-map-edge-app/imports-array-false.mjs');
        assert.deepStrictEqual(importsArrayFalse.default, { appAlias: true });
        writeImportEntry(
            '/esm-package-map-edge-app/imports-condition-array-empty.mjs',
            '#condition-array-empty',
        );
        await expectImportRejectsCode(
            '/esm-package-map-edge-app/imports-condition-array-empty.mjs',
            'ERR_PACKAGE_IMPORT_NOT_DEFINED',
        );
        writeImportEntry('/esm-package-map-edge-app/imports-numeric-nested.mjs', '#numeric-nested');
        await expectImportRejectsMessage(
            '/esm-package-map-edge-app/imports-numeric-nested.mjs',
            /"exports" cannot contain numeric property keys\./,
        );
        fs.writeFileSync('/esm-package-map-edge-app/imports-builtin-entry.mjs', 'export default await import("#builtin");');
        await expectImportError('/esm-package-map-edge-app/imports-builtin-entry.mjs', 'ERR_INVALID_PACKAGE_TARGET');
        fs.writeFileSync('/esm-package-map-edge-app/imports-external-encoded-slash-entry.mjs', 'export default await import("#external-encoded-slash");');
        fs.writeFileSync('/esm-package-map-edge-app/imports-external-encoded-backslash-entry.mjs', 'export default await import("#external-encoded-backslash");');
        await expectImportError('/esm-package-map-edge-app/imports-external-encoded-slash-entry.mjs', 'ERR_MODULE_NOT_FOUND');
        await expectImportError('/esm-package-map-edge-app/imports-external-encoded-backslash-entry.mjs', 'ERR_MODULE_NOT_FOUND');
        fs.writeFileSync('/esm-package-map-edge-app/imports-relative-encoded-slash-entry.mjs', 'export default await import("#relative-encoded-slash");');
        fs.writeFileSync('/esm-package-map-edge-app/imports-relative-encoded-backslash-entry.mjs', 'export default await import("#relative-encoded-backslash");');
        await expectImportError('/esm-package-map-edge-app/imports-relative-encoded-slash-entry.mjs', 'ERR_INVALID_MODULE_SPECIFIER');
        await expectImportError('/esm-package-map-edge-app/imports-relative-encoded-backslash-entry.mjs', 'ERR_INVALID_MODULE_SPECIFIER');
        fs.writeFileSync('/esm-package-map-edge-app/imports-false-entry.mjs', 'export default await import("#false-target");');
        await expectImportError('/esm-package-map-edge-app/imports-false-entry.mjs', 'ERR_INVALID_PACKAGE_TARGET');
        fs.writeFileSync('/esm-package-map-edge-app/imports-root-directory-entry.mjs', 'export default await import("#root-directory");');
        await expectImportError('/esm-package-map-edge-app/imports-root-directory-entry.mjs', 'ERR_UNSUPPORTED_DIR_IMPORT');
        assert.throws(() => requireRootDirectory('#root-directory'), { code: 'MODULE_NOT_FOUND' });
        await expectImportError('/esm-package-map-edge-app/imports-boundary-entry.mjs', 'ERR_PACKAGE_IMPORT_NOT_DEFINED');

        return true;
    } catch (error) {
        console.error(error);
        throw error;
    }
};

export const testEsmEncodedRelativePaths = async () => {
    try {
        fs.mkdirSync('/esm-encoded-relative-app/sub', { recursive: true });
        fs.writeFileSync('/esm-encoded-relative-app/sub/test-esm-ok.mjs', 'export default "ok";');
        fs.writeFileSync('/esm-encoded-relative-app/sub/test-esm-comma,.mjs', 'export default "comma";');
        fs.writeFileSync('/esm-encoded-relative-app/sub/test-esm-double-encoding-native%20.mjs', 'export default "percent";');
        fs.writeFileSync('/esm-encoded-relative-app/sub/blocked.mjs', 'export default "blocked";');
        fs.writeFileSync('/esm-encoded-relative-app/sub\\blocked.mjs', 'export default "literal-backslash";');
        fs.writeFileSync('/esm-encoded-relative-app/sub%2Fallowed.mjs', 'export default "encoded-slash-name";');
        fs.writeFileSync('/esm-encoded-relative-app/sub%5Callowed.mjs', 'export default "encoded-backslash-name";');
        fs.writeFileSync('/esm-encoded-relative-app/query-separators.mjs', 'export default true;');
        fs.writeFileSync('/esm-encoded-relative-app/entry.mjs', [
            'import ok from "./sub/test-%65%73%6d-ok.mjs";',
            'import comma from "./sub/test-esm-comma%2c.mjs";',
            'import percent from "./sub/test-esm-double-encoding-native%2520.mjs";',
            'export default { ok, comma, percent };',
        ].join('\n'));

        assert.deepStrictEqual((await import('/esm-encoded-relative-app/entry.mjs')).default, {
            ok: 'ok',
            comma: 'comma',
            percent: 'percent',
        });

        const canonicalRoot = '/esm-encoded-relative-app/canonical';
        fs.mkdirSync(canonicalRoot, { recursive: true });
        for (const name of ['path', 'file', 'preserve']) {
            fs.writeFileSync(`${canonicalRoot}/${name}-target.mjs`, 'export default import.meta.url;');
            fs.symlinkSync(`${name}-target.mjs`, `${canonicalRoot}/${name}-link.mjs`);
            fs.writeFileSync(
                `${canonicalRoot}/${name}-parent.mjs`,
                name === 'preserve'
                    ? `import value from "./${name}-link%2Emjs?canonical=${name}#fragment"; export default value;`
                    : `export default (await import("./${name}-link%2Emjs?canonical=${name}#fragment")).default;`,
            );
        }
        fs.writeFileSync(`${canonicalRoot}/format-target.mjs`, 'export default "realpath-format";');
        fs.symlinkSync('format-target.mjs', `${canonicalRoot}/format-link.json`);
        fs.writeFileSync(
            `${canonicalRoot}/format-parent.mjs`,
            'export default (await import("./format-link.json?canonical=format")).default;',
        );
        fs.mkdirSync(`${canonicalRoot}/node_modules/identity-pkg`, { recursive: true });
        fs.writeFileSync(
            `${canonicalRoot}/node_modules/identity-pkg/package.json`,
            JSON.stringify({ name: 'identity-pkg', type: 'module', exports: './index.mjs' }),
        );
        fs.writeFileSync(
            `${canonicalRoot}/node_modules/identity-pkg/index.mjs`,
            'export default "bare-child";',
        );
        fs.writeFileSync(`${canonicalRoot}/identity-child.mjs`, 'export default "relative-child";');
        fs.writeFileSync(`${canonicalRoot}/identity-target.mjs`, [
            'import relativeChild from "./identity-child.mjs";',
            'import bareChild from "identity-pkg";',
            'globalThis.__esmPreservedIdentityEvaluations =',
            '  (globalThis.__esmPreservedIdentityEvaluations || 0) + 1;',
            'export default {',
            '  evaluation: globalThis.__esmPreservedIdentityEvaluations,',
            '  url: import.meta.url,',
            '  relativeChild,',
            '  bareChild,',
            '};',
        ].join('\n'));
        fs.symlinkSync('identity-target.mjs', `${canonicalRoot}/identity-link.mjs`);
        fs.writeFileSync(`${canonicalRoot}/punctuation-target.mjs`, [
            'globalThis.__esmPunctuationIdentityEvaluations =',
            '  (globalThis.__esmPunctuationIdentityEvaluations || 0) + 1;',
            'export default {',
            '  evaluation: globalThis.__esmPunctuationIdentityEvaluations,',
            '  url: import.meta.url,',
            '};',
        ].join('\n'));
        fs.symlinkSync('punctuation-target.mjs', `${canonicalRoot}/identity,punct@link.mjs`);
        fs.writeFileSync(`${canonicalRoot}/forged-target.mjs`, [
            'globalThis.__esmForgedFileUrlEvaluated = true;',
            'export default true;',
        ].join('\n'));
        fs.writeFileSync(
            `${canonicalRoot}/preserve-format.cjs`,
            'exports.named = "preserve-cjs";',
        );
        fs.writeFileSync(
            `${canonicalRoot}/preserve-esm.cjs`,
            'export const named = "preserve-esm"; export default named;',
        );
        fs.writeFileSync(
            `${canonicalRoot}/preserve-format.json`,
            JSON.stringify({ value: 'preserve-json' }),
        );
        fs.writeFileSync(
            `${canonicalRoot}/preserve-private.mjs`,
            'import "__wasm_rquickjs_builtin/vm_native"; export default true;',
        );
        fs.writeFileSync(
            `${canonicalRoot}/hook-static-parent.mjs`,
            'import value from "./hook%2Fintercept.mjs"; export default value;',
        );
        fs.writeFileSync(
            `${canonicalRoot}/hook-next-parent.mjs`,
            'import value from "./hook%2Frewrite.mjs"; export default value;',
        );
        const hookFilePrefix = pathToFileURL(`${canonicalRoot}/hook`).href;
        fs.writeFileSync(
            `${canonicalRoot}/hook-file-static-parent.mjs`,
            `import value from ${JSON.stringify(`${hookFilePrefix}%2Fintercept.mjs`)}; export default value;`,
        );
        fs.writeFileSync(
            `${canonicalRoot}/hook-file-next-parent.mjs`,
            `import value from ${JSON.stringify(`${hookFilePrefix}%2Fnext.mjs`)}; export default value;`,
        );
        fs.writeFileSync(`${canonicalRoot}/dot-cancel.mjs`, 'export default "dot-cancelled";');
        const absoluteDotCancelUrl = pathToFileURL(`${canonicalRoot}/`).href +
            'a%2Fb/../dot-cancel.mjs';
        fs.writeFileSync(
            `${canonicalRoot}/dot-cancel-before-loader-parent.mjs`,
            [
                'import relative from "./a%2Fb/../dot-cancel.mjs";',
                'import encodedDot from "./a%2Fb/%2E%2E/dot-cancel.mjs";',
                `import absolute from ${JSON.stringify(absoluteDotCancelUrl)};`,
                'export default [relative, encodedDot, absolute];',
            ].join('\n'),
        );
        fs.writeFileSync(
            `${canonicalRoot}/dot-cancel-parent.mjs`,
            'import value from "./a%2Fb/../dot-cancel.mjs"; export default value;',
        );
        fs.writeFileSync(`${canonicalRoot}/suffix-target.mjs`, [
            'globalThis.__esmSuffixIdentityEvaluations =',
            '  (globalThis.__esmSuffixIdentityEvaluations || 0) + 1;',
            'export default {',
            '  evaluation: globalThis.__esmSuffixIdentityEvaluations,',
            '  url: import.meta.url,',
            '};',
        ].join('\n'));
        fs.writeFileSync(`${canonicalRoot}/caret^target.mjs`, [
            'globalThis.__esmCaretIdentityEvaluations =',
            '  (globalThis.__esmCaretIdentityEvaluations || 0) + 1;',
            'export default {',
            '  evaluation: globalThis.__esmCaretIdentityEvaluations,',
            '  url: import.meta.url,',
            '};',
        ].join('\n'));
        fs.writeFileSync(`${canonicalRoot}/double-slash-target.mjs`, [
            'globalThis.__esmDoubleSlashIdentityEvaluations =',
            '  (globalThis.__esmDoubleSlashIdentityEvaluations || 0) + 1;',
            'export default {',
            '  evaluation: globalThis.__esmDoubleSlashIdentityEvaluations,',
            '  url: import.meta.url,',
            '};',
        ].join('\n'));
        fs.writeFileSync(`${canonicalRoot}/user-realm-child.mjs`, 'export default "user-child";');
        fs.writeFileSync(`${canonicalRoot}/user-realm-target.mjs`, [
            'import child from "./user-realm-child.mjs";',
            'globalThis.__esmUserRealmIdentityEvaluations =',
            '  (globalThis.__esmUserRealmIdentityEvaluations || 0) + 1;',
            'export default {',
            '  child,',
            '  evaluation: globalThis.__esmUserRealmIdentityEvaluations,',
            '  url: import.meta.url,',
            '};',
        ].join('\n'));
        fs.writeFileSync(`${canonicalRoot}/default-empty-target.mjs`, [
            'globalThis.__esmDefaultEmptySuffixEvaluations =',
            '  (globalThis.__esmDefaultEmptySuffixEvaluations || 0) + 1;',
            'export default {',
            '  evaluation: globalThis.__esmDefaultEmptySuffixEvaluations,',
            '  url: import.meta.url,',
            '};',
        ].join('\n'));
        const defaultEmptyParentSource = [
            'import base from "./default-empty-target.mjs";',
            'import emptyQuery from "./default-empty-target.mjs?";',
            'import emptyHash from "./default-empty-target.mjs#";',
            'import emptyBoth from "./default-empty-target.mjs?#";',
            'import query from "./default-empty-target.mjs?query";',
            'import queryEmptyHash from "./default-empty-target.mjs?query#";',
            'import fragment from "./default-empty-target.mjs#frag";',
            'import emptyQueryFragment from "./default-empty-target.mjs?#frag";',
            'export default {',
            '  sharedEmpty: base === emptyQuery && base === emptyHash && base === emptyBoth,',
            '  sharedQuery: query === queryEmptyHash,',
            '  sharedFragment: fragment === emptyQueryFragment,',
            '  urls: [base.url, query.url, fragment.url],',
            '};',
        ].join('\n');
        fs.writeFileSync(
            `${canonicalRoot}/default-empty-before-parent.mjs`,
            defaultEmptyParentSource,
        );
        fs.writeFileSync(
            `${canonicalRoot}/default-empty-after-parent.mjs`,
            defaultEmptyParentSource,
        );
        fs.writeFileSync(`${canonicalRoot}/default-suffix-target.mjs`, [
            'globalThis.__esmDefaultSuffixEvaluations =',
            '  (globalThis.__esmDefaultSuffixEvaluations || 0) + 1;',
            'export default {',
            '  evaluation: globalThis.__esmDefaultSuffixEvaluations,',
            '  url: import.meta.url,',
            '};',
        ].join('\n'));
        const defaultSuffixRawSpecifier =
            './default-suffix-target.mjs?apostrophe=\'&space= &quote="#backtick=`';
        const defaultSuffixParentSource =
            `import value from ${JSON.stringify(defaultSuffixRawSpecifier)}; export default value;`;
        fs.writeFileSync(
            `${canonicalRoot}/default-suffix-before-parent.mjs`,
            defaultSuffixParentSource,
        );
        fs.writeFileSync(
            `${canonicalRoot}/default-suffix-after-parent.mjs`,
            defaultSuffixParentSource,
        );

        assert.deepStrictEqual(
            (await import(`${canonicalRoot}/dot-cancel-before-loader-parent.mjs`)).default,
            ['dot-cancelled', 'dot-cancelled', 'dot-cancelled'],
        );

        const originalExecArgv = process.execArgv.slice();
        const defaultEmptyFileUrl = pathToFileURL(
            `${canonicalRoot}/default-empty-target.mjs`,
        ).href;
        const defaultEmptyBase = await import(defaultEmptyFileUrl);
        assert.strictEqual(await import(`${defaultEmptyFileUrl}?`), defaultEmptyBase);
        assert.strictEqual(await import(`${defaultEmptyFileUrl}#`), defaultEmptyBase);
        assert.strictEqual(await import(`${defaultEmptyFileUrl}?#`), defaultEmptyBase);
        const defaultQuery = await import(`${defaultEmptyFileUrl}?query`);
        assert.strictEqual(await import(`${defaultEmptyFileUrl}?query#`), defaultQuery);
        const defaultFragment = await import(`${defaultEmptyFileUrl}#frag`);
        assert.strictEqual(await import(`${defaultEmptyFileUrl}?#frag`), defaultFragment);
        assert.strictEqual(defaultEmptyBase.default.url, defaultEmptyFileUrl);
        assert.strictEqual(defaultQuery.default.url, `${defaultEmptyFileUrl}?query`);
        assert.strictEqual(defaultFragment.default.url, `${defaultEmptyFileUrl}#frag`);
        const expectedDefaultEmptyParent = {
            sharedEmpty: true,
            sharedQuery: true,
            sharedFragment: true,
            urls: [
                defaultEmptyFileUrl,
                `${defaultEmptyFileUrl}?query`,
                `${defaultEmptyFileUrl}#frag`,
            ],
        };
        assert.deepStrictEqual(
            (await import(`${canonicalRoot}/default-empty-before-parent.mjs`)).default,
            expectedDefaultEmptyParent,
        );
        assert.strictEqual(globalThis.__esmDefaultEmptySuffixEvaluations, 3);
        const defaultSuffixCanonicalUrl = pathToFileURL(
            `${canonicalRoot}/default-suffix-target.mjs`,
        ).href + '?apostrophe=%27&space=%20&quote=%22#backtick=%60';
        const defaultSuffixBeforeRegister = (
            await import(`${canonicalRoot}/default-suffix-before-parent.mjs`)
        ).default;
        const defaultSuffixFileBeforeRegister = (await import(defaultSuffixCanonicalUrl)).default;
        assert.strictEqual(defaultSuffixBeforeRegister, defaultSuffixFileBeforeRegister);
        assert.strictEqual(defaultSuffixBeforeRegister.url, defaultSuffixCanonicalUrl);
        assert.strictEqual(defaultSuffixBeforeRegister.evaluation, 1);
        assert.strictEqual(globalThis.__esmDefaultSuffixEvaluations, 1);

        const invalidAuthorityPath = '/esm-encoded-relative-app/sub/test-esm-ok.mjs';
        const localAuthorityTarget = `file://${invalidAuthorityPath}`;
        const localAuthorityModule = await import(localAuthorityTarget);
        const preprocessedFileSpecifiers = [
            ' ' + localAuthorityTarget,
            '\x1f' + localAuthorityTarget,
            localAuthorityTarget + '\0',
            localAuthorityTarget + '\x1f',
            localAuthorityTarget + ' ',
        ];
        for (const specifier of preprocessedFileSpecifiers) {
            try {
                assert.strictEqual(await import(specifier), localAuthorityModule);
            } catch (error) {
                throw new Error(
                    `Failed preprocessed file URL ${JSON.stringify(specifier)}: ${error.message}`,
                );
            }
        }
        for (const character of ['\t', '\n', '\r']) {
            assert.strictEqual(
                await import(`file://local${character}host${invalidAuthorityPath}`),
                localAuthorityModule,
            );
        }
        const assertInvalidFileAuthority = async (specifier) => {
            try {
                await import(specifier);
            } catch (error) {
                assert.strictEqual(error && error.name, 'TypeError');
                assert.strictEqual(error && error.message, 'Invalid URL');
                assert.strictEqual(error && error.code, 'ERR_INVALID_URL');
                assert.strictEqual(error && error.input, specifier);
                assert.strictEqual(
                    Object.prototype.propertyIsEnumerable.call(error, 'code'),
                    true,
                );
                assert.strictEqual(
                    Object.prototype.propertyIsEnumerable.call(error, 'input'),
                    true,
                );
                return;
            }
            throw new Error(`Expected invalid file URL authority: ${specifier}`);
        };
        for (const authority of [
            'local%3Ahost',
            'local%23host',
            'local%3Fhost',
            'local%40host',
            'local%20host',
            'local%7Chost',
            'local%09host',
            'local%0Ahost',
            'local%0Dhost',
            '%5B::1%5D',
        ]) {
            await assertInvalidFileAuthority(`file://${authority}${invalidAuthorityPath}`);
        }
        await expectImportRejectsCode(
            ` file://local%09host${invalidAuthorityPath}`,
            'ERR_MODULE_NOT_FOUND',
        );
        for (const specifier of [
            ' https://example.invalid/module.mjs',
            '\thttp://example.invalid/module.mjs',
            '\nhttps://example.invalid/module.mjs',
        ]) {
            await expectImportRejectsCode(specifier, 'ERR_UNSUPPORTED_ESM_URL_SCHEME');
        }
        assert.strictEqual(
            (await import(' data:text/javascript,export default "preprocessed-data" ')).default,
            'preprocessed-data',
        );
        const identityLiteralUrl = pathToFileURL(`${canonicalRoot}/identity-link.mjs`).href +
            '?canonical=identity#fragment';
        const identityEmptyQueryUrl = pathToFileURL(`${canonicalRoot}/identity-link.mjs`).href + '?';
        const identityEmptyHashUrl = pathToFileURL(`${canonicalRoot}/identity-link.mjs`).href + '#';
        const identityEncodedUrl = pathToFileURL(`${canonicalRoot}/identity-link`).href +
            '%2Emjs?canonical=identity#fragment';
        const punctuationLiteralUrl = pathToFileURL(
            `${canonicalRoot}/identity,punct@link.mjs`,
        ).href;
        const punctuationEncodedUrl = punctuationLiteralUrl
            .replace(',', '%2c')
            .replace('@', '%40');
        const suffixRawUrl = pathToFileURL(`${canonicalRoot}/suffix-target.mjs`).href +
            "?apostrophe='&backtick=`#apostrophe='&backtick=`";
        const suffixExpectedUrl = pathToFileURL(`${canonicalRoot}/suffix-target.mjs`).href +
            "?apostrophe=%27&backtick=`#apostrophe='&backtick=%60";
        const caretEncodedUrl = pathToFileURL(`${canonicalRoot}/caret^target.mjs`).href;
        const caretLiteralUrl = caretEncodedUrl.replace('%5E', '^');
        const doubleSlashUrl = pathToFileURL(`${canonicalRoot}/`).href +
            '/double-slash-target.mjs';
        const userRealmUrl = pathToFileURL(`${canonicalRoot}/user-realm-target`).href +
            '%2Emjs?__wasm_rquickjs_loader_realm=user#frag';
        let identityBeforeRegister;
        let identityEmptyQueryBeforeRegister;
        let identityEmptyHashBeforeRegister;
        let identityEncodedBeforeRegister;
        let punctuationLiteralBeforeRegister;
        let punctuationEncodedBeforeRegister;
        let suffixBeforeRegister;
        let caretLiteralBeforeRegister;
        let caretEncodedBeforeRegister;
        let doubleSlashBeforeRegister;
        let userRealmBeforeRegister;
        try {
            process.execArgv.push('--preserve-symlinks');
            identityBeforeRegister = await import(identityLiteralUrl);
            identityEmptyQueryBeforeRegister = await import(identityEmptyQueryUrl);
            identityEmptyHashBeforeRegister = await import(identityEmptyHashUrl);
            identityEncodedBeforeRegister = await import(identityEncodedUrl);
            punctuationLiteralBeforeRegister = await import(punctuationLiteralUrl);
            punctuationEncodedBeforeRegister = await import(punctuationEncodedUrl);
            suffixBeforeRegister = await import(suffixRawUrl);
            caretLiteralBeforeRegister = await import(caretLiteralUrl);
            caretEncodedBeforeRegister = await import(caretEncodedUrl);
            doubleSlashBeforeRegister = await import(doubleSlashUrl);
            userRealmBeforeRegister = await import(userRealmUrl);
        } finally {
            process.execArgv.length = 0;
            for (const arg of originalExecArgv) process.execArgv.push(arg);
        }

        globalThis.__esmCanonicalLoadUrls = [];
        globalThis.__esmCanonicalResolveSpecifiers = [];
        const { register } = await import('node:module');
        const interceptedUrl = 'data:text/javascript,' +
            encodeURIComponent('export default "intercepted";');
        register('data:text/javascript,' + encodeURIComponent([
            `const interceptedUrl = ${JSON.stringify(interceptedUrl)};`,
            'export function resolve(specifier, context, next) {',
            '  if (globalThis.__esmCanonicalResolveSpecifiers) {',
            '    globalThis.__esmCanonicalResolveSpecifiers.push(specifier);',
            '  }',
            '  if (specifier.includes("hook%2Fintercept")) {',
            '    return { url: interceptedUrl, format: "module", shortCircuit: true };',
            '  }',
            '  if (specifier.includes("hook%2Frewrite")) {',
            '    return next("./sub%2Fblocked.mjs", context);',
            '  }',
            '  return next(specifier, context);',
            '}',
            'export function load(url, context, next) {',
            '  if (url.includes("?canonical=")) globalThis.__esmCanonicalLoadUrls.push(url);',
            '  return next(url, context);',
            '}',
        ].join('\n')));

        assert.strictEqual(
            await import(`${defaultEmptyFileUrl}?`),
            defaultEmptyBase,
            'loader empty query',
        );
        assert.strictEqual(
            await import(`${defaultEmptyFileUrl}#`),
            defaultEmptyBase,
            'loader empty fragment',
        );
        assert.strictEqual(
            await import(`${defaultEmptyFileUrl}?#`),
            defaultEmptyBase,
            'loader empty query and fragment',
        );
        assert.strictEqual(
            await import(`${defaultEmptyFileUrl}?query#`),
            defaultQuery,
            'loader empty fragment after query',
        );
        assert.strictEqual(
            await import(`${defaultEmptyFileUrl}?#frag`),
            defaultFragment,
            'loader empty query before fragment',
        );
        assert.deepStrictEqual(
            (await import(`${canonicalRoot}/default-empty-after-parent.mjs`)).default,
            expectedDefaultEmptyParent,
        );
        assert.strictEqual(globalThis.__esmDefaultEmptySuffixEvaluations, 3);
        const defaultSuffixAfterRegister = (
            await import(`${canonicalRoot}/default-suffix-after-parent.mjs`)
        ).default;
        assert.strictEqual(defaultSuffixAfterRegister, defaultSuffixBeforeRegister);
        assert.strictEqual(
            (await import(defaultSuffixCanonicalUrl)).default,
            defaultSuffixBeforeRegister,
        );
        assert.strictEqual(globalThis.__esmDefaultSuffixEvaluations, 1);
        for (const specifier of preprocessedFileSpecifiers) {
            try {
                assert.strictEqual(await import(specifier), localAuthorityModule);
            } catch (error) {
                throw new Error(
                    `Failed loader preprocessed file URL ${JSON.stringify(specifier)}: ${error.message}`,
                );
            }
        }
        for (const character of ['\t', '\n', '\r']) {
            assert.strictEqual(
                await import(`file://local${character}host${invalidAuthorityPath}`),
                localAuthorityModule,
            );
        }
        await assertInvalidFileAuthority(`file://local%3Ehost${invalidAuthorityPath}`);
        await assertInvalidFileAuthority(`file://local%09host${invalidAuthorityPath} `);
        await expectImportRejectsCode(
            ` file://local%09host${invalidAuthorityPath}`,
            'ERR_MODULE_NOT_FOUND',
        );

        const pathExpected = pathToFileURL(`${canonicalRoot}/path-target.mjs`).href +
            '?canonical=path#fragment';
        const pathResult = (await import(`${canonicalRoot}/path-parent.mjs`)).default;
        assert.strictEqual(pathResult, pathExpected);
        assert.strictEqual(globalThis.__esmCanonicalLoadUrls.at(-1), pathExpected);
        assert.ok(globalThis.__esmCanonicalResolveSpecifiers.includes(
            './path-link%2Emjs?canonical=path#fragment',
        ));

        const fileExpected = pathToFileURL(`${canonicalRoot}/file-target.mjs`).href +
            '?canonical=file#fragment';
        const fileParent = pathToFileURL(`${canonicalRoot}/file-parent.mjs`).href;
        const fileResult = (await import(fileParent)).default;
        assert.strictEqual(fileResult, fileExpected);
        assert.strictEqual(globalThis.__esmCanonicalLoadUrls.at(-1), fileExpected);

        assert.strictEqual(
            (await import(`${canonicalRoot}/format-parent.mjs`)).default,
            'realpath-format',
        );
        assert.strictEqual(
            (await import(`${canonicalRoot}/hook-static-parent.mjs`)).default,
            'intercepted',
        );
        assert.strictEqual(
            (await import(`${canonicalRoot}/hook-file-static-parent.mjs`)).default,
            'intercepted',
        );
        await expectImportRejectsCode(
            `${canonicalRoot}/hook-next-parent.mjs`,
            'ERR_INVALID_MODULE_SPECIFIER',
        );
        await expectImportRejectsCode(
            `${canonicalRoot}/hook-file-next-parent.mjs`,
            'ERR_INVALID_MODULE_SPECIFIER',
        );
        assert.strictEqual(
            (await import(`${canonicalRoot}/dot-cancel-parent.mjs`)).default,
            'dot-cancelled',
        );

        try {
            process.execArgv.push('--preserve-symlinks');
            const preserveExpected = pathToFileURL(`${canonicalRoot}/preserve-link`).href +
                '%2Emjs?canonical=preserve#fragment';
            const preserveResult = (await import(`${canonicalRoot}/preserve-parent.mjs`)).default;
            assert.strictEqual(preserveResult, preserveExpected);
            assert.strictEqual(globalThis.__esmCanonicalLoadUrls.at(-1), preserveExpected);
            const identityAfterRegister = await import(identityLiteralUrl);
            assert.strictEqual(identityAfterRegister, identityBeforeRegister);
            assert.strictEqual(
                await import(identityEmptyQueryUrl),
                identityEmptyQueryBeforeRegister,
            );
            assert.strictEqual(
                await import(identityEmptyHashUrl),
                identityEmptyHashBeforeRegister,
            );
            assert.strictEqual(identityEmptyQueryBeforeRegister.default.url, identityEmptyQueryUrl);
            assert.strictEqual(identityEmptyHashBeforeRegister.default.url, identityEmptyHashUrl);
            assert.strictEqual(identityEncodedBeforeRegister.default.relativeChild, 'relative-child');
            assert.strictEqual(identityEncodedBeforeRegister.default.bareChild, 'bare-child');
            assert.strictEqual(globalThis.__esmPreservedIdentityEvaluations, 4);
            const encodedIdentity = await import(identityEncodedUrl);
            assert.notStrictEqual(encodedIdentity, identityBeforeRegister);
            assert.strictEqual(encodedIdentity, identityEncodedBeforeRegister);
            assert.strictEqual(encodedIdentity.default.evaluation, 4);
            assert.strictEqual(encodedIdentity.default.url, identityEncodedUrl);
            assert.strictEqual(await import(identityEncodedUrl), encodedIdentity);
            assert.strictEqual(globalThis.__esmPreservedIdentityEvaluations, 4);
            assert.strictEqual(
                await import(punctuationLiteralUrl),
                punctuationLiteralBeforeRegister,
            );
            assert.strictEqual(
                await import(punctuationEncodedUrl),
                punctuationEncodedBeforeRegister,
            );
            assert.notStrictEqual(
                punctuationLiteralBeforeRegister,
                punctuationEncodedBeforeRegister,
            );
            assert.strictEqual(punctuationLiteralBeforeRegister.default.evaluation, 1);
            assert.strictEqual(punctuationLiteralBeforeRegister.default.url, punctuationLiteralUrl);
            assert.strictEqual(punctuationEncodedBeforeRegister.default.evaluation, 2);
            assert.strictEqual(punctuationEncodedBeforeRegister.default.url, punctuationEncodedUrl);
            assert.strictEqual(globalThis.__esmPunctuationIdentityEvaluations, 2);
            assert.strictEqual(suffixBeforeRegister.default.url, suffixExpectedUrl);
            assert.strictEqual(suffixBeforeRegister.default.evaluation, 1);
            assert.strictEqual(await import(suffixRawUrl), suffixBeforeRegister);
            assert.strictEqual(await import(suffixExpectedUrl), suffixBeforeRegister);
            assert.strictEqual(globalThis.__esmSuffixIdentityEvaluations, 1);
            assert.notStrictEqual(caretLiteralBeforeRegister, caretEncodedBeforeRegister);
            assert.strictEqual(caretLiteralBeforeRegister.default.evaluation, 1);
            assert.strictEqual(caretLiteralBeforeRegister.default.url, caretLiteralUrl);
            assert.strictEqual(caretEncodedBeforeRegister.default.evaluation, 2);
            assert.strictEqual(caretEncodedBeforeRegister.default.url, caretEncodedUrl);
            assert.strictEqual(await import(caretLiteralUrl), caretLiteralBeforeRegister);
            assert.strictEqual(await import(caretEncodedUrl), caretEncodedBeforeRegister);
            assert.strictEqual(globalThis.__esmCaretIdentityEvaluations, 2);
            assert.strictEqual(await import(doubleSlashUrl), doubleSlashBeforeRegister);
            assert.strictEqual(doubleSlashBeforeRegister.default.url, doubleSlashUrl);
            assert.strictEqual(doubleSlashBeforeRegister.default.evaluation, 1);
            assert.strictEqual(globalThis.__esmDoubleSlashIdentityEvaluations, 1);
            assert.strictEqual(await import(userRealmUrl), userRealmBeforeRegister);
            assert.strictEqual(userRealmBeforeRegister.default.url, userRealmUrl);
            assert.strictEqual(userRealmBeforeRegister.default.child, 'user-child');
            assert.strictEqual(userRealmBeforeRegister.default.evaluation, 1);
            assert.strictEqual(globalThis.__esmUserRealmIdentityEvaluations, 1);
            const preserveCjsUrl = pathToFileURL(
                `${canonicalRoot}/preserve-format`,
            ).href + '%2Ecjs';
            const preserveCjs = await import(preserveCjsUrl);
            assert.strictEqual(preserveCjs.default.named, 'preserve-cjs');
            assert.strictEqual(preserveCjs.named, 'preserve-cjs');
            assert.strictEqual(await import(preserveCjsUrl), preserveCjs);
            const preserveEsmUrl = pathToFileURL(
                `${canonicalRoot}/preserve-esm`,
            ).href + '%2Ecjs';
            const preserveEsm = await import(preserveEsmUrl);
            assert.strictEqual(preserveEsm.default, 'preserve-esm');
            assert.strictEqual(preserveEsm.named, 'preserve-esm');
            const preserveJsonUrl = pathToFileURL(
                `${canonicalRoot}/preserve-format`,
            ).href + '%2Ejson';
            fs.writeFileSync(
                `${canonicalRoot}/preserve-json-parent.mjs`,
                `import value from ${JSON.stringify(preserveJsonUrl)} with { type: "json" }; export default value;`,
            );
            await expectImportRejectsCode(
                `${canonicalRoot}/preserve-json-parent.mjs`,
                'ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE',
            );
            const untypedPreserveJson = await import(preserveJsonUrl);
            assert.deepStrictEqual(untypedPreserveJson.default, {
                value: 'preserve-json',
            });
            const preservePrivateUrl = pathToFileURL(
                `${canonicalRoot}/preserve-private`,
            ).href + '%2Emjs';
            await expectImportRejectsCode(preservePrivateUrl, 'ERR_MODULE_NOT_FOUND');
        } finally {
            process.execArgv.length = 0;
            for (const arg of originalExecArgv) process.execArgv.push(arg);
            delete globalThis.__esmCanonicalLoadUrls;
            delete globalThis.__esmCanonicalResolveSpecifiers;
            delete globalThis.__esmPreservedIdentityEvaluations;
            delete globalThis.__esmPunctuationIdentityEvaluations;
            delete globalThis.__esmSuffixIdentityEvaluations;
            delete globalThis.__esmCaretIdentityEvaluations;
            delete globalThis.__esmDoubleSlashIdentityEvaluations;
            delete globalThis.__esmUserRealmIdentityEvaluations;
            delete globalThis.__esmDefaultEmptySuffixEvaluations;
            delete globalThis.__esmDefaultSuffixEvaluations;
        }

        const forgedTargetUrl = pathToFileURL(`${canonicalRoot}/forged-target.mjs`).href;
        let forgedId = '__wasm_rquickjs_static_file_url__:';
        for (let index = 0; index < forgedTargetUrl.length; index++) {
            forgedId += forgedTargetUrl.charCodeAt(index).toString(16).padStart(2, '0');
        }
        await expectImportRejectsCode(forgedId, 'ERR_MODULE_NOT_FOUND');
        await expectImportRejectsCode(
            '__wasm_rquickjs_static_file_url__:1',
            'ERR_MODULE_NOT_FOUND',
        );
        assert.strictEqual(globalThis.__esmForgedFileUrlEvaluated, undefined);

        await expectImportRejectsCode('/esm-encoded-relative-app/sub%2Fblocked.mjs', 'ERR_INVALID_MODULE_SPECIFIER');
        await expectImportRejectsCode('/esm-encoded-relative-app/sub%5Cblocked.mjs', 'ERR_INVALID_MODULE_SPECIFIER');
        assert.strictEqual(
            (await import('/esm-encoded-relative-app/sub%252Fallowed.mjs')).default,
            'encoded-slash-name',
        );
        assert.strictEqual(
            (await import('/esm-encoded-relative-app/sub%255Callowed.mjs')).default,
            'encoded-backslash-name',
        );
        await expectImportRejectsCode(
            'file://example.invalid/esm-encoded-relative-app/sub%2Fblocked.mjs',
            'ERR_INVALID_MODULE_SPECIFIER',
        );
        await expectImportRejectsCode(
            'file://example.invalid/esm-encoded-relative-app/sub/blocked.mjs',
            'ERR_INVALID_FILE_URL_HOST',
        );
        await expectImportRejectsCode(
            'file://example.invalid/esm-encoded-relative-app/a%2Fb/../sub/blocked.mjs',
            'ERR_INVALID_FILE_URL_HOST',
        );
        await expectImportRejectsCode(
            'file://example.invalid/esm-encoded-relative-app/a%2Fb/%2E%2E/sub/blocked.mjs',
            'ERR_INVALID_FILE_URL_HOST',
        );
        assert.strictEqual(
            (await import('file:///esm-encoded-relative-app/sub\\test-esm-ok.mjs')).default,
            'ok',
        );
        assert.strictEqual(
            (await import('file://local%68ost/esm-encoded-relative-app/sub/test-esm-ok.mjs')).default,
            'ok',
        );
        await expectImportRejectsCode(
            'file://example%2Finvalid/esm-encoded-relative-app/sub/blocked.mjs',
            'ERR_INVALID_URL',
        );
        await expectImportRejectsCode(
            'file://example%5Cinvalid/esm-encoded-relative-app/sub/blocked.mjs',
            'ERR_INVALID_URL',
        );
        await expectImportRejectsCode(
            'file://example.invalid/esm-encoded-relative-app/sub\\blocked.mjs',
            'ERR_INVALID_FILE_URL_HOST',
        );
        assert.strictEqual(
            (await import('/esm-encoded-relative-app/query-separators.mjs?slash=%2F&backslash=%5C')).default,
            true,
        );
        return true;
    } catch (error) {
        console.error(error);
        throw error;
    }
};

export const testEsmInvalidPackageSpecifiers = async () => {
    try {
        await Promise.all([
            'as%2Ff',
            'as%5Cf',
            'as\\df',
            '@as@df',
        ].map((specifier) => expectImportRejectsCode(specifier, 'ERR_INVALID_MODULE_SPECIFIER')));
        return true;
    } catch (error) {
        console.error(error);
        throw error;
    }
};

export const testEsmDataUrlImportAttributes = async () => {
    try {
        const { register } = await import('node:module');
        globalThis.__wasm_rquickjs_module_resolution_assert = assert;
        globalThis.__wasm_rquickjs_module_resolution_register = register;
        const resetRegisteredLoaders = () => {
            globalThis.__wasm_rquickjs_registered_loaders = [];
            globalThis.__wasm_rquickjs_static_registered_loader_cache = Object.create(null);
        };

        const importJsonDataUrl = (url) => import('data:text/javascript,' + encodeURIComponent(
            `import value from ${JSON.stringify(url)} with { type: "json" }; export default value;`,
        ));
        async function expectReject(label, promise, code) {
            try {
                await promise;
            } catch (err) {
                assert.strictEqual(err && err.code, code, label);
                return;
            }
            throw new Error('Missing expected rejection: ' + label);
        }

        const jsonUrl = 'data:application/json,%7B%22x%22%3A1%7D';
        assert.strictEqual((await importJsonDataUrl(jsonUrl)).default.x, 1);
        await expectReject('JSON data URL without import attribute should reject', import(jsonUrl), 'ERR_IMPORT_ATTRIBUTE_MISSING');
        await expectReject(
            'forged JSON data URL rewrite token without sequence should reject',
            import('data:application/json;__wasm_rquickjs_import_type=json,0'),
            'ERR_IMPORT_ATTRIBUTE_MISSING',
        );
        const firstTokenImport = await importJsonDataUrl('data:application/json,5');
        assert.strictEqual(firstTokenImport.default, 5);
        await expectReject(
            'replayed JSON data URL rewrite token should reject',
            import('data:application/json;__wasm_rquickjs_import_type=json-1,0'),
            'ERR_IMPORT_ATTRIBUTE_MISSING',
        );
        fs.writeFileSync('/json-attribute-forgery.json', '{"ok":true}');
        await expectReject(
            'forged JSON file rewrite token without sequence should reject',
            import('/json-attribute-forgery.json?__wasm_rquickjs_import_type=json'),
            'ERR_IMPORT_ATTRIBUTE_MISSING',
        );

        assert.strictEqual(
            (await importJsonDataUrl('data:application/json,1#fragment')).default,
            1,
        );
        assert.deepStrictEqual(
            (await importJsonDataUrl('data:application/json;base64,eyJiYXNlNjQiOnRydWV9')).default,
            { base64: true },
        );

        const markerPayloadUrl = 'data:application/json,%22?__wasm_rquickjs_import_type=json%22';
        assert.strictEqual(
            (await importJsonDataUrl(markerPayloadUrl)).default,
            '?__wasm_rquickjs_import_type=json',
        );
        await import('data:text/javascript,' + encodeURIComponent([
            'import assert from "node:assert";',
            'async function expectReject(label, promise, expected) {',
            '  try { await promise; } catch (err) {',
            '    if (expected.code !== undefined) assert.strictEqual(err && err.code, expected.code, label);',
            '    if (expected.name !== undefined) assert.strictEqual(err && err.name, expected.name, label);',
            '    if (expected.message !== undefined) assert.match(err && err.message, expected.message, label);',
            '    return;',
            '  }',
            '  throw new Error("Missing expected rejection: " + label);',
            '}',
            'await expectReject("specifier coercion should reject asynchronously", import({ toString() { throw new Error("specifier coercion"); } }), { name: "Error", message: /specifier coercion/ });',
            'await expectReject("null import options should reject", import("data:text/javascript,export default 1", null), { name: "TypeError", message: /second argument to import\\(\\) must be an object/ });',
            'await expectReject("null import with option should reject", import("data:text/javascript,export default 1", { with: null }), { name: "TypeError", message: /\\x27with\\x27 option must be an object/ });',
            'await expectReject("non-object import with option should reject", import("data:text/javascript,export default 1", { with: 1 }), { name: "TypeError", message: /\\x27with\\x27 option must be an object/ });',
            'await expectReject("non-string import attribute type should reject", import("data:text/javascript,export default 1", { with: { type: 1 } }), { name: "TypeError", message: /Import attribute value must be a string/ });',
            'await expectReject("CSS import attribute for JS should reject", import("data:text/javascript,export default 1", { with: { type: "css" } }), { code: "ERR_IMPORT_ATTRIBUTE_UNSUPPORTED" });',
            'await expectReject("unsupported extra key for fresh JS URL should reject before type incompatibility", import("data:text/javascript,export default 1#fresh-extra", { with: { type: "json", other: "unsupported" } }), { code: "ERR_IMPORT_ATTRIBUTE_UNSUPPORTED" });',
            'const cachedTypeErrorUrl = "data:text/javascript,export default 1#cached-type-error";',
            'await expectReject("initial JS URL type mismatch should reject as incompatible", import(cachedTypeErrorUrl, { with: { type: "json" } }), { code: "ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE" });',
            // Node 26 validates attributes before caching a load, so a failed import is not reused.
            'await expectReject("same JS URL with unsupported extra key should revalidate attributes", import(cachedTypeErrorUrl, { with: { type: "json", other: "unsupported" } }), { code: "ERR_IMPORT_ATTRIBUTE_UNSUPPORTED" });',
            'await expectReject("same JS URL type mismatch should still reject as incompatible", import(cachedTypeErrorUrl, { with: { type: "json" } }), { code: "ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE" });',
            'await expectReject("CSS import attribute for JSON should reject", import("data:application/json,1", { with: { type: "css" } }), { code: "ERR_IMPORT_ATTRIBUTE_UNSUPPORTED" });',
            'const obj = { import(value) { return ["method", value]; } };',
            'assert.deepStrictEqual(obj.import("not-a-module", { with: { type: "json" } }), ["method", "not-a-module"]);',
            'const ignored = "import value from \\"/comment-json-token.json\\" with { type: \\"json\\" };";',
            '// import value from "/comment-json-token.json" with { type: "json" };',
            'let withGets = 0;',
            'let ownKeys = 0;',
            'let typeGets = 0;',
            'const attrs = new Proxy({ type: "json" }, {',
            '  ownKeys(target) { ownKeys++; return Reflect.ownKeys(target); },',
            '  getOwnPropertyDescriptor(target, prop) { return Reflect.getOwnPropertyDescriptor(target, prop); },',
            '  get(target, prop, receiver) {',
            '    if (prop === "type") typeGets++;',
            '    return Reflect.get(target, prop, receiver);',
            '  },',
            '});',
            'const optionsProxy = new Proxy({}, {',
            '  get(_target, prop) {',
            '    if (prop === "with") withGets++;',
            '    return prop === "with" ? attrs : undefined;',
            '  },',
            '});',
            'assert.strictEqual((await import("data:application/json,9", optionsProxy)).default, 9);',
            'assert.deepStrictEqual({ withGets, ownKeys, typeGets }, { withGets: 1, ownKeys: 1, typeGets: 1 });',
        ].join('\n')));
        await expectReject(
            'late static JSON rewrite token should not authorize future file import',
            import('data:text/javascript,' + encodeURIComponent(
                'import value from "/late-json-token.json" with { type: "json" }; export default value;',
            )),
            'ERR_MODULE_NOT_FOUND',
        );
        fs.writeFileSync('/late-json-token.json', '{"late":true}');
        for (let token = 1; token <= 100; token++) {
            await expectReject(
                'late JSON rewrite token replay should reject',
                import(`/late-json-token.json?__wasm_rquickjs_import_type=json-${token}`),
                'ERR_IMPORT_ATTRIBUTE_MISSING',
            );
        }
        fs.writeFileSync('/comment-json-token.json', '{"comment":true}');
        for (let token = 1; token <= 100; token++) {
            await expectReject(
                'commented JSON rewrite token should not authorize import',
                import(`/comment-json-token.json?__wasm_rquickjs_import_type=json-${token}`),
                'ERR_IMPORT_ATTRIBUTE_MISSING',
            );
        }
        fs.writeFileSync('/static-non-string-attr.js', 'export default 1;');
        let staticNonStringRejected = false;
        try {
            await import('data:text/javascript,' + encodeURIComponent(
                'import value from "/static-non-string-attr.js" with { type: 1 }; export default value;',
            ));
        } catch (err) {
            assert.strictEqual(err && err.name, 'SyntaxError', 'static non-string import attribute should reject');
            staticNonStringRejected = true;
        }
        if (!staticNonStringRejected) {
            throw new Error('Missing expected rejection: static non-string import attribute should reject');
        }
        fs.mkdirSync('/json-pkg-attrs-app/node_modules/json-pkg', { recursive: true });
        fs.writeFileSync(
            '/json-pkg-attrs-app/node_modules/json-pkg/package.json',
            JSON.stringify({ exports: './data.json' }),
        );
        fs.writeFileSync('/json-pkg-attrs-app/node_modules/json-pkg/data.json', '{"pkg":true}');
        fs.mkdirSync('/json-pkg-attrs-app/node_modules/js-pkg', { recursive: true });
        fs.writeFileSync(
            '/json-pkg-attrs-app/node_modules/js-pkg/package.json',
            JSON.stringify({ exports: './index.mjs' }),
        );
        fs.writeFileSync('/json-pkg-attrs-app/node_modules/js-pkg/index.mjs', 'export default { js: true };');
        fs.writeFileSync(
            '/json-pkg-attrs-app/main.mjs',
            'import value from "json-pkg" with { type: "json" }; export default value;',
        );
        assert.deepStrictEqual((await import('/json-pkg-attrs-app/main.mjs')).default, { pkg: true });
        fs.writeFileSync(
            '/json-pkg-attrs-app/commented-static.mjs',
            [
                'import /* after import */ value from /* before specifier */ "json-pkg" /* before with */ with /* before attrs */ { type: "json" };',
                'export default value;',
            ].join('\n'),
        );
        assert.deepStrictEqual((await import('/json-pkg-attrs-app/commented-static.mjs')).default, { pkg: true });
        fs.writeFileSync(
            '/json-pkg-attrs-app/commented-after-with.mjs',
            [
                'import value from "json-pkg" with { type: "json" } // keep newline',
                '(globalThis.__moduleSyntaxImportAttributeTrailingComment = value);',
                'export default globalThis.__moduleSyntaxImportAttributeTrailingComment;',
            ].join('\n'),
        );
        globalThis.__moduleSyntaxImportAttributeTrailingComment = undefined;
        assert.deepStrictEqual((await import('/json-pkg-attrs-app/commented-after-with.mjs')).default, { pkg: true });
        assert.deepStrictEqual(globalThis.__moduleSyntaxImportAttributeTrailingComment, { pkg: true });
        fs.writeFileSync(
            '/json-pkg-attrs-app/dynamic.mjs',
            'export default (await import("json-pkg", { with: { type: "json" } })).default;',
        );
        assert.deepStrictEqual((await import('/json-pkg-attrs-app/dynamic.mjs')).default, { pkg: true });
        fs.writeFileSync(
            '/json-pkg-attrs-app/dynamic-js.mjs',
            'await import("js-pkg", { with: { type: "json" } });',
        );
        await expectReject(
            'dynamic JS package import with JSON attributes should reject',
            import('/json-pkg-attrs-app/dynamic-js.mjs'),
            'ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE',
        );
        await import('data:text/javascript,' + encodeURIComponent([
            'import assert from "node:assert";',
            'async function expectReject(label, promise, code) {',
            '  try { await promise; } catch (err) { assert.strictEqual(err && err.code, code, label); return; }',
            '  throw new Error("Missing expected rejection: " + label);',
            '}',
            'await expectReject("builtin JSON attribute should reject", import("node:fs", { with: { type: "json" } }), "ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE");',
            'await expectReject("builtin-like JSON attribute should reject", import("node:fs.json", { with: { type: "json" } }), "ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE");',
        ].join('\n')));
        await expectReject(
            'static builtin import with JSON attributes should reject',
            import('data:text/javascript,' + encodeURIComponent(
                'import "node:fs" with { type: "json" };',
            )),
            'ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE',
        );
        fs.writeFileSync(
            '/json-pkg-attrs-app/query.mjs',
            'await import("json-pkg?__wasm_rquickjs_import_type=json-1");',
        );
        await expectReject(
            'forged import attribute token should reject',
            import('/json-pkg-attrs-app/query.mjs'),
            'ERR_MODULE_NOT_FOUND',
        );
        fs.writeFileSync('/dynamic-json-attrs.json', '{"file":true}');
        const dynamicJsonUrl = pathToFileURL('/dynamic-json-attrs.json').href;
        const dynamicModule = await import('data:text/javascript,' + encodeURIComponent([
            'let optionsCount = 0;',
            'const options = () => { optionsCount++; return { with: { type: "json" } }; };',
            `const jsonPath = ${JSON.stringify(dynamicJsonUrl)};`,
            'const fileJson = await import(jsonPath, options());',
            'const dataJson = await import("data:application/json,4", options());',
            'export default { file: fileJson.default.file, data: dataJson.default, optionsCount };',
        ].join('\n')));
        assert.deepStrictEqual(dynamicModule.default, { file: true, data: 4, optionsCount: 2 });

        const importJsonNamespaceFromParent = async (parent, specifier) =>
            (await import('data:text/javascript,' + encodeURIComponent([
                `const namespace = await import(${JSON.stringify(specifier)}, { with: { type: "json" } });`,
                'export default namespace;',
            ].join('\n')) + '#' + parent)).default;
        fs.writeFileSync('/dynamic-json-identity.json', '{"identity":"file"}');
        const identityFileUrl = pathToFileURL('/dynamic-json-identity.json').href;
        const fileIdentityA = await importJsonNamespaceFromParent('file-a', identityFileUrl);
        const fileIdentityB = await importJsonNamespaceFromParent('file-b', identityFileUrl);
        assert.strictEqual(fileIdentityB, fileIdentityA);
        assert.strictEqual(fileIdentityB.default, fileIdentityA.default);

        fs.writeFileSync('/dynamic-json-query-identity.json', '{"identity":"query"}');
        const identityQueryUrl = pathToFileURL('/dynamic-json-query-identity.json').href + '?cache=1';
        const queryIdentityA = await importJsonNamespaceFromParent('query-a', identityQueryUrl);
        const queryIdentityB = await importJsonNamespaceFromParent('query-b', identityQueryUrl);
        assert.strictEqual(queryIdentityB, queryIdentityA);
        assert.strictEqual(queryIdentityB.default, queryIdentityA.default);

        const identityDataUrl = 'data:application/json,%7B%22identity%22%3A%22data%22%7D';
        const dataIdentityA = await importJsonNamespaceFromParent('data-a', identityDataUrl);
        const dataIdentityB = await importJsonNamespaceFromParent('data-b', identityDataUrl);
        assert.strictEqual(dataIdentityB, dataIdentityA);
        assert.strictEqual(dataIdentityB.default, dataIdentityA.default);

        fs.mkdirSync('/dynamic-warning-root/node_modules/dynamic-warning-pkg', { recursive: true });
        fs.writeFileSync(
            '/dynamic-warning-root/node_modules/dynamic-warning-pkg/package.json',
            JSON.stringify({ type: 'module' }),
        );
        fs.writeFileSync(
            '/dynamic-warning-root/node_modules/dynamic-warning-pkg/index.js',
            'export const value = "warning-package";',
        );
        for (const parent of ['a', 'b', 'c']) {
            fs.mkdirSync(`/dynamic-warning-root/${parent}`, { recursive: true });
            fs.writeFileSync(
                `/dynamic-warning-root/${parent}/main.mjs`,
                [
                    ...(parent === 'c' ? ['const subpath = await import("dynamic-warning-pkg/index.js");'] : []),
                    'const first = await import("dynamic-warning-pkg");',
                    'const second = await import("dynamic-warning-pkg");',
                    `export default { same: ${parent === 'c' ? 'subpath === first && ' : ''}first === second, value: first.value };`,
                ].join('\n'),
            );
        }
        const dynamicPackageWarnings = [];
        const onDynamicPackageWarning = (warning) => {
            if (warning.code === 'DEP0151' && warning.message.includes('dynamic-warning-pkg')) {
                dynamicPackageWarnings.push(warning);
            }
        };
        process.on('warning', onDynamicPackageWarning);
        try {
            for (const parent of ['a', 'b', 'c']) {
                assert.deepStrictEqual(
                    (await import(`/dynamic-warning-root/${parent}/main.mjs`)).default,
                    { same: true, value: 'warning-package' },
                );
            }
            await new Promise((resolve) => process.nextTick(resolve));
        } finally {
            process.removeListener('warning', onDynamicPackageWarning);
        }
        assert.strictEqual(dynamicPackageWarnings.length, 3);
        for (const parent of ['a', 'b', 'c']) {
            assert.ok(dynamicPackageWarnings.some(
                (warning) => warning.message.includes(`/dynamic-warning-root/${parent}/main.mjs`),
            ));
        }

        for (const [parent, value] of [['a', 'nested-a'], ['b', 'nested-b']]) {
            const root = `/dynamic-parent-${parent}`;
            fs.mkdirSync(`${root}/node_modules/dep`, { recursive: true });
            fs.writeFileSync(
                `${root}/node_modules/dep/package.json`,
                JSON.stringify({ type: 'module', exports: './index.mjs' }),
            );
            fs.writeFileSync(
                `${root}/node_modules/dep/index.mjs`,
                `globalThis.__dynamicParentEval${parent.toUpperCase()} = ` +
                    `(globalThis.__dynamicParentEval${parent.toUpperCase()} || 0) + 1; ` +
                    `export const value = ${JSON.stringify(value)};`,
            );
            fs.writeFileSync(
                `${root}/main.mjs`,
                'export default await import("dep");',
            );
        }
        const nestedBareA = (await import('/dynamic-parent-a/main.mjs')).default;
        const nestedBareB = (await import('/dynamic-parent-b/main.mjs')).default;
        assert.strictEqual(nestedBareA.value, 'nested-a');
        assert.strictEqual(nestedBareB.value, 'nested-b');
        assert.notStrictEqual(nestedBareB, nestedBareA);
        assert.strictEqual(globalThis.__dynamicParentEvalA, 1);
        assert.strictEqual(globalThis.__dynamicParentEvalB, 1);
        delete globalThis.__dynamicParentEvalA;
        delete globalThis.__dynamicParentEvalB;

        for (const [parent, value] of [['a', 'imports-a'], ['b', 'imports-b']]) {
            const root = `/dynamic-imports-${parent}`;
            fs.mkdirSync(root, { recursive: true });
            fs.writeFileSync(
                `${root}/package.json`,
                JSON.stringify({ type: 'module', imports: { '#util': './util.mjs' } }),
            );
            fs.writeFileSync(`${root}/util.mjs`, `export const value = ${JSON.stringify(value)};`);
            fs.writeFileSync(`${root}/main.mjs`, 'export default await import("#util");');
        }
        const packageImportA = (await import('/dynamic-imports-a/main.mjs')).default;
        const packageImportB = (await import('/dynamic-imports-b/main.mjs')).default;
        assert.strictEqual(packageImportA.value, 'imports-a');
        assert.strictEqual(packageImportB.value, 'imports-b');
        assert.notStrictEqual(packageImportB, packageImportA);

        fs.mkdirSync('/dynamic-shared-json/node_modules/json-pkg', { recursive: true });
        fs.mkdirSync('/dynamic-shared-json/a', { recursive: true });
        fs.mkdirSync('/dynamic-shared-json/b', { recursive: true });
        fs.writeFileSync(
            '/dynamic-shared-json/node_modules/json-pkg/package.json',
            JSON.stringify({ exports: './data.json' }),
        );
        fs.writeFileSync(
            '/dynamic-shared-json/node_modules/json-pkg/data.json',
            '{"identity":"bare-json"}',
        );
        for (const parent of ['a', 'b']) {
            fs.writeFileSync(
                `/dynamic-shared-json/${parent}/main.mjs`,
                'export default await import("json-pkg", { with: { type: "json" } });',
            );
        }
        const bareJsonA = (await import('/dynamic-shared-json/a/main.mjs')).default;
        const bareJsonB = (await import('/dynamic-shared-json/b/main.mjs')).default;
        assert.strictEqual(bareJsonB, bareJsonA);
        assert.strictEqual(bareJsonB.default, bareJsonA.default);

        fs.mkdirSync('/dynamic-mock-parent/node_modules/mock-pkg', { recursive: true });
        fs.writeFileSync(
            '/dynamic-mock-parent/node_modules/mock-pkg/package.json',
            JSON.stringify({ type: 'module', exports: './index.mjs' }),
        );
        fs.writeFileSync(
            '/dynamic-mock-parent/node_modules/mock-pkg/index.mjs',
            'export const value = "real";',
        );
        fs.writeFileSync('/dynamic-mock-parent/main.mjs', [
            'import { mock } from "node:test";',
            'const handle = mock.module("mock-pkg", { namedExports: { value: "mocked" } });',
            'const mocked = await import("mock-pkg");',
            'handle.restore();',
            'const real = await import("mock-pkg");',
            'export default { mocked: mocked.value, real: real.value };',
        ].join('\n'));
        assert.deepStrictEqual(
            (await import('/dynamic-mock-parent/main.mjs')).default,
            { mocked: 'mocked', real: 'real' },
        );

        fs.unlinkSync('/dynamic-json-identity.json');
        fs.unlinkSync('/dynamic-json-query-identity.json');
        await expectReject(
            'new JSON parent should revalidate a removed file',
            importJsonNamespaceFromParent('file-missing', identityFileUrl),
            'ERR_MODULE_NOT_FOUND',
        );
        fs.mkdirSync('/dynamic-relative-visit/nested', { recursive: true });
        fs.writeFileSync('/dynamic-relative-visit/target.mjs', 'export const value = "relative-visit";');
        fs.writeFileSync(
            '/dynamic-relative-visit/main.mjs',
            [
                'import fs from "node:fs";',
                'const first = await import("./target.mjs");',
                'fs.unlinkSync("/dynamic-relative-visit/target.mjs");',
                'let rejectionCode;',
                'try {',
                '  await import("./nested/../target.mjs");',
                '} catch (error) {',
                '  rejectionCode = error && error.code;',
                '}',
                'export default { value: first.value, rejectionCode };',
            ].join('\n'),
        );
        assert.deepStrictEqual(
            (await import('/dynamic-relative-visit/main.mjs')).default,
            { value: 'relative-visit', rejectionCode: 'ERR_MODULE_NOT_FOUND' },
        );
        fs.mkdirSync('/dynamic-json-relative-app', { recursive: true });
        fs.writeFileSync('/dynamic-json-relative-app/data.json', '{"relative":true}');
        fs.writeFileSync(
            '/dynamic-json-relative-app/main.mjs',
            [
                'import staticValue from "./data.json" with { type: "json" };',
                'const dynamicValue = await import("./data.json", { with: { type: "json" } });',
                'export default { staticValue, dynamicValue: dynamicValue.default, same: staticValue === dynamicValue.default };',
            ].join('\n'),
        );
        assert.deepStrictEqual(
            (await import('/dynamic-json-relative-app/main.mjs')).default,
            {
                staticValue: { relative: true },
                dynamicValue: { relative: true },
                same: true,
            },
        );
        fs.writeFileSync(
            '/dynamic-json-relative-app/object-specifier.mjs',
            [
                'const specifier = { toString() { return "./data.json"; } };',
                'export default (await import(specifier, { with: { type: "json" } })).default;',
            ].join('\n'),
        );
        assert.deepStrictEqual(
            (await import('/dynamic-json-relative-app/object-specifier.mjs')).default,
            { relative: true },
        );
        let malformedJsonRejected = false;
        try {
            await import('data:text/javascript,' + encodeURIComponent(
                'import value from "data:application/json;foo=%22test,%22,0" with { type: "json" }; export default value;',
            ));
        } catch (err) {
            assert.strictEqual(err && err.name, 'SyntaxError', 'malformed JSON data URL should reject');
            assert.match(err && err.message, /Unterminated string in JSON at position 3/, 'malformed JSON data URL should reject');
            malformedJsonRejected = true;
        }
        if (!malformedJsonRejected) {
            throw new Error('Missing expected rejection: malformed JSON data URL should reject');
        }
        fs.writeFileSync('/dynamic-json-relative-app/assertionless.json', '{"ofLife":42}');
        const assertionlessJsonUrl = pathToFileURL('/dynamic-json-relative-app/assertionless.json').href;
        const assertionlessJsonQueryUrl = `${assertionlessJsonUrl}?cache#frag`;
        globalThis.__assertionlessJsonEnabled = true;
        await import('data:text/javascript,' + encodeURIComponent([
            'const assert = globalThis.__wasm_rquickjs_module_resolution_assert;',
            'const register = globalThis.__wasm_rquickjs_module_resolution_register;',
            'globalThis.__assertionlessJsonSeen = [];',
            'function resolve(specifier, context, next) {',
            '  const noType = context.importAttributes.type == null;',
            '  context.importAttributes.type = "whatever";',
            '  const result = next(specifier, context);',
            '  const finish = (result) => {',
            '  const resultUrl = String(result.url);',
            '  let pathname = "";',
            '  try { pathname = new URL(resultUrl, resultUrl.startsWith("/") ? "file:///" : context.parentURL).pathname; } catch (_) {}',
            '  if (globalThis.__assertionlessJsonEnabled !== false && noType && (pathname.endsWith("/assertionless.json") || (resultUrl.startsWith("data:application/json") && resultUrl.includes("ofLife")))) {',
            '    result.importAttributes = Object.assign({}, result.importAttributes || context.importAttributes, { type: "json" });',
            '  }',
            '  globalThis.__assertionlessJsonSeen.push({ specifier, url: result.url, contextImportAttributes: context.importAttributes, resultImportAttributes: result.importAttributes });',
            '  return result;',
            '  };',
            '  return result && typeof result.then === "function" ? result.then(finish) : finish(result);',
            '}',
            'register("data:text/javascript," + encodeURIComponent("export " + resolve));',
            'const [filePlain, fileTyped] = await Promise.all([',
            `  import(${JSON.stringify(assertionlessJsonUrl)}),`,
            `  import(${JSON.stringify(assertionlessJsonUrl)}, { with: { type: "json" } }),`,
            ']);',
            'assert.strictEqual(filePlain, fileTyped, JSON.stringify(globalThis.__assertionlessJsonSeen));',
            'assert.strictEqual(filePlain.default, fileTyped.default, JSON.stringify(globalThis.__assertionlessJsonSeen));',
            'assert.deepStrictEqual(filePlain.default, { ofLife: 42 });',
            `const filePlainAgain = await import(${JSON.stringify(assertionlessJsonUrl)});`,
            `const fileTypedAgain = await import(${JSON.stringify(assertionlessJsonUrl)}, { with: { type: "json" } });`,
            'assert.strictEqual(filePlainAgain, filePlain);',
            'assert.strictEqual(fileTypedAgain, filePlain);',
            'const [queryPlain, queryTyped] = await Promise.all([',
            `  import(${JSON.stringify(assertionlessJsonQueryUrl)}),`,
            `  import(${JSON.stringify(assertionlessJsonQueryUrl)}, { with: { type: "json" } }),`,
            ']);',
            'assert.strictEqual(queryPlain, queryTyped);',
            'assert.deepStrictEqual(queryPlain.default, { ofLife: 42 });',
            'const dataPlain = await import("data:application/json,{%22ofLife%22:42}");',
            'const dataTyped = await import("data:application/json,{%22ofLife%22:42}", { with: { type: "json" } });',
            'assert.deepStrictEqual(dataPlain.default, { ofLife: 42 });',
            'assert.deepStrictEqual(dataTyped.default, { ofLife: 42 });',
            'globalThis.__assertionlessJsonEnabled = false;',
        ].join('\n')));
        resetRegisteredLoaders();
        const loaderJsonHandoffRoot = '/registered-loader-json-handoff';
        fs.mkdirSync(loaderJsonHandoffRoot, { recursive: true });
        fs.writeFileSync(
            `${loaderJsonHandoffRoot}/path-data.json`,
            '{"parent":"path"}',
        );
        fs.writeFileSync(
            `${loaderJsonHandoffRoot}/file-data.json`,
            '{"parent":"file"}',
        );
        fs.writeFileSync(
            `${loaderJsonHandoffRoot}/path-parent.mjs`,
            'export default (await import("./path-data%2Ejson", { with: { type: "json" } })).default;',
        );
        fs.writeFileSync(
            `${loaderJsonHandoffRoot}/file-parent.mjs`,
            'export default (await import("./file-data%2Ejson", { with: { type: "json" } })).default;',
        );
        globalThis.__loaderJsonHandoffCounts = {
            path: { resolve: 0, load: 0 },
            file: { resolve: 0, load: 0 },
        };
        const loaderJsonHandoffSource = [
            'function target(value) {',
            '  value = decodeURIComponent(String(value));',
            '  if (value.includes("/path-data.json")) return "path";',
            '  if (value.includes("/file-data.json")) return "file";',
            '}',
            'export function resolve(specifier, context, next) {',
            '  const name = target(specifier);',
            '  if (name) globalThis.__loaderJsonHandoffCounts[name].resolve++;',
            '  return next(specifier, context);',
            '}',
            'export function load(url, context, next) {',
            '  const name = target(url);',
            '  if (name) globalThis.__loaderJsonHandoffCounts[name].load++;',
            '  return next(url, context);',
            '}',
        ].join('\n');
        register('data:text/javascript,' + encodeURIComponent(loaderJsonHandoffSource));
        assert.deepStrictEqual(
            (await import(`${loaderJsonHandoffRoot}/path-parent.mjs`)).default,
            { parent: 'path' },
        );
        assert.deepStrictEqual(
            (await import(pathToFileURL(`${loaderJsonHandoffRoot}/file-parent.mjs`).href)).default,
            { parent: 'file' },
        );
        assert.deepStrictEqual(globalThis.__loaderJsonHandoffCounts, {
            path: { resolve: 1, load: 1 },
            file: { resolve: 1, load: 1 },
        });
        resetRegisteredLoaders();
        delete globalThis.__loaderJsonHandoffCounts;
        for (let token = 1; token <= 100; token++) {
            await expectReject(
                `assertionless JSON superseded rewrite token should not authorize import: ${token}`,
                import(`/dynamic-json-relative-app/assertionless.json?__wasm_rquickjs_import_type=json-${token}`),
                'ERR_IMPORT_ATTRIBUTE_MISSING',
            );
        }
        await expectReject(
            'JSON file imported with attributes should still reject without attributes after assertionless hook is disabled',
            import('/dynamic-json-relative-app/assertionless.json'),
            'ERR_IMPORT_ATTRIBUTE_MISSING',
        );
        await import('data:text/javascript,' + encodeURIComponent([
            'const assert = globalThis.__wasm_rquickjs_module_resolution_assert;',
            'const register = globalThis.__wasm_rquickjs_module_resolution_register;',
            'let seed = 0;',
            'function resolve(specifier, context, next) {',
            '  const result = next(specifier, context);',
            '  const finish = (result) => {',
            '  const resultUrl = String(result.url);',
            '  const url = new URL(resultUrl, resultUrl.startsWith("/") ? "file:///" : context.parentURL);',
            '  if (url.pathname.endsWith("/dynamic-json-relative-app/data.json")) {',
            '    url.searchParams.set("seed", String(++seed));',
            '    return Object.assign({}, result, { url: url.href });',
            '  }',
            '  return result;',
            '  };',
            '  return result && typeof result.then === "function" ? result.then(finish) : finish(result);',
            '}',
            'function load(url, context, next) {',
            '  if (context.importAttributes.type === "json" && url.includes("/dynamic-json-relative-app/data.json")) {',
            '    const value = new URL(url).searchParams.get("seed");',
            '    return { shortCircuit: true, format: "json", source: JSON.stringify({ value }) };',
            '  }',
            '  return next(url, context);',
            '}',
            'register("data:text/javascript," + encodeURIComponent("let seed = 0; export " + resolve + ";export " + load));',
            `const first = await import(${JSON.stringify(pathToFileURL('/dynamic-json-relative-app/data.json').href)}, { with: { type: "json" } });`,
            `const second = await import(${JSON.stringify(pathToFileURL('/dynamic-json-relative-app/data.json').href)}, { with: { type: "json" } });`,
            'assert.notDeepStrictEqual(first.default, second.default);',
            'assert.deepStrictEqual(first.default, { value: "1" });',
            'assert.deepStrictEqual(second.default, { value: "2" });',
        ].join('\n')));
        fs.mkdirSync('/loader-relative-app', { recursive: true });
        fs.writeFileSync('/loader-relative-app/data.json', '{"hookRelative":true}');
        fs.writeFileSync(
            '/loader-relative-app/main.mjs',
            'export default (await import("./data.json", { with: { type: "json" } })).default;',
        );
        await import('data:text/javascript,' + encodeURIComponent([
            'const assert = globalThis.__wasm_rquickjs_module_resolution_assert;',
            'const register = globalThis.__wasm_rquickjs_module_resolution_register;',
            'function resolve(specifier, context, next) {',
            '  if (specifier === "data:text/javascript,export default 5") {',
            '    if (JSON.stringify(context.importAttributes) !== "{}") throw new Error("plain import should pass empty import attributes");',
            '  }',
            '  if (String(context.parentURL).endsWith("/loader-relative-app/main.mjs")) {',
            '    if (specifier !== "./data.json") throw new Error("resolve hook did not receive original relative specifier");',
            '    if (JSON.stringify(context.importAttributes) !== "{\\"type\\":\\"json\\"}") throw new Error("static loader resolve hook did not receive JSON import attributes: " + JSON.stringify(context.importAttributes));',
            '    globalThis.__loader_relative_seen = true;',
            '  }',
            '  return next(specifier, context);',
            '}',
            'register("data:text/javascript," + encodeURIComponent("export " + resolve));',
            `assert.deepStrictEqual((await import(${JSON.stringify(pathToFileURL('/loader-relative-app/main.mjs').href)})).default, { hookRelative: true });`,
            'assert.strictEqual(globalThis.__loader_relative_seen, true);',
            'assert.strictEqual((await import("data:text/javascript,export default 5", {})).default, 5);',
        ].join('\n')));
        resetRegisteredLoaders();
        fs.writeFileSync('/loader-relative-app/async-main.mjs', 'import value from "./data.json" with { type: "json" }; export default value;');
        fs.writeFileSync('/loader-relative-app/async-quoted-key.mjs', 'import value from "./data.json" with { "type": "json" }; export default value;');
        await import('data:text/javascript,' + encodeURIComponent([
            'const assert = globalThis.__wasm_rquickjs_module_resolution_assert;',
            'const register = globalThis.__wasm_rquickjs_module_resolution_register;',
            'async function resolve(specifier, context, next) {',
            '  if (String(context.parentURL).endsWith("/loader-relative-app/async-main.mjs") || String(context.parentURL).endsWith("/loader-relative-app/async-quoted-key.mjs")) {',
            '    if (specifier !== "./data.json") throw new Error("async static resolve hook did not receive original relative specifier");',
            '    if (JSON.stringify(context.importAttributes) !== "{\\"type\\":\\"json\\"}") throw new Error("async static resolve hook did not receive JSON import attributes: " + JSON.stringify(context.importAttributes));',
            '    globalThis.__async_loader_relative_seen = (globalThis.__async_loader_relative_seen || 0) + 1;',
            '  }',
            '  return next(specifier, context);',
            '}',
            'register("data:text/javascript," + encodeURIComponent("export " + resolve));',
            `assert.deepStrictEqual((await import(${JSON.stringify(pathToFileURL('/loader-relative-app/async-main.mjs').href)})).default, { hookRelative: true });`,
            `assert.deepStrictEqual((await import(${JSON.stringify(pathToFileURL('/loader-relative-app/async-quoted-key.mjs').href)})).default, { hookRelative: true });`,
            'assert.strictEqual(globalThis.__async_loader_relative_seen, 2);',
        ].join('\n')));
        resetRegisteredLoaders();
        fs.mkdirSync('/loader-cache-invalidation-app', { recursive: true });
        fs.writeFileSync('/loader-cache-invalidation-app/data.json', '{"cached":true}');
        fs.writeFileSync('/loader-cache-invalidation-app/first.mjs', 'import value from "./data.json" with { type: "json" }; export default value;');
        fs.writeFileSync('/loader-cache-invalidation-app/error.mjs', 'import "virtual:cached-loader-error";');
        await import('data:text/javascript,' + encodeURIComponent([
            'const assert = globalThis.__wasm_rquickjs_module_resolution_assert;',
            'const register = globalThis.__wasm_rquickjs_module_resolution_register;',
            'async function firstResolve(specifier, context, next) {',
            '  if (specifier === "virtual:cached-loader-error") throw new Error("cached loader error");',
            '  if (String(context.parentURL).endsWith("/loader-cache-invalidation-app/first.mjs")) {',
            '    return { shortCircuit: true, url: "data:application/json,{%22cached%22:%22first%22}", format: "json", importAttributes: context.importAttributes };',
            '  }',
            '  return next(specifier, context);',
            '}',
            'const generationBeforeRegister = globalThis.__wasm_rquickjs_registered_loader_generation || 0;',
            'register("data:text/javascript," + encodeURIComponent("export { firstResolve as resolve }; " + firstResolve));',
            'assert.strictEqual(globalThis.__wasm_rquickjs_registered_loader_generation, generationBeforeRegister + 1);',
            `assert.deepStrictEqual((await import(${JSON.stringify(pathToFileURL('/loader-cache-invalidation-app/first.mjs').href)})).default, { cached: "first" });`,
            `await assert.rejects(import(${JSON.stringify(pathToFileURL('/loader-cache-invalidation-app/error.mjs').href)}), /cached loader error/);`,
            'assert.notStrictEqual(Object.keys(globalThis.__wasm_rquickjs_static_registered_loader_cache || {}).length, 0);',
            'assert(Object.keys(globalThis.__wasm_rquickjs_static_registered_loader_cache).every((key) => key.startsWith(String(generationBeforeRegister + 1) + "\\0")));',
            'const cachedError = Object.values(globalThis.__wasm_rquickjs_static_registered_loader_cache).find((entry) => entry.error && entry.error.message === "cached loader error");',
            'assert(cachedError);',
            'assert.strictEqual(Object.isFrozen(cachedError), true);',
            'assert.deepStrictEqual(Object.keys(cachedError).sort(), ["error", "format", "shortCircuit", "url", "value"]);',
            'register("data:text/javascript,export function resolve(specifier, context, next) { return next(specifier, context); }");',
            'assert.strictEqual(globalThis.__wasm_rquickjs_registered_loader_generation, generationBeforeRegister + 2);',
            'assert.strictEqual(Object.keys(globalThis.__wasm_rquickjs_static_registered_loader_cache || {}).length, 0);',
        ].join('\n')));
        resetRegisteredLoaders();
        fs.writeFileSync(
            '/loader-relative-app/relative-loader.mjs',
            [
                'export function resolve(specifier, context, next) {',
                '  if (specifier === "virtual:relative-loader") {',
                '    return { shortCircuit: true, url: "virtual:relative-loader-json", format: "json" };',
                '  }',
                '  return next(specifier, context);',
                '}',
                'export function load(url, context, next) {',
                '  if (url === "virtual:relative-loader-json") {',
                '    return { shortCircuit: true, format: "json", source: "{\\"relativeLoader\\":true}" };',
                '  }',
                '  return next(url, context);',
                '}',
            ].join('\n'),
        );
        await import('data:text/javascript,' + encodeURIComponent([
            'const assert = globalThis.__wasm_rquickjs_module_resolution_assert;',
            'const register = globalThis.__wasm_rquickjs_module_resolution_register;',
            'register("./relative-loader.mjs", { parentURL: "file:///loader-relative-app/main.mjs" });',
            'assert.deepStrictEqual((await import("virtual:relative-loader", { with: { type: "json" } })).default, { relativeLoader: true });',
        ].join('\n')));
        fs.writeFileSync('/loader-relative-app/bytes.json', '{}');
        await import('data:text/javascript,' + encodeURIComponent([
            'const assert = globalThis.__wasm_rquickjs_module_resolution_assert;',
            'const register = globalThis.__wasm_rquickjs_module_resolution_register;',
            'function resolve(specifier, context, next) {',
            '  if (specifier === "virtual:resolve-attrs") {',
            '    return { shortCircuit: true, url: "data:application/json,{%22resolveAttrs%22:true}", format: "json", importAttributes: { type: "json" } };',
            '  }',
            '  return next(specifier, context);',
            '}',
            'function load(url, context, next) {',
            '  if (url.includes("%22resolveAttrs%22")) {',
            '    if (JSON.stringify(context.importAttributes) !== "{\\"type\\":\\"json\\"}") throw new Error("resolve import attributes were not passed to load");',
            '    return { shortCircuit: true, format: "json", source: "{\\"resolveAttrs\\":true}" };',
            '  }',
            '  return next(url, context);',
            '}',
            'register("data:text/javascript," + encodeURIComponent("export " + resolve + "; export " + load));',
            'assert.deepStrictEqual((await import("virtual:resolve-attrs", {})).default, { resolveAttrs: true });',
        ].join('\n')));
        fs.mkdirSync('/loader-next-app/node_modules/loader-next-pkg', { recursive: true });
        fs.writeFileSync(
            '/loader-next-app/node_modules/loader-next-pkg/package.json',
            JSON.stringify({
                name: 'loader-next-pkg',
                exports: {
                    '.': {
                        golem: './data.json',
                        default: './fallback.json',
                    },
                },
            }),
        );
        fs.writeFileSync('/loader-next-app/node_modules/loader-next-pkg/data.json', '{"fromPackage":true}');
        fs.writeFileSync('/loader-next-app/node_modules/loader-next-pkg/fallback.json', '{"nextResolvePackage":true}');
        fs.mkdirSync('/loader-next-app/node_modules/loader-sparse-pkg', { recursive: true });
        fs.writeFileSync(
            '/loader-next-app/node_modules/loader-sparse-pkg/package.json',
            JSON.stringify({
                name: 'loader-sparse-pkg',
                exports: {
                    '.': {
                        undefined: './bad.json',
                        default: './sparse-default.json',
                    },
                },
            }),
        );
        fs.writeFileSync('/loader-next-app/node_modules/loader-sparse-pkg/bad.json', '{"sparseConditions":"bad"}');
        fs.writeFileSync('/loader-next-app/node_modules/loader-sparse-pkg/sparse-default.json', '{"sparseConditions":"default"}');
        fs.mkdirSync('/loader-next-app/node_modules/fs', { recursive: true });
        fs.writeFileSync(
            '/loader-next-app/node_modules/fs/package.json',
            JSON.stringify({ name: 'fs', main: './shadow.js' }),
        );
        fs.writeFileSync('/loader-next-app/node_modules/fs/shadow.js', 'export default "shadow";');
        fs.mkdirSync('/loader-next-app/node_modules/loader-subpath-pkg', { recursive: true });
        fs.writeFileSync(
            '/loader-next-app/node_modules/loader-subpath-pkg/package.json',
            JSON.stringify({ name: 'loader-subpath-pkg' }),
        );
        fs.writeFileSync('/loader-next-app/node_modules/loader-subpath-pkg/foo.js', 'export default "should-not-resolve";');
        fs.writeFileSync('/loader-next-app/node_modules/loader-subpath-pkg/sp ce.json', '{"encodedSpaceSubpath":true}');
        fs.writeFileSync('/loader-next-app/query.json', '{"query":true}');
        fs.writeFileSync('/loader-next-app/sp ce.json', '{"encodedRelative":true}');
        fs.writeFileSync('/loader-next-app/extensionless.js', 'export default "should-not-resolve";');
        fs.writeFileSync(
            '/loader-next-app/main.mjs',
            [
                'const assert = globalThis.__wasm_rquickjs_module_resolution_assert;',
                'const register = globalThis.__wasm_rquickjs_module_resolution_register;',
                'async function resolve(specifier, context, next) {',
                '  globalThis.__wasm_rquickjs_module_resolution_assert.deepStrictEqual([...context.conditions].sort(), ["import", "module-sync", "node", "node-addons"]);',
                '  if (specifier === "loader-next-pkg") {',
                '    const result = await next(specifier, context);',
                '    if (new URL(result.url).pathname !== "/loader-next-app/node_modules/loader-next-pkg/fallback.json") throw new Error("nextResolve exposed runtime-only package conditions to loader context: " + result.url);',
                '    return result;',
                '  }',
                '  if (specifier === "virtual:sparse-conditions") {',
                '    const result = await next("loader-sparse-pkg", { ...context, conditions: Array(1) });',
                '    if (new URL(result.url).pathname !== "/loader-next-app/node_modules/loader-sparse-pkg/sparse-default.json") throw new Error("nextResolve treated sparse condition holes as string undefined: " + result.url);',
                '    return result;',
                '  }',
                '  if (specifier === "virtual:undefined-condition") {',
                '    const result = await next("loader-sparse-pkg", { ...context, conditions: [undefined] });',
                '    if (new URL(result.url).pathname !== "/loader-next-app/node_modules/loader-sparse-pkg/sparse-default.json") throw new Error("nextResolve treated explicit undefined as string undefined: " + result.url);',
                '    return result;',
                '  }',
                '  if (specifier === "virtual:builtin-shadow") {',
                '    const result = await next("fs", context);',
                '    if (result.url !== "node:fs") throw new Error("nextResolve allowed node_modules to shadow builtin: " + result.url);',
                '    if (result.format !== "builtin") throw new Error("nextResolve did not report bare builtin format: " + result.format);',
                '    const nodeResult = await next("node:fs", context);',
                '    if (nodeResult.url !== "node:fs") throw new Error("nextResolve changed node: builtin URL: " + nodeResult.url);',
                '    if (nodeResult.format !== undefined) throw new Error("nextResolve reported node: builtin format: " + nodeResult.format);',
                '    return { shortCircuit: true, url: "virtual:builtin-shadow-json", format: "json" };',
                '  }',
                '  if (specifier === "virtual:package-subpath-no-extension") {',
                '    try {',
                '      await next("loader-subpath-pkg/foo", context);',
                '      throw new Error("nextResolve unexpectedly resolved package subpath without extension");',
                '    } catch (error) {',
                '      if (!error || error.code !== "ERR_MODULE_NOT_FOUND") throw error;',
                '    }',
                '    return { shortCircuit: true, url: "virtual:package-subpath-json", format: "json" };',
                '  }',
                '  if (specifier === "virtual:encoded-space-subpath") {',
                '    const result = await next("loader-subpath-pkg/sp%20ce.json", context);',
                '    if (new URL(result.url).pathname !== "/loader-next-app/node_modules/loader-subpath-pkg/sp%20ce.json") throw new Error("nextResolve did not decode package subpath space: " + result.url);',
                '    return result;',
                '  }',
                '  if (specifier === "virtual:encoded-separator-subpath") {',
                '    for (const bad of ["loader-subpath-pkg/a%2Fb.js", "loader-subpath-pkg/a%5Cb.js"]) {',
                '      try {',
                '        await next(bad, context);',
                '        throw new Error("nextResolve unexpectedly accepted encoded separator subpath: " + bad);',
                '      } catch (error) {',
                '        if (!error || error.code !== "ERR_INVALID_MODULE_SPECIFIER") throw error;',
                '      }',
                '    }',
                '    return { shortCircuit: true, url: "virtual:encoded-separator-json", format: "json" };',
                '  }',
                '  if (specifier === "./query.json?one#two") {',
                '    const result = await next(specifier, context);',
                '    const url = new URL(result.url);',
                '    if (url.pathname !== "/loader-next-app/query.json" || url.search !== "?one" || url.hash !== "#two") throw new Error("nextResolve did not preserve file URL search/hash: " + result.url);',
                '    return result;',
                '  }',
                '  if (specifier === "./sp%20ce.json?encoded#space") {',
                '    const result = await next(specifier, context);',
                '    const url = new URL(result.url);',
                '    if (url.pathname !== "/loader-next-app/sp%20ce.json" || url.search !== "?encoded" || url.hash !== "#space") throw new Error("nextResolve did not preserve encoded relative path/search/hash: " + result.url);',
                '    return result;',
                '  }',
                '  return next(specifier, context);',
                '}',
                'function load(url, context, next) {',
                '  if (new URL(url).pathname === "/loader-next-app/node_modules/loader-next-pkg/data.json") {',
                '    if (context.format !== "json") throw new Error("nextResolve did not pass json format to load");',
                '    return { shortCircuit: true, format: "json", source: "{\\"nextResolvePackage\\":true}" };',
                '  }',
                '  if (new URL(url).pathname === "/loader-next-app/node_modules/loader-sparse-pkg/sparse-default.json") {',
                '    return { shortCircuit: true, format: "json", source: "{\\"sparseConditions\\":\\"default\\"}" };',
                '  }',
                '  if (new URL(url).pathname === "/loader-next-app/node_modules/loader-sparse-pkg/bad.json") {',
                '    return { shortCircuit: true, format: "json", source: "{\\"sparseConditions\\":\\"bad\\"}" };',
                '  }',
                '  if (url === "virtual:builtin-shadow-json") {',
                '    return { shortCircuit: true, format: "json", source: "{\\"builtinShadow\\":true}" };',
                '  }',
                '  if (url === "virtual:package-subpath-json") {',
                '    return { shortCircuit: true, format: "json", source: "{\\"packageSubpath\\":true}" };',
                '  }',
                '  if (new URL(url).pathname === "/loader-next-app/node_modules/loader-subpath-pkg/sp%20ce.json") {',
                '    return { shortCircuit: true, format: "json", source: "{\\"encodedSpaceSubpath\\":true}" };',
                '  }',
                '  if (url === "virtual:encoded-separator-json") {',
                '    return { shortCircuit: true, format: "json", source: "{\\"encodedSeparator\\":true}" };',
                '  }',
                '  if (new URL(url).pathname === "/loader-next-app/query.json") {',
                '    return { shortCircuit: true, format: "json", source: "{\\"queryHash\\":true}" };',
                '  }',
                '  if (new URL(url).pathname === "/loader-next-app/sp%20ce.json") {',
                '    return { shortCircuit: true, format: "json", source: "{\\"encodedRelative\\":true}" };',
                '  }',
                '  return next(url, context);',
                '}',
                'register("data:text/javascript," + encodeURIComponent("export " + resolve + "; export " + load));',
                'let extensionlessRejected = false;',
                'try {',
                '  await import("./extensionless", {});',
                '} catch (err) {',
                '  if (err && err.code !== undefined) assert.strictEqual(err.code, "ERR_MODULE_NOT_FOUND", "extensionless loader nextResolve import should reject");',
                '  extensionlessRejected = true;',
                '}',
                'if (!extensionlessRejected) throw new Error("Missing expected rejection: extensionless loader nextResolve import should reject");',
                'assert.deepStrictEqual((await import("virtual:sparse-conditions", { with: { type: "json" } })).default, { sparseConditions: "default" });',
                'assert.deepStrictEqual((await import("virtual:undefined-condition", { with: { type: "json" } })).default, { sparseConditions: "default" });',
                'assert.deepStrictEqual((await import("virtual:builtin-shadow", { with: { type: "json" } })).default, { builtinShadow: true });',
                'assert.deepStrictEqual((await import("virtual:package-subpath-no-extension", { with: { type: "json" } })).default, { packageSubpath: true });',
                'assert.deepStrictEqual((await import("virtual:encoded-space-subpath", { with: { type: "json" } })).default, { encodedSpaceSubpath: true });',
                'assert.deepStrictEqual((await import("virtual:encoded-separator-subpath", { with: { type: "json" } })).default, { encodedSeparator: true });',
                'assert.deepStrictEqual((await import("./query.json?one#two", { with: { type: "json" } })).default, { queryHash: true });',
                'assert.deepStrictEqual((await import("./sp%20ce.json?encoded#space", { with: { type: "json" } })).default, { encodedRelative: true });',
                'export default (await import("loader-next-pkg", { with: { type: "json" } })).default;',
            ].join('\n'),
        );
        assert.deepStrictEqual(
            (await import('/loader-next-app/main.mjs')).default,
            { nextResolvePackage: true },
        );
        resetRegisteredLoaders();
        await import('data:text/javascript,' + encodeURIComponent([
            'const assert = globalThis.__wasm_rquickjs_module_resolution_assert;',
            'const register = globalThis.__wasm_rquickjs_module_resolution_register;',
            'function load(url, context, next) {',
            '  if (url.includes("/loader-relative-app/bytes.json")) {',
            '    return { shortCircuit: true, format: "json", source: new TextEncoder().encode("{\\"bytes\\":true}") };',
            '  }',
            '  return next(url, context);',
            '}',
            'register("data:text/javascript," + encodeURIComponent("export " + load));',
            `assert.deepStrictEqual((await import(${JSON.stringify(pathToFileURL('/loader-relative-app/bytes.json').href)}, { with: { type: "json" } })).default, { bytes: true });`,
        ].join('\n')));
        await import('data:text/javascript,' + encodeURIComponent([
            'const assert = globalThis.__wasm_rquickjs_module_resolution_assert;',
            'const register = globalThis.__wasm_rquickjs_module_resolution_register;',
            'function initialize(data) {',
            '  globalThis.__loader_initialize_calls = (globalThis.__loader_initialize_calls || 0) + 1;',
            '  globalThis.__loader_initialize_value = data.value;',
            '}',
            'function resolve(specifier, context, next) {',
            '  if (specifier === "virtual:initialize-data") {',
            '    if (globalThis.__loader_initialize_value !== 42) throw new Error("loader initialize data was not available");',
            '    return { shortCircuit: true, url: "virtual:initialize-data-json", format: "json" };',
            '  }',
            '  return next(specifier, context);',
            '}',
            'function load(url, context, next) {',
            '  if (url === "virtual:initialize-data-json") {',
            '    return { shortCircuit: true, format: "json", source: "{\\"initialized\\":true}" };',
            '  }',
            '  return next(url, context);',
            '}',
            'register("data:text/javascript," + encodeURIComponent("export " + initialize + "; export " + resolve + "; export " + load), { data: { value: 42 } });',
            'assert.deepStrictEqual((await import("virtual:initialize-data", { with: { type: "json" } })).default, { initialized: true });',
            'assert.deepStrictEqual((await import("virtual:initialize-data", { with: { type: "json" } })).default, { initialized: true });',
            'assert.strictEqual(globalThis.__loader_initialize_calls, 1);',
        ].join('\n')));
        fs.writeFileSync(
            '/loader-relative-app/url-parent-loader.mjs',
            [
                'let initializedValue;',
                'export function initialize(data) { initializedValue = data.value; }',
                'export function resolve(specifier, context, next) {',
                '  if (specifier === "virtual:url-parent-initialize") {',
                '    if (initializedValue !== 7) throw new Error("three-argument initialize data was not available");',
                '    return { shortCircuit: true, url: "virtual:url-parent-initialize-json", format: "json" };',
                '  }',
                '  return next(specifier, context);',
                '}',
                'export function load(url, context, next) {',
                '  if (url === "virtual:url-parent-initialize-json") {',
                '    return { shortCircuit: true, format: "json", source: "{\\"urlParent\\":true}" };',
                '  }',
                '  return next(url, context);',
                '}',
            ].join('\n'),
        );
        await import('data:text/javascript,' + encodeURIComponent([
            'const assert = globalThis.__wasm_rquickjs_module_resolution_assert;',
            'const register = globalThis.__wasm_rquickjs_module_resolution_register;',
            'register("./url-parent-loader.mjs", new URL("file:///loader-relative-app/main.mjs"), { data: { value: 7 } });',
            'assert.deepStrictEqual((await import("virtual:url-parent-initialize", { with: { type: "json" } })).default, { urlParent: true });',
        ].join('\n')));
        await import('data:text/javascript,' + encodeURIComponent([
            'const assert = globalThis.__wasm_rquickjs_module_resolution_assert;',
            'const register = globalThis.__wasm_rquickjs_module_resolution_register;',
            'register("./url-parent-loader.mjs", { parentURL: "file:///loader-relative-app/main.mjs", data: { value: 7 } });',
            'assert.deepStrictEqual((await import("virtual:url-parent-initialize", { with: { type: "json" } })).default, { urlParent: true });',
        ].join('\n')));
        fs.writeFileSync('/cjs-data-url-import-attributes.cjs', [
            'const assert = require("node:assert");',
            'module.exports = async function () {',
            '  const literal = await import("data:application/json;foo=\\"test,\\"this\\"", { with: { type: "json" } });',
            '  if (literal.default !== "this") throw new Error("literal data URL import failed");',
            '  const unicodeLiteral = await import("data:application/json,%7B%22snowman%22%3A%22\\u2603%22%7D", { with: { type: "json" } });',
            '  if (unicodeLiteral.default.snowman !== "☃") throw new Error("unicode literal data URL import failed");',
            '  const escaped = await import("data:application/json,%7B%22snowman%22%3A%22%E2%98%83%22%7D", { with: { type: "json" } });',
            '  if (escaped.default.snowman !== "☃") throw new Error("escaped literal data URL import failed");',
            '  const variableSpecifier = `data:application/json;foo=${encodeURIComponent("test,")},0`;',
            '  const variable = await import(variableSpecifier, { with: { type: "json" } });',
            '  if (variable.default !== 0) throw new Error("variable data URL import failed");',
            '  let missingAttrRejected = false;',
            '  try {',
            '    await import(variableSpecifier);',
            '  } catch (err) {',
            '    assert.strictEqual(err && err.code, "ERR_IMPORT_ATTRIBUTE_MISSING", "CJS dynamic JSON import without attributes should reject");',
            '    missingAttrRejected = true;',
            '  }',
            '  if (!missingAttrRejected) throw new Error("Missing expected rejection: CJS dynamic JSON import without attributes should reject");',
            '  const urls = [variableSpecifier, "data:application/json,1"];',
            '  let index = 0;',
            '  let optionsCount = 0;',
            '  const options = () => { optionsCount++; return { with: { type: "json" } }; };',
            '  const sideEffected = await import(urls[index++], { with: { type: "json" } });',
            '  if (index !== 1 || sideEffected.default !== 0) throw new Error("specifier evaluated more than once");',
            '  const sideEffectedOptions = await import(urls[index++], options());',
            '  if (index !== 2 || optionsCount !== 1 || sideEffectedOptions.default !== 1) throw new Error("options evaluated more than once");',
            '  const plainUrls = ["data:text/javascript,export default 6", "data:text/javascript,export default 7"];',
            '  let plainIndex = 0;',
            '  const plain = await import(plainUrls[plainIndex++]);',
            '  if (plainIndex !== 1 || plain.default !== 6) throw new Error("plain import specifier evaluated more than once");',
            '  const obj = { "import": function(value) { return ["method", value]; } };',
            '  const methodResult = obj.import("not-a-module", { with: { type: "json" } });',
            '  if (methodResult[0] !== "method" || methodResult[1] !== "not-a-module") throw new Error("property import call was rewritten");',
            '  const plainMethod = { import(value) { return ["plain", value]; } };',
            '  if (plainMethod.import("value")[0] !== "plain") throw new Error("plain import method was rewritten");',
            '  const asyncMethod = { async import(value) { return ["async", value]; } };',
            '  if ((await asyncMethod.import("value"))[0] !== "async") throw new Error("async import method was rewritten");',
            '  const generatorMethod = { *import(value) { yield value; } };',
            '  if (generatorMethod.import("value").next().value !== "value") throw new Error("generator import method was rewritten");',
            '  const asyncGeneratorMethod = { async * import(value) { yield value; } };',
            '  if ((await asyncGeneratorMethod.import("value").next()).value !== "value") throw new Error("async generator import method was rewritten");',
            '  const accessorMethod = { get import() { return "getter"; }, set import(value) { this.setter = value; } };',
            '  if (accessorMethod.import !== "getter") throw new Error("getter import method was rewritten");',
            '  accessorMethod.import = "setter";',
            '  if (accessorMethod.setter !== "setter") throw new Error("setter import method was rewritten");',
            '  class ImportMethods { import(value) { return ["class", value]; } }',
            '  if (new ImportMethods().import("value")[0] !== "class") throw new Error("class import method was rewritten");',
            '  class AdjacentImportMethod { value(){return "prefix"}import(...values){return [this.value(), ...values]} }',
            '  assert.deepStrictEqual(new AdjacentImportMethod().import("first", "second"), ["prefix", "first", "second"]);',
            '  class AdjacentParameterMethod { value(){return "prefix"}import(value)/* method body */{return value} }',
            '  assert.strictEqual(new AdjacentParameterMethod().import("argument"), "argument");',
            '  const asiObserved = Promise.withResolvers(); const asiSpecifier = { toString() { asiObserved.resolve("imported"); return "data:text/javascript,export default 8"; } };',
            '  if (true) {} import(asiSpecifier)',
            '  { assert.strictEqual(await asiObserved.promise, "imported"); }',
            '  class StaticImportMethod { static import(value) { return ["static", value]; } }',
            '  if (StaticImportMethod.import("value")[0] !== "static") throw new Error("static import method was rewritten");',
            '  class StaticGetterImportMethod { static get import() { return "staticGetter"; } }',
            '  if (StaticGetterImportMethod.import !== "staticGetter") throw new Error("static getter import method was rewritten");',
            '  class AsyncGeneratorImportMethod { async * import(value) { yield value; } }',
            '  if ((await new AsyncGeneratorImportMethod().import("value").next()).value !== "value") throw new Error("class async generator import method was rewritten");',
            '  const regex = /import\\("not-a-module", \\{ with: \\{ type: "json" \\} \\}\\)/;',
            '  if (!regex.test(\'import("not-a-module", { with: { type: "json" } })\')) throw new Error("regex literal changed");',
            '};',
        ].join('\n'));
        await (await import('/cjs-data-url-import-attributes.cjs')).default();

        delete globalThis.__wasm_rquickjs_module_resolution_assert;
        delete globalThis.__wasm_rquickjs_module_resolution_register;
        return true;
    } catch (error) {
        delete globalThis.__wasm_rquickjs_module_resolution_assert;
        delete globalThis.__wasm_rquickjs_module_resolution_register;
        console.error(error);
        throw error;
    }
};

export const testEsmInjectedHelpersIgnoreLexicalGlobalThis = async () => {
    try {
        const dynamicResult = (await import('data:text/javascript,' + encodeURIComponent([
            'const p = import("data:text/javascript,export default 1");',
            'const globalThis = 1;',
            'export default (await p).default;',
        ].join('\n')))).default;
        assert.strictEqual(dynamicResult, 1);

        const importMetaResult = (await import('data:text/javascript,' + encodeURIComponent([
            'const globalThis = 1;',
            'export default [typeof import.meta.resolve, import.meta.resolve("node:fs")];',
        ].join('\n')))).default;
        assert.deepStrictEqual(importMetaResult, ['function', 'node:fs']);

        const dynamicImportMetaResult = (await import('data:text/javascript,' + encodeURIComponent([
            'const keys = Reflect.ownKeys(import.meta);',
            'const dependency = await import("data:text/javascript,export default 3");',
            'export default [keys, dependency.default];',
        ].join('\n')))).default;
        assert.deepStrictEqual(dynamicImportMetaResult, [['resolve', 'url'], 3]);

        fs.mkdirSync('/esm-injected-helper-app', { recursive: true });
        fs.writeFileSync('/esm-injected-helper-app/main.mjs', [
            'const globalThis = 1;',
            'export default import.meta.main;',
        ].join('\n'));
        assert.strictEqual((await import('/esm-injected-helper-app/main.mjs')).default, false);

        fs.writeFileSync('/esm-injected-helper-app/tla.mjs', [
            'const globalThis = 1;',
            'await 0;',
            'export default 2;',
        ].join('\n'));
        assert.strictEqual((await import('/esm-injected-helper-app/tla.mjs')).default, 2);

        fs.writeFileSync('/esm-injected-helper-app/poisoned-global-property.mjs', [
            'export default [typeof import.meta.resolve, import.meta.resolve("node:fs")];',
        ].join('\n'));
        const originalGlobalThis = globalThis.globalThis;
        try {
            globalThis.globalThis = {};
            assert.deepStrictEqual(
                (await import('/esm-injected-helper-app/poisoned-global-property.mjs')).default,
                ['function', 'node:fs'],
            );
        } finally {
            globalThis.globalThis = originalGlobalThis;
        }

        return true;
    } catch (error) {
        console.error(error);
        throw error;
    }
};

// Minified class members follow each other without separators. A member named `import` is a
// method definition, not a dynamic import, in embedded, file and data: URL modules alike.
class EmbeddedImportMethod{traversal(e){return e}import(...e){return e.length}precompilation;}

export const testEsmImportNamedClassMethods = async () => {
    assert.strictEqual(new EmbeddedImportMethod().import(1, 2), 2);
    fs.mkdirSync('/esm-import-method-app', { recursive: true });
    fs.writeFileSync('/esm-import-method-app/minified.mjs',
        'class M{a(e){return e}import(...e){return e.length}}export default new M().import(1,2,3);');
    assert.strictEqual((await import('/esm-import-method-app/minified.mjs')).default, 3);
    const fromData = await import('data:text/javascript,' + encodeURIComponent(
        'class M{a(){}import(e){return e*2}}export default new M().import(21);'));
    assert.strictEqual(fromData.default, 42);
    return true;
};

export const testEsmJsonUrlCacheKeys = async () => {
    try {
        const root = '/esm-json-url-cache-keys-app';
        fs.mkdirSync(root, { recursive: true });
        fs.writeFileSync(`${root}/cache-key.json`, JSON.stringify({ id: 0 }));
        const jsonUrl = pathToFileURL(`${root}/cache-key.json`).href;

        globalThis.__wasm_rquickjs_json_cache_key_write = (value) => {
            fs.writeFileSync(`${root}/cache-key.json`, JSON.stringify({ id: value }));
        };
        try {
            const result = (await import('data:text/javascript,' + encodeURIComponent([
                'import assert from "node:assert";',
                `const jsonUrl = ${JSON.stringify(jsonUrl)};`,
                'const plain = await import(jsonUrl, { with: { type: "json" } });',
                'globalThis.__wasm_rquickjs_json_cache_key_write(1);',
                'const query = await import(`${jsonUrl}?a=1`, { with: { type: "json" } });',
                'globalThis.__wasm_rquickjs_json_cache_key_write(2);',
                'const hash = await import(`${jsonUrl}#a=1`, { with: { type: "json" } });',
                'globalThis.__wasm_rquickjs_json_cache_key_write(3);',
                'const queryHash = await import(`${jsonUrl}?a=1#a=1`, { with: { type: "json" } });',
                'assert.notStrictEqual(plain, query);',
                'assert.notStrictEqual(plain, hash);',
                'assert.notStrictEqual(query, hash);',
                'export default [plain.default, query.default, hash.default, queryHash.default];',
            ].join('\n')))).default;
            assert.deepStrictEqual(result, [{ id: 0 }, { id: 1 }, { id: 2 }, { id: 3 }]);
        } finally {
            delete globalThis.__wasm_rquickjs_json_cache_key_write;
        }
        return true;
    } catch (error) {
        console.error(error);
        throw error;
    }
};

export const testEsmJsonImportIgnoresGlobalThisProperty = async () => {
    try {
        const root = '/esm-json-global-this-app';
        fs.mkdirSync(root, { recursive: true });
        fs.writeFileSync(`${root}/data.json`, JSON.stringify({ ok: true }));

        const originalGlobalThis = globalThis.globalThis;
        try {
            const jsonUrl = pathToFileURL(`${root}/data.json`).href;
            globalThis.globalThis = {};
            const mod = (await import('data:text/javascript,' + encodeURIComponent([
                `export default await import(${JSON.stringify(jsonUrl)}, { with: { type: "json" } });`,
            ].join('\n')))).default;
            const require = createRequire(import.meta.url);
            assert.deepStrictEqual(mod.default, { ok: true });
            assert.strictEqual(require(`${root}/data.json`), mod.default);
        } finally {
            globalThis.globalThis = originalGlobalThis;
        }
        return true;
    } catch (error) {
        console.error(error);
        throw error;
    }
};

export const testStaticLoaderAbsoluteEntrySpecifier = async () => {
    try {
        const root = '/static-loader-absolute-entry-app';
        fs.mkdirSync(root, { recursive: true });
        fs.mkdirSync(`${root}/node_modules/static-condition-pkg`, { recursive: true });
        fs.writeFileSync(`${root}/entry.mjs`, 'export default true;');
        fs.writeFileSync(
            `${root}/importer.mjs`,
            `import value from ${JSON.stringify(`${root}/entry.mjs?cache#frag`)}; export default value;`,
        );
        fs.writeFileSync(`${root}/cli-entry.mjs`, 'export default "original-entry";');
        fs.writeFileSync(`${root}/redirected-entry.mjs`, 'export default "redirected-entry";');
        const cliEntryUrl = pathToFileURL(`${root}/cli-entry.mjs`).href;
        const redirectedEntryUrl = pathToFileURL(`${root}/redirected-entry.mjs`).href;
        fs.writeFileSync(
            `${root}/node_modules/static-condition-pkg/package.json`,
            JSON.stringify({
                name: 'static-condition-pkg',
                exports: {
                    customStatic: './custom.mjs',
                    default: './default.mjs',
                },
            }),
        );
        fs.writeFileSync(`${root}/node_modules/static-condition-pkg/custom.mjs`, 'export default "custom";');
        fs.writeFileSync(`${root}/node_modules/static-condition-pkg/default.mjs`, 'export default "default";');
        fs.mkdirSync(`${root}/node_modules/static-mode-pkg`, { recursive: true });
        fs.writeFileSync(
            `${root}/node_modules/static-mode-pkg/package.json`,
            JSON.stringify({
                name: 'static-mode-pkg',
                exports: {
                    import: './import.mjs',
                    require: './require.cjs',
                    default: './default.mjs',
                },
            }),
        );
        fs.writeFileSync(`${root}/node_modules/static-mode-pkg/import.mjs`, 'export default "import-branch";');
        fs.writeFileSync(`${root}/node_modules/static-mode-pkg/require.cjs`, 'exports.value = "require-branch";');
        fs.writeFileSync(`${root}/node_modules/static-mode-pkg/default.mjs`, 'export default "default-branch";');
        fs.writeFileSync(
            `${root}/package.json`,
            JSON.stringify({
                imports: {
                    '#loader-import-condition': {
                        customStatic: './imports-custom.mjs',
                        default: './imports-default.mjs',
                    },
                },
            }),
        );
        fs.writeFileSync(`${root}/imports-custom.mjs`, 'export default "imports-custom";');
        fs.writeFileSync(`${root}/imports-default.mjs`, 'export default "imports-default";');
        fs.writeFileSync(`${root}/from-data-parent.mjs`, 'export default "should-not-resolve";');
        fs.writeFileSync(`${root}/child-query.mjs`, 'import value from "./child-grandchild.mjs"; export default value;');
        fs.writeFileSync(`${root}/child-grandchild.mjs`, 'export default "child-grandchild";');
        const childLiteralUrl = `${pathToFileURL(`${root}/child?literal.mjs`).href}?cache#frag`;
        const grandLiteralUrl = `${pathToFileURL(`${root}/grand#literal.mjs`).href}?v=1#h`;
        fs.writeFileSync(`${root}/literal-relative.mjs`, 'export default "literal-relative";');
        fs.writeFileSync(`${root}/child?literal.mjs`, [
            `if (import.meta.url !== ${JSON.stringify(childLiteralUrl)}) throw new Error("literal import.meta.url mismatch: " + import.meta.url);`,
            `if (import.meta.filename !== ${JSON.stringify(`${root}/child?literal.mjs`)}) throw new Error("literal import.meta.filename mismatch: " + import.meta.filename);`,
            'import relative from "./literal-relative.mjs";',
            'import value from "virtual:static-grand-literal";',
            'export default [relative, value];',
        ].join('\n'));
        fs.writeFileSync(`${root}/grand#literal.mjs`, 'export default "literal-grandchild";');
        const loaderUrl = 'data:text/javascript,' + encodeURIComponent([
            'export function resolve(specifier, context, next) {',
            `  if (specifier === ${JSON.stringify(cliEntryUrl)}) {`,
            '    globalThis.__static_loader_cli_entry_calls = (globalThis.__static_loader_cli_entry_calls || 0) + 1;',
            `    return { shortCircuit: true, url: ${JSON.stringify(redirectedEntryUrl)}, format: "module" };`,
            '  }',
            '  if (specifier.startsWith("/") && specifier.includes("/static-loader-absolute-entry-app/entry.mjs?cache#frag")) {',
            '    globalThis.__static_loader_absolute_entry_seen = specifier;',
            '  }',
            '  if (specifier === "virtual:static-child-query") {',
            `    return { shortCircuit: true, url: ${JSON.stringify(`${pathToFileURL(`${root}/child-query.mjs`).href}?cache#frag`)}, format: "module" };`,
            '  }',
            '  if (specifier === "./child-grandchild.mjs") {',
            '    if (!String(context.parentURL).includes("/static-loader-absolute-entry-app/child-query.mjs?cache#frag")) {',
            '      throw new Error("static child graph parent URL did not preserve query/hash: " + context.parentURL);',
            '    }',
            '    globalThis.__static_loader_child_query_seen = context.parentURL;',
            '  }',
            '  if (specifier === "virtual:static-child-literal") {',
            `    return { shortCircuit: true, url: ${JSON.stringify(childLiteralUrl)}, format: "module" };`,
            '  }',
            '  if (specifier === "virtual:static-grand-literal") {',
            `    if (context.parentURL !== ${JSON.stringify(childLiteralUrl)}) {`,
            '      throw new Error("static child literal parent URL did not preserve query/hash: " + context.parentURL);',
            '    }',
            `    return { shortCircuit: true, url: ${JSON.stringify(grandLiteralUrl)}, format: "module" };`,
            '  }',
            '  if (specifier === "./literal-relative.mjs") {',
            `    if (context.parentURL !== ${JSON.stringify(childLiteralUrl)}) {`,
            '      throw new Error("static literal relative parent URL did not preserve query/hash: " + context.parentURL);',
            '    }',
            '  }',
            '  if (specifier === "virtual:static-condition") {',
            '    return next("static-condition-pkg", { ...context, conditions: ["customStatic"] });',
            '  }',
            '  if (specifier === "virtual:static-imports-condition") {',
            '    return next("#loader-import-condition", { ...context, conditions: ["customStatic"] });',
            '  }',
            '  if (specifier === "virtual:static-mode") {',
            '    return next("static-mode-pkg", context);',
            '  }',
            '  if (specifier === "virtual:rooted-data-parent") {',
            `    const resolved = next(${JSON.stringify(`${root}/from-data-parent.mjs`)}, { ...context, parentURL: "data:text/javascript,export%20default%200" });`,
            '    if (resolved !== undefined) throw new Error("nextResolve resolved rooted specifier under data: parent: " + resolved.url);',
            '    const relative = next("./relative-from-data.mjs", { ...context, parentURL: "data:text/javascript,export%20default%200" });',
            '    if (relative !== undefined) throw new Error("nextResolve resolved relative specifier under data: parent: " + relative.url);',
            '    const bare = next("definitely-not-installed-static-loader-pkg", { ...context, parentURL: "data:text/javascript,export%20default%200" });',
            '    if (bare !== undefined) throw new Error("nextResolve resolved bare specifier under data: parent: " + bare.url);',
            '    return { shortCircuit: true, url: "data:text/javascript,export default true", format: "module" };',
            '  }',
            '  return next(specifier, context);',
            '}',
        ].join('\n'));
        await import(loaderUrl);
        const { register } = await import('node:module');
        register(loaderUrl);
        await import('data:text/javascript,export default 0');
        const cliEntry = await import(cliEntryUrl);
        assert.strictEqual(cliEntry.default, 'redirected-entry');
        assert.strictEqual(globalThis.__static_loader_cli_entry_calls, 1);
        assert.strictEqual(await import(cliEntryUrl), cliEntry);
        assert.strictEqual(globalThis.__static_loader_cli_entry_calls, 2);
        assert.strictEqual(
            (await import(pathToFileURL(`${root}/importer.mjs`).href)).default,
            true,
        );
        assert.strictEqual(
            globalThis.__static_loader_absolute_entry_seen,
            `${root}/entry.mjs?cache#frag`,
        );
        assert.strictEqual(
            (await import('data:text/javascript,' + encodeURIComponent(
                'import value from "virtual:static-child-query"; export default value;',
            ))).default,
            'child-grandchild',
        );
        assert.strictEqual(
            globalThis.__static_loader_child_query_seen,
            `${pathToFileURL(`${root}/child-query.mjs`).href}?cache#frag`,
        );
        assert.deepStrictEqual(
            (await import('data:text/javascript,' + encodeURIComponent(
                'import value from "virtual:static-child-literal"; export default value;',
            ))).default,
            ['literal-relative', 'literal-grandchild'],
        );
        assert.strictEqual(
            globalThis.__wasm_rquickjs_resolve_static_registered_loader(
                pathToFileURL(`${root}/entry.mjs`).href,
                'virtual:static-condition',
            ),
            `${root}/node_modules/static-condition-pkg/custom.mjs`,
        );
        assert.strictEqual(
            globalThis.__wasm_rquickjs_resolve_static_registered_loader(
                pathToFileURL(`${root}/entry.mjs`).href,
                'virtual:static-imports-condition',
            ),
            `${root}/imports-custom.mjs`,
        );
        assert.strictEqual(
            globalThis.__wasm_rquickjs_resolve_static_registered_loader(
                `${pathToFileURL(`${root}/entry.mjs`).href}?cache#frag`,
                'virtual:static-imports-condition',
            ),
            `${root}/imports-custom.mjs`,
        );
        assert.strictEqual(
            globalThis.__wasm_rquickjs_resolve_static_registered_loader(
                pathToFileURL(`${root}/entry.mjs`).href,
                'virtual:static-mode',
            ),
            `${root}/node_modules/static-mode-pkg/import.mjs`,
        );
        assert.strictEqual(
            globalThis.__wasm_rquickjs_resolve_static_registered_loader(
                pathToFileURL(`${root}/entry.mjs`).href,
                'virtual:rooted-data-parent',
            ),
            'data:text/javascript,export default true',
        );
        delete globalThis.__static_loader_absolute_entry_seen;
        delete globalThis.__static_loader_child_query_seen;
        delete globalThis.__static_loader_cli_entry_calls;
        return true;
    } catch (error) {
        delete globalThis.__static_loader_absolute_entry_seen;
        delete globalThis.__static_loader_child_query_seen;
        delete globalThis.__static_loader_cli_entry_calls;
        console.error(error);
        throw error;
    }
};

export const testRegisteredLoaderResolvedModuleCache = async () => {
    const root = '/registered-loader-resolved-cache-app';
    fs.mkdirSync(root, { recursive: true });
    for (const parent of ['a', 'b']) {
        fs.writeFileSync(
            `${root}/parent-${parent}.mjs`,
            [
                'export function loadJson() {',
                '  return import("virtual:shared-json", { with: { type: "json" } });',
                '}',
                'export function loadEsm() {',
                '  return import("virtual:shared-esm");',
                '}',
                'export function loadTypedModule() {',
                '  return import("virtual:typed-module");',
                '}',
                'export function loadTypedJson() {',
                '  return import("virtual:typed-json", { with: { type: "json" } });',
                '}',
                'export function loadChanging() {',
                '  return import("virtual:changing-target");',
                '}',
                'export function loadRetry() {',
                '  return import("virtual:retry-target");',
                '}',
                'export function loadFormatModule() {',
                '  return import("virtual:format-module");',
                '}',
                'export function loadFormatCommonJs() {',
                '  return import("virtual:format-commonjs");',
                '}',
            ].join('\n'),
        );
    }

    globalThis.__resolvedLoaderCacheCounts = {
        json: { resolve: 0, load: 0 },
        esm: { resolve: 0, load: 0 },
        changing: { resolve: 0, load: 0, seed: 0 },
        retry: { resolve: 0, load: 0 },
        format: { resolve: 0, load: 0 },
        typed: { resolve: 0, load: 0 },
    };
    globalThis.__resolvedLoaderCacheEsmEvaluations = 0;
    globalThis.__wasm_rquickjs_registered_loaders = [];
    const hookSource = [
        'export function resolve(specifier, context, nextResolve) {',
        '  const counts = globalThis.__resolvedLoaderCacheCounts;',
        '  if (specifier === "virtual:shared-json") {',
        '    counts.json.resolve++;',
        '    return { shortCircuit: true, url: "virtual:shared-json-target", format: "json" };',
        '  }',
        '  if (specifier === "virtual:shared-esm") {',
        '    counts.esm.resolve++;',
        '    return { shortCircuit: true, url: "virtual:shared-esm-target", format: "module" };',
        '  }',
        '  if (specifier === "virtual:changing-target") {',
        '    counts.changing.resolve++;',
        '    return { shortCircuit: true, url: "virtual:changing-target?seed=" + (++counts.changing.seed), format: "module" };',
        '  }',
        '  if (specifier === "virtual:retry-target") {',
        '    counts.retry.resolve++;',
        '    return { shortCircuit: true, url: "virtual:retry-target", format: "module" };',
        '  }',
        '  if (specifier === "virtual:format-module" || specifier === "virtual:format-commonjs") {',
        '    counts.format.resolve++;',
        '    return { shortCircuit: true, url: "virtual:format-target", format: specifier.endsWith("module") ? "module" : "commonjs" };',
        '  }',
        '  if (specifier === "virtual:typed-module" || specifier === "virtual:typed-json") {',
        '    counts.typed.resolve++;',
        '    return { shortCircuit: true, url: "virtual:typed-target", format: specifier.endsWith("json") ? "json" : "module", importAttributes: context.importAttributes };',
        '  }',
        '  return nextResolve(specifier, context);',
        '}',
        'export function load(url, context, nextLoad) {',
        '  const counts = globalThis.__resolvedLoaderCacheCounts;',
        '  if (url === "virtual:shared-json-target") {',
        '    counts.json.load++;',
        '    return { shortCircuit: true, format: "json", source: "{\\"value\\":\\"shared\\"}" };',
        '  }',
        '  if (url === "virtual:shared-esm-target") {',
        '    counts.esm.load++;',
        '    return { shortCircuit: true, format: "module", source: "globalThis.__resolvedLoaderCacheEsmEvaluations++; export const marker = {}; export default marker;" };',
        '  }',
        '  if (url.startsWith("virtual:changing-target?seed=")) {',
        '    counts.changing.load++;',
        '    return { shortCircuit: true, format: "module", source: "export default " + JSON.stringify(url) };',
        '  }',
        '  if (url === "virtual:retry-target") {',
        '    counts.retry.load++;',
        '    if (counts.retry.load === 1) throw new Error("retry registered loader load");',
        '    return { shortCircuit: true, format: "module", source: "export default \\"retried\\";" };',
        '  }',
        '  if (url === "virtual:format-target") {',
        '    counts.format.load++;',
        '    return { shortCircuit: true, format: context.format, source: "export default {};" };',
        '  }',
        '  if (url === "virtual:typed-target") {',
        '    counts.typed.load++;',
        '    if (context.importAttributes.type === "json") return { shortCircuit: true, format: "json", source: "{\\"typed\\":true}" };',
        '    return { shortCircuit: true, format: "module", source: "export default { typed: false };" };',
        '  }',
        '  return nextLoad(url, context);',
        '}',
    ].join('\n');

    try {
        const { register } = await import('node:module');
        register(`data:text/javascript,${encodeURIComponent(hookSource)}`);
        await import('data:text/javascript,export default true#resolved-cache-loader-ready');
        const parentA = await import(`${root}/parent-a.mjs`);
        const parentB = await import(`${root}/parent-b.mjs`);

        const jsonA1 = await parentA.loadJson();
        const jsonA2 = await parentA.loadJson();
        const jsonB1 = await parentB.loadJson();
        const jsonB2 = await parentB.loadJson();
        assert.strictEqual(jsonA1, jsonA2);
        assert.strictEqual(jsonA1, jsonB1);
        assert.strictEqual(jsonA1, jsonB2);
        assert.strictEqual(jsonA1.default, jsonB2.default);
        assert.deepStrictEqual(jsonA1.default, { value: 'shared' });
        assert.deepStrictEqual(globalThis.__resolvedLoaderCacheCounts.json, {
            resolve: 4,
            load: 1,
        });

        const [esmA1, esmB1] = await Promise.all([parentA.loadEsm(), parentB.loadEsm()]);
        const esmA2 = await parentA.loadEsm();
        const esmB2 = await parentB.loadEsm();
        assert.strictEqual(esmA1, esmA2);
        assert.strictEqual(esmA1, esmB1);
        assert.strictEqual(esmA1, esmB2);
        assert.strictEqual(esmA1.default, esmB2.default);
        assert.deepStrictEqual(globalThis.__resolvedLoaderCacheCounts.esm, {
            resolve: 4,
            load: 1,
        });
        assert.strictEqual(globalThis.__resolvedLoaderCacheEsmEvaluations, 1);

        const changing1 = await parentA.loadChanging();
        const changing2 = await parentA.loadChanging();
        assert.notStrictEqual(changing1, changing2);
        assert.strictEqual(changing1.default, 'virtual:changing-target?seed=1');
        assert.strictEqual(changing2.default, 'virtual:changing-target?seed=2');
        assert.deepStrictEqual(globalThis.__resolvedLoaderCacheCounts.changing, {
            resolve: 2,
            load: 2,
            seed: 2,
        });

        let firstRetryError;
        let secondRetryError;
        try {
            await parentA.loadRetry();
        } catch (error) {
            firstRetryError = error;
        }
        try {
            await parentA.loadRetry();
        } catch (error) {
            secondRetryError = error;
        }
        assert.ok(firstRetryError, 'first registered-loader rejection was not retained');
        assert.ok(secondRetryError, 'second registered-loader rejection was not retained');
        assert.match(firstRetryError.message, /retry registered loader load/);
        assert.match(secondRetryError.message, /retry registered loader load/);
        assert.deepStrictEqual(globalThis.__resolvedLoaderCacheCounts.retry, {
            resolve: 2,
            load: 1,
        });

        const formatModule = await parentA.loadFormatModule();
        const formatCommonJsHint = await parentA.loadFormatCommonJs();
        assert.strictEqual(formatModule, formatCommonJsHint);
        assert.deepStrictEqual(globalThis.__resolvedLoaderCacheCounts.format, {
            resolve: 2,
            load: 1,
        });

        const typedModule = await parentA.loadTypedModule();
        const typedJson = await parentA.loadTypedJson();
        assert.notStrictEqual(typedModule, typedJson);
        assert.deepStrictEqual(typedModule.default, { typed: false });
        assert.deepStrictEqual(typedJson.default, { typed: true });
        assert.deepStrictEqual(globalThis.__resolvedLoaderCacheCounts.typed, {
            resolve: 2,
            load: 2,
        });

        register('data:text/javascript,export function resolve(specifier, context, nextResolve) { return nextResolve(specifier, context); }');
        const afterRegistration = await parentA.loadEsm();
        assert.strictEqual(afterRegistration, esmA1);
        assert.deepStrictEqual(globalThis.__resolvedLoaderCacheCounts.esm, {
            resolve: 5,
            load: 1,
        });

        globalThis.__wasm_rquickjs_registered_loaders =
            globalThis.__wasm_rquickjs_registered_loaders.slice();
        const afterLoaderArrayReplacement = await parentA.loadEsm();
        assert.strictEqual(afterLoaderArrayReplacement, afterRegistration);
        assert.deepStrictEqual(globalThis.__resolvedLoaderCacheCounts.esm, {
            resolve: 6,
            load: 1,
        });
        assert.strictEqual(globalThis.__resolvedLoaderCacheEsmEvaluations, 1);
        return true;
    } finally {
        delete globalThis.__resolvedLoaderCacheCounts;
        delete globalThis.__resolvedLoaderCacheEsmEvaluations;
        globalThis.__wasm_rquickjs_registered_loaders = [];
    }
};

export const testRegisteredLoaderUppercaseFileUrl = async () => {
    const root = '/registered-loader-uppercase-file-app';
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(
        `${root}/child.mjs`,
        'export default import.meta.url;',
    );
    fs.writeFileSync(
        `${root}/target.mjs`,
        [
            'import childUrl from "./child.mjs";',
            'export default {',
            '  url: import.meta.url,',
            '  resolved: import.meta.resolve("./child.mjs"),',
            '  childUrl,',
            '  filename: import.meta.filename,',
            '  dirname: import.meta.dirname,',
            '};',
        ].join('\n'),
    );
    const targetUrl = pathToFileURL(`${root}/target.mjs`).href;
    const childUrl = pathToFileURL(`${root}/child.mjs`).href;
    const uppercaseTargetUrl = `FILE:${targetUrl.slice('file:'.length)}`;
    const uppercaseDataSource = [
        'export const evaluations =',
        '  globalThis.__uppercaseDataEvaluations =',
        '    (globalThis.__uppercaseDataEvaluations || 0) + 1;',
        'export default import.meta.url;',
    ].join('\n');
    const uppercaseDataUrl = `DATA:text/javascript,${encodeURIComponent(uppercaseDataSource)}`;
    fs.writeFileSync(
        `${root}/data-parent-a.mjs`,
        'import * as shared from "virtual:uppercase-data-url"; export default shared;',
    );
    fs.writeFileSync(
        `${root}/data-parent-b.mjs`,
        'import * as shared from "virtual:uppercase-data-url-alias"; export default shared;',
    );
    const hookSource = [
        'export function resolve(specifier, context, nextResolve) {',
        '  if (specifier === "virtual:uppercase-file-url") {',
        `    return { shortCircuit: true, url: ${JSON.stringify(uppercaseTargetUrl)}, format: "module" };`,
        '  }',
        '  if (specifier === "virtual:uppercase-data-url" || specifier === "virtual:uppercase-data-url-alias") {',
        `    return { shortCircuit: true, url: ${JSON.stringify(uppercaseDataUrl)}, format: "module" };`,
        '  }',
        `  if (specifier === "./child.mjs" && context.parentURL === ${JSON.stringify(uppercaseTargetUrl)}) {`,
        '    globalThis.__uppercaseFileLoaderParentUrl = context.parentURL;',
        '    const resolved = nextResolve(specifier, context);',
        '    const finish = (result) => {',
        '      globalThis.__uppercaseFileLoaderChildUrl = result && result.url;',
        '      return result;',
        '    };',
        '    return resolved && typeof resolved.then === "function" ? resolved.then(finish) : finish(resolved);',
        '  }',
        '  return nextResolve(specifier, context);',
        '}',
        'export function load(url, context, nextLoad) {',
        `  if (url === ${JSON.stringify(uppercaseTargetUrl)}) globalThis.__uppercaseFileLoaderUrl = url;`,
        `  if (url === ${JSON.stringify(uppercaseDataUrl)}) globalThis.__uppercaseDataLoaderUrl = url;`,
        '  return nextLoad(url, context);',
        '}',
    ].join('\n');

    globalThis.__wasm_rquickjs_registered_loaders = [];
    try {
        assert.strictEqual(new URL(uppercaseTargetUrl).href, targetUrl);
        const { register } = await import('node:module');
        register(`data:text/javascript,${encodeURIComponent(hookSource)}`);
        await import('data:text/javascript,export default true#uppercase-loader-ready');
        const fileResult = (await import('virtual:uppercase-file-url')).default;
        assert.strictEqual(fileResult.url, uppercaseTargetUrl);
        assert.strictEqual(fileResult.resolved, childUrl);
        assert.strictEqual(fileResult.childUrl, childUrl);
        assert.strictEqual(globalThis.__uppercaseFileLoaderChildUrl, childUrl);
        assert.strictEqual(fileResult.filename, undefined);
        assert.strictEqual(fileResult.dirname, undefined);
        assert.strictEqual(globalThis.__uppercaseFileLoaderUrl, uppercaseTargetUrl);
        assert.strictEqual(globalThis.__uppercaseFileLoaderParentUrl, uppercaseTargetUrl);
        const firstData = await import('virtual:uppercase-data-url');
        const secondData = await import('virtual:uppercase-data-url-alias');
        const parentAData = (await import(`${root}/data-parent-a.mjs`)).default;
        const parentBData = (await import(`${root}/data-parent-b.mjs`)).default;
        assert.strictEqual(firstData, secondData);
        assert.strictEqual(parentAData, firstData);
        assert.strictEqual(parentBData, firstData);
        assert.strictEqual(firstData.default, uppercaseDataUrl);
        assert.strictEqual(firstData.evaluations, 1);
        assert.strictEqual(globalThis.__uppercaseDataEvaluations, 1);
        assert.strictEqual(globalThis.__uppercaseDataLoaderUrl, uppercaseDataUrl);
        return true;
    } finally {
        delete globalThis.__uppercaseFileLoaderUrl;
        delete globalThis.__uppercaseFileLoaderParentUrl;
        delete globalThis.__uppercaseFileLoaderChildUrl;
        delete globalThis.__uppercaseDataLoaderUrl;
        delete globalThis.__uppercaseDataEvaluations;
        globalThis.__wasm_rquickjs_registered_loaders = [];
    }
};

export const testRegisteredLoaderModuleCacheReplacement = async () => {
    const root = '/registered-loader-cache-replacement-app';
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(
        `${root}/dep.cjs`,
        'module.exports = ++globalThis.__loaderCacheReplacementEvaluations;',
    );
    fs.writeFileSync(
        `${root}/loader.mjs`,
        [
            'import Module, { createRequire } from "node:module";',
            'const originalCache = Module._cache;',
            'const firstCache = Object.create(null);',
            'Module._cache = firstCache;',
            'const firstRequire = createRequire(import.meta.url);',
            'const first = firstRequire("./dep.cjs");',
            'const firstAgain = firstRequire("./dep.cjs");',
            'const secondCache = Object.create(null);',
            'Module._cache = secondCache;',
            'const secondRequire = createRequire(import.meta.url);',
            'const second = secondRequire("./dep.cjs");',
            'Module._cache = undefined;',
            'let undefinedCacheThrows = false;',
            'try { createRequire(import.meta.url)("./dep.cjs"); } catch (error) { undefinedCacheThrows = error instanceof TypeError; }',
            'delete Module._cache;',
            'let deletedCacheThrows = false;',
            'try { createRequire(import.meta.url)("./dep.cjs"); } catch (error) { deletedCacheThrows = error instanceof TypeError; }',
            'const state = {',
            '  evaluations: [first, firstAgain, second],',
            '  firstCacheLive: firstRequire.cache === firstCache,',
            '  secondCacheLive: secondRequire.cache === secondCache,',
            '  cachesDistinct: firstCache !== secondCache,',
            '  firstCached: Object.keys(firstCache).some(key => key.endsWith("/dep.cjs")),',
            '  secondCached: Object.keys(secondCache).some(key => key.endsWith("/dep.cjs")),',
            '  undefinedCacheThrows,',
            '  deletedCacheThrows,',
            '};',
            'Module._cache = originalCache;',
            'export function resolve(specifier, context, nextResolve) {',
            '  if (specifier === "virtual:loader-cache-replacement") {',
            '    return { shortCircuit: true, url: specifier, format: "module" };',
            '  }',
            '  return nextResolve(specifier, context);',
            '}',
            'export function load(url, context, nextLoad) {',
            '  if (url === "virtual:loader-cache-replacement") {',
            '    return { shortCircuit: true, format: "module", source: "export default " + JSON.stringify(state) };',
            '  }',
            '  return nextLoad(url, context);',
            '}',
        ].join('\n'),
    );

    globalThis.__loaderCacheReplacementEvaluations = 0;
    globalThis.__wasm_rquickjs_registered_loaders = [];
    try {
        const { register } = await import('node:module');
        register(pathToFileURL(`${root}/loader.mjs`).href);
        await import('data:text/javascript,export default true#cache-replacement-loader-ready');
        const state = (await import('virtual:loader-cache-replacement')).default;
        assert.deepStrictEqual(state, {
            evaluations: [1, 1, 2],
            firstCacheLive: true,
            secondCacheLive: true,
            cachesDistinct: true,
            firstCached: true,
            secondCached: true,
            undefinedCacheThrows: true,
            deletedCacheThrows: true,
        });
        const appRequire = createRequire(`${root}/app.cjs`);
        assert.strictEqual(
            Object.keys(appRequire.cache).some(key => key.endsWith('/dep.cjs')),
            false,
        );
        assert.strictEqual(appRequire('./dep.cjs'), 3);
        return true;
    } finally {
        delete globalThis.__loaderCacheReplacementEvaluations;
        globalThis.__wasm_rquickjs_registered_loaders = [];
    }
};

export const testRegisteredLoaderModuleRealmIsolation = async () => {
    const originalExecArgv = process.execArgv.slice();
    try {
        const root = '/registered-loader-realm-app';
        fs.mkdirSync(root, { recursive: true });
        fs.writeFileSync(
            `${root}/stateful.mjs`,
            [
                'let value = 0;',
                'export function count() { return ++value; }',
            ].join('\n'),
        );
        fs.mkdirSync(`${root}/node_modules/loader-realm-pkg`, { recursive: true });
        fs.writeFileSync(
            `${root}/node_modules/loader-realm-pkg/package.json`,
            JSON.stringify({ name: 'loader-realm-pkg', exports: './index.mjs' }),
        );
        fs.writeFileSync(
            `${root}/node_modules/loader-realm-pkg/index.mjs`,
            [
                'let value = 0;',
                'export function count() { return ++value; }',
            ].join('\n'),
        );
        fs.writeFileSync(
            `${root}/relative.cjs`,
            [
                'globalThis.__loaderRealmCjsEvaluation =',
                '  (globalThis.__loaderRealmCjsEvaluation || 0) + 1;',
                'exports.named = "relative-cjs";',
                'exports.evaluation = globalThis.__loaderRealmCjsEvaluation;',
                'exports.nested = require("./nested.cjs");',
                'exports.lazy = () => require("./lazy.cjs");',
            ].join('\n'),
        );
        fs.writeFileSync(
            `${root}/nested.cjs`,
            [
                'globalThis.__loaderRealmNestedCjsEvaluation =',
                '  (globalThis.__loaderRealmNestedCjsEvaluation || 0) + 1;',
                'exports.evaluation = globalThis.__loaderRealmNestedCjsEvaluation;',
            ].join('\n'),
        );
        fs.writeFileSync(
            `${root}/lazy.cjs`,
            [
                'globalThis.__loaderRealmLazyCjsEvaluation =',
                '  (globalThis.__loaderRealmLazyCjsEvaluation || 0) + 1;',
                'exports.evaluation = globalThis.__loaderRealmLazyCjsEvaluation;',
            ].join('\n'),
        );
        fs.writeFileSync(
            `${root}/config.json`,
            JSON.stringify({ kind: 'loader-json' }),
        );
        fs.writeFileSync(
            `${root}/required-esm.mjs`,
            [
                'const value = { loaderMutation: false };',
                'export default value;',
            ].join('\n'),
        );
        fs.writeFileSync(
            `${root}/esm-reader.cjs`,
            'module.exports = require("./required-esm.mjs").default;',
        );
        fs.mkdirSync(`${root}/node_modules/loader-realm-cjs-pkg`, { recursive: true });
        fs.writeFileSync(
            `${root}/node_modules/loader-realm-cjs-pkg/package.json`,
            JSON.stringify({
                name: 'loader-realm-cjs-pkg',
                type: 'commonjs',
                exports: './index.js',
            }),
        );
        fs.writeFileSync(
            `${root}/node_modules/loader-realm-cjs-pkg/index.js`,
            'exports.named = "package-cjs";',
        );
        fs.mkdirSync(`${root}/node_modules/loader-realm-esm-pkg`, { recursive: true });
        fs.writeFileSync(
            `${root}/node_modules/loader-realm-esm-pkg/package.json`,
            JSON.stringify({
                name: 'loader-realm-esm-pkg',
                type: 'module',
                exports: './index.js',
            }),
        );
        fs.writeFileSync(
            `${root}/node_modules/loader-realm-esm-pkg/index.js`,
            'export default "package-esm";',
        );
        fs.writeFileSync(
            `${root}/app.mjs`,
            [
                'import { count as stateCount } from "./stateful.mjs";',
                'import { count as packageCount } from "loader-realm-pkg";',
                'export default [stateCount(), packageCount()];',
            ].join('\n'),
        );
        fs.writeFileSync(
            `${root}/loader.mjs`,
            [
                'import { count } from "./stateful.mjs";',
                'import { count as packageCount } from "loader-realm-pkg";',
                'import relativeCjs, { named as relativeCjsNamed } from "./relative.cjs";',
                'import relativeCjsOne from "./relative.cjs?one";',
                'import relativeCjsTwo from "./relative.cjs?two";',
                'import packageCjs, { named as packageCjsNamed } from "loader-realm-cjs-pkg";',
                'import packageEsm from "loader-realm-esm-pkg";',
                'import config from "./config.json" with { type: "json" };',
                'import requiredEsm from "./esm-reader.cjs";',
                'import Module, { createRequire } from "node:module";',
                'if (import.meta.url.includes("__wasm_rquickjs_loader_realm")) {',
                '  throw new Error("loader realm marker leaked through import.meta.url");',
                '}',
                'const loaderCount = count();',
                'const loaderPackageCount = packageCount();',
                'config.loaderMutation = true;',
                'requiredEsm.loaderMutation = true;',
                'const loaderRequire = createRequire(import.meta.url);',
                'const loaderModule = loaderRequire("module");',
                'const constructedModule = new Module("loader-module-oracle");',
                'const requiredPackageEsm = loaderRequire("loader-realm-esm-pkg");',
                '(globalThis.__loaderRealmCjsEvaluations ||= []).push(relativeCjs.evaluation);',
                'const loaderFormats = {',
                '  relativeCjs: relativeCjs.named,',
                '  relativeCjsNamed,',
                '  relativeCjsEvaluation: relativeCjs.evaluation,',
                '  nestedCjsEvaluation: relativeCjs.nested.evaluation,',
                '  queryVariantsShareExports: relativeCjsOne === relativeCjs && relativeCjsTwo === relativeCjs,',
                '  packageCjs: packageCjs.named,',
                '  packageCjsNamed,',
                '  packageEsm,',
                '  json: config.kind,',
                '  jsonMutation: config.loaderMutation,',
                '  jsonRequireIdentity: loaderRequire("./config.json") === config,',
                '  requiredEsmMutation: requiredEsm.loaderMutation,',
                '  moduleType: typeof Module,',
                '  moduleConstructible: constructedModule instanceof Module,',
                '  moduleCacheIdentity: Module._cache === loaderRequire.cache,',
                '  cjsModuleIdentity: loaderModule === Module,',
                '  requiredPackageEsm: requiredPackageEsm.default,',
                '};',
                'export function resolve(specifier, context, next) {',
                '  if (specifier.startsWith("virtual:loader-realm-count")) {',
                '    return { shortCircuit: true, url: "virtual:loader-realm-count-json", format: "json" };',
                '  }',
                '  return next(specifier, context);',
                '}',
                'export function load(url, context, next) {',
                '  if (url === "virtual:loader-realm-count-json") {',
                '    const formats = { ...loaderFormats, lazyCjsEvaluation: relativeCjs.lazy().evaluation };',
                '    return { shortCircuit: true, format: "json", source: JSON.stringify({ loaderCount, loaderPackageCount, loaderFormats: formats }) };',
                '  }',
                '  return next(url, context);',
                '}',
            ].join('\n'),
        );
        fs.writeFileSync(
            `${root}/private-loader.mjs`,
            [
                'import "__wasm_rquickjs_builtin/vm_native";',
                'export function resolve(specifier, context, next) {',
                '  if (specifier === "virtual:private-loader-trigger") {',
                '    return { shortCircuit: true, url: "data:text/javascript,export default true" };',
                '  }',
                '  return next(specifier, context);',
                '}',
            ].join('\n'),
        );
        fs.writeFileSync(
            `${root}/source-interceptor.mjs`,
            [
                'export function resolve(specifier, context, next) {',
                '  if (specifier === "virtual:loader-source-cjs") {',
                '    return { shortCircuit: true, url: "loader-source:shared", format: "commonjs" };',
                '  }',
                '  return next(specifier, context);',
                '}',
                'export function load(url, context, next) {',
                '  if (url === "loader-source:shared") {',
                '    return { shortCircuit: true, format: "commonjs", source: "module.exports = { mutations: 0 };" };',
                '  }',
                '  return next(url, context);',
                '}',
            ].join('\n'),
        );
        fs.writeFileSync(
            `${root}/source-consumer-loader.mjs`,
            [
                'import shared from "virtual:loader-source-cjs";',
                'shared.mutations++;',
                'let id;',
                'export function initialize(data) { id = data.id; }',
                'export function resolve(specifier, context, next) {',
                '  if (specifier === "virtual:source-consumer-" + id) {',
                '    return { shortCircuit: true, url: "loader-source-state:" + id, format: "json" };',
                '  }',
                '  return next(specifier, context);',
                '}',
                'export function load(url, context, next) {',
                '  if (url === "loader-source-state:" + id) {',
                '    return { shortCircuit: true, format: "json", source: JSON.stringify({ mutations: shared.mutations }) };',
                '  }',
                '  return next(url, context);',
                '}',
            ].join('\n'),
        );
        fs.writeFileSync(
            `${root}/source-consumer-loader-b.mjs`,
            fs.readFileSync(`${root}/source-consumer-loader.mjs`, 'utf8'),
        );
        fs.writeFileSync(
            `${root}/public-parent-observer.mjs`,
            [
                'export function resolve(specifier, context, next) {',
                '  if (specifier === "./public-parent-child.mjs") {',
                '    globalThis.__registeredLoaderObservedParents.push(context.parentURL);',
                '  }',
                '  return next(specifier, context);',
                '}',
            ].join('\n'),
        );
        fs.writeFileSync(
            `${root}/public-parent-child.mjs`,
            'let value = 0; export function count() { return ++value; }',
        );
        fs.writeFileSync(
            `${root}/public-parent-loader.mjs`,
            [
                'import { count } from "./public-parent-child.mjs";',
                'const loaderChildCount = count();',
                'const loaderState = JSON.stringify({ loaderChildCount, url: import.meta.url });',
                'export function resolve(specifier, context, next) {',
                '  if (specifier === "virtual:public-parent-ready") {',
                '    return {',
                '      shortCircuit: true,',
                '      format: "module",',
                '      url: "data:text/javascript," + encodeURIComponent("export default " + loaderState),',
                '    };',
                '  }',
                '  return next(specifier, context);',
                '}',
            ].join('\n'),
        );
        fs.mkdirSync(`${root}/real`, { recursive: true });
        fs.mkdirSync(`${root}/alias`, { recursive: true });
        fs.writeFileSync(`${root}/real/default-child.mjs`, 'export default "real-child";');
        fs.writeFileSync(
            `${root}/real/default-loader.mjs`,
            [
                'import child from "./default-child.mjs";',
                'const loaderState = JSON.stringify({ child, url: import.meta.url });',
                'export function resolve(specifier, context, next) {',
                '  if (specifier === "virtual:default-loader-ready") {',
                '    return {',
                '      shortCircuit: true,',
                '      format: "module",',
                '      url: "data:text/javascript," + encodeURIComponent("export default " + loaderState),',
                '    };',
                '  }',
                '  return next(specifier, context);',
                '}',
            ].join('\n'),
        );
        fs.symlinkSync(
            '../real/default-loader.mjs',
            `${root}/alias/encoded-loader.mjs`,
        );
        globalThis.__wasm_rquickjs_registered_loaders = [];
        globalThis.__wasm_rquickjs_module_resolution_assert = assert;
        globalThis.__wasm_rquickjs_module_resolution_register = (await import('node:module')).register;
        await import('data:text/javascript,' + encodeURIComponent([
            'const assert = globalThis.__wasm_rquickjs_module_resolution_assert;',
            'const register = globalThis.__wasm_rquickjs_module_resolution_register;',
            `register(${JSON.stringify(pathToFileURL(`${root}/loader.mjs`).href)});`,
            'assert.deepStrictEqual((await import("virtual:loader-realm-count", { with: { type: "json" } })).default, {',
            '  loaderCount: 1,',
            '  loaderPackageCount: 1,',
            '  loaderFormats: {',
            '    relativeCjs: "relative-cjs",',
            '    relativeCjsNamed: "relative-cjs",',
            '    relativeCjsEvaluation: 1,',
            '    nestedCjsEvaluation: 1,',
            '    lazyCjsEvaluation: 1,',
            '    queryVariantsShareExports: true,',
            '    packageCjs: "package-cjs",',
            '    packageCjsNamed: "package-cjs",',
            '    packageEsm: "package-esm",',
            '    json: "loader-json",',
            '    jsonMutation: true,',
            '    jsonRequireIdentity: true,',
            '    requiredEsmMutation: true,',
            '    moduleType: "function",',
            '    moduleConstructible: true,',
            '    moduleCacheIdentity: true,',
            '    cjsModuleIdentity: true,',
            '    requiredPackageEsm: "package-esm",',
            '  },',
            '});',
            `const userState = await import(${JSON.stringify(pathToFileURL(`${root}/stateful.mjs`).href)});`,
            'assert.strictEqual(userState.count(), 1);',
            `assert.deepStrictEqual((await import(${JSON.stringify(pathToFileURL(`${root}/app.mjs`).href)})).default, [2, 1]);`,
        ].join('\n')));
        assert.deepStrictEqual(globalThis.__loaderRealmCjsEvaluations, [1]);

        await import('data:text/javascript,' + encodeURIComponent([
            'const assert = globalThis.__wasm_rquickjs_module_resolution_assert;',
            'const register = globalThis.__wasm_rquickjs_module_resolution_register;',
            `register(${JSON.stringify(pathToFileURL(`${root}/loader.mjs`).href)});`,
            'const state = (await import("virtual:loader-realm-count-second", { with: { type: "json" } })).default;',
            'assert.strictEqual(state.loaderFormats.relativeCjsEvaluation, 1);',
            'assert.strictEqual(state.loaderFormats.nestedCjsEvaluation, 1);',
            'assert.strictEqual(state.loaderFormats.lazyCjsEvaluation, 1);',
            'assert.strictEqual(state.loaderFormats.queryVariantsShareExports, true);',
            'assert.strictEqual(state.loaderFormats.jsonMutation, true);',
            'assert.strictEqual(state.loaderFormats.jsonRequireIdentity, true);',
        ].join('\n')));
        assert.deepStrictEqual(globalThis.__loaderRealmCjsEvaluations, [1]);
        const appRequire = createRequire(`${root}/app.cjs`);
        assert.strictEqual(
            Object.keys(appRequire.cache).some(key => key.startsWith('__wasm_rquickjs_static_file_url__:')),
            false,
        );
        const appRelativeCjs = appRequire('./relative.cjs');
        assert.strictEqual(appRelativeCjs.evaluation, 2);
        assert.strictEqual(appRelativeCjs.nested.evaluation, 2);
        assert.strictEqual(appRelativeCjs.lazy().evaluation, 2);
        assert.deepStrictEqual(appRequire('./config.json'), { kind: 'loader-json' });
        assert.deepStrictEqual(appRequire('./required-esm.mjs').default, { loaderMutation: false });

        globalThis.__wasm_rquickjs_registered_loaders = [];
        await import('data:text/javascript,' + encodeURIComponent([
            'const register = globalThis.__wasm_rquickjs_module_resolution_register;',
            `register(${JSON.stringify(pathToFileURL(`${root}/source-interceptor.mjs`).href)});`,
            'await import("data:text/javascript,export default true#source-interceptor-ready");',
            `register(${JSON.stringify(pathToFileURL(`${root}/source-consumer-loader.mjs`).href)}, { data: { id: "one" } });`,
            'const one = (await import("virtual:source-consumer-one", { with: { type: "json" } })).default;',
            'if (one.mutations !== 1) throw new Error("first source-backed CJS loader realm was not isolated");',
            `register(${JSON.stringify(pathToFileURL(`${root}/source-consumer-loader-b.mjs`).href)}, { data: { id: "two" } });`,
            'const two = (await import("virtual:source-consumer-two", { with: { type: "json" } })).default;',
            'if (two.mutations !== 2) throw new Error("source-backed CJS was not shared across loader modules");',
        ].join('\n')));
        assert.strictEqual(
            Object.keys(appRequire.cache).some(key => key.includes('loader-source:shared')),
            false,
        );

        globalThis.__wasm_rquickjs_registered_loaders = [];
        globalThis.__wasm_rquickjs_module_resolution_register(
            pathToFileURL(`${root}/private-loader.mjs`).href,
        );
        await expectImportRejectsCode(
            'virtual:private-loader-trigger',
            'ERR_MODULE_NOT_FOUND',
        );

        const encodedDefaultLoaderUrl = pathToFileURL(`${root}/alias/encoded-loader`).href +
            '%2Emjs';
        const realDefaultLoaderUrl = pathToFileURL(`${root}/real/default-loader.mjs`).href;
        globalThis.__wasm_rquickjs_registered_loaders = [];
        await import('data:text/javascript,' + encodeURIComponent([
            'const assert = globalThis.__wasm_rquickjs_module_resolution_assert;',
            'const register = globalThis.__wasm_rquickjs_module_resolution_register;',
            `register(${JSON.stringify(encodedDefaultLoaderUrl)});`,
            'assert.deepStrictEqual(',
            '  (await import("virtual:default-loader-ready")).default,',
            `  { child: "real-child", url: ${JSON.stringify(realDefaultLoaderUrl)} },`,
            ');',
        ].join('\n')));

        const observerUrl = pathToFileURL(`${root}/public-parent-observer.mjs`).href;
        const publicParentLoaderUrl = pathToFileURL(`${root}/public-parent-loader`).href +
            '%2Emjs';
        globalThis.__wasm_rquickjs_registered_loaders = [];
        globalThis.__registeredLoaderObservedParents = [];
        process.execArgv.push('--preserve-symlinks');
        await import('data:text/javascript,' + encodeURIComponent([
            'const assert = globalThis.__wasm_rquickjs_module_resolution_assert;',
            'const register = globalThis.__wasm_rquickjs_module_resolution_register;',
            `register(${JSON.stringify(observerUrl)});`,
            'await import("data:text/javascript,export default \'observer-ready\'");',
            `register(${JSON.stringify(publicParentLoaderUrl)});`,
            'assert.deepStrictEqual(',
            '  (await import("virtual:public-parent-ready")).default,',
            `  { loaderChildCount: 1, url: ${JSON.stringify(publicParentLoaderUrl)} },`,
            ');',
        ].join('\n')));
        assert.deepStrictEqual(
            globalThis.__registeredLoaderObservedParents,
            [publicParentLoaderUrl],
        );
        assert.ok(!globalThis.__registeredLoaderObservedParents[0].includes(
            '__wasm_rquickjs_loader_realm',
        ));
        assert.strictEqual(
            (await import(pathToFileURL(`${root}/public-parent-child.mjs`).href)).count(),
            1,
        );
        process.execArgv.length = 0;
        for (const arg of originalExecArgv) process.execArgv.push(arg);

        const formatRoot = `${root}/forced-formats`;
        fs.mkdirSync(formatRoot, { recursive: true });
        fs.writeFileSync(
            `${formatRoot}/module.odd`,
            'export default "forced-module"; export const named = "forced-module";',
        );
        fs.writeFileSync(
            `${formatRoot}/commonjs.odd`,
            'exports.named = "forced-commonjs";',
        );
        fs.writeFileSync(
            `${formatRoot}/data.odd`,
            JSON.stringify({ kind: 'forced-json' }),
        );
        fs.writeFileSync(`${formatRoot}/source-commonjs.cjs`, 'throw new Error("unreplaced");');
        fs.writeFileSync(
            `${formatRoot}/source-required.json`,
            JSON.stringify({ kind: 'source-required-json' }),
        );
        fs.writeFileSync(
            `${formatRoot}/source-required.odd`,
            JSON.stringify({ kind: 'invalid-json-format-target' }),
        );
        fs.writeFileSync(
            `${formatRoot}/catch-default.odd`,
            JSON.stringify({ kind: 'uncaught-default-json' }),
        );
        fs.writeFileSync(
            `${formatRoot}/typed-entry.mjs`,
            'import value from "virtual:forced-json" with { type: "json" }; export default value;',
        );
        fs.writeFileSync(
            `${formatRoot}/typed-entry-two.mjs`,
            'import value from "virtual:forced-json" with { type: "json" }; export default value;',
        );
        fs.writeFileSync(
            `${formatRoot}/untyped-entry.mjs`,
            'import value from "virtual:forced-json"; export default value;',
        );
        globalThis.__forcedFormatHookRecords = [];
        const forcedFormatLoader = [
            'const targets = {',
            `  "virtual:forced-module": ${JSON.stringify(pathToFileURL(`${formatRoot}/module.odd`).href)},`,
            `  "virtual:forced-commonjs": ${JSON.stringify(pathToFileURL(`${formatRoot}/commonjs.odd`).href)},`,
            `  "virtual:forced-json": ${JSON.stringify(pathToFileURL(`${formatRoot}/data.odd`).href)},`,
            `  "virtual:source-commonjs-json": ${JSON.stringify(pathToFileURL(`${formatRoot}/source-commonjs.cjs`).href)},`,
            '};',
            'const formats = {',
            '  "virtual:forced-module": "module",',
            '  "virtual:forced-commonjs": "commonjs",',
            '  "virtual:forced-json": "json",',
            '  "virtual:source-commonjs-json": "commonjs",',
            '};',
            'export function resolve(specifier, context, next) {',
            '  globalThis.__forcedFormatHookRecords.push({ hook: "resolve", specifier, attrs: { ...context.importAttributes } });',
            '  if (specifier === "virtual:short-json" || specifier === "virtual:short-module") {',
            '    return { shortCircuit: true, url: specifier };',
            '  }',
            '  if (specifier === "./source-required.odd") {',
            `    return { shortCircuit: true, url: ${JSON.stringify(pathToFileURL(`${formatRoot}/source-required.odd`).href)}, format: "json" };`,
            '  }',
            '  if (targets[specifier]) return { shortCircuit: true, url: targets[specifier], format: formats[specifier] };',
            '  return next(specifier, context);',
            '}',
            'export function load(url, context, next) {',
            '  globalThis.__forcedFormatHookRecords.push({ hook: "load", url, attrs: { ...context.importAttributes } });',
            '  if (url === "virtual:short-json") {',
            '    return { shortCircuit: true, format: "json", source: "{\\"shortJson\\":true}" };',
            '  }',
            '  if (url === "virtual:short-module") {',
            '    return { shortCircuit: true, format: "module", source: "export default \'short-module\'" };',
            '  }',
            `  if (url === ${JSON.stringify(pathToFileURL(`${formatRoot}/source-commonjs.cjs`).href)}) {`,
            '    return { shortCircuit: true, format: "commonjs", source: "const value = require(\'./source-required.json\'); let invalidCode; try { require(\'./source-required.odd\'); } catch (error) { invalidCode = error.code; } module.exports = { value, invalidCode };" };',
            '  }',
            '  return next(url, context);',
            '}',
        ].join('\n');
        globalThis.__wasm_rquickjs_registered_loaders = [];
        globalThis.__wasm_rquickjs_module_resolution_register(
            'data:text/javascript,' + encodeURIComponent(forcedFormatLoader),
        );
        await import('data:text/javascript,' + encodeURIComponent([
            'const assert = globalThis.__wasm_rquickjs_module_resolution_assert;',
            'const forcedModule = await import("virtual:forced-module");',
            'assert.strictEqual(forcedModule.default, "forced-module");',
            'assert.strictEqual(forcedModule.named, "forced-module");',
            'const forcedCommonJs = await import("virtual:forced-commonjs");',
            'assert.strictEqual(forcedCommonJs.default.named, "forced-commonjs");',
            `const forcedJson = (await import(${JSON.stringify(`${formatRoot}/typed-entry.mjs`)})).default;`,
            'assert.deepStrictEqual(forcedJson, { kind: "forced-json" });',
            `assert.strictEqual((await import(${JSON.stringify(`${formatRoot}/typed-entry-two.mjs`)})).default, forcedJson);`,
            'let untypedError;',
            `try { await import(${JSON.stringify(`${formatRoot}/untyped-entry.mjs`)}); } catch (error) { untypedError = error; }`,
            'assert.strictEqual(untypedError && untypedError.code, "ERR_IMPORT_ATTRIBUTE_MISSING");',
            'assert.deepStrictEqual((await import("virtual:short-json")).default, { shortJson: true });',
            'assert.strictEqual(',
            '  (await import("virtual:short-module", { with: { type: "json" } })).default,',
            '  "short-module",',
            ');',
            'assert.deepStrictEqual(',
            '  (await import("virtual:source-commonjs-json")).default,',
            '  {',
            '    value: { kind: "source-required-json" },',
            '    invalidCode: "ERR_IMPORT_ATTRIBUTE_MISSING",',
            '  },',
            ');',
        ].join('\n')));
        assert.ok(globalThis.__forcedFormatHookRecords.some(record =>
            record.hook === 'resolve' &&
            record.specifier === 'virtual:forced-json' &&
            record.attrs.type === 'json'
        ));
        assert.ok(globalThis.__forcedFormatHookRecords.some(record =>
            record.hook === 'load' &&
            record.url === pathToFileURL(`${formatRoot}/data.odd`).href &&
            record.attrs.type === 'json'
        ));
        assert.ok(globalThis.__forcedFormatHookRecords.some(record =>
            record.hook === 'load' &&
            record.url === pathToFileURL(`${formatRoot}/source-required.json`).href &&
            record.attrs.type === 'json'
        ));

        const cacheRoot = `${root}/cache-replacement`;
        fs.mkdirSync(cacheRoot, { recursive: true });
        fs.writeFileSync(
            `${cacheRoot}/dep.cjs`,
            'module.exports = ++globalThis.__moduleCacheReplacementEvaluations;',
        );
        globalThis.__moduleCacheReplacementEvaluations = 0;
        const existingRequire = createRequire(`${cacheRoot}/entry.cjs`);
        const oldCache = existingRequire.cache;
        const Module = (await import('node:module')).default;
        const originalCache = Module._cache;
        assert.strictEqual(existingRequire('./dep.cjs'), 1);
        try {
            Module._cache = Object.create(null);
            assert.strictEqual(existingRequire('./dep.cjs'), 2);
            assert.notStrictEqual(existingRequire.cache, Module._cache);
            assert.strictEqual(existingRequire.cache, oldCache);
            assert.ok(Object.keys(Module._cache).some(key => key.endsWith('/dep.cjs')));
        } finally {
            Module._cache = originalCache;
        }

        globalThis.__caughtDefaultLoadAttributeError = undefined;
        const catchDefaultLoadLoader = [
            `const target = ${JSON.stringify(pathToFileURL(`${formatRoot}/catch-default.odd`).href)};`,
            'export function resolve(specifier, context, next) {',
            '  if (specifier === "virtual:catch-default-json") {',
            '    return { shortCircuit: true, url: target, format: "json" };',
            '  }',
            '  return next(specifier, context);',
            '}',
            'export function load(url, context, next) {',
            '  if (url === target && context.importAttributes.type === undefined) {',
            '    return next(url, context).catch(error => {',
            '      globalThis.__caughtDefaultLoadAttributeError = error.code;',
            '      return { shortCircuit: true, format: "module", source: "export default \'caught-default-load\'" };',
            '    });',
            '  }',
            '  return next(url, context);',
            '}',
        ].join('\n');
        const catchDefaultLoadLoaderUrl =
            'data:text/javascript,' + encodeURIComponent(catchDefaultLoadLoader);
        await import('data:text/javascript,' + encodeURIComponent([
            'const assert = globalThis.__wasm_rquickjs_module_resolution_assert;',
            'const register = globalThis.__wasm_rquickjs_module_resolution_register;',
            `register(${JSON.stringify(catchDefaultLoadLoaderUrl)});`,
            'assert.strictEqual(',
            '  (await import("virtual:catch-default-json")).default,',
            '  "caught-default-load",',
            ');',
        ].join('\n')));
        assert.strictEqual(
            globalThis.__caughtDefaultLoadAttributeError,
            'ERR_IMPORT_ATTRIBUTE_MISSING',
        );

        delete globalThis.__wasm_rquickjs_module_resolution_assert;
        delete globalThis.__wasm_rquickjs_module_resolution_register;
        delete globalThis.__registeredLoaderObservedParents;
        delete globalThis.__loaderRealmCjsEvaluation;
        delete globalThis.__loaderRealmCjsEvaluations;
        delete globalThis.__loaderRealmNestedCjsEvaluation;
        delete globalThis.__loaderRealmLazyCjsEvaluation;
        delete globalThis.__forcedFormatHookRecords;
        delete globalThis.__moduleCacheReplacementEvaluations;
        delete globalThis.__caughtDefaultLoadAttributeError;
        return true;
    } catch (error) {
        process.execArgv.length = 0;
        for (const arg of originalExecArgv) process.execArgv.push(arg);
        delete globalThis.__wasm_rquickjs_module_resolution_assert;
        delete globalThis.__wasm_rquickjs_module_resolution_register;
        delete globalThis.__registeredLoaderObservedParents;
        delete globalThis.__loaderRealmCjsEvaluation;
        delete globalThis.__loaderRealmCjsEvaluations;
        delete globalThis.__loaderRealmNestedCjsEvaluation;
        delete globalThis.__loaderRealmLazyCjsEvaluation;
        delete globalThis.__forcedFormatHookRecords;
        delete globalThis.__moduleCacheReplacementEvaluations;
        delete globalThis.__caughtDefaultLoadAttributeError;
        console.error(error);
        throw error;
    }
};

export const testRegisteredLoaderResolveResultNotMutated = async () => {
    try {
        const root = '/registered-loader-normalize-app';
        const targetPath = `${root}/target.mjs`;
        const returnedUrl = pathToFileURL(targetPath).href;
        fs.mkdirSync(root, { recursive: true });
        fs.writeFileSync(targetPath, 'export default true;');
        fs.writeFileSync(
            `${root}/loader.mjs`,
            [
                `const returnedUrl = ${JSON.stringify(returnedUrl)};`,
                'let returned;',
                'let urlReads = 0;',
                'export function resolve(specifier, context, next) {',
                '  if (specifier === "virtual:normalized-path") {',
                '    returned = {',
                '      shortCircuit: true,',
                '      get url() { urlReads++; return returnedUrl; },',
                '      set url(value) { throw new Error("resolve result URL was mutated: " + value); },',
                '      format: "module",',
                '    };',
                '    return returned;',
                '  }',
                '  return next(specifier, context);',
                '}',
                'export function load(url, context, next) {',
                '  if (url === returnedUrl) {',
                '    if (!returned) throw new Error("resolve result was not captured");',
                '    if (urlReads === 0) throw new Error("resolve result URL was not read");',
                '  }',
                '  return next(url, context);',
                '}',
            ].join('\n'),
        );
        globalThis.__wasm_rquickjs_registered_loaders = [];
        globalThis.__wasm_rquickjs_module_resolution_assert = assert;
        globalThis.__wasm_rquickjs_module_resolution_register = (await import('node:module')).register;
        await import('data:text/javascript,' + encodeURIComponent([
            'const assert = globalThis.__wasm_rquickjs_module_resolution_assert;',
            'const register = globalThis.__wasm_rquickjs_module_resolution_register;',
            `register(${JSON.stringify(pathToFileURL(`${root}/loader.mjs`).href)});`,
            'assert.strictEqual((await import("virtual:normalized-path")).default, true);',
        ].join('\n')));
        delete globalThis.__wasm_rquickjs_module_resolution_assert;
        delete globalThis.__wasm_rquickjs_module_resolution_register;
        return true;
    } catch (error) {
        delete globalThis.__wasm_rquickjs_module_resolution_assert;
        delete globalThis.__wasm_rquickjs_module_resolution_register;
        console.error(error);
        throw error;
    }
};

export const testEsmForbiddenCjsGlobals = async () => {
    try {
        const root = '/esm-forbidden-cjs-globals-app';
        fs.mkdirSync(root, { recursive: true });
        fs.writeFileSync(
            `${root}/main.mjs`,
            [
                'export default [',
                '  typeof arguments,',
                '  typeof this,',
                '  typeof exports,',
                '  typeof require,',
                '  typeof module,',
                '  typeof __filename,',
                '  typeof __dirname,',
                '];',
                'export const meta = [typeof import.meta.url, typeof import.meta.filename, typeof import.meta.dirname];',
            ].join('\n'),
        );
        fs.writeFileSync(
            `${root}/declared.mjs`,
            [
                'const require = () => "local-require";',
                'const exports = "local-exports";',
                'const module = "local-module";',
                'const __filename = "local-filename";',
                'const __dirname = "local-dirname";',
                'export default [require(), exports, module, __filename, __dirname];',
            ].join('\n'),
        );
        fs.writeFileSync(
            `${root}/bindings.mjs`,
            [
                'export const req = "imported-require";',
                'export const exp = "imported-exports";',
                'export const mod = "imported-module";',
                'export const file = "imported-filename";',
                'export const dir = "imported-dirname";',
            ].join('\n'),
        );
        fs.writeFileSync(
            `${root}/imported.mjs`,
            [
                'import { req as require, exp as exports, mod as module, file as __filename, dir as __dirname } from "./bindings.mjs";',
                'export default [require, exports, module, __filename, __dirname];',
            ].join('\n'),
        );
        fs.writeFileSync(`${root}/rhs-require.mjs`, 'const value = require; export default value;');
        fs.writeFileSync(
            `${root}/param-require.mjs`,
            [
                'function local(require) { return require; }',
                'export default [local("local-require"), typeof require];',
            ].join('\n'),
        );
        fs.writeFileSync(`${root}/direct.mjs`, 'Object.defineProperty(exports, "__esModule", { value: true });');
        const imported = await import(pathToFileURL(`${root}/main.mjs`).href);
        assert.deepStrictEqual(imported.default, [
            'undefined',
            'undefined',
            'undefined',
            'undefined',
            'undefined',
            'undefined',
            'undefined',
        ]);
        assert.deepStrictEqual(imported.meta, ['string', 'string', 'string']);
        assert.deepStrictEqual((await import(pathToFileURL(`${root}/declared.mjs`).href)).default, [
            'local-require',
            'local-exports',
            'local-module',
            'local-filename',
            'local-dirname',
        ]);
        assert.deepStrictEqual((await import(pathToFileURL(`${root}/imported.mjs`).href)).default, [
            'imported-require',
            'imported-exports',
            'imported-module',
            'imported-filename',
            'imported-dirname',
        ]);
        assert.deepStrictEqual((await import(pathToFileURL(`${root}/param-require.mjs`).href)).default, [
            'local-require',
            'undefined',
        ]);
        await assert.rejects(import(pathToFileURL(`${root}/rhs-require.mjs`).href), {
            name: 'ReferenceError',
            message: /require is not defined/,
        });
        await assert.rejects(import(pathToFileURL(`${root}/direct.mjs`).href), {
            name: 'ReferenceError',
            message: /exports is not defined/,
        });
        await assert.rejects(
            import('data:text/javascript,' + encodeURIComponent('if (false) { const exports = 1; } Object.keys(exports);')),
            {
                name: 'ReferenceError',
                message: /exports is not defined in ES module scope/,
            },
        );
        await assert.rejects(
            import('data:text/javascript,' + encodeURIComponent('for (let exports of []) {} Object.keys(exports);')),
            {
                name: 'ReferenceError',
                message: /exports is not defined in ES module scope/,
            },
        );
        await assert.rejects(
            import('data:text/javascript,' + encodeURIComponent('for (let exports of [1]) Object.keys(exports); Object.keys(exports);')),
            {
                name: 'ReferenceError',
                message: /exports is not defined in ES module scope/,
            },
        );
        await assert.rejects(
            import('data:text/javascript,' + encodeURIComponent('for await (let exports of []) {} Object.keys(exports);')),
            {
                name: 'ReferenceError',
                message: /exports is not defined in ES module scope/,
            },
        );
        await assert.rejects(
            import('data:text/javascript,' + encodeURIComponent('export default ({ var: exports });')),
            {
                name: 'ReferenceError',
                message: /exports is not defined in ES module scope/,
            },
        );
        await assert.rejects(
            import('data:text/javascript,' + encodeURIComponent('export default ({ const: exports });')),
            {
                name: 'ReferenceError',
                message: /exports is not defined in ES module scope/,
            },
        );
        await import('data:text/javascript,' + encodeURIComponent('if (true) { const exports = 1; Object.keys(exports); } export default 1;'));
        await import('data:text/javascript,' + encodeURIComponent('try { throw { a: 1 }; } catch (exports) { Object.keys(exports); } export default 1;'));
        await assert.rejects(
            import('data:text/javascript,' + encodeURIComponent('if (false) { var exports = 1; } Object.keys(exports); export default 1;')),
            {
                name: 'TypeError',
                message: /Cannot convert undefined or null to object/,
            },
        );
        return true;
    } catch (error) {
        console.error(error);
        throw error;
    }
};

export const testCjsDynamicImportAttributeScanner = async () => {
    try {
        fs.mkdirSync('/cjs-dynamic-import-attr-scanner', { recursive: true });
        fs.writeFileSync('/cjs-dynamic-import-attr-scanner/data.json', '{"fromCjs":true}');
        fs.mkdirSync('/cjs-dynamic-import-attr-scanner/eval-a', { recursive: true });
        fs.mkdirSync('/cjs-dynamic-import-attr-scanner/eval-b', { recursive: true });
        fs.writeFileSync('/cjs-dynamic-import-attr-scanner/eval-a/target.mjs', 'export default "eval-a";');
        fs.writeFileSync('/cjs-dynamic-import-attr-scanner/eval-b/target.mjs', 'export default "eval-b";');
        fs.writeFileSync('/cjs-dynamic-import-attr-scanner/eval-a/target.json', '{"value":"eval-json"}');
        for (const name of ['a', 'b']) {
            fs.writeFileSync(`/cjs-dynamic-import-attr-scanner/eval-${name}/caller.cjs`, [
                'exports.load = () => eval(\'import("./target.mjs")\');',
                'exports.loadAbsolute = () => eval(\'import("file:///cjs-dynamic-import-attr-scanner/eval-' + name + '/target.mjs")\');',
                'exports.loadIndirect = () => Promise.resolve(\'import("node:fs")\').then(eval);',
                'exports.loadNested = () => eval(\'eval(\\\'import("./target.mjs")\\\')\');',
                'exports.loadCollision = () => { globalThis.__wasm_rquickjs_cjs_eval_bridge = {}; const source = "const __wasm_rquickjs_cjs_eval_br\\\\u0069dge_1 = 0; import(\\\'./target.mjs\\\')"; const result = eval(source); delete globalThis.__wasm_rquickjs_cjs_eval_bridge; return result; };',
                'exports.loadJson = () => eval(\'import("./target.json", { with: { type: "json" } })\');',
            ].join('\n'));
        }
        fs.writeFileSync('/cjs-dynamic-import-attr-scanner/module.cjs', [
            'const assert = require("node:assert");',
            'const imporあ = "non-ascii keyword prefix";',
            'const あimport = () => "non-ascii identifier prefix";',
            'const importあ = "non-ascii identifier suffix";',
            'assert.strictEqual(imporあ, "non-ascii keyword prefix");',
            'assert.strictEqual(あimport(), "non-ascii identifier prefix");',
            'assert.strictEqual(importあ, "non-ascii identifier suffix");',
            'const stringLiteral = "import(\\"./missing-string.json\\", { with: { type: \\"json\\" } })";',
            'const templateLiteral = `before ${"import(\\"./missing-template.json\\", { with: { type: \\"json\\" } })"} after`;',
            'const regexLiteral = /import\\(\\"\\.\\/missing-regex\\.json\\", \\{ with: \\{ type: \\"json\\" \\} \\}\\)/;',
            'const commentedAssignmentRegexLiteral = /* scanner comment */ /import(".+")/.source;',
            'function returnedRegexLiteral() { return /* scanner comment */ /import(".+")/.source; }',
            'function shadowedEval() { const eval = (value) => value; return eval(\'import("./not-loaded.mjs")\'); }',
            '// import("./missing-comment.json", { with: { type: "json" } });',
            'const objectMethod = { import(value, options) { return [value, options.with.type]; } };',
            'class ImportMethods {',
            '  static import(value, options) { return [value, options.with.type]; }',
            '}',
            'exports.run = async function run() {',
            '  assert.deepStrictEqual(objectMethod.import("object", { with: { type: "json" } }), ["object", "json"]);',
            '  assert.deepStrictEqual(ImportMethods.import("static", { with: { type: "json" } }), ["static", "json"]);',
            '  const imported = await import("./data.json", { with: { type: "json" } });',
            '  const spaced = await import ("./data.json", { with: { type: "json" } });',
            '  const commented = await import /* scanner comment */ ("./data.json", { with: { type: "json" } });',
            '  const commentedInside = await import( /* inside call */ "./data.json" /* before options */, { with: { type: "json" } });',
            '  const regexSpecifier = await import(/\\)/.test(")") ? "./data.json" : "./missing-regex-delimiter.json", { with: { type: "json" } });',
            '  const commentedSpecifier = await import((true /* ) */ ? "./data.json" : "./missing-comment-delimiter.json"), { with: { type: "json" } });',
            '  const commentedOptions = await import("./data.json", { with: /* ) */ { type: "json" } });',
            '  const templateImported = await `${(await import("./data.json", { with: { type: "json" } })).default.fromCjs}`;',
            '  const nested = await import((await import("./name.json", { with: { type: "json" } })).default.name, { with: { type: "json" } });',
            '  return { stringLiteral, templateLiteral, regexLiteral: regexLiteral.source, commentedAssignmentRegexLiteral, returnedRegexLiteral: returnedRegexLiteral(), shadowedEval: shadowedEval(), json: imported.default, spaced: spaced.default, commented: commented.default, commentedInside: commentedInside.default, regexSpecifier: regexSpecifier.default, commentedSpecifier: commentedSpecifier.default, commentedOptions: commentedOptions.default, templateImported, nested: nested.default };',
            '};',
        ].join('\n'));
        fs.writeFileSync('/cjs-dynamic-import-attr-scanner/name.json', '{"name":"./data.json"}');

        const result = (await import('/cjs-dynamic-import-attr-scanner/module.cjs')).default;
        const value = await result.run();
        assert.strictEqual(
            value.stringLiteral,
            'import("./missing-string.json", { with: { type: "json" } })',
        );
        assert.strictEqual(
            value.templateLiteral,
            'before import("./missing-template.json", { with: { type: "json" } }) after',
        );
        assert.match(value.regexLiteral, /missing-regex/);
        assert.strictEqual(value.commentedAssignmentRegexLiteral, 'import(".+")');
        assert.strictEqual(value.returnedRegexLiteral, 'import(".+")');
        assert.strictEqual(value.shadowedEval, 'import("./not-loaded.mjs")');
        assert.deepStrictEqual(value.json, { fromCjs: true });
        assert.deepStrictEqual(value.spaced, { fromCjs: true });
        assert.deepStrictEqual(value.commented, { fromCjs: true });
        assert.deepStrictEqual(value.commentedInside, { fromCjs: true });
        assert.deepStrictEqual(value.regexSpecifier, { fromCjs: true });
        assert.deepStrictEqual(value.commentedSpecifier, { fromCjs: true });
        assert.deepStrictEqual(value.commentedOptions, { fromCjs: true });
        assert.strictEqual(value.templateImported, 'true');
        assert.deepStrictEqual(value.nested, { fromCjs: true });
        const evalA = (await import('/cjs-dynamic-import-attr-scanner/eval-a/caller.cjs')).default;
        const evalB = (await import('/cjs-dynamic-import-attr-scanner/eval-b/caller.cjs')).default;
        assert.strictEqual((await evalA.load()).default, 'eval-a');
        assert.strictEqual((await evalA.load()).default, 'eval-a');
        assert.strictEqual((await evalB.load()).default, 'eval-b');
        assert.strictEqual((await evalA.loadAbsolute()).default, 'eval-a');
        assert.strictEqual((await evalA.loadNested()).default, 'eval-a');
        assert.strictEqual((await evalA.loadCollision()).default, 'eval-a');
        assert.deepStrictEqual((await evalA.loadJson()).default, { value: 'eval-json' });
        await assert.rejects(evalA.loadIndirect(), { code: 'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING' });
        return true;
    } catch (error) {
        console.error(error);
        throw error;
    }
};

export const testLoaderCommonjsSourceNamedExports = async () => {
    let moduleBuiltin;
    let originalLoaderExtension;
    let loaderExtensionCalls = 0;
    try {
        fs.mkdirSync('/loader-cjs-source-app', { recursive: true });
        fs.writeFileSync('/loader-cjs-source-app/package.json', JSON.stringify({
            imports: {
                '#loader-import': './imports-target.cjs',
                '#sync-loader-import-condition': {
                    customSyncLoader: './sync-loader-import-custom.cjs',
                    default: './sync-loader-import-default.cjs',
                },
                '#sync-loader-missing-target': './sync-loader-missing-target.cjs',
            },
        }));
        fs.writeFileSync('/loader-cjs-source-app/dep.cjs', 'module.exports = { depValue: 17 };');
        fs.writeFileSync('/loader-cjs-source-app/imports-target.cjs', 'exports.importsReexported = 102;');
        fs.writeFileSync('/loader-cjs-source-app/sync-loader-import-custom.cjs', 'exports.syncLoaderImportValue = "custom-import";');
        fs.writeFileSync('/loader-cjs-source-app/sync-loader-import-default.cjs', 'exports.syncLoaderImportValue = "default-import";');
        fs.writeFileSync('/loader-cjs-source-app/reexport-dep.cjs', 'exports.reexported = 91;');
        fs.writeFileSync('/loader-cjs-source-app/export-star-dep.cjs', 'exports.starFromDep = 104;');
        fs.writeFileSync('/loader-cjs-source-app/on-disk-helper-reexport.cjs', [
            'const tslib_1 = {};',
            'tslib_1.__exportStar = function (module, target) {',
            '  for (const key of Object.keys(module)) {',
            '    if (key !== "default" && key !== "__esModule") target[key] = module[key];',
            '  }',
            '};',
            'tslib_1.__exportStar(require("./export-star-dep.cjs"), exports);',
        ].join('\n'));
        fs.writeFileSync('/loader-cjs-source-app/on-disk-deep-helper-reexport.cjs', [
            'const ns = { helpers: {} };',
            'ns.helpers.__exportStar = function (module, target) {',
            '  for (const key of Object.keys(module)) {',
            '    if (key !== "default" && key !== "__esModule") target[key] = module[key];',
            '  }',
            '};',
            'ns.helpers.__exportStar(require("./export-star-dep.cjs"), exports);',
        ].join('\n'));
        fs.mkdirSync('/loader-cjs-source-app/dot-reexport-dir', { recursive: true });
        fs.writeFileSync('/loader-cjs-source-app/dot-reexport-dir/index.js', 'exports.dotReexported = 103;');
        fs.writeFileSync('/loader-cjs-source-app/guard-dep.cjs', 'exports.foo = "foo"; exports.bar = "bar";');
        fs.writeFileSync('/loader-cjs-source-app/direct-guard-dep.cjs', 'exports.directGuarded = 93;');
        fs.writeFileSync('/loader-cjs-source-app/object-guard-dep.cjs', 'exports.objectGuarded = 94;');
        fs.writeFileSync('/loader-cjs-source-app/prototype-guard-dep.cjs', 'exports.prototypeGuarded = 95;');
        fs.writeFileSync('/loader-cjs-source-app/nested-dep.cjs', 'exports.nested = { nestedValue: 92 };');
        fs.writeFileSync('/loader-cjs-source-app/tag-dep.cjs', 'module.exports = function tag() { return { reexported: 1 }; }; module.exports.reexported = 91;');
        fs.writeFileSync('/loader-cjs-source-app/aliased-dep.cjs', 'exports.aliasValue = 77;');
        fs.writeFileSync('/loader-cjs-source-app/source-less.loader', 'this is intentionally not JavaScript');
        fs.writeFileSync(
            '/loader-cjs-source-app/source-less.cjs',
            'module.exports = { sourceLessCommonJs: true };',
        );
        fs.writeFileSync('/loader-cjs-source-app/source-less.json', '{"sourceLessJson":true}');
        moduleBuiltin = await import('node:module');
        originalLoaderExtension = moduleBuiltin.default._extensions['.loader'];
        moduleBuiltin.default._extensions['.loader'] = (mod, filename) => {
            loaderExtensionCalls++;
            mod.exports = {
                filename,
                parentFilename: mod.parent && mod.parent.filename,
                sourceLessExtension: true,
            };
        };
        fs.mkdirSync('/loader-cjs-source-app/node_modules/loader-bare-dep', { recursive: true });
        fs.writeFileSync('/loader-cjs-source-app/node_modules/loader-bare-dep/package.json', JSON.stringify({ main: 'index.cjs' }));
        fs.writeFileSync('/loader-cjs-source-app/node_modules/loader-bare-dep/index.cjs', 'exports.bareReexported = 101;');
        fs.mkdirSync('/loader-cjs-source-app/node_modules/sync-loader-pkg', { recursive: true });
        fs.writeFileSync('/loader-cjs-source-app/node_modules/sync-loader-pkg/package.json', JSON.stringify({
            name: 'sync-loader-pkg',
            exports: {
                customSyncLoader: './custom.cjs',
                default: './default.cjs',
            },
        }));
        fs.writeFileSync('/loader-cjs-source-app/node_modules/sync-loader-pkg/custom.cjs', 'exports.syncLoaderPackageValue = "custom-package";');
        fs.writeFileSync('/loader-cjs-source-app/node_modules/sync-loader-pkg/default.cjs', 'exports.syncLoaderPackageValue = "default-package";');
        fs.mkdirSync('/loader-cjs-source-app/node_modules/sync-loader-mode-pkg', { recursive: true });
        fs.writeFileSync('/loader-cjs-source-app/node_modules/sync-loader-mode-pkg/package.json', JSON.stringify({
            name: 'sync-loader-mode-pkg',
            exports: {
                import: './import.mjs',
                require: './require.cjs',
                default: './default.cjs',
            },
        }));
        fs.writeFileSync('/loader-cjs-source-app/node_modules/sync-loader-mode-pkg/import.mjs', 'export default "import-branch";');
        fs.writeFileSync('/loader-cjs-source-app/node_modules/sync-loader-mode-pkg/require.cjs', 'exports.syncLoaderModeValue = "require-branch";');
        fs.writeFileSync('/loader-cjs-source-app/node_modules/sync-loader-mode-pkg/default.cjs', 'exports.syncLoaderModeValue = "default-branch";');
        fs.mkdirSync('/loader-cjs-source-app/node_modules/sync-loader-missing-pkg', { recursive: true });
        fs.writeFileSync('/loader-cjs-source-app/node_modules/sync-loader-missing-pkg/package.json', JSON.stringify({
            name: 'sync-loader-missing-pkg',
            exports: {
                customSyncLoader: './missing.cjs',
                default: './default.cjs',
            },
        }));
        fs.writeFileSync('/loader-cjs-source-app/node_modules/sync-loader-missing-pkg/default.cjs', 'exports.unused = true;');
        await import('data:text/javascript,' + encodeURIComponent([
            'import assert from "node:assert";',
            'import Module, { register } from "node:module";',
            'function resolve(specifier, context, next) {',
            '  if (specifier === "virtual:loader-cjs") {',
            '    return { shortCircuit: true, url: "virtual:loader-cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:sync-chain-incomplete") {',
            '    return { url: "virtual:sync-chain-incomplete", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-file") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/source.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-reexport") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/reexport.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-helper-reexport") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/helper-reexport.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-deep-helper-reexport") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/deep-helper-reexport.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-helper-noncopy-reexport") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/helper-noncopy-reexport.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-bare-reexport") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/bare-reexport.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-imports-reexport") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/imports-reexport.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-dot-reexport") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/dot-reexport-dir/reexport.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-reexport-continuation") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/reexport-continuation.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-member-reexport") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/member-reexport.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-member-define-property") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/member-define-property.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-member-exports") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/member-exports.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-member-module") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/member-module.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-keys-reexport") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/keys-reexport.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-keys-bare-reexport") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/keys-bare-reexport.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-keys-imports-reexport") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/keys-imports-reexport.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-keys-member-require") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/keys-member-require.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-keys-string-first-guard") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/keys-string-first-guard.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-keys-asi") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/keys-asi.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-keys-asi-unary") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/keys-asi-unary.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-keys-asi-before-binding") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/keys-asi-before-binding.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-keys-commented") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/keys-commented.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-keys-line-comment-boundary") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/keys-line-comment-boundary.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-keys-block-comment-boundary") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/keys-block-comment-boundary.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-keys-hasown-return-guard") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/keys-hasown-return-guard.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-keys-hasown-return-negative") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/keys-hasown-return-negative.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-keys-duplicate-guard") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/keys-duplicate-guard.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-keys-duplicate-enumerable") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/keys-duplicate-enumerable.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-keys-getter-only") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/keys-getter-only.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-keys-getter-before-enumerable") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/keys-getter-before-enumerable.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-keys-direct-hasown-guard") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/keys-direct-hasown-guard.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-keys-object-hasown-guard") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/keys-object-hasown-guard.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-keys-prototype-hasown-guard") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/keys-prototype-hasown-guard.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-keys-semantic-guard") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/keys-semantic-guard.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-keys-negative") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/keys-negative.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-keys-rhs-member") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/keys-rhs-member.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-keys-nested") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/keys-nested.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-keys-scoped-binding") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/keys-scoped-binding.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-keys-continuation") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/keys-continuation.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-keys-tagged-template") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/keys-tagged-template.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-exports-reassign") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/exports-reassign.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-view") {',
            '    return { shortCircuit: true, url: "virtual:loader-cjs-view", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-proto-assignment") {',
            '    return { shortCircuit: true, url: "virtual:loader-cjs-proto-assignment", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-object-require-spread-relative") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/object-require-spread-relative.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-object-require-spread-member") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/object-require-spread-member.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-object-require-spread-call") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/object-require-spread-call.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-object-require-spread-optional") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/object-require-spread-optional.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-object-require-spread-bracket") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/object-require-spread-bracket.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-object-require-spread-tagged") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/object-require-spread-tagged.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier.startsWith("virtual:loader-cjs-object-")) {',
            '    return { shortCircuit: true, url: specifier, format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-define-getters") {',
            '    return { shortCircuit: true, url: specifier, format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-collision-a") {',
            '    return { shortCircuit: true, url: "virtual:a:b", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-collision-b") {',
            '    return { shortCircuit: true, url: "virtual:a_3Ab", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:child") {',
            '    return { shortCircuit: true, url: "virtual:child", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-retry") {',
            '    return { shortCircuit: true, url: "virtual:loader-cjs-retry", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:loader-cjs-cycle-a" || specifier === "virtual:loader-cjs-cycle-b") {',
            '    return { shortCircuit: true, url: specifier, format: "commonjs" };',
            '  }',
            '  if (specifier === "alias-from-next") {',
            '    const result = next("./aliased-dep.cjs", { parentURL: "file:///loader-cjs-source-app/entry.cjs" });',
            '    if (Object.prototype.hasOwnProperty.call(result, "source")) throw new Error("relative nextResolve eagerly read CJS source");',
            '    return result;',
            '  }',
            '  if (specifier === "alias-file-url-from-next") {',
            '    const result = next("file:///loader-cjs-source-app/aliased-dep.cjs", context);',
            '    if (Object.prototype.hasOwnProperty.call(result, "source")) throw new Error("file URL nextResolve eagerly read CJS source");',
            '    return result;',
            '  }',
            '  if (specifier === "alias-source-less-extension") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/source-less.loader", format: "commonjs" };',
            '  }',
            '  if (specifier === "alias-source-less-commonjs") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/source-less.cjs", format: "commonjs" };',
            '  }',
            '  if (specifier === "alias-source-less-json") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/source-less.json", format: "json" };',
            '  }',
            '  if (specifier === "alias-missing-file-url-from-next") {',
            '    const result = next("file:///loader-cjs-source-app/missing.cjs", context);',
            '    if (result !== undefined) throw new Error("missing file URL nextResolve returned metadata");',
            '    return { shortCircuit: true, url: "virtual:missing-file-url-fallback", format: "commonjs" };',
            '  }',
            '  if (specifier === "alias-imports-from-next") {',
            '    const result = next("#sync-loader-import-condition", { parentURL: "file:///loader-cjs-source-app/entry.cjs", conditions: ["customSyncLoader"] });',
            '    if (Object.prototype.hasOwnProperty.call(result, "source")) throw new Error("imports nextResolve eagerly read CJS source");',
            '    return result;',
            '  }',
            '  if (specifier === "alias-package-from-next") {',
            '    const result = next("sync-loader-pkg", { parentURL: "file:///loader-cjs-source-app/entry.cjs", conditions: ["customSyncLoader"] });',
            '    if (Object.prototype.hasOwnProperty.call(result, "source")) throw new Error("package nextResolve eagerly read CJS source");',
            '    return result;',
            '  }',
            '  if (specifier === "alias-mode-package-from-next") {',
            '    return next("sync-loader-mode-pkg", { parentURL: "file:///loader-cjs-source-app/entry.cjs" });',
            '  }',
            '  if (specifier === "alias-missing-imports-from-next") {',
            '    return next("#sync-loader-missing-target", { parentURL: "file:///loader-cjs-source-app/entry.cjs" });',
            '  }',
            '  if (specifier === "alias-missing-package-from-next") {',
            '    return next("sync-loader-missing-pkg", { parentURL: "file:///loader-cjs-source-app/entry.cjs", conditions: ["customSyncLoader"] });',
            '  }',
            '  if (specifier === "alias-virtual-parent-package-from-next") {',
            '    return next("sync-loader-pkg", { parentURL: "virtual:loader-cjs", conditions: ["customSyncLoader"] });',
            '  }',
            '  if (specifier === "alias-fs") {',
            '    return { shortCircuit: true, url: "node:fs", format: "builtin" };',
            '  }',
            '  if (specifier === "alias-fs-next-bare") {',
            '    const result = next("fs", context);',
            '    if (result.url !== "node:fs") throw new Error("CJS nextResolve did not preserve bare builtin: " + result.url);',
            '    if (result.format !== "builtin") throw new Error("CJS nextResolve did not report bare builtin format: " + result.format);',
            '    return result;',
            '  }',
            '  if (specifier === "alias-fs-next-node") {',
            '    const result = next("node:fs", context);',
            '    if (result.url !== "node:fs") throw new Error("CJS nextResolve changed node: builtin URL: " + result.url);',
            '    if (result.format !== "builtin") throw new Error("CJS nextResolve did not report node: builtin format: " + result.format);',
            '    return result;',
            '  }',
            '  if (specifier === "virtual:file-query-a") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/query.cjs?one", format: "commonjs" };',
            '  }',
            '  if (specifier === "virtual:file-query-b") {',
            '    return { shortCircuit: true, url: "file:///loader-cjs-source-app/query.cjs?two", format: "commonjs" };',
            '  }',
            '  return next(specifier, context);',
            '}',
            'function sourceView(text) {',
            '  const bytes = new Uint8Array(text.length + 4);',
            '  bytes[0] = 33;',
            '  bytes[1] = 33;',
            '  for (let i = 0; i < text.length; i++) bytes[i + 2] = text.charCodeAt(i);',
            '  bytes[text.length + 2] = 33;',
            '  bytes[text.length + 3] = 33;',
            '  return bytes.subarray(2, text.length + 2);',
            '}',
            'function load(url, context, next) {',
            '  if (url === "virtual:loader-cjs") {',
            '    return {',
            '      shortCircuit: true,',
            '      format: "commonjs",',
            '      source: [',
            '        "const fs = require(\\"node:fs\\");",',
            '        "module.exports = fs;",',
            '        "module.exports.__fromLoader = true;",',
            '        "module.exports.virtualFilename = __filename;",',
            '        "module.exports.virtualDirname = __dirname;",',
            '        "module.exports.virtualModuleId = module.id;",',
            '        "module.exports.virtualModuleFilename = module.filename;",',
            '        "module.exports.modulePaths = module.paths.slice();",',
            '        "module.exports.moduleParentNull = module.parent === null;",',
            '        "module.exports.loadedDuringEvaluation = module.loaded;",',
            '        "module.exports.getLoaded = () => module.loaded;",',
            '        "module.exports[\\"escaped\\\\u004eame\\"] = 42;",',
            '        "module.exports[\\"brace\\\\u{4e}ame\\"] = 84;",',
            '        "module.exports.constructor = \\"own-constructor\\";",',
            '        "module.exports.toString = \\"own-toString\\";",',
            '        "module.exports.__proto__ = \\"assigned-proto\\";",',
            '        "Object.defineProperty(module.exports, \\"definedValue\\", { value: 64 });",',
            '        "Object.defineProperty(module.exports, \\"definedProto\\", { value: module.exports.__proto__ });",',
            '        "Object.defineProperty(module.exports, \\"__proto__\\", { value: \\"own-proto\\" });",',
            '        "module.exports.parentToken = 91;",',
            '        "const child = require(\\"virtual:child\\");",',
            '        "module.exports.childValue = child.value;",',
            '        "module.exports.childParentToken = child.parentToken;",',
            '        "module.exports.childCount = module.children.filter((item) => item.exports.value === 123).length;",',
            '        "let retryError; try { require(\\"virtual:loader-cjs-retry\\"); } catch (error) { retryError = error.message; }",',
            '        "module.exports.retryError = retryError;",',
            '        "module.exports.retryAttempt = require(\\"virtual:loader-cjs-retry\\").attempt;",',
            '        "module.exports.retryChildCount = module.children.filter((item) => item.exports.attempt === 2).length;",',
            '        "module.exports.aliasValue = require(\\"alias-from-next\\").aliasValue;",',
            '        "module.exports.aliasResolved = require.resolve(\\"alias-from-next\\");",',
            '        "module.exports.aliasFileUrlValue = require(\\"alias-file-url-from-next\\").aliasValue;",',
            '        "module.exports.aliasFileUrlResolved = require.resolve(\\"alias-file-url-from-next\\");",',
            '        "const sourceLessExtension = require(\\"alias-source-less-extension\\");",',
            '        "module.exports.sourceLessExtension = sourceLessExtension.sourceLessExtension;",',
            '        "module.exports.sourceLessExtensionFilename = sourceLessExtension.filename;",',
            '        "module.exports.sourceLessExtensionParent = sourceLessExtension.parentFilename;",',
            '        "module.exports.sourceLessExtensionSame = sourceLessExtension === require(\\"alias-source-less-extension\\");",',
            '        "module.exports.sourceLessExtensionResolved = require.resolve(\\"alias-source-less-extension\\");",',
            '        "const sourceLessCommonJs = require(\\"alias-source-less-commonjs\\");",',
            '        "module.exports.sourceLessCommonJs = sourceLessCommonJs.sourceLessCommonJs;",',
            '        "module.exports.sourceLessCommonJsSame = sourceLessCommonJs === require(\\"alias-source-less-commonjs\\");",',
            '        "module.exports.sourceLessJson = require(\\"alias-source-less-json\\").sourceLessJson;",',
            '        "module.exports.sourceLessJsonResolved = require.resolve(\\"alias-source-less-json\\");",',
            '        "module.exports.aliasMissingFileUrlResolved = require.resolve(\\"alias-missing-file-url-from-next\\");",',
            '        "module.exports.aliasImportValue = require(\\"alias-imports-from-next\\").syncLoaderImportValue;",',
            '        "module.exports.aliasImportResolved = require.resolve(\\"alias-imports-from-next\\");",',
            '        "module.exports.aliasPackageValue = require(\\"alias-package-from-next\\").syncLoaderPackageValue;",',
            '        "module.exports.aliasPackageResolved = require.resolve(\\"alias-package-from-next\\");",',
            '        "module.exports.aliasModePackageValue = require(\\"alias-mode-package-from-next\\").syncLoaderModeValue;",',
            '        "module.exports.aliasModePackageResolved = require.resolve(\\"alias-mode-package-from-next\\");",',
            '        "try { require(\\"alias-missing-imports-from-next\\"); } catch (e) { module.exports.aliasMissingImportCode = e.code; }",',
            '        "try { require(\\"alias-missing-package-from-next\\"); } catch (e) { module.exports.aliasMissingPackageCode = e.code; }",',
            '        "try { require(\\"alias-virtual-parent-package-from-next\\"); } catch (e) { module.exports.aliasVirtualParentPackageCode = e.code; }",',
            '        "module.exports.aliasFsReadFile = require(\\"alias-fs\\").readFile;",',
            '        "module.exports.aliasFsResolved = require.resolve(\\"alias-fs\\");",',
            '        "module.exports.aliasFsNextBareReadFile = require(\\"alias-fs-next-bare\\").readFile;",',
            '        "module.exports.aliasFsNextBareResolved = require.resolve(\\"alias-fs-next-bare\\");",',
            '        "module.exports.aliasFsNextNodeReadFile = require(\\"alias-fs-next-node\\").readFile;",',
            '        "module.exports.aliasFsNextNodeResolved = require.resolve(\\"alias-fs-next-node\\");",',
            '        "module.exports.childConditions = child.conditions;",',
            '        "module.exports.childFromView = child.fromView;",',
            '        "module.exports.moduleRequireValue = module.require(\\"virtual:child\\").value;",',
            '        "module.exports.childResolved = require.resolve(\\"virtual:child\\");",',
            '        "module.exports.childResolvedWithOptions = require.resolve(\\"virtual:child\\", {});",',
            '        "try { require(\\"virtual:sync-chain-incomplete\\"); } catch (e) { module.exports.syncChainErrorCode = e.code; }",',
            '        "exports.readFile = fs.readFile;",',
            '        "exports.__fromLoader = true;",',
            '        "const obj = { exports: {}, module: { exports: {} } };",',
            '        "obj.exports.falsePositive = true;",',
            '        "obj.module.exports.falsePositive = true;"',
            '      ].join("\\n")',
            '    };',
            '  }',
            '  if (url === "virtual:loader-cjs-view") {',
            '    return {',
            '      shortCircuit: true,',
            '      format: "commonjs",',
            '      source: (() => {',
            '        return sourceView("exports.fromView = true;");',
            '      })()',
            '    };',
            '  }',
            '  if (url === "virtual:loader-cjs-proto-assignment") {',
            '    return { shortCircuit: true, format: "commonjs", source: "module.exports.__proto__ = \\"assigned-proto\\";" };',
            '  }',
            '  if (url === "virtual:loader-cjs-object-values") {',
            '    return { shortCircuit: true, format: "commonjs", source: "const v = 1; const ns = { member: \\"member-value\\" }; module.exports = { shorthand: v, member: ns.member, call: factory(), after: v }; function factory() { return \\"call-value\\"; }" };',
            '  }',
            '  if (url === "virtual:loader-cjs-object-computed") {',
            '    return { shortCircuit: true, format: "commonjs", source: "const v = 1; const key = \\"computed\\"; module.exports = { before: v, [key]: 2, after: v };" };',
            '  }',
            '  if (url === "virtual:loader-cjs-object-spread") {',
            '    return { shortCircuit: true, format: "commonjs", source: "const v = 1; const other = { spread: 2 }; module.exports = { before: v, ...other, after: v };" };',
            '  }',
            '  if (url === "virtual:loader-cjs-object-require-spread") {',
            '    return { shortCircuit: true, format: "commonjs", source: "const v = 1; module.exports = { before: v, ...require(\'virtual:child\'), after: v };" };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/object-require-spread-relative.cjs") {',
            '    return { shortCircuit: true, format: "commonjs", source: "const v = 1; module.exports = { before: v, ...require(\'./reexport-dep.cjs\'), after: v };" };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/object-require-spread-member.cjs") {',
            '    return { shortCircuit: true, format: "commonjs", source: "const v = 1; module.exports = { before: v, ...require(\'./reexport-dep.cjs\').nested, after: v };" };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/object-require-spread-call.cjs") {',
            '    return { shortCircuit: true, format: "commonjs", source: "const v = 1; module.exports = { before: v, ...require(\'./tag-dep.cjs\')(), after: v };" };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/object-require-spread-optional.cjs") {',
            '    return { shortCircuit: true, format: "commonjs", source: "const v = 1; module.exports = { before: v, ...require(\'./reexport-dep.cjs\')?.nested, after: v };" };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/object-require-spread-bracket.cjs") {',
            '    return { shortCircuit: true, format: "commonjs", source: "const v = 1; module.exports = { before: v, ...require(\'./reexport-dep.cjs\')[\'nested\'], after: v };" };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/object-require-spread-tagged.cjs") {',
            '    return { shortCircuit: true, format: "commonjs", source: "const v = 1; module.exports = { before: v, ...require(\'./tag-dep.cjs\')`x`, after: v };" };',
            '  }',
            '  if (url === "virtual:loader-cjs-object-call-spread") {',
            '    return { shortCircuit: true, format: "commonjs", source: "const v = 1; const other = () => ({ spread: 2 }); module.exports = { before: v, ...other(), after: v };" };',
            '  }',
            '  if (url === "virtual:loader-cjs-object-paren-spread") {',
            '    return { shortCircuit: true, format: "commonjs", source: "const v = 1; const other = { spread: 2 }; module.exports = { before: v, ...(other), after: v };" };',
            '  }',
            '  if (url === "virtual:loader-cjs-object-member-spread") {',
            '    return { shortCircuit: true, format: "commonjs", source: "const v = 1; const ns = { other: { spread: 2 } }; module.exports = { before: v, ...ns.other, after: v };" };',
            '  }',
            '  if (url === "virtual:loader-cjs-object-literals") {',
            '    return { shortCircuit: true, format: "commonjs", source: "const v = \\"after\\"; module.exports = { stringLiteral: \\"no\\", numberLiteral: 1, after: v };" };',
            '  }',
            '  if (url === "virtual:loader-cjs-object-primitives") {',
            '    return { shortCircuit: true, format: "commonjs", source: "const v = \\"after\\"; module.exports = { trueValue: true, falseValue: false, nullValue: null, undefinedValue: undefined, after: v };" };',
            '  }',
            '  if (url === "virtual:loader-cjs-object-accessor") {',
            '    return { shortCircuit: true, format: "commonjs", source: "const v = 1; module.exports = { before: v, get getter() { return 2; }, after: v };" };',
            '  }',
            '  if (url === "virtual:loader-cjs-define-getters") {',
            '    return {',
            '      shortCircuit: true,',
            '      format: "commonjs",',
            '      source: [',
            '        "const dep = { value: \\"getter-value\\" };",',
            '        "const value = \\"shorthand-value\\";",',
            '        "Object.defineProperty(exports, \\"getterExport\\", { get() { return dep.value; } });",',
            '        "Object.defineProperty(exports, \\"functionGetterExport\\", { get: function () { return dep.value; } });",',
            '        "Object.defineProperty(exports, \\"namedFunctionGetterExport\\", { get: function getValue() { return dep.value; } });",',
            '        "Object.defineProperty(exports, \\"bracketGetterExport\\", { get() { return dep[\\"value\\"]; } });",',
            '        "Object.defineProperty(exports, \\"valueThenValue\\", { value: \\"first\\", value: \\"second\\" });",',
            '        "Object.defineProperty(exports, \\"valueThenString\\", { value: \\"good\\", \\"value\\": \\"string-wins\\" });",',
            '        "Object.defineProperty(exports, \\"valueThenComputed\\", { value: \\"good\\", [\\"value\\"]: \\"computed-wins\\" });",',
            '        "Object.defineProperty(exports, \\"valueThenShorthand\\", { value: \\"first\\", value });",',
            '        "Object.defineProperty(exports, \\"valueThenMethod\\", { value: \\"first\\", value() { return \\"method-value\\"; } });",',
            '        "Object.defineProperty(exports, \\"arrowGetter\\", { get: () => dep.value });",',
            '        "Object.defineProperty(exports, \\"stringKeyGetter\\", { \\"get\\": function () { return dep.value; } });",',
            '        "Object.defineProperty(exports, \\"shorthandValue\\", { value });",',
            '        "Object.defineProperty(exports, \\"computedValue\\", { [\\"value\\"]: 1 });",',
            '        "Object.defineProperty(exports, \\"multiStatementGetter\\", { get() { const v = dep.value; return v; } });",',
            '        "Object.defineProperty(exports, \\"helperValueDescriptor\\", makeDescriptor({ value: dep.value }));",',
            '        "Object.defineProperty(exports, \\"parameterGetter\\", { get(a) { return dep.value; } });",',
            '        "Object.defineProperty(exports, \\"parameterFunctionGetter\\", { get: function (a) { return dep.value; } });",',
            '        "Object.defineProperty(exports, \\"helperDescriptor\\", makeDescriptor({ get() { return dep.value; } }));",',
            '        "Object.defineProperty(exports, \\"nestedMemberGetter\\", { get() { return dep.value.nested; } });",',
            '        "Object.defineProperty(exports, \\"nestedBracketGetter\\", { get() { return dep[\\"value\\"][\\"nested\\"]; } });",',
            '        "Object.defineProperty(exports, \\"duplicateGet\\", { get() { return dep.value; }, get: function (a) { return dep.value; } });",',
            '        "Object.defineProperty(exports, \\"stringThenValue\\", { \\"value\\": \\"bad\\", value: dep.value });",',
            '        "Object.defineProperty(exports, \\"computedThenValue\\", { [\\"value\\"]: \\"bad\\", value: dep.value });",',
            '        "Object.defineProperty(exports, \\"writableThenValue\\", { writable: true, value: dep.value });",',
            '        "Object.defineProperty(exports, \\"configurableThenValue\\", { configurable: true, value: dep.value });",',
            '        "Object.defineProperty(exports, \\"quotedEnumerableThenValue\\", { \\"enumerable\\": true, value: dep.value });",',
            '        "Object.defineProperty(exports, \\"valueThenFalseEnumerable\\", { value: dep.value, enumerable: false });",',
            '        "Object.defineProperty(exports, \\"hiddenGetter\\", { enumerable: false, get() { return dep.value; } });",',
            '        "Object.defineProperty(exports, \\"truthyEnumerableGetter\\", { enumerable: 1, get() { return dep.value; } });",',
            '        "Object.defineProperty(exports, \\"getterThenEnumerable\\", { get() { return dep.value; }, enumerable: true });",',
            '        "function makeDescriptor(descriptor) { return descriptor; }"',
            '      ].join("\\n")',
            '    };',
            '  }',
            '  if (url === "virtual:a:b") {',
            '    return { shortCircuit: true, format: "commonjs", source: "exports.marker = \\"colon\\";" };',
            '  }',
            '  if (url === "virtual:a_3Ab") {',
            '    return { shortCircuit: true, format: "commonjs", source: "exports.marker = \\"underscore\\";" };',
            '  }',
            '  if (url === "virtual:child") {',
            '    return { shortCircuit: true, format: "commonjs", source: sourceView("exports.value = 123; exports.fromView = true; exports.parentToken = module.parent && module.parent.exports.parentToken; exports.conditions = " + JSON.stringify(context.conditions) + ";") };',
            '  }',
            '  if (url === "virtual:loader-cjs-retry") {',
            '    return { shortCircuit: true, format: "commonjs", source: "globalThis.__loaderCjsRetryAttempt = (globalThis.__loaderCjsRetryAttempt || 0) + 1; if (globalThis.__loaderCjsRetryAttempt === 1) throw new Error(\\"loader retry\\"); exports.attempt = globalThis.__loaderCjsRetryAttempt;" };',
            '  }',
            '  if (url === "virtual:missing-file-url-fallback") {',
            '    return { shortCircuit: true, format: "commonjs", source: "module.exports = true;" };',
            '  }',
            '  if (url === "virtual:loader-cjs-cycle-a") {',
            '    return { shortCircuit: true, format: "commonjs", source: "exports.phase = \\"a-start\\"; const b = require(\\"virtual:loader-cjs-cycle-b\\"); exports.seen = b.seen; exports.loadedDuring = module.loaded; exports.parentNull = module.parent === null; exports.getLoaded = () => module.loaded; exports.phase = \\"a-done\\";" };',
            '  }',
            '  if (url === "virtual:loader-cjs-cycle-b") {',
            '    return { shortCircuit: true, format: "commonjs", source: "exports.seen = require(\\"virtual:loader-cjs-cycle-a\\").phase; exports.parentPhase = module.parent && module.parent.exports.phase;" };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/query.cjs?one") {',
            '    return { shortCircuit: true, format: "commonjs", source: "exports.query = \\"one\\"; exports.filename = __filename; exports.moduleId = module.id; exports.moduleFilename = module.filename;" };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/query.cjs?two") {',
            '    return { shortCircuit: true, format: "commonjs", source: "exports.query = \\"two\\"; exports.filename = __filename; exports.moduleId = module.id; exports.moduleFilename = module.filename;" };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/source.cjs") {',
            '    return {',
            '      shortCircuit: true,',
            '      format: "commonjs",',
            '      source: [',
            '        "this.fromThis = true;",',
            '        "exports.filename = __filename;",',
            '        "exports.dirname = __dirname;",',
            '        "exports.dep = require(\\"./dep.cjs\\").depValue;",',
            '        "exports.beforeReturn = true;",',
            '        "return;",',
            '        "exports.afterReturn = true;"',
            '      ].join("\\n")',
            '    };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/reexport.cjs") {',
            '    return { shortCircuit: true, format: "commonjs", source: "module.exports = require(\\"./reexport-dep.cjs\\");" };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/helper-reexport.cjs") {',
            '    return { shortCircuit: true, format: "commonjs", source: "const tslib_1 = {}; tslib_1.__exportStar = function (module, target) { for (const key of Object.keys(module)) { if (key !== \\"default\\" && key !== \\"__esModule\\") target[key] = module[key]; } }; tslib_1.__exportStar(require(\\"./export-star-dep.cjs\\"), exports);" };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/deep-helper-reexport.cjs") {',
            '    return { shortCircuit: true, format: "commonjs", source: "const ns = { helpers: {} }; ns.helpers.__exportStar = function (module, target) { for (const key of Object.keys(module)) { if (key !== \\"default\\" && key !== \\"__esModule\\") target[key] = module[key]; } }; ns.helpers.__exportStar(require(\\"./export-star-dep.cjs\\"), exports);" };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/helper-noncopy-reexport.cjs") {',
            '    return { shortCircuit: true, format: "commonjs", source: "const helper = {}; helper.__exportStar = function (_module, _target) {}; helper.__exportStar(require(\\"./export-star-dep.cjs\\"), exports);" };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/bare-reexport.cjs") {',
            '    return { shortCircuit: true, format: "commonjs", source: "module.exports = require(\\"loader-bare-dep\\");" };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/imports-reexport.cjs") {',
            '    return { shortCircuit: true, format: "commonjs", source: "module.exports = require(\\"#loader-import\\");" };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/dot-reexport-dir/reexport.cjs") {',
            '    return { shortCircuit: true, format: "commonjs", source: "module.exports = require(\\".\\");" };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/reexport-continuation.cjs") {',
            '    return { shortCircuit: true, format: "commonjs", source: "module.exports = require(\\"./nested-dep.cjs\\").nested;" };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/member-reexport.cjs") {',
            '    return { shortCircuit: true, format: "commonjs", source: "const holder = { require() { return { local: \\"local\\" }; } }; module.exports = holder. /* member require */ require(\\"./reexport-dep.cjs\\");" };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/member-define-property.cjs") {',
            '    return { shortCircuit: true, format: "commonjs", source: "const holder = { Object: { defineProperty() {} } }; holder. /* member Object */ Object.defineProperty(exports, \\"ghost\\", { value: \\"ghost\\" }); exports.real = \\"real\\";" };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/member-exports.cjs") {',
            '    return { shortCircuit: true, format: "commonjs", source: "const holder = { exports: {} }; holder. /* member exports */ exports.foo = 1;" };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/member-module.cjs") {',
            '    return { shortCircuit: true, format: "commonjs", source: "const holder = { module: { exports: {} } }; holder. /* member module */ module.exports.foo = 1;" };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/keys-reexport.cjs") {',
            '    return {',
            '      shortCircuit: true,',
            '      format: "commonjs",',
            '      source: [',
            '        "var dep = require(\\"./reexport-dep.cjs\\");",',
            '        "Object.keys(dep).forEach(function (key) {",',
            '        "  if (key === \\"default\\" || key === \\"__esModule\\") return;",',
            '        "  exports[key] = dep[key];",',
            '        "});",',
            '        "exports.own = \\"own-value\\";"',
            '      ].join("\\n")',
            '    };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/keys-bare-reexport.cjs") {',
            '    return {',
            '      shortCircuit: true,',
            '      format: "commonjs",',
            '      source: [',
            '        "var dep = require(\\"loader-bare-dep\\");",',
            '        "Object.keys(dep).forEach(function (key) {",',
            '        "  if (key === \\"default\\" || key === \\"__esModule\\") return;",',
            '        "  exports[key] = dep[key];",',
            '        "});",',
            '        "exports.own = \\"own-value\\";"',
            '      ].join("\\n")',
            '    };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/keys-imports-reexport.cjs") {',
            '    return {',
            '      shortCircuit: true,',
            '      format: "commonjs",',
            '      source: [',
            '        "var dep = require(\\"#loader-import\\");",',
            '        "Object.keys(dep).forEach(function (key) {",',
            '        "  if (key === \\"default\\" || key === \\"__esModule\\") return;",',
            '        "  exports[key] = dep[key];",',
            '        "});",',
            '        "exports.own = \\"own-value\\";"',
            '      ].join("\\n")',
            '    };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/keys-member-require.cjs") {',
            '    return {',
            '      shortCircuit: true,',
            '      format: "commonjs",',
            '      source: [',
            '        "const holder = { require() { return {}; } };",',
            '        "var dep = holder. /* member require binding */ require(\\"./reexport-dep.cjs\\");",',
            '        "Object.keys(dep).forEach(function (key) {",',
            '        "  if (key === \\"default\\" || key === \\"__esModule\\") return;",',
            '        "  exports[key] = dep[key];",',
            '        "});",',
            '        "exports.own = \\"own-value\\";"',
            '      ].join("\\n")',
            '    };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/keys-string-first-guard.cjs") {',
            '    return {',
            '      shortCircuit: true,',
            '      format: "commonjs",',
            '      source: [',
            '        "var dep = require(\\"./reexport-dep.cjs\\");",',
            '        "Object.keys(dep).forEach(function (key) {",',
            '        "  if (\\"default\\" === key || \\"__esModule\\" === key) return;",',
            '        "  exports[key] = dep[key];",',
            '        "});",',
            '        "exports.own = \\"own-value\\";"',
            '      ].join("\\n")',
            '    };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/keys-asi.cjs") {',
            '    return {',
            '      shortCircuit: true,',
            '      format: "commonjs",',
            '      source: [',
            '        "var dep = require(\\"./reexport-dep.cjs\\")",',
            '        "Object.keys(dep).forEach(function (key) {",',
            '        "  if (key === \\"default\\" || key === \\"__esModule\\") return;",',
            '        "  exports[key] = dep[key]",',
            '        "})",',
            '        "exports.own = \\"own-value\\";"',
            '      ].join("\\n")',
            '    };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/keys-asi-unary.cjs") {',
            '    return {',
            '      shortCircuit: true,',
            '      format: "commonjs",',
            '      source: [',
            '        "var dep = require(\\"./reexport-dep.cjs\\")",',
            '        "!function () {}();",',
            '        "Object.keys(dep).forEach(function (key) {",',
            '        "  if (key === \\"default\\" || key === \\"__esModule\\") return;",',
            '        "  exports[key] = dep[key]",',
            '        "})",',
            '        "exports.own = \\"own-value\\";"',
            '      ].join("\\n")',
            '    };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/keys-asi-before-binding.cjs") {',
            '    return {',
            '      shortCircuit: true,',
            '      format: "commonjs",',
            '      source: [',
            '        "init()",',
            '        "var dep = require(\\"./reexport-dep.cjs\\")",',
            '        "Object.keys(dep).forEach(function (key) {",',
            '        "  if (key === \\"default\\" || key === \\"__esModule\\") return;",',
            '        "  exports[key] = dep[key]",',
            '        "})",',
            '        "exports.own = \\"own-value\\";",',
            '        "function init() {}"',
            '      ].join("\\n")',
            '    };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/keys-commented.cjs") {',
            '    return {',
            '      shortCircuit: true,',
            '      format: "commonjs",',
            '      source: [',
            '        "/* header */ var dep = require(\\"./reexport-dep.cjs\\");",',
            '        "Object.keys(dep).forEach(function (key) {",',
            '        "  if (key === \\"default\\" || key === \\"__esModule\\") return;",',
            '        "  exports[key] = dep[key];",',
            '        "});",',
            '        "exports.own = \\"own-value\\";"',
            '      ].join("\\n")',
            '    };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/keys-line-comment-boundary.cjs") {',
            '    return {',
            '      shortCircuit: true,',
            '      format: "commonjs",',
            '      source: [',
            '        "var dep = require(\\"./reexport-dep.cjs\\")// comment before statement boundary",',
            '        "Object.keys(dep).forEach(function (key) {",',
            '        "  if (key === \\"default\\" || key === \\"__esModule\\") return;",',
            '        "  exports[key] = dep[key];",',
            '        "});",',
            '        "exports.own = \\"own-value\\";"',
            '      ].join("\\n")',
            '    };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/keys-block-comment-boundary.cjs") {',
            '    return {',
            '      shortCircuit: true,',
            '      format: "commonjs",',
            '      source: [',
            '        "var dep = require(\\"./reexport-dep.cjs\\")/* block comment before statement boundary */",',
            '        "Object.keys(dep).forEach(function (key) {",',
            '        "  if (key === \\"default\\" || key === \\"__esModule\\") return;",',
            '        "  exports[key] = dep[key];",',
            '        "});",',
            '        "exports.own = \\"own-value\\";"',
            '      ].join("\\n")',
            '    };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/keys-hasown-return-guard.cjs") {',
            '    return {',
            '      shortCircuit: true,',
            '      format: "commonjs",',
            '      source: [',
            '        "var dep = require(\\"./reexport-dep.cjs\\");",',
            '        "Object.keys(dep).forEach(function (key) {",',
            '        "  if (key === \\"default\\" || key === \\"__esModule\\") return;",',
            '        "  if (Object.prototype.hasOwnProperty.call(exports, key)) return;",',
            '        "  exports[key] = dep[key];",',
            '        "});",',
            '        "exports.own = \\"own-value\\";"',
            '      ].join("\\n")',
            '    };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/keys-hasown-return-negative.cjs") {',
            '    return {',
            '      shortCircuit: true,',
            '      format: "commonjs",',
            '      source: [',
            '        "var dep = require(\\"./guard-dep.cjs\\");",',
            '        "var skip = { foo: true };",',
            '        "Object.keys(dep).forEach(function (key) {",',
            '        "  if (key === \\"default\\" || key === \\"__esModule\\") return;",',
            '        "  if (skip.hasOwnProperty(key)) return;",',
            '        "  exports[key] = dep[key];",',
            '        "});",',
            '        "exports.own = \\"own-value\\";"',
            '      ].join("\\n")',
            '    };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/keys-duplicate-guard.cjs") {',
            '    return {',
            '      shortCircuit: true,',
            '      format: "commonjs",',
            '      source: [',
            '        "var dep = require(\\"./reexport-dep.cjs\\");",',
            '        "Object.keys(dep).forEach(function (key) {",',
            '        "  if (key === \\"default\\" || key === \\"__esModule\\") return;",',
            '        "  if (key in exports && exports[key] === dep[key]) return;",',
            '        "  Object.defineProperty(exports, key, { enumerable: true, get: function () { return dep[key]; } });",',
            '        "});",',
            '        "exports.own = \\"own-value\\";"',
            '      ].join("\\n")',
            '    };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/keys-duplicate-enumerable.cjs") {',
            '    return {',
            '      shortCircuit: true,',
            '      format: "commonjs",',
            '      source: [',
            '        "var dep = require(\\"./reexport-dep.cjs\\");",',
            '        "Object.keys(dep).forEach(function (key) {",',
            '        "  if (key === \\"default\\" || key === \\"__esModule\\") return;",',
            '        "  Object.defineProperty(exports, key, { enumerable: true, enumerable: true, get: function () { return dep[key]; } });",',
            '        "});",',
            '        "exports.own = \\"own-value\\";"',
            '      ].join("\\n")',
            '    };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/keys-getter-only.cjs") {',
            '    return {',
            '      shortCircuit: true,',
            '      format: "commonjs",',
            '      source: [',
            '        "var dep = require(\\"./reexport-dep.cjs\\");",',
            '        "Object.keys(dep).forEach(function (key) {",',
            '        "  if (key === \\"default\\" || key === \\"__esModule\\") return;",',
            '        "  Object.defineProperty(exports, key, { get: function () { return dep[key]; } });",',
            '        "});",',
            '        "exports.own = \\"own-value\\";"',
            '      ].join("\\n")',
            '    };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/keys-getter-before-enumerable.cjs") {',
            '    return {',
            '      shortCircuit: true,',
            '      format: "commonjs",',
            '      source: [',
            '        "var dep = require(\\"./reexport-dep.cjs\\");",',
            '        "Object.keys(dep).forEach(function (key) {",',
            '        "  if (key === \\"default\\" || key === \\"__esModule\\") return;",',
            '        "  Object.defineProperty(exports, key, { get: function () { return dep[key]; }, enumerable: true });",',
            '        "});",',
            '        "exports.own = \\"own-value\\";"',
            '      ].join("\\n")',
            '    };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/keys-direct-hasown-guard.cjs") {',
            '    return {',
            '      shortCircuit: true,',
            '      format: "commonjs",',
            '      source: [',
            '        "var dep = require(\\"./direct-guard-dep.cjs\\");",',
            '        "var directExportNames = {};",',
            '        "Object.keys(dep).forEach(function (key) {",',
            '        "  if (key !== \\"default\\" && !directExportNames.hasOwnProperty(key)) exports[key] = dep[key];",',
            '        "});",',
            '        "exports.own = \\"own-value\\";"',
            '      ].join("\\n")',
            '    };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/keys-object-hasown-guard.cjs") {',
            '    return {',
            '      shortCircuit: true,',
            '      format: "commonjs",',
            '      source: [',
            '        "var dep = require(\\"./object-guard-dep.cjs\\");",',
            '        "var objectExportNames = {};",',
            '        "Object.keys(dep).forEach(function (key) {",',
            '        "  if (key !== \\"default\\" && !Object.hasOwnProperty.call(objectExportNames, key)) exports[key] = dep[key];",',
            '        "});",',
            '        "exports.own = \\"own-value\\";"',
            '      ].join("\\n")',
            '    };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/keys-prototype-hasown-guard.cjs") {',
            '    return {',
            '      shortCircuit: true,',
            '      format: "commonjs",',
            '      source: [',
            '        "var dep = require(\\"./prototype-guard-dep.cjs\\");",',
            '        "var prototypeExportNames = {};",',
            '        "Object.keys(dep).forEach(function (key) {",',
            '        "  if (key !== \\"default\\" && !Object.prototype.hasOwnProperty.call(prototypeExportNames, key)) exports[key] = dep[key];",',
            '        "});",',
            '        "exports.own = \\"own-value\\";"',
            '      ].join("\\n")',
            '    };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/keys-semantic-guard.cjs") {',
            '    return {',
            '      shortCircuit: true,',
            '      format: "commonjs",',
            '      source: [',
            '        "var dep = require(\\"./guard-dep.cjs\\");",',
            '        "Object.keys(dep).forEach(function (key) {",',
            '        "  if (key === \\"default\\" || key === \\"__esModule\\") return;",',
            '        "  if (key === \\"foo\\") return;",',
            '        "  exports[key] = dep[key];",',
            '        "});",',
            '        "exports.own = \\"own-value\\";"',
            '      ].join("\\n")',
            '    };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/keys-negative.cjs") {',
            '    return {',
            '      shortCircuit: true,',
            '      format: "commonjs",',
            '      source: [',
            '        "var dep = require(\\"./reexport-dep.cjs\\");",',
            '        "Object.keys(dep).forEach(function (key) {",',
            '        "  exports[key] = dep[key];",',
            '        "});",',
            '        "exports.own = \\"own-value\\";"',
            '      ].join("\\n")',
            '    };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/keys-rhs-member.cjs") {',
            '    return {',
            '      shortCircuit: true,',
            '      format: "commonjs",',
            '      source: [',
            '        "var dep = require(\\"./nested-dep.cjs\\").nested;",',
            '        "Object.keys(dep).forEach(function (key) {",',
            '        "  if (key === \\"default\\" || key === \\"__esModule\\") return;",',
            '        "  exports[key] = dep[key].nested;",',
            '        "});",',
            '        "Object.keys(dep).forEach(function (key) {",',
            '        "  if (key === \\"default\\" || key === \\"__esModule\\") return;",',
            '        "  exports[key] = dep[key] /* comment */ .nested;",',
            '        "});",',
            '        "Object.keys(dep).forEach(function (key) {",',
            '        "  if (key === \\"default\\" || key === \\"__esModule\\") return;",',
            '        "  exports[key] = dep[key][\\"nested\\"];",',
            '        "});",',
            '        "exports.own = \\"own-value\\";"',
            '      ].join("\\n")',
            '    };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/keys-nested.cjs") {',
            '    return {',
            '      shortCircuit: true,',
            '      format: "commonjs",',
            '      source: [',
            '        "var dep = require(\\"./reexport-dep.cjs\\");",',
            '        "function copy() {",',
            '        "  Object.keys(dep).forEach(function (key) {",',
            '        "    if (key === \\"default\\" || key === \\"__esModule\\") return;",',
            '        "    exports[key] = dep[key];",',
            '        "  });",',
            '        "}",',
            '        "exports.own = \\"own-value\\";"',
            '      ].join("\\n")',
            '    };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/keys-scoped-binding.cjs") {',
            '    return {',
            '      shortCircuit: true,',
            '      format: "commonjs",',
            '      source: [',
            '        "var dep = {};",',
            '        "function init() {; var dep = require(\\"./reexport-dep.cjs\\"); }",',
            '        "Object.keys(dep).forEach(function (key) {",',
            '        "  if (key === \\"default\\" || key === \\"__esModule\\") return;",',
            '        "  exports[key] = dep[key];",',
            '        "});",',
            '        "exports.own = \\"own-value\\";"',
            '      ].join("\\n")',
            '    };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/keys-continuation.cjs") {',
            '    return {',
            '      shortCircuit: true,',
            '      format: "commonjs",',
            '      source: [',
            '        "var dep = require(\\"./nested-dep.cjs\\").nested;",',
            '        "Object.keys(dep).forEach(function (key) {",',
            '        "  if (key === \\"default\\" || key === \\"__esModule\\") return;",',
            '        "  exports[key] = dep[key];",',
            '        "});",',
            '        "exports.own = \\"own-value\\";"',
            '      ].join("\\n")',
            '    };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/keys-tagged-template.cjs") {',
            '    return {',
            '      shortCircuit: true,',
            '      format: "commonjs",',
            '      source: [',
            '        "var dep = require(\\"./tag-dep.cjs\\")",',
            '        "`ignored`",',
            '        "Object.keys(dep).forEach(function (key) {",',
            '        "  if (key === \\"default\\" || key === \\"__esModule\\") return;",',
            '        "  exports[key] = dep[key];",',
            '        "});",',
            '        "exports.own = \\"own-value\\";"',
            '      ].join("\\n")',
            '    };',
            '  }',
            '  if (url === "file:///loader-cjs-source-app/exports-reassign.cjs") {',
            '    return { shortCircuit: true, format: "commonjs", source: "exports = require(\\"./reexport-dep.cjs\\");" };',
            '  }',
            '  return next(url, context);',
            '}',
            'register("data:text/javascript," + encodeURIComponent(sourceView + "; export " + resolve + "; export " + load));',
            'const sourceLessHookEvents = [];',
            'const originalLoad = Module._load;',
            'const originalCompile = Module.prototype._compile;',
            'Module._load = function(request) {',
            '  if (request === "/loader-cjs-source-app/source-less.cjs") sourceLessHookEvents.push("load");',
            '  return originalLoad.apply(this, arguments);',
            '};',
            'Module.prototype._compile = function(content, filename) {',
            '  if (filename === "/loader-cjs-source-app/source-less.cjs") sourceLessHookEvents.push("compile");',
            '  return originalCompile.apply(this, arguments);',
            '};',
            'let ns;',
            'try {',
            '  ns = await import("virtual:loader-cjs");',
            '} finally {',
            '  Module._load = originalLoad;',
            '  Module.prototype._compile = originalCompile;',
            '}',
            'assert.deepStrictEqual(sourceLessHookEvents, ["load", "compile", "load"]);',
            'assert.strictEqual(typeof ns.default.readFile, "function");',
            'assert.strictEqual(ns.readFile, ns.default.readFile);',
            'assert.strictEqual(ns.__fromLoader, true);',
            'assert.strictEqual(ns.default.__fromLoader, true);',
            'assert.strictEqual(ns.virtualFilename, "virtual:loader-cjs");',
            'assert.strictEqual(ns.virtualDirname, ".");',
            'assert.strictEqual(ns.virtualModuleId, "virtual:loader-cjs");',
            'assert.strictEqual(ns.virtualModuleFilename, "virtual:loader-cjs");',
            'assert.deepStrictEqual(ns.modulePaths, ["/node_modules"]);',
            'assert.strictEqual(ns.moduleParentNull, true);',
            'assert.strictEqual(ns.loadedDuringEvaluation, false);',
            'assert.strictEqual(ns.default.getLoaded(), true);',
            'assert.strictEqual(ns.escapedName, 42);',
            'assert.strictEqual(ns.braceName, 84);',
            'assert.strictEqual(ns.constructor, "own-constructor");',
            'assert.strictEqual(ns.toString, "own-toString");',
            'assert.strictEqual(ns.__proto__, "own-proto");',
            'assert.strictEqual(ns.definedValue, 64);',
            'assert.notStrictEqual(ns.definedProto, "assigned-proto");',
            'assert.strictEqual(ns.childValue, 123);',
            'assert.strictEqual(ns.childParentToken, 91);',
            'assert.strictEqual(ns.childCount, 1);',
            'assert.strictEqual(ns.retryError, "loader retry");',
            'assert.strictEqual(ns.retryAttempt, 2);',
            'assert.strictEqual(ns.retryChildCount, 1);',
            'const cycle = await import("virtual:loader-cjs-cycle-a");',
            'assert.strictEqual(cycle.seen, "a-start");',
            'assert.strictEqual(cycle.default.loadedDuring, false);',
            'assert.strictEqual(cycle.default.parentNull, true);',
            'assert.strictEqual(cycle.default.getLoaded(), true);',
            'assert.strictEqual(ns.aliasValue, 77);',
            'assert.strictEqual(ns.aliasResolved, "/loader-cjs-source-app/aliased-dep.cjs");',
            'assert.strictEqual(ns.aliasFileUrlValue, 77);',
            'assert.strictEqual(ns.aliasFileUrlResolved, "/loader-cjs-source-app/aliased-dep.cjs");',
            'assert.strictEqual(ns.sourceLessExtension, true);',
            'assert.strictEqual(ns.sourceLessExtensionFilename, "/loader-cjs-source-app/source-less.loader");',
            'assert.strictEqual(ns.sourceLessExtensionParent, "virtual:loader-cjs");',
            'assert.strictEqual(ns.sourceLessExtensionSame, true);',
            'assert.strictEqual(ns.sourceLessExtensionResolved, "/loader-cjs-source-app/source-less.loader");',
            'assert.strictEqual(ns.sourceLessCommonJs, true);',
            'assert.strictEqual(ns.sourceLessCommonJsSame, true);',
            'assert.strictEqual(ns.sourceLessJson, true);',
            'assert.strictEqual(ns.sourceLessJsonResolved, "/loader-cjs-source-app/source-less.json");',
            'assert.strictEqual(ns.aliasMissingFileUrlResolved, "virtual:missing-file-url-fallback");',
            'assert.strictEqual(ns.aliasImportValue, "custom-import");',
            'assert.strictEqual(ns.aliasImportResolved, "/loader-cjs-source-app/sync-loader-import-custom.cjs");',
            'assert.strictEqual(ns.aliasPackageValue, "custom-package");',
            'assert.strictEqual(ns.aliasPackageResolved, "/loader-cjs-source-app/node_modules/sync-loader-pkg/custom.cjs");',
            'assert.strictEqual(ns.aliasModePackageValue, "require-branch");',
            'assert.strictEqual(ns.aliasModePackageResolved, "/loader-cjs-source-app/node_modules/sync-loader-mode-pkg/require.cjs");',
            'assert.strictEqual(ns.aliasMissingImportCode, "MODULE_NOT_FOUND");',
            'assert.strictEqual(ns.aliasMissingPackageCode, "MODULE_NOT_FOUND");',
            'assert.strictEqual(ns.aliasVirtualParentPackageCode, "MODULE_NOT_FOUND");',
            'assert.strictEqual(typeof ns.aliasFsReadFile, "function");',
            'assert.strictEqual(ns.aliasFsResolved, "fs");',
            'assert.strictEqual(typeof ns.aliasFsNextBareReadFile, "function");',
            'assert.strictEqual(ns.aliasFsNextBareResolved, "fs");',
            'assert.strictEqual(typeof ns.aliasFsNextNodeReadFile, "function");',
            'assert.strictEqual(ns.aliasFsNextNodeResolved, "fs");',
            'assert.strictEqual(ns.childFromView, true);',
            'assert(ns.childConditions.includes("require"));',
            'assert(!ns.childConditions.includes("import"));',
            'assert.strictEqual(ns.moduleRequireValue, 123);',
            'assert.strictEqual(ns.childResolved, "virtual:child");',
            'assert.strictEqual(ns.childResolvedWithOptions, "virtual:child");',
            'assert.strictEqual(ns.syncChainErrorCode, "ERR_LOADER_CHAIN_INCOMPLETE");',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(ns, "falsePositive"), false);',
            'assert.strictEqual((await import("virtual:loader-cjs-view")).fromView, true);',
            'assert.strictEqual((await import("virtual:loader-cjs-proto-assignment"))["__proto__"], undefined);',
            'const objectValues = await import("virtual:loader-cjs-object-values");',
            'assert.strictEqual(objectValues.shorthand, 1);',
            'assert.strictEqual(objectValues.member, "member-value");',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(objectValues, "call"), false);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(objectValues, "after"), false);',
            'const computedObject = await import("virtual:loader-cjs-object-computed");',
            'assert.strictEqual(computedObject.before, 1);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(computedObject, "computed"), false);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(computedObject, "after"), false);',
            'const spreadObject = await import("virtual:loader-cjs-object-spread");',
            'assert.strictEqual(spreadObject.before, 1);',
            'assert.strictEqual(spreadObject.after, 1);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(spreadObject, "spread"), false);',
            'const requireSpreadObject = await import("virtual:loader-cjs-object-require-spread");',
            'assert.strictEqual(requireSpreadObject.before, 1);',
            'assert.strictEqual(requireSpreadObject.after, 1);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(requireSpreadObject, "value"), false);',
            'const relativeRequireSpreadObject = await import("virtual:loader-cjs-object-require-spread-relative");',
            'assert.strictEqual(relativeRequireSpreadObject.before, 1);',
            'assert.strictEqual(relativeRequireSpreadObject.after, 1);',
            'assert.strictEqual(relativeRequireSpreadObject.reexported, 91);',
            'const memberRequireSpreadObject = await import("virtual:loader-cjs-object-require-spread-member");',
            'assert.strictEqual(memberRequireSpreadObject.before, 1);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(memberRequireSpreadObject, "after"), false);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(memberRequireSpreadObject, "reexported"), true);',
            'assert.strictEqual(memberRequireSpreadObject.reexported, undefined);',
            'const callRequireSpreadObject = await import("virtual:loader-cjs-object-require-spread-call");',
            'assert.strictEqual(callRequireSpreadObject.before, 1);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(callRequireSpreadObject, "after"), false);',
            'assert.strictEqual(callRequireSpreadObject.reexported, 1);',
            'const optionalRequireSpreadObject = await import("virtual:loader-cjs-object-require-spread-optional");',
            'assert.strictEqual(optionalRequireSpreadObject.before, 1);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(optionalRequireSpreadObject, "after"), false);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(optionalRequireSpreadObject, "reexported"), true);',
            'assert.strictEqual(optionalRequireSpreadObject.reexported, undefined);',
            'const bracketRequireSpreadObject = await import("virtual:loader-cjs-object-require-spread-bracket");',
            'assert.strictEqual(bracketRequireSpreadObject.before, 1);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(bracketRequireSpreadObject, "after"), false);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(bracketRequireSpreadObject, "reexported"), true);',
            'assert.strictEqual(bracketRequireSpreadObject.reexported, undefined);',
            'const taggedRequireSpreadObject = await import("virtual:loader-cjs-object-require-spread-tagged");',
            'assert.strictEqual(taggedRequireSpreadObject.before, 1);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(taggedRequireSpreadObject, "after"), false);',
            'assert.strictEqual(taggedRequireSpreadObject.reexported, 1);',
            'const callSpreadObject = await import("virtual:loader-cjs-object-call-spread");',
            'assert.strictEqual(callSpreadObject.before, 1);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(callSpreadObject, "after"), false);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(callSpreadObject, "spread"), false);',
            'const parenSpreadObject = await import("virtual:loader-cjs-object-paren-spread");',
            'assert.strictEqual(parenSpreadObject.before, 1);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(parenSpreadObject, "after"), false);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(parenSpreadObject, "spread"), false);',
            'const memberSpreadObject = await import("virtual:loader-cjs-object-member-spread");',
            'assert.strictEqual(memberSpreadObject.before, 1);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(memberSpreadObject, "after"), false);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(memberSpreadObject, "spread"), false);',
            'const literalObject = await import("virtual:loader-cjs-object-literals");',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(literalObject, "stringLiteral"), false);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(literalObject, "numberLiteral"), false);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(literalObject, "after"), false);',
            'const primitiveObject = await import("virtual:loader-cjs-object-primitives");',
            'assert.strictEqual(primitiveObject.trueValue, true);',
            'assert.strictEqual(primitiveObject.falseValue, false);',
            'assert.strictEqual(primitiveObject.nullValue, null);',
            'assert.strictEqual(primitiveObject.undefinedValue, undefined);',
            'assert.strictEqual(primitiveObject.after, "after");',
            'const accessorObject = await import("virtual:loader-cjs-object-accessor");',
            'assert.strictEqual(accessorObject.before, 1);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(accessorObject, "get"), true);',
            'assert.strictEqual(accessorObject.get, undefined);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(accessorObject, "getter"), false);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(accessorObject, "after"), false);',
            'const defineGetters = await import("virtual:loader-cjs-define-getters");',
            'assert.strictEqual(defineGetters.getterExport, "getter-value");',
            'assert.strictEqual(defineGetters.functionGetterExport, "getter-value");',
            'assert.strictEqual(defineGetters.namedFunctionGetterExport, "getter-value");',
            'assert.strictEqual(defineGetters.bracketGetterExport, "getter-value");',
            'assert.strictEqual(defineGetters.valueThenValue, "second");',
            'assert.strictEqual(defineGetters.valueThenString, "string-wins");',
            'assert.strictEqual(defineGetters.valueThenComputed, "computed-wins");',
            'assert.strictEqual(defineGetters.valueThenShorthand, "shorthand-value");',
            'assert.strictEqual(typeof defineGetters.valueThenMethod, "function");',
            'assert.strictEqual(defineGetters.valueThenMethod(), "method-value");',
            'assert.strictEqual(defineGetters.valueThenFalseEnumerable, "getter-value");',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(defineGetters, "arrowGetter"), false);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(defineGetters, "stringKeyGetter"), false);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(defineGetters, "shorthandValue"), false);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(defineGetters, "computedValue"), false);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(defineGetters, "multiStatementGetter"), false);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(defineGetters, "helperValueDescriptor"), false);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(defineGetters, "parameterGetter"), false);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(defineGetters, "parameterFunctionGetter"), false);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(defineGetters, "helperDescriptor"), false);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(defineGetters, "nestedMemberGetter"), false);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(defineGetters, "nestedBracketGetter"), false);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(defineGetters, "duplicateGet"), false);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(defineGetters, "stringThenValue"), false);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(defineGetters, "computedThenValue"), false);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(defineGetters, "writableThenValue"), false);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(defineGetters, "configurableThenValue"), false);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(defineGetters, "quotedEnumerableThenValue"), false);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(defineGetters, "hiddenGetter"), false);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(defineGetters, "truthyEnumerableGetter"), false);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(defineGetters, "getterThenEnumerable"), false);',
            'assert.strictEqual((await import("virtual:loader-cjs-collision-a")).marker, "colon");',
            'assert.strictEqual((await import("virtual:loader-cjs-collision-b")).marker, "underscore");',
            'const fileQueryA = await import("virtual:file-query-a");',
            'const fileQueryB = await import("virtual:file-query-b");',
            'assert.strictEqual(fileQueryA.query, "one");',
            'assert.strictEqual(fileQueryB.query, "one");',
            'assert.strictEqual(fileQueryA.default, fileQueryB.default);',
            'assert.strictEqual(fileQueryA.filename, "/loader-cjs-source-app/query.cjs");',
            'assert.strictEqual(fileQueryB.filename, "/loader-cjs-source-app/query.cjs");',
            'assert.strictEqual(fileQueryA.moduleId, "/loader-cjs-source-app/query.cjs");',
            'assert.strictEqual(fileQueryB.moduleId, "/loader-cjs-source-app/query.cjs");',
            'assert.strictEqual(fileQueryA.moduleFilename, "/loader-cjs-source-app/query.cjs");',
            'assert.strictEqual(fileQueryB.moduleFilename, "/loader-cjs-source-app/query.cjs");',
            'assert.strictEqual((await import("virtual:loader-cjs-reexport")).reexported, 91);',
            'assert.strictEqual((await import("virtual:loader-cjs-helper-reexport")).starFromDep, 104);',
            'assert.strictEqual((await import("virtual:loader-cjs-deep-helper-reexport")).starFromDep, 104);',
            'const helperNoncopyReexport = await import("virtual:loader-cjs-helper-noncopy-reexport");',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(helperNoncopyReexport, "starFromDep"), true);',
            'assert.strictEqual(helperNoncopyReexport.starFromDep, undefined);',
            'assert.strictEqual((await import("file:///loader-cjs-source-app/on-disk-helper-reexport.cjs")).starFromDep, 104);',
            'assert.strictEqual((await import("file:///loader-cjs-source-app/on-disk-deep-helper-reexport.cjs")).starFromDep, 104);',
            'assert.strictEqual((await import("virtual:loader-cjs-bare-reexport")).bareReexported, 101);',
            'assert.strictEqual((await import("virtual:loader-cjs-imports-reexport")).importsReexported, 102);',
            'assert.strictEqual((await import("virtual:loader-cjs-dot-reexport")).dotReexported, 103);',
            'const continuationReexport = await import("virtual:loader-cjs-reexport-continuation");',
            'assert.strictEqual(continuationReexport.default.nestedValue, 92);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(continuationReexport, "nested"), true);',
            'assert.strictEqual(continuationReexport.nested, undefined);',
            'const memberReexport = await import("virtual:loader-cjs-member-reexport");',
            'assert.strictEqual(memberReexport.default.local, "local");',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(memberReexport, "reexported"), false);',
            'const memberDefineProperty = await import("virtual:loader-cjs-member-define-property");',
            'assert.strictEqual(memberDefineProperty.real, "real");',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(memberDefineProperty, "ghost"), true);',
            'assert.strictEqual(memberDefineProperty.ghost, undefined);',
            'const memberExports = await import("virtual:loader-cjs-member-exports");',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(memberExports, "foo"), true);',
            'assert.strictEqual(memberExports.foo, undefined);',
            'const memberModule = await import("virtual:loader-cjs-member-module");',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(memberModule, "foo"), true);',
            'assert.strictEqual(memberModule.foo, undefined);',
            'const keysReexport = await import("virtual:loader-cjs-keys-reexport");',
            'assert.strictEqual(keysReexport.reexported, 91);',
            'assert.strictEqual(keysReexport.own, "own-value");',
            'const keysBareReexport = await import("virtual:loader-cjs-keys-bare-reexport");',
            'assert.strictEqual(keysBareReexport.bareReexported, 101);',
            'assert.strictEqual(keysBareReexport.own, "own-value");',
            'const keysImportsReexport = await import("virtual:loader-cjs-keys-imports-reexport");',
            'assert.strictEqual(keysImportsReexport.importsReexported, 102);',
            'assert.strictEqual(keysImportsReexport.own, "own-value");',
            'const keysMemberRequire = await import("virtual:loader-cjs-keys-member-require");',
            'assert.strictEqual(keysMemberRequire.own, "own-value");',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(keysMemberRequire, "reexported"), false);',
            'const keysStringFirstGuard = await import("virtual:loader-cjs-keys-string-first-guard");',
            'assert.strictEqual(keysStringFirstGuard.default.reexported, 91);',
            'assert.strictEqual(keysStringFirstGuard.own, "own-value");',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(keysStringFirstGuard, "reexported"), false);',
            'const keysAsi = await import("virtual:loader-cjs-keys-asi");',
            'assert.strictEqual(keysAsi.reexported, 91);',
            'assert.strictEqual(keysAsi.own, "own-value");',
            'const keysAsiUnary = await import("virtual:loader-cjs-keys-asi-unary");',
            'assert.strictEqual(keysAsiUnary.reexported, 91);',
            'assert.strictEqual(keysAsiUnary.own, "own-value");',
            'const keysAsiBeforeBinding = await import("virtual:loader-cjs-keys-asi-before-binding");',
            'assert.strictEqual(keysAsiBeforeBinding.reexported, 91);',
            'assert.strictEqual(keysAsiBeforeBinding.own, "own-value");',
            'const keysCommented = await import("virtual:loader-cjs-keys-commented");',
            'assert.strictEqual(keysCommented.reexported, 91);',
            'assert.strictEqual(keysCommented.own, "own-value");',
            'const keysLineCommentBoundary = await import("virtual:loader-cjs-keys-line-comment-boundary");',
            'assert.strictEqual(keysLineCommentBoundary.reexported, 91);',
            'assert.strictEqual(keysLineCommentBoundary.own, "own-value");',
            'const keysBlockCommentBoundary = await import("virtual:loader-cjs-keys-block-comment-boundary");',
            'assert.strictEqual(keysBlockCommentBoundary.reexported, 91);',
            'assert.strictEqual(keysBlockCommentBoundary.own, "own-value");',
            'const keysHasOwnReturnGuard = await import("virtual:loader-cjs-keys-hasown-return-guard");',
            'assert.strictEqual(keysHasOwnReturnGuard.reexported, 91);',
            'assert.strictEqual(keysHasOwnReturnGuard.own, "own-value");',
            'const keysHasOwnReturnNegative = await import("virtual:loader-cjs-keys-hasown-return-negative");',
            'assert.strictEqual(keysHasOwnReturnNegative.default.bar, "bar");',
            'assert.strictEqual(keysHasOwnReturnNegative.own, "own-value");',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(keysHasOwnReturnNegative, "foo"), false);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(keysHasOwnReturnNegative, "bar"), false);',
            'const keysDuplicateGuard = await import("virtual:loader-cjs-keys-duplicate-guard");',
            'assert.strictEqual(keysDuplicateGuard.reexported, 91);',
            'assert.strictEqual(keysDuplicateGuard.own, "own-value");',
            'const keysDuplicateEnumerable = await import("virtual:loader-cjs-keys-duplicate-enumerable");',
            'assert.strictEqual(keysDuplicateEnumerable.default.reexported, 91);',
            'assert.strictEqual(keysDuplicateEnumerable.own, "own-value");',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(keysDuplicateEnumerable, "reexported"), false);',
            'const keysGetterOnly = await import("virtual:loader-cjs-keys-getter-only");',
            'assert.strictEqual(keysGetterOnly.default.reexported, 91);',
            'assert.strictEqual(keysGetterOnly.own, "own-value");',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(keysGetterOnly, "reexported"), false);',
            'const keysGetterBeforeEnumerable = await import("virtual:loader-cjs-keys-getter-before-enumerable");',
            'assert.strictEqual(keysGetterBeforeEnumerable.default.reexported, 91);',
            'assert.strictEqual(keysGetterBeforeEnumerable.own, "own-value");',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(keysGetterBeforeEnumerable, "reexported"), false);',
            'const keysDirectHasOwnGuard = await import("virtual:loader-cjs-keys-direct-hasown-guard");',
            'assert.strictEqual(keysDirectHasOwnGuard.directGuarded, 93);',
            'assert.strictEqual(keysDirectHasOwnGuard.own, "own-value");',
            'const keysObjectHasOwnGuard = await import("virtual:loader-cjs-keys-object-hasown-guard");',
            'assert.strictEqual(keysObjectHasOwnGuard.objectGuarded, 94);',
            'assert.strictEqual(keysObjectHasOwnGuard.own, "own-value");',
            'const keysPrototypeHasOwnGuard = await import("virtual:loader-cjs-keys-prototype-hasown-guard");',
            'assert.strictEqual(keysPrototypeHasOwnGuard.prototypeGuarded, 95);',
            'assert.strictEqual(keysPrototypeHasOwnGuard.own, "own-value");',
            'const keysSemanticGuard = await import("virtual:loader-cjs-keys-semantic-guard");',
            'assert.strictEqual(keysSemanticGuard.default.bar, "bar");',
            'assert.strictEqual(keysSemanticGuard.own, "own-value");',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(keysSemanticGuard, "foo"), false);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(keysSemanticGuard, "bar"), false);',
            'const keysNegative = await import("virtual:loader-cjs-keys-negative");',
            'assert.strictEqual(keysNegative.default.reexported, 91);',
            'assert.strictEqual(keysNegative.own, "own-value");',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(keysNegative, "reexported"), false);',
            'const keysRhsMember = await import("virtual:loader-cjs-keys-rhs-member");',
            'assert.strictEqual(keysRhsMember.default.nestedValue, undefined);',
            'assert.strictEqual(keysRhsMember.own, "own-value");',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(keysRhsMember, "nestedValue"), false);',
            'const keysNested = await import("virtual:loader-cjs-keys-nested");',
            'assert.strictEqual(keysNested.own, "own-value");',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(keysNested, "reexported"), false);',
            'const keysScopedBinding = await import("virtual:loader-cjs-keys-scoped-binding");',
            'assert.strictEqual(keysScopedBinding.own, "own-value");',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(keysScopedBinding, "reexported"), false);',
            'const keysContinuation = await import("virtual:loader-cjs-keys-continuation");',
            'assert.strictEqual(keysContinuation.default.nestedValue, 92);',
            'assert.strictEqual(keysContinuation.own, "own-value");',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(keysContinuation, "nestedValue"), false);',
            'const keysTaggedTemplate = await import("virtual:loader-cjs-keys-tagged-template");',
            'assert.strictEqual(keysTaggedTemplate.default.reexported, 1);',
            'assert.strictEqual(keysTaggedTemplate.own, "own-value");',
            'assert.strictEqual(keysTaggedTemplate.reexported, 1);',
            'assert.strictEqual(Object.prototype.hasOwnProperty.call(await import("virtual:loader-cjs-exports-reassign"), "reexported"), false);',
            'const fileNs = await import("virtual:loader-cjs-file");',
            'assert.strictEqual(fileNs.default.fromThis, true);',
            'assert.strictEqual(fileNs.filename, "/loader-cjs-source-app/source.cjs");',
            'assert.strictEqual(fileNs.dirname, "/loader-cjs-source-app");',
            'assert.strictEqual(fileNs.dep, 17);',
            'assert.strictEqual(fileNs.beforeReturn, true);',
            'assert.strictEqual(fileNs.afterReturn, undefined);',
        ].join('\n')));
        assert.strictEqual(loaderExtensionCalls, 1);
        return true;
    } catch (error) {
        console.error(error);
        throw error;
    } finally {
        if (moduleBuiltin) {
            if (originalLoaderExtension === undefined) {
                delete moduleBuiltin.default._extensions['.loader'];
            } else {
                moduleBuiltin.default._extensions['.loader'] = originalLoaderExtension;
            }
        }
    }
};

export const testLoaderCommonjsJsonCache = async () => {
    const hookSource = [
        'let jsonLoads = 0;',
        'export function resolve(specifier, context, nextResolve) {',
        '  if (specifier === "virtual:json-parent" || specifier === "virtual:json-child" || specifier === "virtual:json-load-count") {',
        '    return { shortCircuit: true, url: specifier, format: specifier.endsWith("child") ? "json" : "commonjs" };',
        '  }',
        '  return nextResolve(specifier, context);',
        '}',
        'export function load(url, context, nextLoad) {',
        '  if (url === "virtual:json-parent") {',
        '    return { shortCircuit: true, format: "commonjs", source: [',
        '      "const first = require(\\"virtual:json-child\\");",',
        '      "first.mutated = true;",',
        '      "const second = require(\\"virtual:json-child\\");",',
        '      "const hookLoads = require(\\"virtual:json-load-count\\");",',
        '      "const child = module.children.find((entry) => entry.id === \\"virtual:json-child\\");",',
        '      "module.exports = {",',
        '      "  same: first === second,",',
        '      "  mutationVisible: second.mutated === true,",',
        '      "  loadCount: second.loadCount,",',
        '      "  hookLoads,",',
        '      "  cached: !!child && child.exports === first,",',
        '      "  parentLinked: !!child && child.parent === module && module.children.includes(child)",',
        '      "};"',
        '    ].join("\\n") };',
        '  }',
        '  if (url === "virtual:json-child") {',
        '    jsonLoads++;',
        '    return { shortCircuit: true, format: "json", source: JSON.stringify({ loadCount: jsonLoads }) };',
        '  }',
        '  if (url === "virtual:json-load-count") {',
        '    return { shortCircuit: true, format: "commonjs", source: "module.exports = " + jsonLoads };',
        '  }',
        '  return nextLoad(url, context);',
        '}',
    ].join('\n');
    const hookUrl = 'data:text/javascript,' + encodeURIComponent(hookSource);
    await import('data:text/javascript,' + encodeURIComponent(
        'import { register } from "node:module"; register(' + JSON.stringify(hookUrl) + ');'
    ));

    const result = (await import('virtual:json-parent')).default;
    assert.deepStrictEqual(result, {
        same: true,
        mutationVisible: true,
        loadCount: 1,
        hookLoads: 1,
        cached: true,
        parentLinked: true,
    });
    return true;
};

export const testLoaderCommonjsRequireApis = async () => {
    const hookSource = [
        'export function resolve(specifier, context, nextResolve) {',
        '  if (specifier === "virtual:require-apis") {',
        '    return { shortCircuit: true, url: specifier, format: "commonjs" };',
        '  }',
        '  return nextResolve(specifier, context);',
        '}',
        'export function load(url, context, nextLoad) {',
        '  if (url === "virtual:require-apis") {',
        '    return { shortCircuit: true, format: "commonjs", source: [',
        '      "const Module = require(\\"node:module\\");",',
        '      "const ordinaryRequire = Module.createRequire(\\"/loader-require-api-check.cjs\\");",',
        '      "module.exports = {",',
        '      "  cacheIsLive: require.cache === ordinaryRequire.cache,",',
        '      "  extensionsIsLive: require.extensions === ordinaryRequire.extensions,",',
        '      "  packagePaths: require.resolve.paths(\\"some-package\\"),",',
        '      "  builtinPaths: require.resolve.paths(\\"node:fs\\")",',
        '      "};"',
        '    ].join("\\n") };',
        '  }',
        '  return nextLoad(url, context);',
        '}',
    ].join('\n');
    const hookUrl = 'data:text/javascript,' + encodeURIComponent(hookSource);
    await import('data:text/javascript,' + encodeURIComponent(
        'import { register } from "node:module"; register(' + JSON.stringify(hookUrl) + ');'
    ));

    const Module = (await import('node:module')).default;
    const originalPrototypeRequire = Module.prototype.require;
    const originalLoad = Module._load;
    const originalCompile = Module.prototype._compile;
    const publicHookCalls = { require: 0, load: 0, compile: 0 };
    let result;
    try {
        Module.prototype.require = function() {
            publicHookCalls.require += 1;
            return originalPrototypeRequire.apply(this, arguments);
        };
        Module._load = function() {
            publicHookCalls.load += 1;
            return originalLoad.apply(this, arguments);
        };
        Module.prototype._compile = function() {
            publicHookCalls.compile += 1;
            return originalCompile.apply(this, arguments);
        };
        result = (await import('virtual:require-apis')).default;
    } finally {
        Module.prototype.require = originalPrototypeRequire;
        Module._load = originalLoad;
        Module.prototype._compile = originalCompile;
    }
    assert.deepStrictEqual(publicHookCalls, { require: 0, load: 0, compile: 0 });
    assert.strictEqual(result.cacheIsLive, true);
    assert.strictEqual(result.extensionsIsLive, true);
    assert.ok(Array.isArray(result.packagePaths));
    assert.ok(result.packagePaths.includes('/node_modules'));
    assert.strictEqual(result.builtinPaths, null);
    return true;
};

export const testUnknownNodeSpecifierCannotBeShadowed = async () => {
    fs.mkdirSync('/node_modules/node:not-a-builtin', { recursive: true });
    fs.writeFileSync(
        '/node_modules/node:not-a-builtin/package.json',
        JSON.stringify({ type: 'module', exports: './index.js' }),
    );
    fs.writeFileSync(
        '/node_modules/node:not-a-builtin/index.js',
        'export default "shadowed";',
    );

    await expectImportError('node:not-a-builtin', 'ERR_UNKNOWN_BUILTIN_MODULE');
    return true;
};

export const testLoaderModuleSourceValidation = async () => {
    try {
        fs.mkdirSync('/loader-module-source-app', { recursive: true });
        fs.writeFileSync('/loader-module-source-app/as-module.ext', 'export default "from-ext"; export const named = 11;');
        fs.writeFileSync('/loader-module-source-app/null-source.cjs', 'exports.marker = "null-source";');
        fs.writeFileSync('/loader-module-source-app/inherited-null-source.cjs', 'exports.marker = "inherited-null-source";');
        fs.writeFileSync('/loader-module-source-app/undefined-source.cjs', 'exports.marker = "undefined-source";');
        fs.writeFileSync('/loader-module-source-app/resolve-source-null.cjs', 'exports.marker = "filesystem-source";');
        fs.writeFileSync('/loader-module-source-app/generated-child.mjs', 'export default 37;');

        await import('data:text/javascript,' + encodeURIComponent([
            'import assert from "node:assert";',
            'import { register } from "node:module";',
            'function sourceView(text) {',
            '  const bytes = new TextEncoder().encode(text);',
            '  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);',
            '}',
            'async function expectReject(label, promise, code, message) {',
            '  let rejected = false;',
            '  try {',
            '    await promise;',
            '  } catch (error) {',
            '    rejected = true;',
            '    assert.strictEqual(error && error.code, code, label);',
            '    if (message) assert.match(error && error.message, message, label);',
            '  }',
            '  if (!rejected) throw new Error("Missing expected rejection: " + label);',
            '}',
            'function resolve(specifier, context, next) {',
            '  if (specifier === "virtual:module-source") return { shortCircuit: true, url: "virtual:module-source", format: "module" };',
            '  if (specifier === "virtual:module-view") return { shortCircuit: true, url: "virtual:module-view", format: "module" };',
            '  if (specifier === "virtual:identity-a") return { shortCircuit: true, url: "virtual:identity-a", format: "module" };',
            '  if (specifier === "virtual:identity-b") return { shortCircuit: true, url: "virtual:identity-b", format: "module" };',
            '  if (specifier === "virtual:json-identity-a") return { shortCircuit: true, url: "virtual:json-identity-a", format: "json" };',
            '  if (specifier === "virtual:json-identity-b") return { shortCircuit: true, url: "virtual:json-identity-b", format: "json" };',
            '  if (specifier === "virtual:relative-source") return { shortCircuit: true, url: "file:///loader-module-source-app/generated.mjs", format: "module" };',
            '  if (specifier === "virtual:accessor-resolve-next") return { url: "virtual:accessor-resolve-next", get format() { next("data:text/javascript,export default 0", context); return "module"; } };',
            '  if (specifier === "virtual:accessor-load-next") return { shortCircuit: true, url: "virtual:accessor-load-next", format: "module" };',
            '  if (specifier === "virtual:static-url") return { shortCircuit: true, url: "data:text/javascript,export default 23;", format: "module" };',
            '  if (specifier === "virtual:invalid-result") return { shortCircuit: true, url: "virtual:invalid-result", format: "module" };',
            '  if (specifier === "virtual:invalid-source") return { shortCircuit: true, url: "virtual:invalid-source", format: "module" };',
            '  if (specifier === "virtual:bad-format") return { shortCircuit: true, url: "virtual:bad-format", format: "module" };',
            '  if (specifier === "virtual:empty-format") return { shortCircuit: true, url: "virtual:empty-format", format: "module" };',
            '  if (specifier === "virtual:bad-url") return { shortCircuit: true, url: "not-a-url" };',
            '  if (specifier === "virtual:missing-url") return { shortCircuit: true };',
            '  if (specifier === "virtual:undefined-url") return { shortCircuit: true, url: undefined };',
            '  if (specifier === "virtual:resolve-esm-hint") return { shortCircuit: true, url: "virtual:resolve-esm-hint", format: "esm" };',
            '  if (specifier === "virtual:bad-resolve-format") return { shortCircuit: true, url: "virtual:bad-resolve-format", format: false };',
            '  if (specifier === "virtual:cjs-null-source") return { shortCircuit: true, url: "file:///loader-module-source-app/null-source.cjs", format: "commonjs" };',
            '  if (specifier === "virtual:cjs-inherited-null-source") return { shortCircuit: true, url: "file:///loader-module-source-app/inherited-null-source.cjs", format: "commonjs" };',
            '  if (specifier === "virtual:cjs-undefined-source") return { shortCircuit: true, url: "file:///loader-module-source-app/undefined-source.cjs", format: "commonjs" };',
            '  if (specifier === "virtual:cjs-resolve-source-null") return { shortCircuit: true, url: "file:///loader-module-source-app/resolve-source-null.cjs", format: "commonjs", source: "exports.marker = \\"resolve-source\\";" };',
            '  if (specifier === "virtual:bad-cjs-source") return { shortCircuit: true, url: "virtual:bad-cjs-source", format: "commonjs" };',
            '  if (specifier === "alias-dynamic-fs") return { shortCircuit: true, url: "node:fs", format: "builtin" };',
            '  return next(specifier, context);',
            '}',
            'function load(url, context, next) {',
            '  if (url === "virtual:module-source") return { shortCircuit: true, format: "module", source: "export const named = 42; export default named;" };',
            '  if (url === "virtual:module-view") return { shortCircuit: true, format: "module", source: sourceView("export default 7;") };',
            '  if (url === "virtual:identity-a" || url === "virtual:identity-b") return { shortCircuit: true, format: "module", source: "globalThis.__loaderIdentityCount = (globalThis.__loaderIdentityCount || 0) + 1; export const count = globalThis.__loaderIdentityCount; export const url = import.meta.url;" };',
            '  if (url === "virtual:json-identity-a" || url === "virtual:json-identity-b") return { shortCircuit: true, format: "json", source: "{\\"marker\\":1}" };',
            '  if (url === "file:///loader-module-source-app/generated.mjs") return { shortCircuit: true, format: "module", source: "import value from \\"./generated-child.mjs\\"; export { value }; export const url = import.meta.url; export const filename = import.meta.filename; export const dirname = import.meta.dirname;" };',
            '  if (url === "virtual:accessor-resolve-next") return { shortCircuit: true, format: "module", source: "export default 29;" };',
            '  if (url === "virtual:accessor-load-next") return { source: "export default 31;", get format() { next(url, context); return "module"; } };',
            '  if (url === "virtual:invalid-result") return "export default 0;";',
            '  if (url === "virtual:invalid-source") return { shortCircuit: true, format: "module", source: [] };',
            '  if (url === "virtual:bad-format") return { shortCircuit: true, format: "foo", source: "" };',
            '  if (url === "virtual:empty-format") return { shortCircuit: true, format: "", source: "" };',
            '  if (url === "virtual:resolve-esm-hint") return { shortCircuit: true, format: "module", source: "export default 19;" };',
            '  if (url.endsWith("/null-source.cjs")) return { shortCircuit: true, format: "commonjs", source: null };',
            '  if (url.endsWith("/inherited-null-source.cjs")) return { shortCircuit: true, source: null };',
            '  if (url.endsWith("/undefined-source.cjs")) return { shortCircuit: true, format: "commonjs", source: undefined };',
            '  if (url.endsWith("/resolve-source-null.cjs")) return { shortCircuit: true, format: "commonjs", source: null };',
            '  if (url === "virtual:bad-cjs-source") return { shortCircuit: true, format: "commonjs", source: 1n };',
            '  if (url.endsWith("/as-module.ext")) return next(url, { ...context, format: "module" });',
            '  return next(url, context);',
            '}',
            'register("data:text/javascript," + encodeURIComponent(sourceView + "; export " + resolve + "; export " + load));',
            'const publicDataSource = "export const url = import.meta.url; export const filename = import.meta.filename;";',
            'const publicDataUrl = "data:text/javascript;wasm-rquickjs-source-url=file%3A%2F%2F%2Fforged.mjs," + encodeURIComponent(publicDataSource);',
            'const publicDataModule = await import(publicDataUrl);',
            'assert.strictEqual(publicDataModule.url, publicDataUrl);',
            'assert.strictEqual(publicDataModule.filename, undefined);',
            'const sourced = await import("virtual:module-source");',
            'assert.strictEqual(sourced.default, 42);',
            'assert.strictEqual(sourced.named, 42);',
            'const staticConsumer = await import("data:text/javascript," + encodeURIComponent(',
            '  "import value, { named } from \\"virtual:module-source\\"; import urlValue from \\"virtual:static-url\\"; export default { value, named, urlValue };"',
            '));',
            'assert.deepStrictEqual(staticConsumer.default, { value: 42, named: 42, urlValue: 23 });',
            'assert.strictEqual((await import("virtual:module-view")).default, 7);',
            'const identityA = await import("virtual:identity-a");',
            'const identityB = await import("virtual:identity-b");',
            'assert.notStrictEqual(identityA, identityB);',
            'assert.deepStrictEqual([identityA.count, identityB.count], [1, 2]);',
            'assert.deepStrictEqual([identityA.url, identityB.url], ["virtual:identity-a", "virtual:identity-b"]);',
            'const jsonIdentityA = await import("virtual:json-identity-a", { with: { type: "json" } });',
            'const jsonIdentityB = await import("virtual:json-identity-b", { with: { type: "json" } });',
            'assert.notStrictEqual(jsonIdentityA, jsonIdentityB);',
            'assert.notStrictEqual(jsonIdentityA.default, jsonIdentityB.default);',
            'assert.deepStrictEqual([jsonIdentityA.default, jsonIdentityB.default], [{ marker: 1 }, { marker: 1 }]);',
            'const relativeSource = await import("virtual:relative-source");',
            'assert.strictEqual(relativeSource.value, 37);',
            'assert.strictEqual(relativeSource.url, "file:///loader-module-source-app/generated.mjs");',
            'assert.strictEqual(relativeSource.filename, "/loader-module-source-app/generated.mjs");',
            'assert.strictEqual(relativeSource.dirname, "/loader-module-source-app");',
            'assert.strictEqual((await import("virtual:accessor-resolve-next")).default, 29);',
            'assert.strictEqual((await import("virtual:accessor-load-next")).default, 31);',
            'const ext = await import("file:///loader-module-source-app/as-module.ext");',
            'assert.strictEqual(ext.default, "from-ext");',
            'assert.strictEqual(ext.named, 11);',
            'assert.strictEqual((await import("virtual:resolve-esm-hint")).default, 19);',
            'assert.strictEqual((await import("virtual:cjs-null-source")).marker, "null-source");',
            'assert.strictEqual((await import("virtual:cjs-inherited-null-source")).marker, "inherited-null-source");',
            'assert.strictEqual((await import("virtual:cjs-undefined-source")).marker, "undefined-source");',
            'assert.strictEqual((await import("virtual:cjs-resolve-source-null")).marker, "filesystem-source");',
            'assert.strictEqual(typeof (await import("alias-dynamic-fs")).readFileSync, "function");',
            'await expectReject("load hook must return object", import("virtual:invalid-result"), "ERR_INVALID_RETURN_VALUE");',
            'await expectReject("resolve format type", import("virtual:bad-resolve-format"), "ERR_INVALID_RETURN_PROPERTY_VALUE");',
            'await expectReject("resolve url must be absolute", import("virtual:bad-url"), "ERR_INVALID_RETURN_PROPERTY_VALUE", /url.*resolve/);',
            'await expectReject("resolve url is required", import("virtual:missing-url"), "ERR_INVALID_RETURN_PROPERTY_VALUE", /url.*resolve/);',
            'await expectReject("resolve url cannot be undefined", import("virtual:undefined-url"), "ERR_INVALID_RETURN_PROPERTY_VALUE", /url.*resolve/);',
            'await expectReject("unknown module format", import("virtual:bad-format"), "ERR_UNKNOWN_MODULE_FORMAT");',
            'await expectReject("empty module format", import("virtual:empty-format"), "ERR_UNKNOWN_MODULE_FORMAT");',
            'await expectReject("invalid module source", import("virtual:invalid-source"), "ERR_INVALID_RETURN_PROPERTY_VALUE");',
            'await expectReject("invalid commonjs source", import("virtual:bad-cjs-source"), "ERR_INVALID_RETURN_PROPERTY_VALUE", /"source".*\'load\'.*got type bigint/);',
        ].join('\n')));
        return true;
    } catch (error) {
        console.error(error);
        throw error;
    }
};

export const testSyncBuiltinEsmExports = async () => {
    try {
        const module = await import('node:module');
        const syncRegistry = globalThis.__wasm_rquickjs_sync_builtin_esm_exports;
        assert(syncRegistry);
        assert.strictEqual(
            Object.prototype.hasOwnProperty.call(syncRegistry, 'node:sqlite'),
            false,
        );
        module.syncBuiltinESMExports();
        assert.strictEqual(
            Object.prototype.hasOwnProperty.call(syncRegistry, 'node:sqlite'),
            false,
        );

        const fsModule = await import('node:fs');
        const eventsModule = await import('node:events');
        const processModule = await import('node:process');
        const utilModule = await import('node:util');
        const vmModule = await import('node:vm');
        const bareVmModule = await import('vm');
        const osModule = await import('node:os');
        const bareOsModule = await import('os');
        const pathModule = await import('node:path');
        const pathPosixModule = await import('node:path/posix');
        const barePathPosixModule = await import('path/posix');
        const pathWin32Module = await import('node:path/win32');
        const barePathWin32Module = await import('path/win32');
        const streamWebModule = await import('node:stream/web');
        const bareStreamWebModule = await import('stream/web');
        const httpCommonModule = await import('node:_http_common');
        const bareHttpCommonModule = await import('_http_common');
        const httpAgentModule = await import('node:_http_agent');
        const bareHttpAgentModule = await import('_http_agent');
        const inspectorModule = await import('node:inspector');
        const bareInspectorModule = await import('inspector');
        const bufferModule = await import('node:buffer');
        const timersModule = await import('node:timers');
        const cryptoModule = await import('node:crypto');
        const bareCryptoModule = await import('crypto');
        const consoleModule = await import('node:console');
        const urlModule = await import('node:url');
        const bareUrlModule = await import('url');

        for (const [canonicalNamespace, bareNamespace] of [
            [osModule, bareOsModule],
            [vmModule, bareVmModule],
            [pathPosixModule, barePathPosixModule],
            [pathWin32Module, barePathWin32Module],
            [streamWebModule, bareStreamWebModule],
            [httpCommonModule, bareHttpCommonModule],
            [httpAgentModule, bareHttpAgentModule],
            [inspectorModule, bareInspectorModule],
            [cryptoModule, bareCryptoModule],
            [urlModule, bareUrlModule],
        ]) {
            assert.strictEqual(bareNamespace, canonicalNamespace);
        }

        const require = module.createRequire(import.meta.url);
        assert.strictEqual(consoleModule.default, globalThis.console);
        assert.strictEqual(require('node:console'), globalThis.console);
        assert.strictEqual(require('console'), globalThis.console);
        const originalConsoleLog = globalThis.console.log;
        const replacementConsoleLog = function replacementConsoleLog() {};
        globalThis.console.log = replacementConsoleLog;
        module.syncBuiltinESMExports();
        assert.strictEqual(consoleModule.log, replacementConsoleLog);
        globalThis.console.log = originalConsoleLog;
        module.syncBuiltinESMExports();
        assert.strictEqual(consoleModule.log, originalConsoleLog);

        assert.strictEqual(module.isBuiltin('test'), false);
        assert.strictEqual(module.isBuiltin('node:test'), true);
        assert.throws(() => require('test'), { code: 'MODULE_NOT_FOUND' });

        const esmFirstOs = osModule.default;
        const esmFirstHostnameDescriptor = Object.getOwnPropertyDescriptor(esmFirstOs, 'hostname');
        assert(esmFirstHostnameDescriptor && esmFirstHostnameDescriptor.configurable);
        delete esmFirstOs.hostname;
        assert.strictEqual(Object.prototype.hasOwnProperty.call(esmFirstOs, 'hostname'), false);

        const os = require('node:os');
        assert.strictEqual(os, esmFirstOs);
        assert.strictEqual(Object.prototype.hasOwnProperty.call(os, 'hostname'), false);
        module.syncBuiltinESMExports();
        assert.strictEqual(osModule.hostname, undefined);
        assert.strictEqual(bareOsModule.hostname, undefined);
        assert.strictEqual(os, require('os'));
        assert.strictEqual(os, osModule.default);
        assert.strictEqual(os, bareOsModule.default);
        assert.strictEqual(osModule.hostname, bareOsModule.hostname);
        Object.defineProperty(os, 'hostname', esmFirstHostnameDescriptor);
        module.syncBuiltinESMExports();
        assert.strictEqual(osModule.hostname, esmFirstHostnameDescriptor.value);
        assert.strictEqual(bareOsModule.hostname, esmFirstHostnameDescriptor.value);
        assert.strictEqual(require('node:crypto'), cryptoModule.default);
        assert.strictEqual(require('crypto'), cryptoModule.default);
        assert.strictEqual(bareCryptoModule.default, cryptoModule.default);
        const sqliteModule = await import('node:sqlite');
        const sqlite = require('node:sqlite');
        assert.strictEqual(
            Object.prototype.hasOwnProperty.call(syncRegistry, 'node:sqlite'),
            true,
        );
        assert.throws(() => require('sqlite'), { code: 'MODULE_NOT_FOUND' });
        const originalSqliteConstants = sqlite.constants;
        const replacementSqliteConstants = {};
        sqlite.constants = replacementSqliteConstants;
        module.syncBuiltinESMExports();
        assert.strictEqual(sqliteModule.constants, originalSqliteConstants);
        sqlite.constants = originalSqliteConstants;

        const osSyncDescriptor = Object.getOwnPropertyDescriptor(syncRegistry, 'node:os');
        assert(osSyncDescriptor);
        assert.strictEqual(osSyncDescriptor.writable, false);
        assert.strictEqual(osSyncDescriptor.configurable, false);

        const syncNamedExport = (specifier, namespace, name, replacement) => {
            const commonJs = require(specifier);
            const originalDescriptor = Object.getOwnPropertyDescriptor(commonJs, name);
            assert(originalDescriptor && originalDescriptor.configurable);
            commonJs[name] = replacement;
            module.syncBuiltinESMExports();
            assert.strictEqual(namespace[name], replacement);
            Object.defineProperty(commonJs, name, originalDescriptor);
            module.syncBuiltinESMExports();
            assert.strictEqual(namespace[name], originalDescriptor.value);
        };

        syncNamedExport('node:path', pathModule, 'join', function replacementJoin() {});
        syncNamedExport('node:buffer', bufferModule, 'SlowBuffer', function replacementSlowBuffer() {});
        syncNamedExport('node:timers', timersModule, 'enroll', function replacementEnroll() {});
        syncNamedExport('node:util', utilModule, 'promisify', function replacementPromisify() {});
        syncNamedExport('node:crypto', cryptoModule, 'randomUUID', function replacementRandomUUID() {});

        const syncAliasedNamedExport = (
            canonicalSpecifier,
            bareSpecifier,
            canonicalNamespace,
            bareNamespace,
            name,
            replacement,
        ) => {
            const commonJs = require(canonicalSpecifier);
            assert.strictEqual(require(bareSpecifier), commonJs);
            assert.strictEqual(canonicalNamespace.default, commonJs);
            assert.strictEqual(bareNamespace.default, commonJs);
            const originalDescriptor = Object.getOwnPropertyDescriptor(commonJs, name);
            assert(originalDescriptor && originalDescriptor.configurable);
            Object.defineProperty(commonJs, name, {
                value: replacement,
                writable: true,
                configurable: true,
                enumerable: originalDescriptor.enumerable,
            });
            module.syncBuiltinESMExports();
            assert.strictEqual(canonicalNamespace[name], replacement);
            assert.strictEqual(bareNamespace[name], replacement);
            Object.defineProperty(commonJs, name, originalDescriptor);
            module.syncBuiltinESMExports();
            assert.strictEqual(canonicalNamespace[name], commonJs[name]);
            assert.strictEqual(bareNamespace[name], commonJs[name]);
        };

        syncAliasedNamedExport(
            'node:vm', 'vm', vmModule, bareVmModule, 'Script', function replacementScript() {},
        );
        syncAliasedNamedExport(
            'node:stream/web', 'stream/web', streamWebModule, bareStreamWebModule,
            'ReadableStream', function replacementReadableStream() {},
        );
        syncAliasedNamedExport(
            'node:path/posix', 'path/posix', pathPosixModule, barePathPosixModule,
            'resolve', function replacementPosixResolve() {},
        );
        syncAliasedNamedExport(
            'node:path/win32', 'path/win32', pathWin32Module, barePathWin32Module,
            'resolve', function replacementWin32Resolve() {},
        );
        syncAliasedNamedExport(
            'node:_http_common', '_http_common', httpCommonModule, bareHttpCommonModule,
            'HTTPParser', function replacementHTTPParser() {},
        );
        syncAliasedNamedExport(
            'node:_http_agent', '_http_agent', httpAgentModule, bareHttpAgentModule,
            'Agent', function replacementAgent() {},
        );
        syncAliasedNamedExport(
            'node:inspector', 'inspector', inspectorModule, bareInspectorModule,
            'url', function replacementInspectorUrl() {},
        );
        syncAliasedNamedExport(
            'node:url', 'url', urlModule, bareUrlModule,
            'domainToASCII', function replacementDomainToASCII() {},
        );
        syncAliasedNamedExport(
            'node:url', 'url', urlModule, bareUrlModule,
            'domainToUnicode', function replacementDomainToUnicode() {},
        );

        const originalHostnameDescriptor = Object.getOwnPropertyDescriptor(os, 'hostname');
        let hostnameGetterReads = 0;
        const getterHostname = function getterHostname() {};
        Object.defineProperty(os, 'hostname', {
            configurable: true,
            enumerable: originalHostnameDescriptor.enumerable,
            get() {
                hostnameGetterReads++;
                return getterHostname;
            },
        });
        module.syncBuiltinESMExports();
        assert.strictEqual(osModule.hostname, getterHostname);
        assert.strictEqual(bareOsModule.hostname, getterHostname);
        assert.strictEqual(hostnameGetterReads, 1);

        const originalOsPrototype = Object.getPrototypeOf(os);
        const inheritedHostname = function inheritedHostname() {};
        const inheritedOsPrototype = Object.create(originalOsPrototype);
        inheritedOsPrototype.hostname = inheritedHostname;
        delete os.hostname;
        Object.setPrototypeOf(os, inheritedOsPrototype);
        module.syncBuiltinESMExports();
        assert.strictEqual(osModule.hostname, undefined);
        assert.strictEqual(bareOsModule.hostname, undefined);
        Object.setPrototypeOf(os, originalOsPrototype);
        Object.defineProperty(os, 'hostname', originalHostnameDescriptor);

        const orderedGetterNames = Object.keys(os).filter((name) => {
            const descriptor = Object.getOwnPropertyDescriptor(os, name);
            return name in osModule && descriptor && descriptor.configurable &&
                Object.prototype.hasOwnProperty.call(descriptor, 'value');
        }).slice(0, 2);
        assert.strictEqual(orderedGetterNames.length, 2);
        const orderedGetterDescriptors = orderedGetterNames.map(
            (name) => Object.getOwnPropertyDescriptor(os, name),
        );
        const getterReadOrder = [];
        orderedGetterNames.forEach((name, index) => {
            Object.defineProperty(os, name, {
                configurable: true,
                enumerable: orderedGetterDescriptors[index].enumerable,
                get() {
                    getterReadOrder.push(name);
                    return orderedGetterDescriptors[index].value;
                },
            });
        });
        module.syncBuiltinESMExports();
        assert.deepStrictEqual(getterReadOrder, orderedGetterNames);
        orderedGetterNames.forEach((name, index) => {
            Object.defineProperty(os, name, orderedGetterDescriptors[index]);
        });

        os.__wasmRquickjsNewExport = true;
        module.syncBuiltinESMExports();
        module.syncBuiltinESMExports();
        assert.strictEqual(osModule.hostname, originalHostnameDescriptor.value);
        assert.strictEqual('__wasmRquickjsNewExport' in osModule, false);
        delete os.__wasmRquickjsNewExport;

        const fs = fsModule.default;
        assert.strictEqual(processModule.report, processModule.default.report);
        assert.strictEqual(typeof processModule.report.getReport, 'function');
        assert.strictEqual(typeof processModule.report.writeReport, 'function');
        assert.throws(
            () => processModule.report.getReport(null),
            { code: 'ERR_INVALID_ARG_TYPE' },
        );
        assert.throws(
            () => processModule.report.getReport(1),
            { code: 'ERR_INVALID_ARG_TYPE' },
        );
        assert.throws(
            () => processModule.report.getReport([]),
            { code: 'ERR_INVALID_ARG_TYPE' },
        );
        assert.strictEqual(
            processModule.report.getReport({}).javascriptStack.message,
            'No stack.',
        );
        assert.throws(
            () => processModule.report.writeReport(null),
            { code: 'ERR_INVALID_ARG_TYPE' },
        );
        assert.throws(
            () => processModule.report.writeReport(undefined, 1),
            { code: 'ERR_INVALID_ARG_TYPE' },
        );
        assert.throws(
            () => processModule.report.writeReport([]),
            { code: 'ERR_INVALID_ARG_TYPE' },
        );
        const diagnosticReport = processModule.report.getReport();
        assert.strictEqual(diagnosticReport.header.platform, 'wasi');
        assert.strictEqual(diagnosticReport.header.arch, 'wasm32');
        assert(Array.isArray(diagnosticReport.javascriptStack.stack));
        assert.strictEqual(
            diagnosticReport.javascriptStack.message,
            'Error [ERR_SYNTHETIC]: JavaScript Callstack',
        );
        assert(diagnosticReport.javascriptStack.stack.length > 0);
        assert.strictEqual(typeof diagnosticReport.javascriptHeap.usedMemory, 'number');
        const originalReportCompact = processModule.report.compact;
        processModule.report.compact = true;
        const reportPath = '/process-report.json';
        assert.strictEqual(processModule.report.writeReport(reportPath), reportPath);
        assert.strictEqual(JSON.parse(fs.readFileSync(reportPath, 'utf8')).header.filename, reportPath);
        fs.unlinkSync(reportPath);
        processModule.report.compact = originalReportCompact;

        const originalReadFile = fs.readFile;
        const originalReadFileSync = fs.readFileSync;
        const originalWriteFile = fs.writeFile;
        const originalExistsSync = fs.existsSync;
        const originalOpenAsBlob = fs.openAsBlob;
        const replacementReadFile = function replacementReadFile() {};
        const replacementReadFileSync = function replacementReadFileSync() {};
        const replacementWriteFile = function replacementWriteFile() {};
        const replacementExistsSync = function replacementExistsSync() {};
        const replacementOpenAsBlob = function replacementOpenAsBlob() {};

        fs.readFile = replacementReadFile;
        fs.readFileSync = replacementReadFileSync;
        fs.writeFile = replacementWriteFile;
        fs.existsSync = replacementExistsSync;
        fs.openAsBlob = replacementOpenAsBlob;
        module.syncBuiltinESMExports();
        assert.strictEqual(fsModule.readFile, replacementReadFile);
        assert.strictEqual(fsModule.readFileSync, replacementReadFileSync);
        assert.strictEqual(fsModule.writeFile, replacementWriteFile);
        assert.strictEqual(fsModule.existsSync, replacementExistsSync);
        assert.strictEqual(fsModule.openAsBlob, replacementOpenAsBlob);

        delete fs.readFile;
        module.syncBuiltinESMExports();
        assert.strictEqual(fsModule.readFile, undefined);

        fs.readFile = originalReadFile;
        fs.readFileSync = originalReadFileSync;
        fs.writeFile = originalWriteFile;
        fs.existsSync = originalExistsSync;
        fs.openAsBlob = originalOpenAsBlob;
        module.syncBuiltinESMExports();

        const events = eventsModule.default;
        assert.strictEqual(new events().constructor, events);
        assert.strictEqual(utilModule.types.isProxy(events), false);
        assert.match(
            Function.prototype.toString.call(Object.defineProperty),
            /\[native code\]/,
        );
        const event = new eventsModule.Event('before-sync');
        assert.strictEqual(new eventsModule.EventTarget().dispatchEvent(event), true);
        const originalDefaultMaxListeners = events.defaultMaxListeners;
        const originalOnce = events.once;
        const originalGetMaxListeners = events.getMaxListeners;
        const replacementOnce = function replacementOnce() {};
        const replacementGetMaxListeners = function replacementGetMaxListeners() {};
        events.defaultMaxListeners = originalDefaultMaxListeners + 1;
        events.once = replacementOnce;
        events.getMaxListeners = replacementGetMaxListeners;
        module.syncBuiltinESMExports();
        assert.strictEqual(eventsModule.defaultMaxListeners, originalDefaultMaxListeners + 1);
        assert.strictEqual(eventsModule.once, replacementOnce);
        assert.strictEqual(eventsModule.getMaxListeners, replacementGetMaxListeners);
        assert.strictEqual(new eventsModule.EventTarget().dispatchEvent(new eventsModule.Event('after-sync')), true);

        const defaultMaxListenersDescriptor =
            Object.getOwnPropertyDescriptor(events, 'defaultMaxListeners');
        Object.defineProperty(events, 'defaultMaxListeners', defaultMaxListenersDescriptor);
        assert.throws(
            () => Object.defineProperty(events, 'defaultMaxListeners', { value: 1 }),
            TypeError,
        );
        events.defaultMaxListeners = originalDefaultMaxListeners;
        events.once = originalOnce;
        events.getMaxListeners = originalGetMaxListeners;
        module.syncBuiltinESMExports();

        const moduleDefault = module.default;
        const originalSyncBuiltinESMExports = moduleDefault.syncBuiltinESMExports;
        const originalCreateRequire = moduleDefault.createRequire;
        const replacementSyncBuiltinESMExports = function replacementSyncBuiltinESMExports() {};
        const replacementCreateRequire = function replacementCreateRequire() {};
        moduleDefault.syncBuiltinESMExports = replacementSyncBuiltinESMExports;
        moduleDefault.createRequire = replacementCreateRequire;
        originalSyncBuiltinESMExports();
        assert.strictEqual(module.syncBuiltinESMExports, replacementSyncBuiltinESMExports);
        assert.strictEqual(module.createRequire, replacementCreateRequire);
        moduleDefault.syncBuiltinESMExports = originalSyncBuiltinESMExports;
        moduleDefault.createRequire = originalCreateRequire;
        originalSyncBuiltinESMExports();

        for (const privateBuiltin of [
            '__wasm_rquickjs_builtin/vm_native',
            '__wasm_rquickjs_builtin/sync-implementation/node:os',
        ]) {
            try {
                await import(privateBuiltin);
                throw new Error('private builtin import should not resolve from user modules');
            } catch (error) {
                assert.strictEqual(error.code, 'ERR_MODULE_NOT_FOUND');
            }
            assert.throws(() => import.meta.resolve(privateBuiltin), { code: 'ERR_MODULE_NOT_FOUND' });
            assert.throws(() => module.createRequire(import.meta.url)(privateBuiltin), { code: 'MODULE_NOT_FOUND' });
        }

        async function expectPrivateBuiltinRejected(label, promise) {
            try {
                await promise;
            } catch (error) {
                assert.strictEqual(error.code, 'ERR_MODULE_NOT_FOUND', label);
                return;
            }
            throw new Error('private builtin import should not resolve from ' + label);
        }

        await expectPrivateBuiltinRejected(
            'data module',
            import('data:text/javascript,' + encodeURIComponent('import "__wasm_rquickjs_builtin/vm_native"; export default true;')),
        );

        await expectPrivateBuiltinRejected(
            'vm default loader',
            vmModule.default.runInNewContext('import("__wasm_rquickjs_builtin/vm_native")', {}, {
                importModuleDynamically: vmModule.default.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
            }),
        );

        const vmSpecifierSandbox = {};
        const vmSpecifierResult = await vmModule.default.runInNewContext([
            'globalThis.toStringCalls = 0;',
            'const specifier = {',
            '  toString() {',
            '    globalThis.toStringCalls += 1;',
            '    return globalThis.toStringCalls === 1 ? "node:fs" : "__wasm_rquickjs_builtin/vm_native";',
            '  }',
            '};',
            'import(specifier);',
        ].join('\n'), vmSpecifierSandbox, {
            importModuleDynamically: vmModule.default.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
        });
        assert.strictEqual(typeof vmSpecifierResult.existsSync, 'function');
        assert.strictEqual(vmSpecifierSandbox.toStringCalls, 1);
        return true;
    } catch (error) {
        console.error(error);
        throw error;
    }
};

export const testBuiltinFirstImport = async (specifier, requireFirst = false) => {
    try {
        let required;
        if (requireFirst) {
            const module = await import('node:module');
            required = module.createRequire(import.meta.url)(specifier);
        }
        let namespace;
        if (specifier === 'node:console' && !requireFirst) {
            const consoleObject = globalThis.console;
            const logDescriptor = Object.getOwnPropertyDescriptor(consoleObject, 'log');
            const warnDescriptor = Object.getOwnPropertyDescriptor(consoleObject, 'warn');
            const replacementLog = function replacementLog() {};
            const replacementWarn = function replacementWarn() {};
            let warnReads = 0;
            Object.defineProperty(consoleObject, 'log', {
                value: replacementLog,
                writable: true,
                configurable: true,
                enumerable: logDescriptor.enumerable,
            });
            Object.defineProperty(consoleObject, 'warn', {
                get() {
                    warnReads += 1;
                    return replacementWarn;
                },
                configurable: true,
                enumerable: warnDescriptor.enumerable,
            });
            try {
                namespace = await import(specifier);
                assert.strictEqual(namespace.log, replacementLog);
                assert.strictEqual(namespace.warn, replacementWarn);
                assert.strictEqual(warnReads, 1);
            } finally {
                Object.defineProperty(consoleObject, 'log', logDescriptor);
                Object.defineProperty(consoleObject, 'warn', warnDescriptor);
            }
        } else {
            namespace = await import(specifier);
        }
        if (specifier === 'node:crypto') {
            const digest = namespace.createHash('sha256')
                .update('first builtin import')
                .digest('hex');
            assert.strictEqual(digest.length, 64);
        }
        const module = await import('node:module');
        const require = module.createRequire(import.meta.url);
        assert.strictEqual(require(specifier), namespace.default);
        assert.strictEqual(require(specifier), require(specifier));
        assert.strictEqual(await import(specifier), namespace);
        if (requireFirst) {
            assert.strictEqual(required, namespace.default);
        }
        if (specifier !== 'node:test' && specifier !== 'node:sqlite') {
            const alias = specifier.slice('node:'.length);
            assert.strictEqual(await import(alias), namespace);
            assert.strictEqual(require(alias), namespace.default);
        }
        return true;
    } catch (error) {
        console.error(`builtin-first-import ${specifier}:`, error);
        throw error;
    }
};

export const testBuiltinRequireFirst = (specifier) => testBuiltinFirstImport(specifier, true);

export const testEsmResolutionErrorUrls = async () => {
    try {
        fs.mkdirSync('/esm-error-url-app/dir', { recursive: true });
        fs.mkdirSync('/esm-error-url-app/package-dir', { recursive: true });
        fs.mkdirSync('/esm-error-url-app/relative-package-dir', { recursive: true });
        fs.mkdirSync('/esm-error-url-app/sub', { recursive: true });
        fs.writeFileSync('/esm-error-url-app/package-dir/package.json', JSON.stringify({ main: 'main-entry' }));
        fs.writeFileSync('/esm-error-url-app/package-dir/main-entry.js', 'export default 1;');
        fs.writeFileSync('/esm-error-url-app/relative-package-dir/package.json', JSON.stringify({ main: 'main-entry' }));
        fs.writeFileSync('/esm-error-url-app/relative-package-dir/main-entry.js', 'export default 1;');
        fs.writeFileSync('/esm-error-url-app/entry.mjs', "await import('./miss%2Eing');\n");
        fs.writeFileSync('/esm-error-url-app/relative-package-entry.mjs', "await import('./relative-package-dir');\n");
        fs.writeFileSync('/esm-error-url-app/entry-dot.mjs', "await import('./sub/%2e%2e/missing');\n");
        const originalError = globalThis.Error;
        const originalTypeError = globalThis.TypeError;
        const poisonUrl = {
            configurable: true,
            get() {
                throw new originalError('prototype url getter should not be read');
            },
            set() {
                throw new originalError('prototype url setter should not be called');
            },
        };
        Object.defineProperty(Error.prototype, 'url', poisonUrl);
        Object.defineProperty(Object.prototype, 'url', poisonUrl);
        const originalDefineProperty = Object.defineProperty;
        Object.defineProperty = () => {
            throw new originalError('patched Object.defineProperty should not be called');
        };
        globalThis.Error = function PatchedError() {
            throw new originalError('patched Error constructor should not be called');
        };
        globalThis.TypeError = function PatchedTypeError() {
            throw new originalError('patched TypeError constructor should not be called');
        };
        const cases = [
            ['/esm-error-url-app/dir', 'ERR_UNSUPPORTED_DIR_IMPORT'],
            ['/esm-error-url-app/missing', 'ERR_MODULE_NOT_FOUND'],
            ['/esm-error-url-app/miss%2Eing', 'ERR_MODULE_NOT_FOUND', 'file:///esm-error-url-app/miss%2Eing'],
            ['/esm-error-url-app/missing?x= a#b c', 'ERR_MODULE_NOT_FOUND', 'file:///esm-error-url-app/missing?x=%20a#b%20c'],
            ['/esm-error-url-app/entry.mjs', 'ERR_MODULE_NOT_FOUND', 'file:///esm-error-url-app/miss%2Eing'],
            ['/esm-error-url-app/sub/%2e%2e/missing', 'ERR_MODULE_NOT_FOUND', 'file:///esm-error-url-app/missing'],
            ['/esm-error-url-app/entry-dot.mjs', 'ERR_MODULE_NOT_FOUND', 'file:///esm-error-url-app/missing'],
            ['file:///esm-error-url-app/miss%23ing', 'ERR_MODULE_NOT_FOUND', 'file:///esm-error-url-app/miss%23ing'],
            ['file:///esm-error-url-app/miss%2Eing', 'ERR_MODULE_NOT_FOUND', 'file:///esm-error-url-app/miss%2Eing'],
            ['file:///esm-error-url-app/missing?x= a#b c', 'ERR_MODULE_NOT_FOUND', 'file:///esm-error-url-app/missing?x=%20a#b%20c'],
            ['file:///esm-error-url-app/sub/%2e%2e/missing', 'ERR_MODULE_NOT_FOUND', 'file:///esm-error-url-app/missing'],
            ['file://localhost/esm-error-url-app/sub/%2e%2e/missing', 'ERR_MODULE_NOT_FOUND', 'file:///esm-error-url-app/missing'],
            ['file://LOCALHOST/esm-error-url-app/sub/%2e%2e/missing', 'ERR_MODULE_NOT_FOUND', 'file:///esm-error-url-app/missing'],
            ['file://example.com/esm-error-url-app/missing', 'ERR_INVALID_FILE_URL_HOST', null],
        ];

        try {
            for (const [specifier, code, expectedUrl = pathToFileURL(specifier).href] of cases) {
                await assert.rejects(
                    import(specifier),
                    (error) => {
                        assert.strictEqual(error.code, code);
                        assert(!Object.prototype.hasOwnProperty.call(error, 'name'));
                        if (expectedUrl === null) {
                            assert(!Object.prototype.hasOwnProperty.call(error, 'url'));
                            assert(error instanceof originalError || error.name === 'TypeError');
                        } else {
                            assert(Object.prototype.hasOwnProperty.call(error, 'url'));
                            assert.strictEqual(error.url, expectedUrl);
                        }
                        return true;
                    }
                );
                const dataSpecifier = expectedUrl === null ? specifier : expectedUrl;
                await assert.rejects(
                    import(`data:text/javascript,import${encodeURIComponent(JSON.stringify(dataSpecifier))}`),
                    (error) => {
                        assert.strictEqual(error.code, code);
                        assert(!Object.prototype.hasOwnProperty.call(error, 'name'));
                        if (expectedUrl === null) {
                            assert(!Object.prototype.hasOwnProperty.call(error, 'url'));
                            assert(error instanceof originalError || error.name === 'TypeError');
                        } else {
                            assert(Object.prototype.hasOwnProperty.call(error, 'url'));
                            assert.strictEqual(error.url, expectedUrl);
                        }
                        return true;
                    }
                );
            }
        } finally {
            globalThis.TypeError = originalTypeError;
            globalThis.Error = originalError;
            Object.defineProperty = originalDefineProperty;
            delete Error.prototype.url;
            delete Object.prototype.url;
        }
        await assert.rejects(import('/esm-error-url-app/dir'), /ERR_UNSUPPORTED_DIR_IMPORT/);
        await assert.rejects(import('file:///esm-error-url-app/package-dir'), /Did you mean/);
        await assert.rejects(
            import('/esm-error-url-app/relative-package-entry.mjs'),
            (error) => error.code === 'ERR_UNSUPPORTED_DIR_IMPORT' && !String(error).includes('Did you mean'),
        );
        return true;
    } catch (error) {
        console.error(error);
        throw error;
    }
};

export const testCjsDirectNamedExports = async () => {
    try {
        fs.mkdirSync('/cjs-named-export-app', { recursive: true });
        fs.writeFileSync('/cjs-named-export-app/direct.cjs', [
            'exports.foo = "foo";',
            'module.exports.bar = "bar";',
            'exports["baz"] = "baz";',
            'module.exports["π"] = "pi";',
            'exports["invalid identifier"] = "invalid";',
            'module.exports["?invalid"] = "question";',
            'exports.package = "reserved";',
            '// exports.commentOnly = "no";',
            '/* module.exports.blockCommentOnly = "no"; */',
            'const text = "exports.stringOnly = no";',
        ].join('\n'));
        fs.writeFileSync('/cjs-named-export-app/bracket-only.js', [
            'exports["bracketOnly"] = "bracket";',
        ].join('\n'));
        fs.writeFileSync('/cjs-named-export-app/define-only.js', [
            'Object.defineProperty(exports, "definedOnly", { value: "defined" });',
        ].join('\n'));
        fs.writeFileSync('/cjs-named-export-app/object-primitives.cjs', [
            'const value = "after";',
            'module.exports = {',
            '  yes: true,',
            '  no: false,',
            '  empty: null,',
            '  missing: undefined,',
            '  after: value,',
            '};',
        ].join('\n'));
        fs.writeFileSync('/cjs-named-export-app/false-positives.cjs', [
            'const myexports = {};',
            'myexports.fake1 = "no";',
            'const obj = { exports: {} };',
            'obj.exports.fake2 = "no";',
            'const notmodule = {};',
            'notmodule.exports = {};',
            'notmodule.exports.fake3 = "no";',
            'if (exports.fake4 === "no") {}',
            'if (module.exports.fake5 == "no") {}',
            'const re = /exports.fake6 = "no"/;',
            'exports.real = "yes";',
        ].join('\n'));
        fs.writeFileSync('/cjs-named-export-app/direct-entry.mjs', [
            'import def, { foo, bar, baz, π, package as packageExport } from "./direct.cjs";',
            'import { bracketOnly } from "./bracket-only.js";',
            'import { definedOnly } from "./define-only.js";',
            'import { yes, no, empty, missing, after } from "./object-primitives.cjs";',
            'import * as ns from "./direct.cjs";',
            'import * as fp from "./false-positives.cjs";',
            'export default {',
            '  def, foo, bar, baz, pi: π, packageExport, bracketOnly, definedOnly,',
            '  yes, no, empty, missing, after,',
            '  invalidIdentifier: ns["invalid identifier"],',
            '  questionInvalid: ns["?invalid"],',
            '  hasCommentOnly: Object.prototype.hasOwnProperty.call(ns, "commentOnly"),',
            '  hasBlockCommentOnly: Object.prototype.hasOwnProperty.call(ns, "blockCommentOnly"),',
            '  hasStringOnly: Object.prototype.hasOwnProperty.call(ns, "stringOnly"),',
            '  falsePositiveKeys: Object.keys(fp).filter((key) => key !== "default" && key !== "module.exports" && key !== "real"),',
            '  real: fp.real,',
            '};',
        ].join('\n'));

        const realmGlobal = globalThis;
        const savedGlobalThis = realmGlobal.globalThis;
        let result;
        try {
            realmGlobal.globalThis = {};
            result = (await import('/cjs-named-export-app/direct-entry.mjs')).default;
        } finally {
            realmGlobal.globalThis = savedGlobalThis;
        }
        assert.strictEqual(result.foo, 'foo');
        assert.strictEqual(result.bar, 'bar');
        assert.strictEqual(result.baz, 'baz');
        assert.strictEqual(result.pi, 'pi');
        assert.strictEqual(result.packageExport, 'reserved');
        assert.strictEqual(result.bracketOnly, 'bracket');
        assert.strictEqual(result.definedOnly, 'defined');
        assert.strictEqual(result.yes, true);
        assert.strictEqual(result.no, false);
        assert.strictEqual(result.empty, null);
        assert.strictEqual(result.missing, undefined);
        assert.strictEqual(result.after, 'after');
        assert.strictEqual(result.invalidIdentifier, 'invalid');
        assert.strictEqual(result.questionInvalid, 'question');
        assert.strictEqual(result.def.foo, 'foo');
        assert.strictEqual(result.def['π'], 'pi');
        assert.deepStrictEqual(result.falsePositiveKeys, []);
        assert.strictEqual(result.real, 'yes');
        assert.strictEqual(result.hasCommentOnly, false);
        assert.strictEqual(result.hasBlockCommentOnly, false);
        assert.strictEqual(result.hasStringOnly, false);
        return true;
    } catch (error) {
        console.error(error);
        throw error;
    }
};

export const testEsmImportsSideEffectCommonJs = async () => {
    try {
        fs.mkdirSync('/esm-side-effect-cjs-app', { recursive: true });
        fs.writeFileSync('/esm-side-effect-cjs-app/side-effect.js', [
            "'use strict';",
            'const path = require("node:path");',
            'const self = require.resolve("./side-effect.js");',
            'globalThis.esmSideEffectCjs = {',
            '  basename: path.basename(self),',
            '  cached: require.cache[self] !== undefined,',
            '};',
        ].join('\n'));
        fs.writeFileSync('/esm-side-effect-cjs-app/dynamic-import-method.js', [
            "'use strict';",
            'module.exports = {',
            '  async importFromInside(specifier) {',
            '    return import(specifier);',
            '  },',
            '};',
        ].join('\n'));
        fs.writeFileSync('/esm-side-effect-cjs-app/var-require.js', [
            "'use strict';",
            'var require = "var-require-binding";',
            'module.exports = { require };',
        ].join('\n'));
        fs.writeFileSync('/esm-side-effect-cjs-app/destructure-default-require.js', [
            "'use strict';",
            'const { x = require("node:path") } = {};',
            'module.exports = { sep: x.sep };',
        ].join('\n'));
        fs.writeFileSync('/esm-side-effect-cjs-app/computed-key-module.js', [
            "'use strict';",
            'const source = { [module.id]: "computed-key-module" };',
            'const { [module.id]: value } = source;',
            'module.exports = { value };',
        ].join('\n'));
        fs.writeFileSync('/esm-side-effect-cjs-app/property-import-meta.js', [
            "'use strict';",
            'const obj = { import: { meta: "plain-property" } };',
            'module.exports = { value: obj.import.meta };',
        ].join('\n'));
        fs.writeFileSync('/esm-side-effect-cjs-app/entry.mjs', [
            'import value from "./side-effect.js";',
            'import dynamicImportMethod from "./dynamic-import-method.js";',
            'import varRequire from "./var-require.js";',
            'import destructureDefaultRequire from "./destructure-default-require.js";',
            'import computedKeyModule from "./computed-key-module.js";',
            'import propertyImportMeta from "./property-import-meta.js";',
            'export default {',
            '  value,',
            '  sideEffect: globalThis.esmSideEffectCjs,',
            '  dynamicImportMethod,',
            '  varRequire,',
            '  destructureDefaultRequire,',
            '  computedKeyModule,',
            '  propertyImportMeta,',
            '};',
        ].join('\n'));
        fs.writeFileSync('/esm-side-effect-cjs-app/import-meta.js', [
            'globalThis.esmAmbiguousImportMeta = import.meta.url;',
        ].join('\n'));
        fs.writeFileSync('/esm-side-effect-cjs-app/redeclare-exports.js', [
            'const exports = "exports-binding";',
            'globalThis.esmAmbiguousExports = exports;',
        ].join('\n'));
        fs.writeFileSync('/esm-side-effect-cjs-app/redeclare-module.js', [
            'let module = "module-binding";',
            'globalThis.esmAmbiguousModule = module;',
        ].join('\n'));
        fs.writeFileSync('/esm-side-effect-cjs-app/redeclare-filename.js', [
            'const __filename = "filename-binding";',
            'globalThis.esmAmbiguousFilename = __filename;',
        ].join('\n'));
        fs.writeFileSync('/esm-side-effect-cjs-app/redeclare-dirname.js', [
            'class __dirname {}',
            'globalThis.esmAmbiguousDirname = __dirname.name;',
        ].join('\n'));
        fs.writeFileSync('/esm-side-effect-cjs-app/require-import-meta.js', [
            'globalThis.requireAmbiguousImportMeta = import.meta.url;',
            'export default "require-import-meta";',
        ].join('\n'));
        fs.writeFileSync('/esm-side-effect-cjs-app/require-redeclare-exports.js', [
            'const exports = "require-exports-binding";',
            'export default exports;',
        ].join('\n'));
        fs.writeFileSync('/esm-side-effect-cjs-app/require-redeclare-dirname.js', [
            'class __dirname {}',
            'export default __dirname.name;',
        ].join('\n'));
        fs.writeFileSync('/esm-side-effect-cjs-app/require-redeclare-destructure.js', [
            'const { exports } = { exports: "require-destructure-binding" };',
            'export default exports;',
        ].join('\n'));
        fs.writeFileSync('/esm-side-effect-cjs-app/require-redeclare-later.js', [
            'const first = "ignored", module = "require-later-binding";',
            'export default module;',
        ].join('\n'));
        fs.writeFileSync('/esm-side-effect-cjs-app/require-entry.cjs', [
            'const importMeta = require("./require-import-meta.js");',
            'const redeclareExports = require("./require-redeclare-exports.js");',
            'const redeclareDirname = require("./require-redeclare-dirname.js");',
            'const redeclareDestructure = require("./require-redeclare-destructure.js");',
            'const redeclareLater = require("./require-redeclare-later.js");',
            'module.exports = {',
            '  importMeta,',
            '  redeclareExports,',
            '  redeclareDirname,',
            '  redeclareDestructure,',
            '  redeclareLater,',
            '};',
        ].join('\n'));
        fs.mkdirSync('/esm-side-effect-cjs-app/commonjs-package', { recursive: true });
        fs.writeFileSync('/esm-side-effect-cjs-app/commonjs-package/package.json', JSON.stringify({ type: 'commonjs' }));
        fs.writeFileSync('/esm-side-effect-cjs-app/commonjs-package/esm-syntax.js', 'export default "must-not-load-as-esm";');
        fs.mkdirSync('/esm-side-effect-cjs-app/node_modules/no-type-package', { recursive: true });
        fs.writeFileSync('/esm-side-effect-cjs-app/node_modules/no-type-package/package.json', JSON.stringify({ name: 'no-type-package' }));
        fs.writeFileSync('/esm-side-effect-cjs-app/node_modules/no-type-package/esm-syntax.js', 'export default "must-not-load-as-esm";');

        const result = (await import('/esm-side-effect-cjs-app/entry.mjs')).default;
        assert.deepStrictEqual(result.value, {});
        assert.deepStrictEqual(result.sideEffect, {
            basename: 'side-effect.js',
            cached: true,
        });
        assert.strictEqual(typeof result.dynamicImportMethod.importFromInside, 'function');
        assert.deepStrictEqual(result.varRequire, { require: 'var-require-binding' });
        assert.deepStrictEqual(result.destructureDefaultRequire, { sep: '/' });
        assert.deepStrictEqual(result.computedKeyModule, { value: 'computed-key-module' });
        assert.deepStrictEqual(result.propertyImportMeta, { value: 'plain-property' });
        await import('/esm-side-effect-cjs-app/import-meta.js');
        await import('/esm-side-effect-cjs-app/redeclare-exports.js');
        await import('/esm-side-effect-cjs-app/redeclare-module.js');
        await import('/esm-side-effect-cjs-app/redeclare-filename.js');
        await import('/esm-side-effect-cjs-app/redeclare-dirname.js');
        assert.strictEqual(globalThis.esmAmbiguousImportMeta, 'file:///esm-side-effect-cjs-app/import-meta.js');
        assert.strictEqual(globalThis.esmAmbiguousExports, 'exports-binding');
        assert.strictEqual(globalThis.esmAmbiguousModule, 'module-binding');
        assert.strictEqual(globalThis.esmAmbiguousFilename, 'filename-binding');
        assert.strictEqual(globalThis.esmAmbiguousDirname, '__dirname');
        const localRequire = createRequire('/esm-side-effect-cjs-app/entry.mjs');
        const requireResult = localRequire('/esm-side-effect-cjs-app/require-entry.cjs');
        assert.strictEqual(requireResult.importMeta.default, 'require-import-meta');
        assert.strictEqual(
            globalThis.requireAmbiguousImportMeta,
            'file:///esm-side-effect-cjs-app/require-import-meta.js',
        );
        assert.strictEqual(requireResult.redeclareExports.default, 'require-exports-binding');
        assert.strictEqual(requireResult.redeclareDirname.default, '__dirname');
        assert.strictEqual(requireResult.redeclareDestructure.default, 'require-destructure-binding');
        assert.strictEqual(requireResult.redeclareLater.default, 'require-later-binding');
        await assert.rejects(
            import('/esm-side-effect-cjs-app/commonjs-package/esm-syntax.js'),
            (error) => error && error.name === 'SyntaxError',
        );
        await assert.rejects(
            import('/esm-side-effect-cjs-app/node_modules/no-type-package/esm-syntax.js'),
            (error) => error && error.name === 'SyntaxError',
        );
        return true;
    } catch (error) {
        console.error(error);
        throw error;
    }
};

export const testCjsDefinePropertyNamedExports = async () => {
    try {
        fs.mkdirSync('/cjs-define-export-app', { recursive: true });
        fs.writeFileSync('/cjs-define-export-app/define.cjs', [
            'const dep = { value: "getter-value" };',
            'Object.defineProperty(exports, "valueExport", { value: "value" });',
            'Object.defineProperty(exports, "getterExport", { enumerable: true, get: function () { return dep.value; } });',
            'Object.defineProperty(module.exports, "moduleGetter", { enumerable: true, get() { return dep.value; } });',
            'Object.defineProperty(exports, "unsafe", { enumerable: true, get() { return dynamic(); } });',
            'Object.defineProperty(exports, "unsafeValueWord", { enumerable: true, get() { return value(); } });',
        ].join('\n'));
        fs.writeFileSync('/cjs-define-export-app/define-entry.mjs', [
            'import { valueExport, getterExport, moduleGetter } from "./define.cjs";',
            'import * as ns from "./define.cjs";',
            'export default {',
            '  valueExport, getterExport, moduleGetter,',
            '  hasUnsafe: Object.prototype.hasOwnProperty.call(ns, "unsafe"),',
            '  hasUnsafeValueWord: Object.prototype.hasOwnProperty.call(ns, "unsafeValueWord"),',
            '};',
        ].join('\n'));

        const result = (await import('/cjs-define-export-app/define-entry.mjs')).default;
        assert.strictEqual(result.valueExport, 'value');
        assert.strictEqual(result.getterExport, 'getter-value');
        assert.strictEqual(result.moduleGetter, 'getter-value');
        assert.strictEqual(result.hasUnsafe, false);
        assert.strictEqual(result.hasUnsafeValueWord, false);
        return true;
    } catch (error) {
        console.error(error);
        return false;
    }
};

export const testCjsReexportNamedExports = async () => {
    try {
        fs.mkdirSync('/cjs-reexport-app', { recursive: true });
        fs.writeFileSync('/cjs-reexport-app/dep.cjs', [
            'exports.alpha = "alpha";',
            'exports.beta = "beta";',
            'exports.nested = { nestedValue: "nested" };',
        ].join('\n'));
        fs.writeFileSync('/cjs-reexport-app/reexport.cjs', 'module.exports = require("./dep.cjs");');
        fs.writeFileSync('/cjs-reexport-app/reexport-continuation.cjs', 'module.exports = require("./dep.cjs").nested;');
        fs.writeFileSync('/cjs-reexport-app/transpiler.cjs', [
            'var _dep = require("./dep.cjs");',
            'Object.keys(_dep).forEach(function (key) {',
            '  if (key === "default" || key === "__esModule") return;',
            '  Object.defineProperty(exports, key, {',
            '    enumerable: true,',
            '    get: function () { return _dep[key]; }',
            '  });',
            '});',
        ].join('\n'));
        fs.writeFileSync('/cjs-reexport-app/not-reexport.cjs', [
            'var _dep = require("./dep.cjs");',
            'Object.keys(_dep).forEach(console.log);',
            'exports.own = "own";',
        ].join('\n'));
        fs.writeFileSync('/cjs-reexport-app/reexport-entry.mjs', [
            'import { alpha, beta } from "./reexport.cjs";',
            'import * as continuation from "./reexport-continuation.cjs";',
            'import { alpha as transAlpha, beta as transBeta } from "./transpiler.cjs";',
            'import * as nonReexport from "./not-reexport.cjs";',
            'export default {',
            '  alpha, beta, transAlpha, transBeta,',
            '  continuationKeys: Object.keys(continuation).filter((key) => key !== "default" && key !== "module.exports").sort(),',
            '  continuationAlpha: continuation.alpha,',
            '  continuationBeta: continuation.beta,',
            '  continuationNested: continuation.nested,',
            '  continuationDefault: continuation.default,',
            '  nonReexportKeys: Object.keys(nonReexport).filter((key) => key !== "default" && key !== "module.exports" && key !== "own"),',
            '  nonReexportOwn: nonReexport.own,',
            '};',
        ].join('\n'));

        const result = (await import('/cjs-reexport-app/reexport-entry.mjs')).default;
        assert.deepStrictEqual(result, {
            alpha: 'alpha',
            beta: 'beta',
            transAlpha: 'alpha',
            transBeta: 'beta',
            continuationKeys: ['alpha', 'beta', 'nested'],
            continuationAlpha: undefined,
            continuationBeta: undefined,
            continuationNested: undefined,
            continuationDefault: { nestedValue: 'nested' },
            nonReexportKeys: [],
            nonReexportOwn: 'own',
        });
        return true;
    } catch (error) {
        console.error(error);
        return false;
    }
};

export const testCjsAnalyzerFalsePositiveGuards = async () => {
    try {
        fs.mkdirSync('/cjs-analyzer-guards-app', { recursive: true });
        fs.writeFileSync('/cjs-analyzer-guards-app/esm-with-cjs-text.js', [
            '// exports.commentOnly = "no";',
            'const text = "module.exports = {}; require(";',
            'const re = /exports.regexOnly = "no"/;',
            'const fn = () => /module.exports.arrowRegexOnly = "no"/;',
            'if (typeof module !== "undefined" && module.exports === undefined) {}',
            'const require = () => ({ value: 64 });',
            'const dep = require("./dep.cjs");',
            'export const value = 42;',
            'export const requireValue = dep.value;',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/esm-entry.mjs', [
            'import { value, requireValue } from "./esm-with-cjs-text.js";',
            'export default { value, requireValue };',
        ].join('\n'));
        assert.deepStrictEqual((await import('/cjs-analyzer-guards-app/esm-entry.mjs')).default, { value: 42, requireValue: 64 });

        fs.writeFileSync('/cjs-analyzer-guards-app/whitespace-module.js', 'module /*x*/ . /*y*/ exports = { value: "module" };');
        fs.writeFileSync('/cjs-analyzer-guards-app/whitespace-entry.mjs', [
            'import mod from "./whitespace-module.js";',
            'export default mod.value;',
        ].join('\n'));
        assert.strictEqual((await import('/cjs-analyzer-guards-app/whitespace-entry.mjs')).default, 'module');

        fs.writeFileSync('/cjs-analyzer-guards-app/false-positives.cjs', [
            'const myexports = {};',
            'myexports.fake1 = "no";',
            'const obj = { exports: {} };',
            'obj.exports.fake2 = "no";',
            'const notmodule = {};',
            'notmodule.exports = {};',
            'notmodule.exports.fake3 = "no";',
            'if (exports.fake4 === "no") {}',
            'if (module.exports.fake5 == "no") {}',
            'function f() { return /exports.fake6 = "no"/; }',
            'const g = () => /module.exports.fake7 = "no"/;',
            'exports.real = "yes";',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/unsafe-define.cjs', [
            'Object.defineProperty(exports, "unsafeStringReturn", { enumerable: true, get() { const s = "return dep.value"; return dynamic(); } });',
            'Object.defineProperty(exports, "unsafeRegexValue", { enumerable: true, get() { return /value:/; } });',
            'Object.defineProperty(exports, "unsafeRegexDescriptor", { enumerable: /value:/ });',
            'Object.defineProperty(exports, "unsafeNestedValue", { enumerable: true, get() { return { value: dynamic() }; } });',
            'Object.defineProperty(exports, "unsafeMultipleReturn", { enumerable: true, get() { return dep.value; return dynamic(); } });',
            'Object.defineProperty(exports, "unsafeConditionalReturn", { enumerable: true, get() { if (dep) return dep.value; return dynamic(); } });',
            'exports.safe = "yes";',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/dep.cjs', 'exports.alpha = "alpha";');
        fs.writeFileSync('/cjs-analyzer-guards-app/dep-nested.cjs', 'exports.nested = { beta: "beta" };');
        fs.writeFileSync('/cjs-analyzer-guards-app/dep-spread.cjs', [
            'exports.alpha = "alpha";',
            'exports.nested = { beta: "beta" };',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/not-reexport.cjs', [
            'var _dep = require("./dep.cjs");',
            'var other = {};',
            'Object.keys(_dep).forEach(function (key) {',
            '  const msg = "Object.defineProperty(exports, key, { get: function () { return _dep[key]; } })";',
            '});',
            'Object.keys(_dep).forEach(function (key) {',
            '  Object.defineProperty(other, key, { value: 1 });',
            '  exports;',
            '  function unrelated() { return _dep[key]; }',
            '});',
            'exports.own = "own";',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/foreach-property-non-call.cjs', [
            'var _dep = require("./dep.cjs");',
            'Object.keys(_dep).forEach;',
            '(function (key) {',
            '  if (key === "default" || key === "__esModule") return;',
            '  exports[key] = _dep[key];',
            '});',
            'exports.own = "own";',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/nested-reexport.cjs', [
            'var _dep = require("./dep.cjs");',
            'function copy() {',
            '  Object.keys(_dep).forEach(function (key) {',
            '    if (key === "default" || key === "__esModule") return;',
            '    exports[key] = _dep[key];',
            '  });',
            '}',
            'exports.own = "own";',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/nested-require-binding.cjs', [
            'var _dep = {};',
            'function init() {',
            '  var _dep = require("./dep.cjs");',
            '}',
            'Object.keys(_dep).forEach(function (key) {',
            '  if (key === "default" || key === "__esModule") return;',
            '  exports[key] = _dep[key];',
            '});',
            'exports.own = "own";',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/unguarded-reexport.cjs', [
            'var _dep = require("./dep.cjs");',
            'Object.keys(_dep).forEach(function (key) {',
            '  const π = 1;',
            '  Object.defineProperty(exports, key, { enumerable: true, get: function () { return _dep[key]; } });',
            '});',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/hidden-descriptor-reexport.cjs', [
            'var _dep = require("./dep.cjs");',
            'Object.keys(_dep).forEach(function (key) {',
            '  if (key === "default" || key === "__esModule") return;',
            '  Object.defineProperty(exports, key, { enumerable: false, get: function () { return _dep[key]; } });',
            '});',
            'exports.own = "own";',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/extra-descriptor-reexport.cjs', [
            'var _dep = require("./dep.cjs");',
            'Object.keys(_dep).forEach(function (key) {',
            '  if (key === "default" || key === "__esModule") return;',
            '  Object.defineProperty(exports, key, { enumerable: true, get: function () { return _dep[key]; }, configurable: true });',
            '});',
            'exports.own = "own";',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/duplicate-enumerable-reexport.cjs', [
            'var _dep = require("./dep.cjs");',
            'Object.keys(_dep).forEach(function (key) {',
            '  if (key === "default" || key === "__esModule") return;',
            '  Object.defineProperty(exports, key, { enumerable: true, enumerable: true, get: function () { return _dep[key]; } });',
            '});',
            'exports.own = "own";',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/getter-only-reexport.cjs', [
            'var _dep = require("./dep.cjs");',
            'Object.keys(_dep).forEach(function (key) {',
            '  if (key === "default" || key === "__esModule") return;',
            '  Object.defineProperty(exports, key, { get: function () { return _dep[key]; } });',
            '});',
            'exports.own = "own";',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/getter-before-enumerable-reexport.cjs', [
            'var _dep = require("./dep.cjs");',
            'Object.keys(_dep).forEach(function (key) {',
            '  if (key === "default" || key === "__esModule") return;',
            '  Object.defineProperty(exports, key, { get: function () { return _dep[key]; }, enumerable: true });',
            '});',
            'exports.own = "own";',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/named-function-getter-reexport.cjs', [
            'var _dep = require("./dep.cjs");',
            'Object.keys(_dep).forEach(function (key) {',
            '  if (key === "default" || key === "__esModule") return;',
            '  Object.defineProperty(exports, key, { enumerable: true, get: function namedGetter() { return _dep[key]; } });',
            '});',
            'exports.own = "own";',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/nested-getter-reexport.cjs', [
            'var _dep = require("./dep.cjs");',
            'Object.keys(_dep).forEach(function (key) {',
            '  if (key === "default" || key === "__esModule") return;',
            '  Object.defineProperty(exports, key, { enumerable: true, get: function () { return _dep[key].nested; } });',
            '});',
            'exports.own = "own";',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/other-binding-getter-reexport.cjs', [
            'var _dep = require("./dep.cjs");',
            'var other = _dep;',
            'Object.keys(_dep).forEach(function (key) {',
            '  if (key === "default" || key === "__esModule") return;',
            '  Object.defineProperty(exports, key, { enumerable: true, get: function () { return other[key]; } });',
            '});',
            'exports.own = "own";',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/other-key-getter-reexport.cjs', [
            'var _dep = require("./dep.cjs");',
            'Object.keys(_dep).forEach(function (key) {',
            '  var otherKey = key;',
            '  if (key === "default" || key === "__esModule") return;',
            '  Object.defineProperty(exports, key, { enumerable: true, get: function () { return _dep[otherKey]; } });',
            '});',
            'exports.own = "own";',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/reversed-guard-reexport.cjs', [
            'var _dep = require("./dep.cjs");',
            'Object.keys(_dep).forEach(function (key) {',
            '  if ("default" === key || "__esModule" === key) return;',
            '  exports[key] = _dep[key];',
            '});',
            'exports.own = "own";',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/delayed-guard-reexport.cjs', [
            'var _dep = require("./dep.cjs");',
            'Object.keys(_dep).forEach(function (key) {',
            '  exports[key] = _dep[key];',
            '  if (key === "default" || key === "__esModule") return;',
            '});',
            'exports.own = "own";',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/nested-guard-reexport.cjs', [
            'var _dep = require("./dep.cjs");',
            'Object.keys(_dep).forEach(function (key) {',
            '  function guard() {',
            '    if (key === "default" || key === "__esModule") return;',
            '  }',
            '  exports[key] = _dep[key];',
            '});',
            'exports.own = "own";',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/for-header-binding.cjs', [
            'for (var _dep = require("./dep.cjs"); false;) {}',
            'Object.keys(_dep).forEach(function (key) {',
            '  if (key === "default" || key === "__esModule") return;',
            '  exports[key] = _dep[key];',
            '});',
            'exports.own = "own";',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/commented-reexport.cjs', [
            '/* header */ var _dep = require("./dep.cjs");',
            'exports.own = "own";',
            '/* separator */ Object.keys(_dep).forEach(function (key) {',
            '  if (key === "default" || key === "__esModule") return;',
            '  exports[key] = _dep[key];',
            '});',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/line-commented-reexport.cjs', [
            'var _dep = require("./dep.cjs");',
            'exports.own = "own"; // trailing comment',
            '// separator',
            'Object.keys(_dep).forEach(function (key) {',
            '  if (key === "default" || key === "__esModule") return;',
            '  exports[key] = _dep[key];',
            '});',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/arrow-callback-reexport.cjs', [
            'var _dep = require("./dep.cjs");',
            'Object.keys(_dep).forEach((key) => {',
            '  if (key === "default" || key === "__esModule") return;',
            '  exports[key] = _dep[key];',
            '});',
            'exports.own = "own";',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/extra-arg-reexport.cjs', [
            'var _dep = require("./dep.cjs");',
            'Object.keys(_dep).forEach(function (key) {',
            '  if (key === "default" || key === "__esModule") return;',
            '  exports[key] = _dep[key];',
            '}, null);',
            'exports.own = "own";',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/has-own-guard-reexport.cjs', [
            'var _dep = require("./dep.cjs");',
            'Object.keys(_dep).forEach(function (key) {',
            '  if (key !== "default" && !Object.prototype.hasOwnProperty.call(exports, key)) exports[key] = _dep[key];',
            '});',
            'exports.own = "own";',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/duplicate-return-guard-reexport.cjs', [
            'var _dep = require("./dep.cjs");',
            'Object.keys(_dep).forEach(function (key) {',
            '  if (key === "default" || key === "__esModule") return;',
            '  if (key in exports && exports[key] === _dep[key]) return;',
            '  exports[key] = _dep[key];',
            '});',
            'exports.own = "own";',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/module-exports-duplicate-return-guard-reexport.cjs', [
            'var _dep = require("./dep.cjs");',
            'Object.keys(_dep).forEach(function (key) {',
            '  if (key === "default" || key === "__esModule") return;',
            '  if (key in module.exports && module.exports[key] === _dep[key]) return;',
            '  module.exports[key] = _dep[key];',
            '});',
            'exports.own = "own";',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/skip-map-return-guard.cjs', [
            'var _dep = require("./dep.cjs");',
            'var skip = {};',
            'Object.keys(_dep).forEach(function (key) {',
            '  if (key === "default" || key === "__esModule") return;',
            '  if (skip.hasOwnProperty(key)) return;',
            '  exports[key] = _dep[key];',
            '});',
            'exports.own = "own";',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/object-hasown-return-guard.cjs', [
            'var _dep = require("./dep.cjs");',
            'Object.keys(_dep).forEach(function (key) {',
            '  if (key === "default" || key === "__esModule") return;',
            '  if (Object.hasOwnProperty.call(exports, key)) return;',
            '  exports[key] = _dep[key];',
            '});',
            'exports.own = "own";',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/skip-map-duplicate-shape-return-guard.cjs', [
            'var _dep = require("./dep.cjs");',
            'var skip = {};',
            'Object.keys(_dep).forEach(function (key) {',
            '  if (key === "default" || key === "__esModule") return;',
            '  if (key in skip && skip[key] === _dep[key]) return;',
            '  exports[key] = _dep[key];',
            '});',
            'exports.own = "own";',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/other-binding-duplicate-shape-return-guard.cjs', [
            'var _dep = require("./dep.cjs");',
            'var other = {};',
            'Object.keys(_dep).forEach(function (key) {',
            '  if (key === "default" || key === "__esModule") return;',
            '  if (key in exports && exports[key] === other[key]) return;',
            '  exports[key] = _dep[key];',
            '});',
            'exports.own = "own";',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/asi-reexport.cjs', [
            'var _dep = require("./dep.cjs")',
            'Object.keys(_dep).forEach(function (key) {',
            '  if (key === "default" || key === "__esModule") return;',
            '  exports[key] = _dep[key]',
            '})',
            'exports.own = "own";',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/renamed-key-reexport.cjs', [
            'var _dep = require("./dep.cjs");',
            'Object.keys(_dep).forEach(function (name) {',
            '  if (name === "default" || name === "__esModule") return;',
            '  exports[name] = _dep[name];',
            '});',
            'exports.own = "own";',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/require-continuation.cjs', [
            'var _dep = require("./dep.cjs")',
            '+ 0;',
            'Object.keys(_dep).forEach(function (key) {',
            '  if (key === "default" || key === "__esModule") return;',
            '  exports[key] = _dep[key];',
            '});',
            'exports.own = "own";',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/statement-continuation.cjs', [
            'var _dep = require("./dep.cjs");',
            'false &&',
            'Object.keys(_dep).forEach(function (key) {',
            '  if (key === "default" || key === "__esModule") return;',
            '  exports[key] = _dep[key];',
            '});',
            'exports.own = "own";',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/conditional-body-reexport.cjs', [
            'var _dep = require("./dep.cjs");',
            'Object.keys(_dep).forEach(function (key) {',
            '  if (key === "default" || key === "__esModule") return;',
            '  if (false) exports[key] = _dep[key];',
            '});',
            'exports.own = "own";',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/intervening-statement-reexport.cjs', [
            'var _dep = require("./dep.cjs");',
            'function touch() {}',
            'Object.keys(_dep).forEach(function (key) {',
            '  if (key === "default" || key === "__esModule") return;',
            '  touch();',
            '  exports[key] = _dep[key];',
            '});',
            'exports.own = "own";',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/prefix-asi-reexport.cjs', [
            'var x = 0;',
            'var _dep = require("./dep.cjs")',
            '++x;',
            'Object.keys(_dep).forEach(function (key) {',
            '  if (key === "default" || key === "__esModule") return;',
            '  exports[key] = _dep[key];',
            '});',
            'exports.own = "own";',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/continuation.cjs', [
            'module.exports = require("./dep-spread.cjs").nested;',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/binding-continuation.cjs', [
            'var dep = require("./dep-nested.cjs").nested;',
            'Object.keys(dep).forEach(function (key) {',
            '  Object.defineProperty(exports, key, { enumerable: true, get: function () { return dep[key]; } });',
            '});',
            'exports.own = "own";',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/object-literal-values.cjs', [
            'const identifierValue = "identifier";',
            'const memberSource = { x: "member" };',
            'module.exports = {',
            '  identifierValue,',
            '  callExpression: factory(),',
            '  memberExpression: memberSource.x,',
            '  booleanLiteral: true,',
            '  nullLiteral: null,',
            '  undefinedLiteral: undefined,',
            '};',
            'function factory() { return "call"; }',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/object-literal-require-value.cjs', [
            'module.exports = {',
            '  requireValue: require("./dep.cjs"),',
            '  afterRequire: "not-detected",',
            '};',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/object-literal-require-spread-continuation.cjs', [
            'const before = "before";',
            'const after = "after";',
            'module.exports = {',
            '  before,',
            '  ...require("./dep-spread.cjs").nested,',
            '  after,',
            '};',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/object-literal-unsupported.cjs', [
            'const identifierValue = "identifier";',
            'module.exports = {',
            '  stringLiteral: "not-detected",',
            '  numberLiteral: 1,',
            '  objectLiteral: {},',
            '  callExpression: factory(),',
            '  identifierValue,',
            '};',
            'function factory() { return "not-detected"; }',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/object-literal-call-terminal.cjs', [
            'const afterCall = "after";',
            'module.exports = {',
            '  callValue: factory(),',
            '  afterCall,',
            '};',
            'function factory() { return "call"; }',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/object-literal-method-terminal.cjs', [
            'const beforeMethod = "before";',
            'const afterMethod = "after";',
            'module.exports = {',
            '  beforeMethod,',
            '  method() { return "method"; },',
            '  afterMethod,',
            '};',
        ].join('\n'));
        fs.writeFileSync('/cjs-analyzer-guards-app/guards-entry.mjs', [
            'import * as fp from "./false-positives.cjs";',
            'import * as unsafe from "./unsafe-define.cjs";',
            'import * as nonReexport from "./not-reexport.cjs";',
            'import * as foreachPropertyNonCall from "./foreach-property-non-call.cjs";',
            'import * as nestedReexport from "./nested-reexport.cjs";',
            'import * as nestedRequireBinding from "./nested-require-binding.cjs";',
            'import * as unguardedReexport from "./unguarded-reexport.cjs";',
            'import * as hiddenDescriptorReexport from "./hidden-descriptor-reexport.cjs";',
            'import * as extraDescriptorReexport from "./extra-descriptor-reexport.cjs";',
            'import * as duplicateEnumerableReexport from "./duplicate-enumerable-reexport.cjs";',
            'import * as getterOnlyReexport from "./getter-only-reexport.cjs";',
            'import * as getterBeforeEnumerableReexport from "./getter-before-enumerable-reexport.cjs";',
            'import * as namedFunctionGetterReexport from "./named-function-getter-reexport.cjs";',
            'import * as nestedGetterReexport from "./nested-getter-reexport.cjs";',
            'import * as otherBindingGetterReexport from "./other-binding-getter-reexport.cjs";',
            'import * as otherKeyGetterReexport from "./other-key-getter-reexport.cjs";',
            'import * as reversedGuardReexport from "./reversed-guard-reexport.cjs";',
            'import * as delayedGuardReexport from "./delayed-guard-reexport.cjs";',
            'import * as nestedGuardReexport from "./nested-guard-reexport.cjs";',
            'import * as forHeaderBinding from "./for-header-binding.cjs";',
            'import * as commentedReexport from "./commented-reexport.cjs";',
            'import * as lineCommentedReexport from "./line-commented-reexport.cjs";',
            'import * as arrowCallbackReexport from "./arrow-callback-reexport.cjs";',
            'import * as extraArgReexport from "./extra-arg-reexport.cjs";',
            'import * as hasOwnGuardReexport from "./has-own-guard-reexport.cjs";',
            'import * as duplicateReturnGuardReexport from "./duplicate-return-guard-reexport.cjs";',
            'import * as moduleExportsDuplicateReturnGuardReexport from "./module-exports-duplicate-return-guard-reexport.cjs";',
            'import * as skipMapReturnGuard from "./skip-map-return-guard.cjs";',
            'import * as objectHasOwnReturnGuard from "./object-hasown-return-guard.cjs";',
            'import * as skipMapDuplicateShapeReturnGuard from "./skip-map-duplicate-shape-return-guard.cjs";',
            'import * as otherBindingDuplicateShapeReturnGuard from "./other-binding-duplicate-shape-return-guard.cjs";',
            'import * as asiReexport from "./asi-reexport.cjs";',
            'import * as renamedKeyReexport from "./renamed-key-reexport.cjs";',
            'import * as requireContinuation from "./require-continuation.cjs";',
            'import * as statementContinuation from "./statement-continuation.cjs";',
            'import * as conditionalBodyReexport from "./conditional-body-reexport.cjs";',
            'import * as interveningStatementReexport from "./intervening-statement-reexport.cjs";',
            'import * as prefixAsiReexport from "./prefix-asi-reexport.cjs";',
            'import * as continuation from "./continuation.cjs";',
            'import * as bindingContinuation from "./binding-continuation.cjs";',
            'import * as objectLiteralValues from "./object-literal-values.cjs";',
            'import * as objectLiteralRequireValue from "./object-literal-require-value.cjs";',
            'import * as objectLiteralRequireSpreadContinuation from "./object-literal-require-spread-continuation.cjs";',
            'import * as objectLiteralUnsupported from "./object-literal-unsupported.cjs";',
            'import * as objectLiteralCallTerminal from "./object-literal-call-terminal.cjs";',
            'import * as objectLiteralMethodTerminal from "./object-literal-method-terminal.cjs";',
            'export default {',
            '  fpKeys: Object.keys(fp).filter((key) => key !== "default" && key !== "module.exports" && key !== "real"),',
            '  real: fp.real,',
            '  unsafeKeys: Object.keys(unsafe).filter((key) => key !== "default" && key !== "module.exports" && key !== "safe"),',
            '  safe: unsafe.safe,',
            '  nonReexportKeys: Object.keys(nonReexport).filter((key) => key !== "default" && key !== "module.exports" && key !== "own"),',
            '  own: nonReexport.own,',
            '  foreachPropertyNonCallKeys: Object.keys(foreachPropertyNonCall).filter((key) => key !== "default" && key !== "module.exports" && key !== "own"),',
            '  foreachPropertyNonCallOwn: foreachPropertyNonCall.own,',
            '  nestedReexportKeys: Object.keys(nestedReexport).filter((key) => key !== "default" && key !== "module.exports" && key !== "own"),',
            '  nestedOwn: nestedReexport.own,',
            '  nestedRequireBindingKeys: Object.keys(nestedRequireBinding).filter((key) => key !== "default" && key !== "module.exports" && key !== "own"),',
            '  nestedRequireBindingOwn: nestedRequireBinding.own,',
            '  unguardedReexportKeys: Object.keys(unguardedReexport).filter((key) => key !== "default" && key !== "module.exports"),',
            '  hiddenDescriptorReexportKeys: Object.keys(hiddenDescriptorReexport).filter((key) => key !== "default" && key !== "module.exports" && key !== "own"),',
            '  hiddenDescriptorOwn: hiddenDescriptorReexport.own,',
            '  extraDescriptorReexportKeys: Object.keys(extraDescriptorReexport).filter((key) => key !== "default" && key !== "module.exports" && key !== "own"),',
            '  extraDescriptorOwn: extraDescriptorReexport.own,',
            '  duplicateEnumerableReexportKeys: Object.keys(duplicateEnumerableReexport).filter((key) => key !== "default" && key !== "module.exports" && key !== "own"),',
            '  duplicateEnumerableOwn: duplicateEnumerableReexport.own,',
            '  getterOnlyReexportKeys: Object.keys(getterOnlyReexport).filter((key) => key !== "default" && key !== "module.exports" && key !== "own"),',
            '  getterOnlyOwn: getterOnlyReexport.own,',
            '  getterBeforeEnumerableReexportKeys: Object.keys(getterBeforeEnumerableReexport).filter((key) => key !== "default" && key !== "module.exports" && key !== "own"),',
            '  getterBeforeEnumerableOwn: getterBeforeEnumerableReexport.own,',
            '  namedFunctionGetterAlpha: namedFunctionGetterReexport.alpha,',
            '  nestedGetterReexportKeys: Object.keys(nestedGetterReexport).filter((key) => key !== "default" && key !== "module.exports" && key !== "own"),',
            '  nestedGetterOwn: nestedGetterReexport.own,',
            '  otherBindingGetterReexportKeys: Object.keys(otherBindingGetterReexport).filter((key) => key !== "default" && key !== "module.exports" && key !== "own"),',
            '  otherBindingGetterOwn: otherBindingGetterReexport.own,',
            '  otherKeyGetterReexportKeys: Object.keys(otherKeyGetterReexport).filter((key) => key !== "default" && key !== "module.exports" && key !== "own"),',
            '  otherKeyGetterOwn: otherKeyGetterReexport.own,',
            '  reversedGuardReexportKeys: Object.keys(reversedGuardReexport).filter((key) => key !== "default" && key !== "module.exports" && key !== "own"),',
            '  reversedGuardOwn: reversedGuardReexport.own,',
            '  delayedGuardReexportKeys: Object.keys(delayedGuardReexport).filter((key) => key !== "default" && key !== "module.exports" && key !== "own"),',
            '  delayedGuardOwn: delayedGuardReexport.own,',
            '  nestedGuardReexportKeys: Object.keys(nestedGuardReexport).filter((key) => key !== "default" && key !== "module.exports" && key !== "own"),',
            '  nestedGuardOwn: nestedGuardReexport.own,',
            '  forHeaderBindingKeys: Object.keys(forHeaderBinding).filter((key) => key !== "default" && key !== "module.exports" && key !== "own"),',
            '  forHeaderBindingOwn: forHeaderBinding.own,',
            '  commentedAlpha: commentedReexport.alpha,',
            '  lineCommentedAlpha: lineCommentedReexport.alpha,',
            '  arrowCallbackReexportKeys: Object.keys(arrowCallbackReexport).filter((key) => key !== "default" && key !== "module.exports" && key !== "own"),',
            '  arrowCallbackOwn: arrowCallbackReexport.own,',
            '  extraArgReexportKeys: Object.keys(extraArgReexport).filter((key) => key !== "default" && key !== "module.exports" && key !== "own"),',
            '  extraArgOwn: extraArgReexport.own,',
            '  hasOwnGuardAlpha: hasOwnGuardReexport.alpha,',
            '  duplicateReturnGuardAlpha: duplicateReturnGuardReexport.alpha,',
            '  moduleExportsDuplicateReturnGuardAlpha: moduleExportsDuplicateReturnGuardReexport.alpha,',
            '  skipMapReturnGuardKeys: Object.keys(skipMapReturnGuard).filter((key) => key !== "default" && key !== "module.exports" && key !== "own"),',
            '  objectHasOwnReturnGuardKeys: Object.keys(objectHasOwnReturnGuard).filter((key) => key !== "default" && key !== "module.exports" && key !== "own"),',
            '  skipMapDuplicateShapeReturnGuardKeys: Object.keys(skipMapDuplicateShapeReturnGuard).filter((key) => key !== "default" && key !== "module.exports" && key !== "own"),',
            '  otherBindingDuplicateShapeReturnGuardKeys: Object.keys(otherBindingDuplicateShapeReturnGuard).filter((key) => key !== "default" && key !== "module.exports" && key !== "own"),',
            '  asiAlpha: asiReexport.alpha,',
            '  renamedKeyAlpha: renamedKeyReexport.alpha,',
            '  requireContinuationKeys: Object.keys(requireContinuation).filter((key) => key !== "default" && key !== "module.exports" && key !== "own"),',
            '  statementContinuationKeys: Object.keys(statementContinuation).filter((key) => key !== "default" && key !== "module.exports" && key !== "own"),',
            '  conditionalBodyReexportKeys: Object.keys(conditionalBodyReexport).filter((key) => key !== "default" && key !== "module.exports" && key !== "own"),',
            '  interveningStatementReexportKeys: Object.keys(interveningStatementReexport).filter((key) => key !== "default" && key !== "module.exports" && key !== "own"),',
            '  prefixAsiAlpha: prefixAsiReexport.alpha,',
            '  continuationKeys: Object.keys(continuation).filter((key) => key !== "default" && key !== "module.exports"),',
            '  continuationDefault: continuation.default,',
            '  bindingContinuationKeys: Object.keys(bindingContinuation).filter((key) => key !== "default" && key !== "module.exports" && key !== "own"),',
            '  bindingContinuationOwn: bindingContinuation.own,',
            '  objectLiteralValueKeys: Object.keys(objectLiteralValues).filter((key) => key !== "default" && key !== "module.exports").sort(),',
            '  identifierValue: objectLiteralValues.identifierValue,',
            '  callExpression: objectLiteralValues.callExpression,',
            '  objectLiteralRequireValueKeys: Object.keys(objectLiteralRequireValue).filter((key) => key !== "default" && key !== "module.exports").sort(),',
            '  requireValue: objectLiteralRequireValue.requireValue,',
            '  objectLiteralRequireSpreadContinuationKeys: Object.keys(objectLiteralRequireSpreadContinuation).filter((key) => key !== "default" && key !== "module.exports" && key !== "before").sort(),',
            '  objectLiteralRequireSpreadContinuationBefore: objectLiteralRequireSpreadContinuation.before,',
            '  objectLiteralRequireSpreadContinuationAlpha: objectLiteralRequireSpreadContinuation.alpha,',
            '  objectLiteralRequireSpreadContinuationNested: objectLiteralRequireSpreadContinuation.nested,',
            '  objectLiteralUnsupportedKeys: Object.keys(objectLiteralUnsupported).filter((key) => key !== "default" && key !== "module.exports").sort(),',
            '  objectLiteralCallTerminalKeys: Object.keys(objectLiteralCallTerminal).filter((key) => key !== "default" && key !== "module.exports").sort(),',
            '  callValue: objectLiteralCallTerminal.callValue,',
            '  objectLiteralMethodTerminalKeys: Object.keys(objectLiteralMethodTerminal).filter((key) => key !== "default" && key !== "module.exports").sort(),',
            '  methodType: typeof objectLiteralMethodTerminal.method,',
            '};',
        ].join('\n'));

        const result = (await import('/cjs-analyzer-guards-app/guards-entry.mjs')).default;
        assert.deepStrictEqual(result.fpKeys, []);
        assert.strictEqual(result.real, 'yes');
        assert.deepStrictEqual(result.unsafeKeys, []);
        assert.strictEqual(result.safe, 'yes');
        assert.deepStrictEqual(result.nonReexportKeys, []);
        assert.strictEqual(result.own, 'own');
        assert.deepStrictEqual(result.foreachPropertyNonCallKeys, []);
        assert.strictEqual(result.foreachPropertyNonCallOwn, 'own');
        assert.deepStrictEqual(result.nestedReexportKeys, []);
        assert.strictEqual(result.nestedOwn, 'own');
        assert.deepStrictEqual(result.nestedRequireBindingKeys, []);
        assert.strictEqual(result.nestedRequireBindingOwn, 'own');
        assert.deepStrictEqual(result.unguardedReexportKeys, []);
        assert.deepStrictEqual(result.hiddenDescriptorReexportKeys, []);
        assert.strictEqual(result.hiddenDescriptorOwn, 'own');
        assert.deepStrictEqual(result.extraDescriptorReexportKeys, []);
        assert.strictEqual(result.extraDescriptorOwn, 'own');
        assert.deepStrictEqual(result.duplicateEnumerableReexportKeys, []);
        assert.strictEqual(result.duplicateEnumerableOwn, 'own');
        assert.deepStrictEqual(result.getterOnlyReexportKeys, []);
        assert.strictEqual(result.getterOnlyOwn, 'own');
        assert.deepStrictEqual(result.getterBeforeEnumerableReexportKeys, []);
        assert.strictEqual(result.getterBeforeEnumerableOwn, 'own');
        assert.strictEqual(result.namedFunctionGetterAlpha, 'alpha');
        assert.deepStrictEqual(result.nestedGetterReexportKeys, []);
        assert.strictEqual(result.nestedGetterOwn, 'own');
        assert.deepStrictEqual(result.otherBindingGetterReexportKeys, []);
        assert.strictEqual(result.otherBindingGetterOwn, 'own');
        assert.deepStrictEqual(result.otherKeyGetterReexportKeys, []);
        assert.strictEqual(result.otherKeyGetterOwn, 'own');
        assert.deepStrictEqual(result.reversedGuardReexportKeys, []);
        assert.strictEqual(result.reversedGuardOwn, 'own');
        assert.deepStrictEqual(result.delayedGuardReexportKeys, []);
        assert.strictEqual(result.delayedGuardOwn, 'own');
        assert.deepStrictEqual(result.nestedGuardReexportKeys, []);
        assert.strictEqual(result.nestedGuardOwn, 'own');
        assert.deepStrictEqual(result.forHeaderBindingKeys, []);
        assert.strictEqual(result.forHeaderBindingOwn, 'own');
        assert.strictEqual(result.commentedAlpha, 'alpha');
        assert.strictEqual(result.lineCommentedAlpha, 'alpha');
        assert.deepStrictEqual(result.arrowCallbackReexportKeys, []);
        assert.strictEqual(result.arrowCallbackOwn, 'own');
        assert.deepStrictEqual(result.extraArgReexportKeys, []);
        assert.strictEqual(result.extraArgOwn, 'own');
        assert.strictEqual(result.hasOwnGuardAlpha, 'alpha');
        assert.strictEqual(result.duplicateReturnGuardAlpha, 'alpha');
        assert.strictEqual(result.moduleExportsDuplicateReturnGuardAlpha, 'alpha');
        assert.deepStrictEqual(result.skipMapReturnGuardKeys, []);
        assert.deepStrictEqual(result.objectHasOwnReturnGuardKeys, []);
        assert.deepStrictEqual(result.skipMapDuplicateShapeReturnGuardKeys, []);
        assert.deepStrictEqual(result.otherBindingDuplicateShapeReturnGuardKeys, []);
        assert.strictEqual(result.asiAlpha, 'alpha');
        assert.strictEqual(result.renamedKeyAlpha, 'alpha');
        assert.deepStrictEqual(result.requireContinuationKeys, []);
        assert.deepStrictEqual(result.statementContinuationKeys, []);
        assert.deepStrictEqual(result.conditionalBodyReexportKeys, []);
        assert.deepStrictEqual(result.interveningStatementReexportKeys, []);
        assert.strictEqual(result.prefixAsiAlpha, 'alpha');
        assert.deepStrictEqual(result.continuationKeys, ['alpha', 'nested']);
        assert.deepStrictEqual(result.continuationDefault, { beta: 'beta' });
        assert.deepStrictEqual(result.bindingContinuationKeys, []);
        assert.strictEqual(result.bindingContinuationOwn, 'own');
        assert.deepStrictEqual(result.objectLiteralValueKeys, [
            'callExpression',
            'identifierValue',
        ]);
        assert.strictEqual(result.identifierValue, 'identifier');
        assert.strictEqual(result.callExpression, 'call');
        assert.deepStrictEqual(result.objectLiteralRequireValueKeys, ['requireValue']);
        assert.deepStrictEqual(result.requireValue, { alpha: 'alpha' });
        assert.deepStrictEqual(result.objectLiteralRequireSpreadContinuationKeys, ['alpha', 'nested']);
        assert.strictEqual(result.objectLiteralRequireSpreadContinuationBefore, 'before');
        assert.strictEqual(result.objectLiteralRequireSpreadContinuationAlpha, undefined);
        assert.strictEqual(result.objectLiteralRequireSpreadContinuationNested, undefined);
        assert.deepStrictEqual(result.objectLiteralUnsupportedKeys, []);
        assert.deepStrictEqual(result.objectLiteralCallTerminalKeys, ['callValue']);
        assert.strictEqual(result.callValue, 'call');
        assert.deepStrictEqual(result.objectLiteralMethodTerminalKeys, ['beforeMethod', 'method']);
        assert.strictEqual(result.methodType, 'function');
        return true;
    } catch (error) {
        console.error(error);
        throw error;
    }
};

export const testCjsSharedLoaderIdentity = async () => {
    try {
        fs.mkdirSync('/cjs-shared-loader-app', { recursive: true });
        fs.writeFileSync('/cjs-shared-loader-app/shared.cjs', [
            'globalThis.__sharedLoaderCount = (globalThis.__sharedLoaderCount || 0) + 1;',
            'exports.count = globalThis.__sharedLoaderCount;',
            'exports.marker = "shared";',
        ].join('\n'));
        fs.writeFileSync('/cjs-shared-loader-app/named.cjs', [
            'globalThis.__sharedNamedCount = (globalThis.__sharedNamedCount || 0) + 1;',
            'exports.alpha = "alpha";',
            'module.exports.beta = "beta";',
            'exports.count = globalThis.__sharedNamedCount;',
        ].join('\n'));
        fs.writeFileSync('/cjs-shared-loader-app/esm-first.mjs', [
            'import { createRequire } from "node:module";',
            'import shared from "./shared.cjs";',
            'const require = createRequire(import.meta.url);',
            'const required = require("./shared.cjs");',
            'required.fromRequire = "mutated";',
            'const resolved = require.resolve("./shared.cjs");',
            'export default {',
            '  same: shared === required,',
            '  count: globalThis.__sharedLoaderCount,',
            '  sharedFromRequire: shared.fromRequire,',
            '  cacheExportsSame: require.cache[resolved].exports === shared,',
            '};',
        ].join('\n'));
        fs.writeFileSync('/cjs-shared-loader-app/cjs-first.cjs', [
            'exports.run = async function () {',
            '  const required = require("./shared.cjs");',
            '  required.fromCjsFirst = "yes";',
            '  const imported = await import("./shared.cjs");',
            '  const resolved = require.resolve("./shared.cjs");',
            '  return {',
            '    same: imported.default === required,',
            '    count: globalThis.__sharedLoaderCount,',
            '    importedMutation: imported.default.fromCjsFirst,',
            '    cacheExportsSame: require.cache[resolved].exports === imported.default,',
            '  };',
            '};',
        ].join('\n'));
        fs.writeFileSync('/cjs-shared-loader-app/named-entry.mjs', [
            'import { createRequire } from "node:module";',
            'import namedDefault, { alpha, beta, count } from "./named.cjs";',
            'const require = createRequire(import.meta.url);',
            'const required = require("./named.cjs");',
            'export default {',
            '  same: namedDefault === required,',
            '  alpha, beta, count,',
            '  loadCount: globalThis.__sharedNamedCount,',
            '};',
        ].join('\n'));
        fs.mkdirSync('/cjs-shared-loader-app/type-module/node_modules/dep-without-package-json', { recursive: true });
        fs.writeFileSync('/cjs-shared-loader-app/type-module/package.json', JSON.stringify({ type: 'module' }));
        fs.writeFileSync('/cjs-shared-loader-app/type-module/index.js', [
            'import dep from "dep-without-package-json/dep.js";',
            'export default { esm: true, dep };',
        ].join('\n'));
        fs.writeFileSync('/cjs-shared-loader-app/type-module/node_modules/dep-without-package-json/dep.js', [
            'globalThis.__sharedBoundaryCount = (globalThis.__sharedBoundaryCount || 0) + 1;',
            'module.exports = { cjs: true, count: globalThis.__sharedBoundaryCount };',
        ].join('\n'));
        fs.writeFileSync('/cjs-shared-loader-app/handled.js', 'exports.source = "source";');

        globalThis.__sharedLoaderCount = 0;
        globalThis.__sharedNamedCount = 0;
        globalThis.__sharedBoundaryCount = 0;

        const esmFirst = (await import('/cjs-shared-loader-app/esm-first.mjs')).default;
        assert.deepStrictEqual(esmFirst, {
            same: true,
            count: 1,
            sharedFromRequire: 'mutated',
            cacheExportsSame: true,
        });

        const cjsFirst = await (await import('/cjs-shared-loader-app/cjs-first.cjs')).default.run();
        assert.deepStrictEqual(cjsFirst, {
            same: true,
            count: 1,
            importedMutation: 'yes',
            cacheExportsSame: true,
        });

        const named = (await import('/cjs-shared-loader-app/named-entry.mjs')).default;
        assert.deepStrictEqual(named, {
            same: true,
            alpha: 'alpha',
            beta: 'beta',
            count: 1,
            loadCount: 1,
        });
        const { createRequire } = await import('node:module');
        const require = createRequire('/cjs-shared-loader-app/main.cjs');
        const originalJsHandler = require.extensions['.js'];
        try {
            require.extensions['.js'] = (module) => {
                module.exports = { fromExtension: true };
            };
            const handled = (await import('/cjs-shared-loader-app/handled.js')).default;
            assert.deepStrictEqual(handled, { fromExtension: true });
            assert.strictEqual(require('/cjs-shared-loader-app/handled.js'), handled);
        } finally {
            require.extensions['.js'] = originalJsHandler;
        }

        const boundary = (await import('/cjs-shared-loader-app/type-module/index.js')).default;
        assert.deepStrictEqual(boundary, {
            esm: true,
            dep: { cjs: true, count: 1 },
        });

        return true;
    } catch (error) {
        console.error(error);
        throw error;
    }
};

export const testModuleSyntaxDetectionAndDiagnostics = async () => {
    try {
        fs.mkdirSync('/module-syntax-app/package-without-type', { recursive: true });
        fs.writeFileSync('/module-syntax-app/loose.js', [
            'export default "loose-module";',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/bridge-cjs-dep.cjs', [
            'module.exports = { value: "cjs-dependency" };',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/loose-with-comments.js', [
            '// Mention require() before ESM syntax.',
            '// Ambiguous .js still has to load through the ESM bridge.',
            'import dep from "./bridge-cjs-dep.cjs";',
            'export default { kind: "module", dep: dep.value };',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/static-source.mjs', [
            'export const named = "named";',
            'export default "source-default";',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/static-import-side-effect.js', [
            'import "./static-source.mjs";',
            'export default "side-effect-import";',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/static-import-commented.js', [
            'globalThis.__moduleSyntaxCommentedImport = "before";',
            'import /* comment */ "./static-source.mjs";',
            'globalThis.__moduleSyntaxCommentedImport = "after";',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/static-import-default.js', [
            'import value from "./static-source.mjs";',
            'export default value;',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/static-import-named.js', [
            'import { named } from "./static-source.mjs";',
            'export default named;',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/static-import-namespace.js', [
            'import * as ns from "./static-source.mjs";',
            'export default ns.named;',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/static-export-list.js', [
            'const listed = "listed";',
            'export { listed as default };',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/static-export-commented.js', [
            'export /* comment */ default "commented-export";',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/static-export-star.js', [
            'export * from "./static-source.mjs";',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/tla-only.js', [
            'globalThis.__moduleSyntaxTlaOnly = "before";',
            'await Promise.resolve();',
            'globalThis.__moduleSyntaxTlaOnly = "after";',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/tla-require-only.js', [
            'await Promise.resolve();',
            'globalThis.__moduleSyntaxTlaRequireOnly = true;',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/mixed-export-cjs.js', [
            'export default "esm-wins";',
            'if (false) module.exports = { wrong: true };',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/local-cjs-names.js', [
            'const require = 1;',
            'const module = 2;',
            'const exports = 3;',
            'export default { require, module, exports };',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/create-require-idiom.js', [
            'import { createRequire } from "node:module";',
            'const require = createRequire(import.meta.url);',
            'export default { kind: typeof require, main: require.main, resolved: require.resolve("./false-positive.cjs") };',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/create-require-spaced.js', [
            'import { createRequire } from "node:module";',
            'const require = createRequire(import . meta . url);',
            'export default { kind: typeof require, main: require.main, resolved: require.resolve("./false-positive.cjs") };',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/create-require-commented.js', [
            'import { createRequire } from "node:module";',
            'const require = createRequire(import/*x*/.meta.url);',
            'export default { kind: typeof require, main: require.main, resolved: require.resolve("./false-positive.cjs") };',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/create-require-ambiguous-spaced.js', [
            'const require = createRequire(import . meta . url);',
            'globalThis.__moduleSyntaxAmbiguousSpaced = require.resolve("./false-positive.cjs");',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/create-require-ambiguous-commented.js', [
            'const require = createRequire(import/*x*/.meta.url);',
            'globalThis.__moduleSyntaxAmbiguousCommented = require.resolve("./false-positive.cjs");',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/create-require-ambiguous-commented-binding.js', [
            'const require /*b*/ = /*c*/ createRequire /*d*/ (import/*x*/.meta.url);',
            'globalThis.__moduleSyntaxAmbiguousCommentedBinding = require.resolve("./false-positive.cjs");',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/create-require-ambiguous-url-prefix-negative.js', [
            'const require = createRequire(import.meta.urlx);',
            'globalThis.__moduleSyntaxAmbiguousUrlPrefix = require.resolve("./false-positive.cjs");',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/entry-main-dep.cjs', [
            'module.exports = {',
            '  isMain: require.main === module,',
            '  mainFilename: require.main && require.main.filename,',
            '  processMainFilename: process.mainModule && process.mainModule.filename,',
            '};',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/entry-main.cjs', [
            'const dep = require("./entry-main-dep.cjs");',
            'module.exports = {',
            '  isMain: require.main === module,',
            '  processMain: process.mainModule === module,',
            '  mainFilename: require.main && require.main.filename,',
            '  processMainFilename: process.mainModule && process.mainModule.filename,',
            '  dep,',
            '};',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/entry-main-dep.mjs', [
            'export const main = import.meta.main;',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/entry-main.mjs', [
            'import { main as depMain } from "./entry-main-dep.mjs";',
            'export default { main: import.meta.main, depMain };',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/entry-main-spaced.mjs', [
            'export default {',
            '  spaced: import . meta . main,',
            '  commented: import/*x*/.meta.main,',
            '  prefix: typeof import.meta.mainx,',
            '};',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/import-meta-main-false-positive.mjs', [
            'const obj = { "import": { meta: { main: 1 } }, "//": { import: { meta: { main: 2 } } } };',
            'class C { #import = { meta: { main: 1 } }; m() { return this.#import.meta.main; } }',
            'export default [',
            '  "import.meta.main",',
            '  /import\\.meta\\.main/.source,',
            '  obj["import"].meta.main,',
            '  obj.import.meta.main,',
            '  obj.import . meta . main,',
            '  obj["//"].import.meta.main,',
            '  obj./*x*/import.meta.main,',
            '  obj./* x /* y */import.meta.main,',
            '  obj.//x',
            '    import.meta.main,',
            '  (() => { const s = ".//"; return import.meta.main; })(),',
            '  new C().m(),',
            '  import.meta.main,',
            '  import . meta . main,',
            '  import/*x*/.meta.main,',
            '  typeof import.meta.mainx,',
            '];',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/package-without-type/package.json', JSON.stringify({ main: 'index.js' }));
        fs.writeFileSync('/module-syntax-app/package-without-type/noext-esm', [
            'export default "extensionless-module";',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/false-positive.cjs', [
            'const a = "export default no";',
            'const b = /import { nope } from "x"/;',
            '// export const commentOnly = 1;',
            '/* import "comment-only"; */',
            'exports.value = "cjs";',
        ].join('\n'));
        fs.mkdirSync('/module-syntax-app/type-module', { recursive: true });
        fs.writeFileSync('/module-syntax-app/type-module/package.json', JSON.stringify({ type: 'module' }));
        fs.writeFileSync('/module-syntax-app/type-module/cjs.js', 'module.exports = "wrong-extension";');
        fs.writeFileSync('/module-syntax-app/type-module/require.js', 'require("x");');
        fs.writeFileSync('/module-syntax-app/type-module/exports.js', 'exports = {};');
        fs.writeFileSync('/module-syntax-app/type-module/filename.js', 'console.log(__filename);');
        fs.writeFileSync('/module-syntax-app/type-module/dirname.js', 'console.log(__dirname);');
        fs.writeFileSync('/module-syntax-app/type-module/local-require.js', 'const require = 1; export default require;');
        fs.writeFileSync('/module-syntax-app/type-module/dep.mjs', 'export default 2;');
        fs.writeFileSync('/module-syntax-app/type-module/import-module.js', 'import module from "./dep.mjs"; export default module;');
        fs.writeFileSync('/module-syntax-app/type-module/object-exports.js', 'export default { exports: 3 };');
        fs.mkdirSync('/module-syntax-app/type-commonjs', { recursive: true });
        fs.writeFileSync('/module-syntax-app/type-commonjs/package.json', JSON.stringify({ type: 'commonjs' }));
        fs.writeFileSync('/module-syntax-app/type-commonjs/export-syntax.js', 'export default "not-forced";');
        fs.mkdirSync('/module-syntax-app/invalid-package', { recursive: true });
        fs.writeFileSync('/module-syntax-app/invalid-package/package.json', '{ invalid json');
        fs.writeFileSync('/module-syntax-app/invalid-package/cjs.js', 'module.exports = { ok: true };');
        fs.writeFileSync('/module-syntax-app/invalid-package/esm-syntax.js', 'export default 1;');
        fs.writeFileSync('/module-syntax-app/query.mjs', [
            'globalThis.__queryModuleCount = (globalThis.__queryModuleCount || 0) + 1;',
            'export const count = globalThis.__queryModuleCount;',
            'export const url = import.meta.url;',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/relative-query-entry.mjs', [
            'const one = await import("./query.mjs?relative-one");',
            'const two = await import("./query.mjs?relative-two");',
            'export default {',
            '  one: one.count,',
            '  two: two.count,',
            '  oneUrl: one.url,',
            '  twoUrl: two.url,',
            '};',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/attr-data.json', JSON.stringify({ one: 1 }));
        fs.writeFileSync('/module-syntax-app/attr-cjs.cjs', [
            'exports.data = require("./attr-data.json");',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/attr-entry.mjs', [
            'import data from "./attr-data.json" with { type: "json" };',
            'import dataWithQuery from "./attr-data.json?cache" with { type: "json" };',
            'import cjs from "./attr-cjs.cjs";',
            'export default {',
            '  data,',
            '  dataWithQuery,',
            '  sameAsCjs: data === cjs.data,',
            '  querySameAsCjs: dataWithQuery === cjs.data,',
            '};',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/attr-missing.mjs', [
            'import data from "./attr-data.json";',
            'export default data;',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/attr-type-mismatch.mjs', [
            'import value from "./static-source.mjs" with { type: "json" };',
            'export default value;',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/attr-unsupported.mjs', [
            'import data from "./attr-data.json" with { type: "unsupported" };',
            'export default data;',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/attr-data-url-entry.mjs', [
            'import data from "data:application/json,{%22two%22:2}" with { type: "json" };',
            'export default data;',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/attr-data-url-missing.mjs', [
            'import data from "data:application/json,{%22two%22:2}";',
            'export default data;',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/member-false-positive.js', [
            'const obj = { import: 1 };',
            'obj.import;',
            'const = ;',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/property-false-positive.js', [
            '({ export: 1 });',
            'const = ;',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/dynamic-import-false-positive.js', [
            'import("./static-source.mjs");',
            'const = ;',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/line-start-comment-export.js', [
            '/*',
            'export default "not module";',
            '*/',
            'module.exports = { value: "comment-export" };',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/line-start-template-export.js', [
            'const text = `',
            'export default "not module";',
            '`;',
            'module.exports = { value: text.includes("not module") };',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/import-prefix-identifiers.js', [
            'const important = 1;',
            'let imported = 2;',
            'module.exports = { value: important + imported };',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/export-prefix-identifier.js', [
            'const exported = 3;',
            'module.exports = { value: exported };',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/template-import-meta.js', [
            'globalThis.__moduleSyntaxTemplateImportMeta = `${import.meta.url}`;',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/template-regex-import-meta.js', [
            'globalThis.__moduleSyntaxTemplateRegexImportMeta = `${/}/.source + import.meta.url}`;',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/await-property.js', [
            'exports.await = 4;',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/await-object-property.js', [
            'module.exports = { await: 5 };',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/await-method-property.js', [
            'module.exports = { await() { return 6; } };',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/await-getter-property.js', [
            'module.exports = { get await() { return 7; } };',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/await-comment-dot-property.js', [
            'exports./*x*/await = 8;',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/await-nested-method-property.js', [
            'module.exports = {',
            '  nested: {',
            '    await() { return 11; },',
            '    get awaitGetter() { return 12; },',
            '  },',
            '};',
        ].join('\n'));
        fs.writeFileSync('/module-syntax-app/await-block-expression.js', [
            'globalThis.__moduleSyntaxBlockTlaOnly = "before";',
            '{ await Promise.resolve(); }',
            'globalThis.__moduleSyntaxBlockTlaOnly = "after";',
        ].join('\n'));

        const { createRequire } = await import('node:module');
        const require = createRequire('/module-syntax-app/main.cjs');

        assert.strictEqual(require('/module-syntax-app/loose.js').default, 'loose-module');
        assert.deepStrictEqual(require('/module-syntax-app/loose-with-comments.js').default, {
            kind: 'module',
            dep: 'cjs-dependency',
        });
        assert.strictEqual(require('/module-syntax-app/static-import-side-effect.js').default, 'side-effect-import');
        globalThis.__moduleSyntaxCommentedImport = undefined;
        require('/module-syntax-app/static-import-commented.js');
        assert.strictEqual(globalThis.__moduleSyntaxCommentedImport, 'after');
        assert.strictEqual(require('/module-syntax-app/static-import-default.js').default, 'source-default');
        assert.strictEqual(require('/module-syntax-app/static-import-named.js').default, 'named');
        assert.strictEqual(require('/module-syntax-app/static-import-namespace.js').default, 'named');
        assert.strictEqual(require('/module-syntax-app/static-export-list.js').default, 'listed');
        assert.strictEqual(require('/module-syntax-app/static-export-commented.js').default, 'commented-export');
        assert.strictEqual(require('/module-syntax-app/static-export-star.js').named, 'named');
        assert.strictEqual(require('/module-syntax-app/package-without-type/noext-esm').default, 'extensionless-module');
        assert.deepStrictEqual(require('/module-syntax-app/false-positive.cjs'), { value: 'cjs' });
        assert.deepStrictEqual(require('/module-syntax-app/line-start-comment-export.js'), { value: 'comment-export' });
        assert.deepStrictEqual(require('/module-syntax-app/line-start-template-export.js'), { value: true });
        assert.deepStrictEqual(require('/module-syntax-app/import-prefix-identifiers.js'), { value: 3 });
        assert.deepStrictEqual(require('/module-syntax-app/export-prefix-identifier.js'), { value: 3 });
        globalThis.__moduleSyntaxTemplateImportMeta = undefined;
        require('/module-syntax-app/template-import-meta.js');
        assert.strictEqual(globalThis.__moduleSyntaxTemplateImportMeta, 'file:///module-syntax-app/template-import-meta.js');
        globalThis.__moduleSyntaxTemplateRegexImportMeta = undefined;
        require('/module-syntax-app/template-regex-import-meta.js');
        assert.strictEqual(globalThis.__moduleSyntaxTemplateRegexImportMeta, '}file:///module-syntax-app/template-regex-import-meta.js');
        assert.strictEqual((await import('/module-syntax-app/await-property.js')).default.await, 4);
        assert.deepStrictEqual((await import('/module-syntax-app/await-object-property.js')).default, { await: 5 });
        assert.strictEqual((await import('/module-syntax-app/await-method-property.js')).default.await(), 6);
        assert.strictEqual((await import('/module-syntax-app/await-getter-property.js')).default.await, 7);
        assert.strictEqual((await import('/module-syntax-app/await-comment-dot-property.js')).default.await, 8);
        const awaitNestedMethod = (await import('/module-syntax-app/await-nested-method-property.js')).default;
        assert.strictEqual(awaitNestedMethod.nested.await(), 11);
        assert.strictEqual(awaitNestedMethod.nested.awaitGetter, 12);
        globalThis.__moduleSyntaxBlockTlaOnly = undefined;
        await import('/module-syntax-app/await-block-expression.js');
        assert.strictEqual(globalThis.__moduleSyntaxBlockTlaOnly, 'after');
        globalThis.__moduleSyntaxTlaOnly = undefined;
        await import('/module-syntax-app/tla-only.js');
        assert.strictEqual(globalThis.__moduleSyntaxTlaOnly, 'after');
        assert.throws(() => require('/module-syntax-app/tla-require-only.js'), /async|top-level await|ERR_REQUIRE_ASYNC_MODULE/i);
        assert.strictEqual(require('/module-syntax-app/mixed-export-cjs.js').default, 'esm-wins');
        assert.strictEqual((await import('/module-syntax-app/mixed-export-cjs.js')).default, 'esm-wins');
        assert.deepStrictEqual(require('/module-syntax-app/local-cjs-names.js').default, {
            require: 1,
            module: 2,
            exports: 3,
        });
        const createRequireIdiom = require('/module-syntax-app/create-require-idiom.js').default;
        assert.deepStrictEqual(createRequireIdiom, {
            kind: 'function',
            main: undefined,
            resolved: '/module-syntax-app/false-positive.cjs',
        });
        assert.deepStrictEqual(require('/module-syntax-app/create-require-spaced.js').default, createRequireIdiom);
        assert.deepStrictEqual(require('/module-syntax-app/create-require-commented.js').default, createRequireIdiom);
        globalThis.createRequire = createRequire;
        globalThis.__moduleSyntaxAmbiguousSpaced = undefined;
        globalThis.__moduleSyntaxAmbiguousCommented = undefined;
        globalThis.__moduleSyntaxAmbiguousCommentedBinding = undefined;
        globalThis.__moduleSyntaxAmbiguousUrlPrefix = undefined;
        require('/module-syntax-app/create-require-ambiguous-spaced.js');
        require('/module-syntax-app/create-require-ambiguous-commented.js');
        require('/module-syntax-app/create-require-ambiguous-commented-binding.js');
        assert.throws(() => require('/module-syntax-app/create-require-ambiguous-url-prefix-negative.js'), /urlx|undefined/i);
        assert.throws(() => require('/module-syntax-app/type-commonjs/export-syntax.js'), /export|Unexpected/i);
        assert.throws(
            () => require('/module-syntax-app/invalid-package/cjs.js'),
            (error) => {
                assert.strictEqual(error.code, 'ERR_INVALID_PACKAGE_CONFIG');
                assert.match(error.message, /Invalid package config \/module-syntax-app\/invalid-package\/package\.json\./);
                return true;
            },
        );
        assert.throws(
            () => require('/module-syntax-app/invalid-package/esm-syntax.js'),
            (error) => {
                assert.strictEqual(error.code, 'ERR_INVALID_PACKAGE_CONFIG');
                assert.match(error.message, /Invalid package config \/module-syntax-app\/invalid-package\/package\.json\./);
                return true;
            },
        );
        assert.strictEqual(globalThis.__moduleSyntaxAmbiguousSpaced, '/module-syntax-app/false-positive.cjs');
        assert.strictEqual(globalThis.__moduleSyntaxAmbiguousCommented, '/module-syntax-app/false-positive.cjs');
        assert.strictEqual(globalThis.__moduleSyntaxAmbiguousCommentedBinding, '/module-syntax-app/false-positive.cjs');
        assert.strictEqual(globalThis.__moduleSyntaxAmbiguousUrlPrefix, undefined);
        delete globalThis.createRequire;

        const originalArgv = process.argv.slice();
        const originalMainModule = process.mainModule;
        const originalRequireMain = require.main && {
            id: require.main.id,
            filename: require.main.filename,
            path: require.main.path,
            exports: require.main.exports,
            loaded: require.main.loaded,
            parent: require.main.parent,
            children: require.main.children.slice(),
            paths: require.main.paths ? require.main.paths.slice() : require.main.paths,
        };
        try {
            process.argv[1] = '/module-syntax-app/entry-main.cjs';
            const cjsMain = require('/module-syntax-app/entry-main.cjs');
            assert.deepStrictEqual(cjsMain, {
                isMain: true,
                processMain: true,
                mainFilename: '/module-syntax-app/entry-main.cjs',
                processMainFilename: '/module-syntax-app/entry-main.cjs',
                dep: {
                    isMain: false,
                    mainFilename: '/module-syntax-app/entry-main.cjs',
                    processMainFilename: '/module-syntax-app/entry-main.cjs',
                },
            });

            process.argv[1] = '/module-syntax-app/entry-main.mjs';
            const esmMain = (await import('/module-syntax-app/entry-main.mjs')).default;
            assert.deepStrictEqual(esmMain, { main: true, depMain: false });
            process.argv[1] = '/module-syntax-app/entry-main-spaced.mjs';
            assert.deepStrictEqual((await import('/module-syntax-app/entry-main-spaced.mjs')).default, {
                spaced: true,
                commented: true,
                prefix: 'undefined',
            });
            assert.deepStrictEqual(await import('/module-syntax-app/import-meta-main-false-positive.mjs').then((m) => m.default), [
                'import.meta.main',
                'import\\.meta\\.main',
                1,
                1,
                1,
                2,
                1,
                1,
                1,
                false,
                1,
                false,
                false,
                false,
                'undefined',
            ]);
        } finally {
            if (require.main && originalRequireMain) {
                Object.assign(require.main, originalRequireMain);
            } else if (process.mainModule) {
                Object.assign(process.mainModule, {
                    id: '.',
                    filename: '/',
                    path: '/',
                    exports: {},
                    loaded: true,
                    parent: null,
                    children: [],
                });
            }
            process.argv = originalArgv;
            process.mainModule = originalMainModule;
        }

        await expectImportRejectsMessage('/module-syntax-app/type-module/cjs.js', /use the '\.cjs' file extension/);
        await expectImportRejectsMessage('/module-syntax-app/type-module/require.js', /require is not defined.*use the '\.cjs' file extension/);
        await expectImportRejectsMessage('/module-syntax-app/type-module/exports.js', /exports is not defined.*use the '\.cjs' file extension/);
        await expectImportRejectsMessage('/module-syntax-app/type-module/filename.js', /__filename is not defined.*use the '\.cjs' file extension/);
        await expectImportRejectsMessage('/module-syntax-app/type-module/dirname.js', /__dirname is not defined.*use the '\.cjs' file extension/);
        assert.strictEqual((await import('/module-syntax-app/type-module/local-require.js')).default, 1);
        assert.strictEqual((await import('/module-syntax-app/type-module/import-module.js')).default, 2);
        assert.deepStrictEqual((await import('/module-syntax-app/type-module/object-exports.js')).default, { exports: 3 });
        await assert.rejects(
            () => import('/module-syntax-app/invalid-package/cjs.js'),
            (error) => {
                assert.strictEqual(error.code, 'ERR_INVALID_PACKAGE_CONFIG');
                assert.match(error.message, /Invalid package config \/module-syntax-app\/invalid-package\/package\.json\./);
                return true;
            },
        );
        await assert.rejects(
            () => import('/module-syntax-app/invalid-package/esm-syntax.js'),
            (error) => {
                assert.strictEqual(error.code, 'ERR_INVALID_PACKAGE_CONFIG');
                assert.match(error.message, /Invalid package config \/module-syntax-app\/invalid-package\/package\.json\./);
                return true;
            },
        );
        await expectImportRejectsMessage('data:text/javascript,require;', /require.*not defined/i);
        await expectImportRejectsMessage('data:text/javascript,exports={};', /exports.*not defined/i);
        await expectImportRejectsMessage('data:text/javascript,require_custom;', /^(?!.*in ES module scope)(?!.*use import instead).*$/);

        const propertyKeyModule = await import('data:text/javascript,export default { require: 1 };');
        assert.deepStrictEqual(propertyKeyModule.default, { require: 1 });
        const localBindingModule = await import('data:text/javascript,const module = 1; export default module;');
        assert.strictEqual(localBindingModule.default, 1);
        const importBindingModule = await import('data:text/javascript,import require from "data:text/javascript,export default 1"; export default require;');
        assert.strictEqual(importBindingModule.default, 1);
        const namespaceImportBindingModule = await import('data:text/javascript,import * as module from "data:text/javascript,export default 1"; export default module.default;');
        assert.strictEqual(namespaceImportBindingModule.default, 1);
        const namedImportBindingModule = await import('data:text/javascript,import { value as exports } from "data:text/javascript,export const value = 1"; export default exports;');
        assert.strictEqual(namedImportBindingModule.default, 1);
        const functionParamModule = await import('data:text/javascript,function f(require) { return require; } export default f(1);');
        assert.strictEqual(functionParamModule.default, 1);
        const arrowParamModule = await import('data:text/javascript,export default ((require) => require)(1);');
        assert.strictEqual(arrowParamModule.default, 1);
        const methodNameModule = await import('data:text/javascript,export default { require() { return 1; }, f(module) { return module; } }.f(2);');
        assert.strictEqual(methodNameModule.default, 2);
        const asyncMethodModule = await import('data:text/javascript,export default { async require() { return 1; } };');
        assert.strictEqual(await asyncMethodModule.default.require(), 1);
        const generatorMethodModule = await import('data:text/javascript,export default { *module() { yield 1; } }.module().next().value;');
        assert.strictEqual(generatorMethodModule.default, 1);
        const getterMethodModule = await import('data:text/javascript,export default { get exports() { return 1; } }.exports;');
        assert.strictEqual(getterMethodModule.default, 1);
        const stringKeyMethodModule = await import('data:text/javascript,export default { "x"(require) { return require; } }.x(1);');
        assert.strictEqual(stringKeyMethodModule.default, 1);
        const commentedMethodModule = await import('data:text/javascript,export default { /* comment */ require() { return 1; } }.require();');
        assert.strictEqual(commentedMethodModule.default, 1);
        const generatorModule = await import('data:text/javascript,function* module() { yield 1; } export default module().next().value;');
        assert.strictEqual(generatorModule.default, 1);
        const multiDeclarationModule = await import('data:text/javascript,const a = 0,\n  require = 1;\nexport default require;');
        assert.strictEqual(multiDeclarationModule.default, 1);
        const destructuringModule = await import('data:text/javascript,const {\n  module\n} = { module: 1 };\nexport default module;');
        assert.strictEqual(destructuringModule.default, 1);
        const memberNameModule = await import('data:text/javascript,export default import.meta.require;');
        assert.strictEqual(memberNameModule.default, undefined);

        globalThis.__queryModuleCount = 0;
        const queryBase = pathToFileURL('/module-syntax-app/query.mjs').href;
        const queryOne = await import(`${queryBase}?one`);
        const queryTwo = await import(`${queryBase}?two`);
        assert.strictEqual(queryOne.count, 1);
        assert.strictEqual(queryTwo.count, 2);
        assert.match(queryOne.url, /\?one$/);
        assert.match(queryTwo.url, /\?two$/);
        const relativeQuery = (await import('/module-syntax-app/relative-query-entry.mjs')).default;
        assert.deepStrictEqual(relativeQuery, {
            one: 3,
            two: 4,
            oneUrl: 'file:///module-syntax-app/query.mjs?relative-one',
            twoUrl: 'file:///module-syntax-app/query.mjs?relative-two',
        });
        const attrEntry = (await import('/module-syntax-app/attr-entry.mjs')).default;
        assert.deepStrictEqual(attrEntry, {
            data: { one: 1 },
            dataWithQuery: { one: 1 },
            sameAsCjs: true,
            querySameAsCjs: false,
        });
        assert.deepStrictEqual((await import('/module-syntax-app/attr-data-url-entry.mjs')).default, { two: 2 });
        await expectImportRejectsCode('/module-syntax-app/attr-missing.mjs', 'ERR_IMPORT_ATTRIBUTE_MISSING');
        await expectImportRejectsCode('/module-syntax-app/attr-type-mismatch.mjs', 'ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE');
        await expectImportRejectsCode('/module-syntax-app/attr-unsupported.mjs', 'ERR_IMPORT_ATTRIBUTE_UNSUPPORTED');
        await expectImportRejectsCode('/module-syntax-app/attr-data-url-missing.mjs', 'ERR_IMPORT_ATTRIBUTE_MISSING');

        assert.throws(() => require('/module-syntax-app/member-false-positive.js'), /unexpected|expecting|SyntaxError/i);
        assert.throws(() => require('/module-syntax-app/property-false-positive.js'), /unexpected|expecting|SyntaxError/i);
        assert.throws(() => require('/module-syntax-app/dynamic-import-false-positive.js'), /unexpected|expecting|SyntaxError/i);

        return true;
    } catch (error) {
        console.error(error);
        throw error;
    }
};

export const testPackageCustomConditions = async () => {
    const hadPackageConditions = Object.prototype.hasOwnProperty.call(globalThis, '__wasm_rquickjs_package_conditions');
    const originalPackageConditions = globalThis.__wasm_rquickjs_package_conditions;
    const originalExecArgv = process.execArgv;
    try {
        process.execArgv = ['--conditions=custom-condition'];
        globalThis.__wasm_rquickjs_package_conditions = ['custom-condition', 'another'];
        assert.deepStrictEqual(
            globalThis.__wasm_rquickjs_package_global_conditions('loader'),
            ['node', 'import', 'module-sync', 'node-addons', 'custom-condition', 'another'],
        );
        globalThis.__wasm_rquickjs_package_conditions = ['another'];
        assert.deepStrictEqual(
            globalThis.__wasm_rquickjs_package_global_conditions('loader'),
            ['node', 'import', 'module-sync', 'node-addons', 'another'],
        );
        globalThis.__wasm_rquickjs_package_conditions = ['custom-condition', 'another'];
        assert.throws(
            () => globalThis.__wasm_rquickjs_package_global_conditions('typo'),
            { code: 'ERR_INVALID_ARG_VALUE' },
        );
        assert.throws(
            () => globalThis.__wasm_rquickjs_loader_default_resolve_package(
                'file:///package-custom-conditions-app/entry.mjs',
                'conditional-pkg/condition',
                [],
                'typo',
            ),
            { code: 'ERR_INVALID_ARG_VALUE' },
        );
        assert.throws(
            () => globalThis.__wasm_rquickjs_require_esm_graph_resolve_package(
                '/package-custom-conditions-app/entry.mjs',
                'conditional-pkg/condition',
                [],
                'typo',
            ),
            { code: 'ERR_INVALID_ARG_VALUE' },
        );

        fs.mkdirSync('/package-custom-conditions-app/node_modules/conditional-pkg', { recursive: true });
        fs.writeFileSync('/package-custom-conditions-app/node_modules/conditional-pkg/package.json', JSON.stringify({
            exports: {
                './condition': {
                    'custom-condition': {
                        import: './custom.mjs',
                        require: './custom.cjs',
                    },
                    another: './another.mjs',
                    import: './import.mjs',
                    require: './require.cjs',
                    default: './default.mjs',
                },
            },
        }));
        fs.writeFileSync('/package-custom-conditions-app/node_modules/conditional-pkg/custom.mjs', 'export default "custom-import";');
        fs.writeFileSync('/package-custom-conditions-app/node_modules/conditional-pkg/custom.cjs', 'exports.selected = "custom-require";');
        fs.writeFileSync('/package-custom-conditions-app/node_modules/conditional-pkg/another.mjs', 'export default "another";');
        fs.writeFileSync('/package-custom-conditions-app/node_modules/conditional-pkg/import.mjs', 'export default "import";');
        fs.writeFileSync('/package-custom-conditions-app/node_modules/conditional-pkg/require.cjs', 'module.exports = "require";');
        fs.writeFileSync('/package-custom-conditions-app/node_modules/conditional-pkg/default.mjs', 'export default "default";');
        fs.writeFileSync('/package-custom-conditions-app/entry.mjs', [
            'import selected from "conditional-pkg/condition";',
            'export default selected;',
        ].join('\n'));
        fs.writeFileSync('/package-custom-conditions-app/reexport.cjs', 'module.exports = require("conditional-pkg/condition");');
        fs.writeFileSync('/package-custom-conditions-app/facade-entry.mjs', [
            'import { selected } from "./reexport.cjs";',
            'export default selected;',
        ].join('\n'));

        const imported = (await import('/package-custom-conditions-app/entry.mjs')).default;
        assert.strictEqual(imported, 'custom-import');

        const { createRequire } = await import('node:module');
        const require = createRequire('/package-custom-conditions-app/entry.cjs');
        assert.deepStrictEqual(require('conditional-pkg/condition'), { selected: 'custom-require' });

        const facadeImported = (await import('/package-custom-conditions-app/facade-entry.mjs')).default;
        assert.strictEqual(facadeImported, 'custom-require');

        fs.mkdirSync('/package-custom-conditions-app/node_modules/sparse-pkg', { recursive: true });
        fs.writeFileSync('/package-custom-conditions-app/node_modules/sparse-pkg/package.json', JSON.stringify({
            exports: {
                './condition': {
                    undefined: './bad.mjs',
                    null: './bad.mjs',
                    import: './import.mjs',
                    require: './require.cjs',
                    default: './default.mjs',
                },
            },
        }));
        fs.writeFileSync('/package-custom-conditions-app/node_modules/sparse-pkg/bad.mjs', 'export default "bad";');
        fs.writeFileSync('/package-custom-conditions-app/node_modules/sparse-pkg/import.mjs', 'export default "sparse-import";');
        fs.writeFileSync('/package-custom-conditions-app/node_modules/sparse-pkg/require.cjs', 'module.exports = "sparse-require";');
        fs.writeFileSync('/package-custom-conditions-app/node_modules/sparse-pkg/default.mjs', 'export default "sparse-default";');
        fs.writeFileSync('/package-custom-conditions-app/sparse-entry.mjs', [
            'import selected from "sparse-pkg/condition";',
            'export default selected;',
        ].join('\n'));

        globalThis.__wasm_rquickjs_package_conditions = Array(1);
        assert.strictEqual((await import('/package-custom-conditions-app/sparse-entry.mjs')).default, 'sparse-import');
        assert.strictEqual(require('sparse-pkg/condition'), 'sparse-require');

        fs.mkdirSync('/package-custom-conditions-app/node_modules/undefined-pkg', { recursive: true });
        fs.writeFileSync('/package-custom-conditions-app/node_modules/undefined-pkg/package.json', JSON.stringify({
            exports: {
                './condition': {
                    undefined: './bad.mjs',
                    null: './bad.mjs',
                    import: './import.mjs',
                    require: './require.cjs',
                    default: './default.mjs',
                },
            },
        }));
        fs.writeFileSync('/package-custom-conditions-app/node_modules/undefined-pkg/bad.mjs', 'export default "bad";');
        fs.writeFileSync('/package-custom-conditions-app/node_modules/undefined-pkg/import.mjs', 'export default "undefined-import";');
        fs.writeFileSync('/package-custom-conditions-app/node_modules/undefined-pkg/require.cjs', 'module.exports = "undefined-require";');
        fs.writeFileSync('/package-custom-conditions-app/node_modules/undefined-pkg/default.mjs', 'export default "undefined-default";');
        fs.writeFileSync('/package-custom-conditions-app/undefined-entry.mjs', [
            'import selected from "undefined-pkg/condition";',
            'export default selected;',
        ].join('\n'));
        globalThis.__wasm_rquickjs_package_conditions = [undefined, null];
        assert.strictEqual((await import('/package-custom-conditions-app/undefined-entry.mjs')).default, 'undefined-import');
        assert.strictEqual(require('undefined-pkg/condition'), 'undefined-require');

        globalThis.__wasm_rquickjs_package_conditions = [];
        fs.mkdirSync('/package-custom-conditions-app/node_modules/isolated-condition-pkg', {
            recursive: true,
        });
        fs.writeFileSync(
            '/package-custom-conditions-app/node_modules/isolated-condition-pkg/package.json',
            JSON.stringify({
                exports: {
                    '.': {
                        'child-condition': './child.cjs',
                        default: './parent.cjs',
                    },
                },
            }),
        );
        fs.writeFileSync(
            '/package-custom-conditions-app/node_modules/isolated-condition-pkg/child.cjs',
            'module.exports = "child";',
        );
        fs.writeFileSync(
            '/package-custom-conditions-app/node_modules/isolated-condition-pkg/parent.cjs',
            'module.exports = "parent";',
        );

        const moduleBuiltin = require('node:module');
        const parentModuleCache = require.cache;
        const parentPathCache = moduleBuiltin._pathCache;
        assert.strictEqual(moduleBuiltin._cache, parentModuleCache);
        assert.strictEqual(require('isolated-condition-pkg'), 'parent');

        const { execFileSync } = require('node:child_process');
        const childOutput = execFileSync(
            process.execPath,
            [
                '--conditions=child-condition',
                '-e',
                'process.stdout.write(require("isolated-condition-pkg"))',
            ],
            {
                cwd: '/package-custom-conditions-app',
                encoding: 'utf8',
            },
        );
        assert.strictEqual(childOutput, 'child');
        assert.strictEqual(moduleBuiltin._cache, parentModuleCache);
        assert.strictEqual(require.cache, parentModuleCache);
        assert.strictEqual(moduleBuiltin._pathCache, parentPathCache);
        assert.strictEqual(require('isolated-condition-pkg'), 'parent');

        fs.writeFileSync(
            '/package-custom-conditions-app/check.mjs',
            'export const checked = true;\n',
        );
        fs.mkdirSync('/package-custom-conditions-app/module-scope', { recursive: true });
        fs.writeFileSync(
            '/package-custom-conditions-app/module-scope/package.json',
            JSON.stringify({ type: 'module' }),
        );
        fs.writeFileSync(
            '/package-custom-conditions-app/module-scope/check.js',
            'export const checked = true;\n',
        );
        fs.writeFileSync(
            '/package-custom-conditions-app/ambiguous-check.js',
            'export const checked = true;\n',
        );
        fs.writeFileSync(
            '/package-custom-conditions-app/extensionless-check',
            'export const checked = true;\n',
        );
        assert.strictEqual(execFileSync(
            process.execPath,
            ['--check', '/package-custom-conditions-app/check.mjs'],
            { encoding: 'utf8' },
        ), '');
        assert.strictEqual(execFileSync(
            process.execPath,
            ['--check', '/package-custom-conditions-app/module-scope/check.js'],
            { encoding: 'utf8' },
        ), '');
        assert.strictEqual(execFileSync(
            process.execPath,
            ['--check', '/package-custom-conditions-app/ambiguous-check.js'],
            { encoding: 'utf8' },
        ), '');
        assert.strictEqual(execFileSync(
            process.execPath,
            ['--check', '/package-custom-conditions-app/extensionless-check'],
            { encoding: 'utf8' },
        ), '');

        fs.mkdirSync(
            '/package-custom-conditions-app/node_modules/single-star-pattern-pkg',
            { recursive: true },
        );
        fs.writeFileSync(
            '/package-custom-conditions-app/node_modules/single-star-pattern-pkg/package.json',
            JSON.stringify({
                exports: {
                    './feature/*/extra/*': './invalid-pattern.cjs',
                    './feature/*': './valid-pattern.cjs',
                },
            }),
        );
        fs.writeFileSync(
            '/package-custom-conditions-app/node_modules/single-star-pattern-pkg/invalid-pattern.cjs',
            'module.exports = "invalid";',
        );
        fs.writeFileSync(
            '/package-custom-conditions-app/node_modules/single-star-pattern-pkg/valid-pattern.cjs',
            'module.exports = "valid";',
        );
        assert.strictEqual(
            require('single-star-pattern-pkg/feature/value/extra/other'),
            'valid',
        );

        return true;
    } catch (error) {
        console.error(error);
        throw error;
    } finally {
        process.execArgv = originalExecArgv;
        if (hadPackageConditions) {
            globalThis.__wasm_rquickjs_package_conditions = originalPackageConditions;
        } else {
            delete globalThis.__wasm_rquickjs_package_conditions;
        }
    }
};

export const testCjsPackageJsonParseCache = async () => {
    try {
        const root = '/package-json-cache-app';
        const require = createRequire(`${root}/entry.cjs`);
        fs.mkdirSync(`${root}/node_modules/cached-pkg`, { recursive: true });
        fs.writeFileSync(`${root}/node_modules/cached-pkg/package.json`, JSON.stringify({
            exports: './entry.js',
        }));
        fs.writeFileSync(`${root}/node_modules/cached-pkg/entry.js`, 'module.exports = { cached: true };');
        fs.writeFileSync(`${root}/node_modules/cached-pkg/changed.js`, 'module.exports = { changed: true };');
        fs.writeFileSync(`${root}/app.cjs`, [
            'const assert = require("assert");',
            'const path = require("path");',
            'const fs = require("fs");',
            'const pkgJsonPath = "/package-json-cache-app/node_modules/cached-pkg/package.json";',
            'const first = require.resolve("cached-pkg");',
            'fs.writeFileSync(pkgJsonPath, JSON.stringify({ exports: "./changed.js" }));',
            'const second = require.resolve("cached-pkg");',
            'assert.strictEqual(first, second);',
            'assert.strictEqual(path.basename(first), "entry.js");',
            'module.exports = true;',
        ].join('\n'));

        assert.strictEqual(require(`${root}/app.cjs`), true);

        const probeRoot = '/cjs-probe-session-app';
        const probeRequire = createRequire(`${probeRoot}/entry.cjs`);
        fs.mkdirSync(`${probeRoot}/node_modules/late-pkg`, { recursive: true });
        fs.mkdirSync(`${probeRoot}/node_modules/invalid-pkg`, { recursive: true });
        fs.writeFileSync(`${probeRoot}/node_modules/invalid-pkg/package.json`, '{ invalid json');
        fs.writeFileSync(`${probeRoot}/target.js`, 'module.exports = true;');
        fs.writeFileSync(`${probeRoot}/nested-target.js`, 'module.exports = true;');
        fs.writeFileSync(`${probeRoot}/rename-target.js`, 'module.exports = true;');
        fs.mkdirSync(`${probeRoot}/recursive-target`, { recursive: true });
        fs.writeFileSync(`${probeRoot}/recursive-target/child.js`, 'module.exports = true;');
        fs.writeFileSync(`${probeRoot}/nested-child.cjs`, [
            'const fs = require("fs");',
            'const Module = require("module");',
            'fs.unlinkSync("/cjs-probe-session-app/nested-target.js");',
            'Module._pathCache = Object.create(null);',
            'module.exports = require.resolve("./nested-target");',
        ].join('\n'));
        fs.writeFileSync(`${probeRoot}/session.cjs`, [
            'const assert = require("assert");',
            'const fs = require("fs");',
            'const Module = require("module");',
            'const originalPathCache = Module._pathCache;',
            'const originalExecArgv = process.execArgv;',
            'try {',
            '  process.execArgv = ["--preserve-symlinks"];',
            '  Module._pathCache = Object.create(null);',
            '  const firstTarget = require.resolve("./target");',
            '  Module._pathCache = Object.create(null);',
            '  globalThis.__wasm_rquickjs_reset_cjs_module_probe_session_hit_count();',
            '  assert.strictEqual(require.resolve("./target"), firstTarget);',
            '  assert.ok(',
            '    globalThis.__wasm_rquickjs_get_cjs_module_probe_session_hit_count() >= 1,',
            '    "the repeated positive resolution must use the outer CommonJS probe session",',
            '  );',
            '  fs.unlinkSync("/cjs-probe-session-app/target.js");',
            '  Module._pathCache = Object.create(null);',
            '  assert.throws(() => require.resolve("./target"), { code: "MODULE_NOT_FOUND" });',
            '  require.resolve("./nested-target");',
            '  assert.throws(() => require("./nested-child.cjs"), { code: "MODULE_NOT_FOUND" });',
            '  assert.throws(() => require.resolve("./late"), { code: "MODULE_NOT_FOUND" });',
            '  fs.writeFileSync("/cjs-probe-session-app/late.js", "module.exports = true;");',
            '  Module._pathCache = Object.create(null);',
            '  assert.strictEqual(require.resolve("./late"), "/cjs-probe-session-app/late.js");',
            '  assert.throws(() => require.resolve("./late-dir"), { code: "MODULE_NOT_FOUND" });',
            '  fs.mkdirSync("/cjs-probe-session-app/late-dir");',
            '  fs.writeFileSync("/cjs-probe-session-app/late-dir/index.js", "module.exports = true;");',
            '  Module._pathCache = Object.create(null);',
            '  assert.strictEqual(require.resolve("./late-dir"), "/cjs-probe-session-app/late-dir/index.js");',
            '  assert.throws(() => require.resolve("late-pkg"), { code: "MODULE_NOT_FOUND" });',
            '  Module._pathCache = Object.create(null);',
            '  const missingPackageHitsBefore = globalThis.__wasm_rquickjs_get_cjs_missing_package_json_cache_hit_count();',
            '  assert.throws(() => require.resolve("late-pkg"), { code: "MODULE_NOT_FOUND" });',
            '  assert.ok(',
            '    globalThis.__wasm_rquickjs_get_cjs_missing_package_json_cache_hit_count() > missingPackageHitsBefore,',
            '    "the repeated missing package metadata lookup must use the outer CommonJS session",',
            '  );',
            '  assert.throws(() => require.resolve("invalid-pkg"), { code: "ERR_INVALID_PACKAGE_CONFIG" });',
            '  Module._pathCache = Object.create(null);',
            '  assert.throws(() => require.resolve("invalid-pkg"), { code: "ERR_INVALID_PACKAGE_CONFIG" });',
            '  fs.writeFileSync("/cjs-probe-session-app/node_modules/late-pkg/package.json", JSON.stringify({ exports: "./entry.js" }));',
            '  fs.writeFileSync("/cjs-probe-session-app/node_modules/late-pkg/entry.js", "module.exports = true;");',
            '  Module._pathCache = Object.create(null);',
            '  assert.strictEqual(require.resolve("late-pkg"), "/cjs-probe-session-app/node_modules/late-pkg/entry.js");',
            '  require.resolve("./rename-target");',
            '  fs.renameSync("/cjs-probe-session-app/rename-target.js", "/cjs-probe-session-app/renamed-target.js");',
            '  Module._pathCache = Object.create(null);',
            '  assert.throws(() => require.resolve("./rename-target"), { code: "MODULE_NOT_FOUND" });',
            '  assert.strictEqual(require.resolve("./renamed-target"), "/cjs-probe-session-app/renamed-target.js");',
            '  require.resolve("./recursive-target/child");',
            '  fs.rmSync("/cjs-probe-session-app/recursive-target", { recursive: true });',
            '  Module._pathCache = Object.create(null);',
            '  assert.throws(() => require.resolve("./recursive-target/child"), { code: "MODULE_NOT_FOUND" });',
            '} finally {',
            '  Module._pathCache = originalPathCache;',
            '  process.execArgv = originalExecArgv;',
            '}',
            'module.exports = true;',
        ].join('\n'));
        const getProbeSessionHits = globalThis.__wasm_rquickjs_get_cjs_module_probe_session_hit_count;
        const getMissingPackageHits = globalThis.__wasm_rquickjs_get_cjs_missing_package_json_cache_hit_count;
        const resetProbeSessionHits = globalThis.__wasm_rquickjs_reset_cjs_module_probe_session_hit_count;
        assert.strictEqual(typeof getProbeSessionHits, 'function');
        assert.strictEqual(typeof getMissingPackageHits, 'function');
        assert.strictEqual(typeof resetProbeSessionHits, 'function');
        resetProbeSessionHits();
        assert.strictEqual(getProbeSessionHits(), 0);
        assert.strictEqual(probeRequire(`${probeRoot}/session.cjs`), true);
        assert.ok(getProbeSessionHits() > 0);
        const moduleBuiltin = probeRequire('module');
        const originalCwd = process.cwd();
        try {
            process.chdir(probeRoot);
            assert.strictEqual(moduleBuiltin._stat('.'), 1);
            assert.strictEqual(moduleBuiltin._stat('..'), 1);
            assert.strictEqual(moduleBuiltin._stat('renamed-target.js'), 0);
        } finally {
            process.chdir(originalCwd);
        }
        const originalPathCache = moduleBuiltin._pathCache;
        try {
            moduleBuiltin._pathCache = Object.create(null);
            assert.throws(
                () => probeRequire.resolve('./target'),
                { code: 'MODULE_NOT_FOUND' },
                'positive probe observations must be cleared after outer CJS execution',
            );
        } finally {
            moduleBuiltin._pathCache = originalPathCache;
        }

        fs.writeFileSync(`${probeRoot}/throw-target.js`, 'module.exports = true;');
        const throwingModule = new moduleBuiltin.Module(`${probeRoot}/thrower.cjs`);
        assert.throws(
            () => throwingModule._compile(
                'require.resolve("./throw-target"); throw new Error("probe-session-throw");',
                `${probeRoot}/thrower.cjs`,
            ),
            /probe-session-throw/,
        );
        fs.unlinkSync(`${probeRoot}/throw-target.js`);
        try {
            moduleBuiltin._pathCache = Object.create(null);
            assert.throws(
                () => probeRequire.resolve('./throw-target'),
                { code: 'MODULE_NOT_FOUND' },
                'exceptional CJS execution must clear positive probe observations',
            );
        } finally {
            moduleBuiltin._pathCache = originalPathCache;
        }

        fs.mkdirSync(`${root}/node_modules/cached-esm-pkg`, { recursive: true });
        fs.writeFileSync(`${root}/node_modules/cached-esm-pkg/package.json`, JSON.stringify({
            exports: {
                './first': './entry.mjs',
                './second': './entry.mjs',
            },
        }));
        fs.writeFileSync(`${root}/node_modules/cached-esm-pkg/entry.mjs`, 'export default { cached: true };');
        fs.writeFileSync(`${root}/node_modules/cached-esm-pkg/changed.mjs`, 'export default { changed: true };');
        fs.writeFileSync(`${root}/esm-entry.mjs`, [
            'const fs = await import("node:fs");',
            'const first = await import("cached-esm-pkg/first");',
            'fs.writeFileSync("/package-json-cache-app/node_modules/cached-esm-pkg/package.json", JSON.stringify({ exports: { "./second": "./changed.mjs" } }));',
            'const second = await import("cached-esm-pkg/second");',
            'export default { first: first.default, second: second.default };',
        ].join('\n'));

        assert.deepStrictEqual((await import(`${root}/esm-entry.mjs`)).default, {
            first: { cached: true },
            second: { cached: true },
        });
        return true;
    } catch (error) {
        console.error(error);
        throw error;
    }
};

export const testCjsLoaderRealpathCache = async () => {
    try {
        const root = '/cjs-loader-realpath-cache-app';
        const link = `${root}/link.js`;
        const firstTarget = `${root}/first.js`;
        const secondTarget = `${root}/second.js`;
        const lateTarget = `${root}/late.js`;
        fs.mkdirSync(root, { recursive: true });
        fs.writeFileSync(firstTarget, 'module.exports = "first";');
        fs.writeFileSync(secondTarget, 'module.exports = "second";');
        fs.symlinkSync('first.js', link);

        const require = createRequire(`${root}/entry.cjs`);
        const Module = require('node:module');
        const originalPathCache = Module._pathCache;
        const originalExecArgv = process.execArgv.slice();
        const originalCwd = process.cwd();
        const getHits = globalThis.__wasm_rquickjs_get_loader_realpath_cache_hit_count;
        const resetHits = globalThis.__wasm_rquickjs_reset_loader_realpath_cache_hit_count;
        const getSystemCalls = globalThis.__wasm_rquickjs_get_loader_realpath_system_call_count;
        const resetSystemCalls = globalThis.__wasm_rquickjs_reset_loader_realpath_system_call_count;
        const getSegmentCounts = globalThis.__wasm_rquickjs_get_loader_realpath_segment_counts;
        const resetSegmentCounts = globalThis.__wasm_rquickjs_reset_loader_realpath_segment_counts;
        const canonicalizeCjs = globalThis.__wasm_rquickjs_test_cjs_canonical_filename;
        const canonicalizeEsm = globalThis.__wasm_rquickjs_test_esm_canonical_filename;
        assert.strictEqual(typeof getHits, 'function');
        assert.strictEqual(typeof resetHits, 'function');
        assert.strictEqual(typeof getSystemCalls, 'function');
        assert.strictEqual(typeof resetSystemCalls, 'function');
        assert.strictEqual(typeof getSegmentCounts, 'function');
        assert.strictEqual(typeof resetSegmentCounts, 'function');
        assert.strictEqual(typeof canonicalizeCjs, 'function');
        assert.strictEqual(typeof canonicalizeEsm, 'function');
        try {
            const prefixRoot = `${root}/prefix-cache/shared`;
            fs.mkdirSync(prefixRoot, { recursive: true });
            for (const name of ['cjs-first.js', 'cjs-second.js', 'esm-first.mjs', 'esm-second.mjs']) {
                fs.writeFileSync(`${prefixRoot}/${name}`, '');
            }

            resetSegmentCounts();
            assert.strictEqual(canonicalizeCjs(`${prefixRoot}/cjs-first.js`), `${prefixRoot}/cjs-first.js`);
            const cjsFirst = getSegmentCounts();
            assert.ok(cjsFirst.calls > 1, 'a fresh runtime must inspect the first path prefixes');
            assert.strictEqual(cjsFirst.prefixCacheHits, 0, 'the first unique CJS path must not inherit prefix state');
            assert.strictEqual(cjsFirst.calls, cjsFirst.prefixCacheHits + cjsFirst.systemCalls);

            assert.strictEqual(canonicalizeCjs(`${prefixRoot}/cjs-second.js`), `${prefixRoot}/cjs-second.js`);
            const cjsSecond = getSegmentCounts();
            const cjsSecondSystemCalls = cjsSecond.systemCalls - cjsFirst.systemCalls;
            assert.ok(cjsSecond.prefixCacheHits > cjsFirst.prefixCacheHits, 'a sibling CJS path must reuse confirmed prefixes');
            assert.ok(cjsSecondSystemCalls < cjsFirst.systemCalls, 'prefix reuse must reduce segment metadata calls');
            assert.strictEqual(cjsSecond.calls, cjsSecond.prefixCacheHits + cjsSecond.systemCalls);

            resetSegmentCounts();
            assert.strictEqual(canonicalizeEsm(`${prefixRoot}/esm-first.mjs`), `${prefixRoot}/esm-first.mjs`);
            const esmFirst = getSegmentCounts();
            assert.ok(esmFirst.calls > 1);
            assert.strictEqual(esmFirst.prefixCacheHits, 0, 'ESM must not reuse CJS prefix entries');
            assert.strictEqual(esmFirst.calls, esmFirst.prefixCacheHits + esmFirst.systemCalls);

            assert.strictEqual(canonicalizeEsm(`${prefixRoot}/esm-second.mjs`), `${prefixRoot}/esm-second.mjs`);
            const esmSecond = getSegmentCounts();
            const esmSecondSystemCalls = esmSecond.systemCalls - esmFirst.systemCalls;
            assert.ok(esmSecond.prefixCacheHits > esmFirst.prefixCacheHits, 'a sibling ESM path must reuse confirmed prefixes');
            assert.ok(esmSecondSystemCalls < esmFirst.systemCalls, 'ESM prefix reuse must reduce segment metadata calls');
            assert.strictEqual(esmSecond.calls, esmSecond.prefixCacheHits + esmSecond.systemCalls);

            Module._pathCache = Object.create(null);
            resetHits();
            assert.strictEqual(require.resolve(link), firstTarget);
            fs.unlinkSync(link);
            fs.symlinkSync('second.js', link);
            Module._pathCache = Object.create(null);
            assert.strictEqual(require.resolve(link), firstTarget);
            assert.ok(getHits() > 0, 'the repeated loader realpath must use the runtime cache');
            assert.strictEqual(fs.realpathSync.native(link), secondTarget);

            process.execArgv.push('--preserve-symlinks');
            Module._pathCache = Object.create(null);
            assert.strictEqual(require.resolve(link), link);
            process.execArgv.pop();

            resetSystemCalls();
            assert.throws(
                () => canonicalizeCjs(lateTarget),
                error => error && error.code === 'ENOENT' && error.syscall === 'realpath' && error.path === lateTarget,
            );
            assert.strictEqual(getSystemCalls(), 1, 'a failed CJS canonicalization must use one physical realpath');
            fs.writeFileSync(lateTarget, 'module.exports = "late";');
            assert.strictEqual(canonicalizeCjs(lateTarget), lateTarget);
            assert.strictEqual(getSystemCalls(), 2, 'failed CJS canonicalizations must remain retryable');

            const relativeRoot = '/loader-realpath-relative-input';
            fs.mkdirSync(relativeRoot, { recursive: true });
            fs.writeFileSync(`${relativeRoot}/target.js`, 'module.exports = true;');
            process.chdir(relativeRoot);
            assert.strictEqual(
                canonicalizeCjs('./nested/../target.js'),
                `${relativeRoot}/target.js`,
                'relative loader paths must resolve against process.cwd() before cache lookup',
            );
            process.chdir(originalCwd);

            const esmThenCjsRoot = '/loader-realpath-esm-then-cjs';
            fs.mkdirSync(esmThenCjsRoot, { recursive: true });
            fs.writeFileSync(`${esmThenCjsRoot}/first.mjs`, 'export default "first";');
            fs.writeFileSync(`${esmThenCjsRoot}/second.mjs`, 'export default "second";');
            fs.symlinkSync('first.mjs', `${esmThenCjsRoot}/link.mjs`);
            assert.strictEqual((await import(`${esmThenCjsRoot}/link.mjs?esm-first`)).default, 'first');
            fs.unlinkSync(`${esmThenCjsRoot}/link.mjs`);
            fs.symlinkSync('second.mjs', `${esmThenCjsRoot}/link.mjs`);
            Module._pathCache = Object.create(null);
            assert.strictEqual(require.resolve(`${esmThenCjsRoot}/link.mjs`), `${esmThenCjsRoot}/second.mjs`);

            const cjsThenEsmRoot = '/loader-realpath-cjs-then-esm';
            fs.mkdirSync(cjsThenEsmRoot, { recursive: true });
            fs.writeFileSync(`${cjsThenEsmRoot}/first.mjs`, 'export default "first";');
            fs.writeFileSync(`${cjsThenEsmRoot}/second.mjs`, 'export default "second";');
            fs.symlinkSync('first.mjs', `${cjsThenEsmRoot}/link.mjs`);
            Module._pathCache = Object.create(null);
            assert.strictEqual(require.resolve(`${cjsThenEsmRoot}/link.mjs`), `${cjsThenEsmRoot}/first.mjs`);
            fs.unlinkSync(`${cjsThenEsmRoot}/link.mjs`);
            fs.symlinkSync('second.mjs', `${cjsThenEsmRoot}/link.mjs`);
            assert.strictEqual((await import(`${cjsThenEsmRoot}/link.mjs?esm-second`)).default, 'second');

            const preserveEsmRoot = '/loader-realpath-preserve-esm';
            fs.mkdirSync(preserveEsmRoot, { recursive: true });
            fs.writeFileSync(`${preserveEsmRoot}/first.mjs`, 'export default "first";');
            fs.writeFileSync(`${preserveEsmRoot}/second.mjs`, 'export default "second";');
            fs.symlinkSync('first.mjs', `${preserveEsmRoot}/link.mjs`);
            process.execArgv.push('--preserve-symlinks');
            assert.strictEqual((await import(`${preserveEsmRoot}/link.mjs?preserved-first`)).default, 'first');
            fs.unlinkSync(`${preserveEsmRoot}/link.mjs`);
            fs.symlinkSync('second.mjs', `${preserveEsmRoot}/link.mjs`);
            assert.strictEqual((await import(`${preserveEsmRoot}/link.mjs?preserved-second`)).default, 'second');
        } finally {
            process.chdir(originalCwd);
            Module._pathCache = originalPathCache;
            process.execArgv.length = 0;
            for (const arg of originalExecArgv) {
                process.execArgv.push(arg);
            }
        }
        return true;
    } catch (error) {
        console.error(error);
        throw error;
    }
};

export const testCjsPackageReexportNamedExports = async () => {
    try {
        fs.mkdirSync('/cjs-package-reexport-app/node_modules/pkg', { recursive: true });
        fs.writeFileSync('/cjs-package-reexport-app/node_modules/pkg/index.js', [
            'exports.alpha = "alpha";',
            'exports.beta = "beta";',
        ].join('\n'));
        fs.writeFileSync('/cjs-package-reexport-app/node_modules/pkg/subpath.js', [
            'exports.sub = "sub";',
        ].join('\n'));
        fs.writeFileSync('/cjs-package-reexport-app/reexport-package.cjs', 'module.exports = require("pkg");');
        fs.writeFileSync('/cjs-package-reexport-app/reexport-subpath.cjs', 'module.exports = require("pkg/subpath");');
        fs.writeFileSync('/cjs-package-reexport-app/node_modules/file-pkg.js', 'exports.file = "file";');
        fs.writeFileSync('/cjs-package-reexport-app/reexport-file-package.cjs', 'module.exports = require("file-pkg");');
        fs.mkdirSync('/cjs-package-reexport-app/node_modules/probe-precedence', { recursive: true });
        fs.writeFileSync('/cjs-package-reexport-app/node_modules/probe-precedence/exact', 'exports.probeExact = "exact";');
        fs.writeFileSync('/cjs-package-reexport-app/node_modules/probe-precedence/exact.js', 'exports.probeExact = "exact-js";');
        fs.writeFileSync('/cjs-package-reexport-app/node_modules/probe-precedence/js-first.js', 'exports.probeJs = "js";');
        fs.writeFileSync('/cjs-package-reexport-app/node_modules/probe-precedence/js-first.json', '{"probeJs":"json"}');
        fs.mkdirSync('/cjs-package-reexport-app/node_modules/probe-precedence/dir', { recursive: true });
        fs.writeFileSync('/cjs-package-reexport-app/node_modules/probe-precedence/dir/index.js', 'exports.probeIndex = "index-js";');
        fs.writeFileSync('/cjs-package-reexport-app/node_modules/probe-precedence/dir/index.json', '{"probeIndex":"index-json"}');
        fs.writeFileSync('/cjs-package-reexport-app/reexport-probe-exact.cjs', 'module.exports = require("probe-precedence/exact");');
        fs.writeFileSync('/cjs-package-reexport-app/reexport-probe-js.cjs', 'module.exports = require("probe-precedence/js-first");');
        fs.writeFileSync('/cjs-package-reexport-app/reexport-probe-index.cjs', 'module.exports = require("probe-precedence/dir");');
        fs.mkdirSync('/cjs-package-reexport-app/node_modules/bare-non-string-main', { recursive: true });
        fs.writeFileSync('/cjs-package-reexport-app/node_modules/bare-non-string-main/package.json', JSON.stringify({
            main: {},
        }));
        fs.writeFileSync('/cjs-package-reexport-app/node_modules/bare-non-string-main/index.js', 'exports.bareNonStringMain = "bare-non-string-main";');
        fs.writeFileSync('/cjs-package-reexport-app/reexport-bare-non-string-main.cjs', 'module.exports = require("bare-non-string-main");');
        fs.mkdirSync('/cjs-package-reexport-app/node_modules/bare-null-main', { recursive: true });
        fs.writeFileSync('/cjs-package-reexport-app/node_modules/bare-null-main/package.json', JSON.stringify({
            main: null,
        }));
        fs.writeFileSync('/cjs-package-reexport-app/node_modules/bare-null-main/index.js', 'exports.bareNullMain = "bare-null-main";');
        fs.writeFileSync('/cjs-package-reexport-app/reexport-bare-null-main.cjs', 'module.exports = require("bare-null-main");');
        fs.mkdirSync('/cjs-package-reexport-app/node_modules/bare-non-string-type', { recursive: true });
        fs.writeFileSync('/cjs-package-reexport-app/node_modules/bare-non-string-type/package.json', JSON.stringify({
            type: {},
        }));
        fs.writeFileSync('/cjs-package-reexport-app/node_modules/bare-non-string-type/index.js', 'exports.bareNonStringType = "wrong";');
        fs.writeFileSync('/cjs-package-reexport-app/reexport-bare-non-string-type.cjs', 'module.exports = require("bare-non-string-type");');
        fs.writeFileSync('/cjs-package-reexport-app/bare-non-string-type-entry.mjs', [
            'import { bareNonStringType } from "./reexport-bare-non-string-type.cjs";',
            'export default bareNonStringType;',
        ].join('\n'));
        fs.mkdirSync('/cjs-package-reexport-app/node_modules/bare-null-type', { recursive: true });
        fs.writeFileSync('/cjs-package-reexport-app/node_modules/bare-null-type/package.json', JSON.stringify({
            type: null,
        }));
        fs.writeFileSync('/cjs-package-reexport-app/node_modules/bare-null-type/index.js', 'exports.bareNullType = "wrong";');
        fs.writeFileSync('/cjs-package-reexport-app/reexport-bare-null-type.cjs', 'module.exports = require("bare-null-type");');
        fs.writeFileSync('/cjs-package-reexport-app/bare-null-type-entry.mjs', [
            'import { bareNullType } from "./reexport-bare-null-type.cjs";',
            'export default bareNullType;',
        ].join('\n'));
        fs.mkdirSync('/cjs-package-reexport-app/node_modules/bare-non-string-name', { recursive: true });
        fs.writeFileSync('/cjs-package-reexport-app/node_modules/bare-non-string-name/package.json', JSON.stringify({
            name: {},
        }));
        fs.writeFileSync('/cjs-package-reexport-app/node_modules/bare-non-string-name/index.js', 'exports.bareNonStringName = "wrong";');
        fs.writeFileSync('/cjs-package-reexport-app/reexport-bare-non-string-name.cjs', 'module.exports = require("bare-non-string-name");');
        fs.writeFileSync('/cjs-package-reexport-app/bare-non-string-name-entry.mjs', [
            'import { bareNonStringName } from "./reexport-bare-non-string-name.cjs";',
            'export default bareNonStringName;',
        ].join('\n'));
        fs.mkdirSync('/cjs-package-reexport-app/node_modules/bare-null-name', { recursive: true });
        fs.writeFileSync('/cjs-package-reexport-app/node_modules/bare-null-name/package.json', JSON.stringify({
            name: null,
        }));
        fs.writeFileSync('/cjs-package-reexport-app/node_modules/bare-null-name/index.js', 'exports.bareNullName = "wrong";');
        fs.writeFileSync('/cjs-package-reexport-app/reexport-bare-null-name.cjs', 'module.exports = require("bare-null-name");');
        fs.writeFileSync('/cjs-package-reexport-app/bare-null-name-entry.mjs', [
            'import { bareNullName } from "./reexport-bare-null-name.cjs";',
            'export default bareNullName;',
        ].join('\n'));

        fs.mkdirSync('/cjs-package-reexport-app/node_modules/exported-pkg', { recursive: true });
        fs.writeFileSync('/cjs-package-reexport-app/node_modules/exported-pkg/package.json', JSON.stringify({
            exports: {
                '.': './main.cjs',
                './feature': './feature.cjs',
                './condition': {
                    import: './import.mjs',
                    'module-sync': './sync.cjs',
                    require: './require.cjs',
                    default: './default.cjs',
                },
            },
        }));
        fs.writeFileSync('/cjs-package-reexport-app/node_modules/exported-pkg/main.cjs', 'exports.main = "main";');
        fs.writeFileSync('/cjs-package-reexport-app/node_modules/exported-pkg/feature.cjs', 'exports.feature = "feature";');
        fs.writeFileSync('/cjs-package-reexport-app/node_modules/exported-pkg/sync.cjs', 'exports.condition = "module-sync";');
        fs.writeFileSync('/cjs-package-reexport-app/node_modules/exported-pkg/require.cjs', 'exports.condition = "require";');
        fs.writeFileSync('/cjs-package-reexport-app/node_modules/exported-pkg/default.cjs', 'exports.condition = "default";');
        fs.writeFileSync('/cjs-package-reexport-app/node_modules/exported-pkg/import.mjs', 'export const condition = "import";');
        fs.writeFileSync('/cjs-package-reexport-app/reexport-exported-root.cjs', 'module.exports = require("exported-pkg");');
        fs.writeFileSync('/cjs-package-reexport-app/reexport-exported-feature.cjs', 'module.exports = require("exported-pkg/feature");');
        fs.writeFileSync('/cjs-package-reexport-app/reexport-exported-condition.cjs', 'module.exports = require("exported-pkg/condition");');

        fs.writeFileSync('/cjs-package-reexport-app/package.json', JSON.stringify({
            imports: {
                '#dep': './imports-target.cjs',
                '#condition': {
                    import: './imports-import.mjs',
                    'module-sync': './imports-sync.cjs',
                    require: './imports-require.cjs',
                    default: './imports-default.cjs',
                },
                '#pattern/*': './imports-pattern/*.cjs',
                '#bare-external-exact': 'imports-bare-external/sub.js',
                '#bare-external-extensionless': 'imports-bare-external/sub',
            },
        }));
        fs.writeFileSync('/cjs-package-reexport-app/imports-target.cjs', 'exports.imported = "imported";');
        fs.writeFileSync('/cjs-package-reexport-app/imports-sync.cjs', 'exports.importsCondition = "module-sync";');
        fs.writeFileSync('/cjs-package-reexport-app/imports-require.cjs', 'exports.requireOnly = "require";');
        fs.writeFileSync('/cjs-package-reexport-app/imports-default.cjs', 'exports.defaultOnly = "default";');
        fs.writeFileSync('/cjs-package-reexport-app/imports-import.mjs', 'export const importOnly = "import";');
        fs.mkdirSync('/cjs-package-reexport-app/imports-pattern', { recursive: true });
        fs.writeFileSync('/cjs-package-reexport-app/imports-pattern/target.cjs', 'exports.importsPattern = "pattern";');
        fs.writeFileSync('/cjs-package-reexport-app/reexport-imports.cjs', 'module.exports = require("#dep");');
        fs.writeFileSync('/cjs-package-reexport-app/reexport-imports-condition.cjs', 'module.exports = require("#condition");');
        fs.writeFileSync('/cjs-package-reexport-app/reexport-imports-pattern.cjs', 'module.exports = require("#pattern/target");');
        fs.mkdirSync('/cjs-package-reexport-app/node_modules/imports-bare-external', { recursive: true });
        fs.writeFileSync('/cjs-package-reexport-app/node_modules/imports-bare-external/sub.js', 'exports.importsBareExternal = "bare-external";');
        fs.writeFileSync('/cjs-package-reexport-app/node_modules/imports-bare-external/index.js', 'exports.importsBareExternalIndex = "bare-external-index";');
        fs.writeFileSync('/cjs-package-reexport-app/reexport-imports-bare-external-exact.cjs', 'module.exports = require("#bare-external-exact");');
        fs.writeFileSync('/cjs-package-reexport-app/reexport-imports-bare-external-extensionless.cjs', 'module.exports = require("#bare-external-extensionless");');
        fs.writeFileSync('/cjs-package-reexport-app/imports-bare-external-extensionless-entry.mjs', [
            'import { importsBareExternal } from "./reexport-imports-bare-external-extensionless.cjs";',
            'export default importsBareExternal;',
        ].join('\n'));

        fs.mkdirSync('/cjs-package-reexport-app/relative-main-pkg', { recursive: true });
        fs.writeFileSync('/cjs-package-reexport-app/relative-main-pkg/package.json', JSON.stringify({
            main: 'main.cjs',
        }));
        fs.writeFileSync('/cjs-package-reexport-app/relative-main-pkg/main.cjs', 'exports.relativeMain = "relative-main";');
        fs.writeFileSync('/cjs-package-reexport-app/reexport-relative-main.cjs', 'module.exports = require("./relative-main-pkg");');
        fs.mkdirSync('/cjs-package-reexport-app/relative-index-pkg', { recursive: true });
        fs.writeFileSync('/cjs-package-reexport-app/relative-index-pkg/index.js', 'exports.relativeIndex = "relative-index";');
        fs.writeFileSync('/cjs-package-reexport-app/reexport-relative-index.cjs', 'module.exports = require("./relative-index-pkg");');
        fs.mkdirSync('/cjs-package-reexport-app/dot-reexport-pkg', { recursive: true });
        fs.writeFileSync('/cjs-package-reexport-app/dot-reexport-pkg/index.js', 'exports.dotName = "dot";');
        fs.writeFileSync('/cjs-package-reexport-app/dot-reexport-pkg/reexport-dot.cjs', [
            'const __exportStar = (mod, target) => { for (const key of Object.keys(mod)) target[key] = mod[key]; };',
            '__exportStar(require("."), exports);',
        ].join('\n'));
        fs.mkdirSync('/cjs-package-reexport-app/dotdot-reexport-pkg/child', { recursive: true });
        fs.writeFileSync('/cjs-package-reexport-app/dotdot-reexport-pkg/index.js', 'exports.dotdotName = "dotdot";');
        fs.writeFileSync('/cjs-package-reexport-app/dotdot-reexport-pkg/child/reexport-dotdot.cjs', [
            'const __exportStar = (mod, target) => { for (const key of Object.keys(mod)) target[key] = mod[key]; };',
            '__exportStar(require(".."), exports);',
        ].join('\n'));
        fs.mkdirSync('/cjs-package-reexport-app/non-string-main-pkg', { recursive: true });
        fs.writeFileSync('/cjs-package-reexport-app/non-string-main-pkg/package.json', JSON.stringify({
            main: {},
        }));
        fs.writeFileSync('/cjs-package-reexport-app/non-string-main-pkg/index.js', 'exports.nonStringMainIndex = "non-string-main-index";');
        fs.writeFileSync('/cjs-package-reexport-app/reexport-non-string-main.cjs', 'module.exports = require("./non-string-main-pkg");');
        fs.mkdirSync('/cjs-package-reexport-app/malformed-relative-pkg', { recursive: true });
        fs.writeFileSync('/cjs-package-reexport-app/malformed-relative-pkg/package.json', '{');
        fs.writeFileSync('/cjs-package-reexport-app/malformed-relative-pkg/index.js', 'exports.malformedIndex = "wrong";');
        fs.writeFileSync('/cjs-package-reexport-app/reexport-malformed-relative.cjs', 'module.exports = require("./malformed-relative-pkg");');
        fs.writeFileSync('/cjs-package-reexport-app/malformed-relative-entry.mjs', [
            'import { malformedIndex } from "./reexport-malformed-relative.cjs";',
            'export default malformedIndex;',
        ].join('\n'));
        fs.writeFileSync('/cjs-package-reexport-app/json-analysis.json', '"exports.jsonFalsePositive = true;"');
        fs.writeFileSync('/cjs-package-reexport-app/reexport-json-analysis.cjs', 'module.exports = require("./json-analysis");');
        fs.writeFileSync('/cjs-package-reexport-app/json-analysis-entry.mjs', [
            'import { jsonFalsePositive } from "./reexport-json-analysis.cjs";',
            'export default jsonFalsePositive;',
        ].join('\n'));
        fs.writeFileSync('/cjs-package-reexport-app/implicit-cjs.cjs', 'exports.implicitCjs = "wrong";');
        fs.writeFileSync('/cjs-package-reexport-app/reexport-implicit-cjs.cjs', 'module.exports = require("./implicit-cjs");');
        fs.writeFileSync('/cjs-package-reexport-app/implicit-cjs-entry.mjs', [
            'import { implicitCjs } from "./reexport-implicit-cjs.cjs";',
            'export default implicitCjs;',
        ].join('\n'));

        fs.mkdirSync('/cjs-package-reexport-app/node_modules/transitive-pkg', { recursive: true });
        fs.writeFileSync('/cjs-package-reexport-app/node_modules/transitive-pkg/index.js', [
            'exports.gamma = "gamma";',
            'exports.delta = "delta";',
        ].join('\n'));
        fs.writeFileSync('/cjs-package-reexport-app/reexport-transpiler.cjs', [
            'var dep = require("transitive-pkg");',
            'Object.keys(dep).forEach(function (key) {',
            '  if (key === "default" || key === "__esModule") return;',
            '  Object.defineProperty(exports, key, {',
            '    enumerable: true,',
            '    get: function () { return dep[key]; }',
            '  });',
            '});',
        ].join('\n'));

        fs.mkdirSync('/cjs-package-reexport-app/node_modules/cycle-pkg', { recursive: true });
        fs.writeFileSync('/cjs-package-reexport-app/cycle-a.cjs', [
            'module.exports = require("cycle-pkg");',
            'exports.a = "a";',
        ].join('\n'));
        fs.writeFileSync('/cjs-package-reexport-app/node_modules/cycle-pkg/index.js', [
            'module.exports = require("../../cycle-a.cjs");',
            'exports.b = "b";',
        ].join('\n'));

        fs.mkdirSync('/cjs-package-reexport-app/symlink-cycle', { recursive: true });
        fs.symlinkSync('.', '/cjs-package-reexport-app/symlink-cycle/again');
        fs.writeFileSync('/cjs-package-reexport-app/symlink-cycle-entry.cjs', 'module.exports = require("./symlink-cycle/subject.cjs");');
        fs.writeFileSync('/cjs-package-reexport-app/symlink-cycle/subject.cjs', [
            'exports.symlinkCycleValue = 42;',
            'module.exports = require("./again/subject.cjs");',
        ].join('\n'));

        fs.writeFileSync('/cjs-package-reexport-app/reexport-continuation.cjs', [
            'var ignored = require("pkg").nested;',
            'exports.own = "own";',
        ].join('\n'));

        fs.writeFileSync('/cjs-package-reexport-app/node_modules/analysis-native.node', 'not a native addon');
        fs.mkdirSync('/cjs-package-reexport-app/node_modules/analysis-native', { recursive: true });
        fs.writeFileSync('/cjs-package-reexport-app/node_modules/analysis-native/index.js', 'exports.wrong = "wrong";');
        fs.writeFileSync('/cjs-package-reexport-app/reexport-native.cjs', 'module.exports = require("analysis-native");');
        fs.writeFileSync('/cjs-package-reexport-app/native-named-entry.mjs', [
            'import { wrong } from "./reexport-native.cjs";',
            'export default wrong;',
        ].join('\n'));
        fs.writeFileSync('/cjs-package-reexport-app/node_modules/analysis-exports.js', 'exports.wrong = "wrong";');
        fs.mkdirSync('/cjs-package-reexport-app/node_modules/analysis-exports', { recursive: true });
        fs.writeFileSync('/cjs-package-reexport-app/node_modules/analysis-exports/package.json', JSON.stringify({
            exports: './main.cjs',
        }));
        fs.writeFileSync('/cjs-package-reexport-app/node_modules/analysis-exports/main.cjs', 'exports.right = "right";');
        fs.writeFileSync('/cjs-package-reexport-app/reexport-analysis-exports.cjs', 'module.exports = require("analysis-exports");');
        fs.writeFileSync('/cjs-package-reexport-app/analysis-exports-entry.mjs', [
            'import { right } from "./reexport-analysis-exports.cjs";',
            'export default right;',
        ].join('\n'));
        fs.writeFileSync('/cjs-package-reexport-app/analysis-exports-wrong-entry.mjs', [
            'import { wrong } from "./reexport-analysis-exports.cjs";',
            'export default wrong;',
        ].join('\n'));

        fs.writeFileSync('/cjs-package-reexport-app/package-entry.mjs', [
            'import packageDefault, { alpha, beta } from "./reexport-package.cjs";',
            'import { sub } from "./reexport-subpath.cjs";',
            'import { file } from "./reexport-file-package.cjs";',
            'import { probeExact } from "./reexport-probe-exact.cjs";',
            'import { probeJs } from "./reexport-probe-js.cjs";',
            'import { probeIndex } from "./reexport-probe-index.cjs";',
            'import { bareNonStringMain } from "./reexport-bare-non-string-main.cjs";',
            'import { bareNullMain } from "./reexport-bare-null-main.cjs";',
            'import { main } from "./reexport-exported-root.cjs";',
            'import { feature } from "./reexport-exported-feature.cjs";',
            'import { condition } from "./reexport-exported-condition.cjs";',
            'import { imported } from "./reexport-imports.cjs";',
            'import { importsCondition } from "./reexport-imports-condition.cjs";',
            'import { importsPattern } from "./reexport-imports-pattern.cjs";',
            'import { importsBareExternal } from "./reexport-imports-bare-external-exact.cjs";',
            'import { relativeMain } from "./reexport-relative-main.cjs";',
            'import { relativeIndex } from "./reexport-relative-index.cjs";',
            'import { dotName } from "./dot-reexport-pkg/reexport-dot.cjs";',
            'import { dotdotName } from "./dotdot-reexport-pkg/child/reexport-dotdot.cjs";',
            'import { nonStringMainIndex } from "./reexport-non-string-main.cjs";',
            'import { gamma, delta } from "./reexport-transpiler.cjs";',
            'import * as continuation from "./reexport-continuation.cjs";',
            'import * as cycle from "./cycle-a.cjs";',
            'import symlinkCycleDefault, { symlinkCycleValue } from "./symlink-cycle-entry.cjs";',
            'export default {',
            '  alpha, beta, defaultAlpha: packageDefault.alpha, sub, file, probeExact, probeJs, probeIndex, bareNonStringMain, bareNullMain, main, feature, condition, imported, importsCondition, importsPattern, importsBareExternal, relativeMain, relativeIndex, dotName, dotdotName, nonStringMainIndex, gamma, delta,',
            '  continuationKeys: Object.keys(continuation).filter((key) => key !== "default" && key !== "module.exports" && key !== "own"),',
            '  continuationOwn: continuation.own,',
            '  cycleKeys: Object.keys(cycle).filter((key) => key !== "default" && key !== "module.exports").sort(),',
            '  symlinkCycleValue,',
            '  symlinkCycleDefaultValue: symlinkCycleDefault.symlinkCycleValue,',
            '};',
        ].join('\n'));

        const result = (await import('/cjs-package-reexport-app/package-entry.mjs')).default;
        assert.deepStrictEqual(result, {
            alpha: 'alpha',
            beta: 'beta',
            defaultAlpha: 'alpha',
            sub: 'sub',
            file: 'file',
            probeExact: 'exact',
            probeJs: 'js',
            probeIndex: 'index-js',
            bareNonStringMain: 'bare-non-string-main',
            bareNullMain: 'bare-null-main',
            main: 'main',
            feature: 'feature',
            condition: 'module-sync',
            imported: 'imported',
            importsCondition: 'module-sync',
            importsPattern: 'pattern',
            importsBareExternal: 'bare-external',
            relativeMain: 'relative-main',
            relativeIndex: 'relative-index',
            dotName: 'dot',
            dotdotName: 'dotdot',
            nonStringMainIndex: 'non-string-main-index',
            gamma: 'gamma',
            delta: 'delta',
            continuationKeys: [],
            continuationOwn: 'own',
            cycleKeys: ['a', 'b'],
            symlinkCycleValue: 42,
            symlinkCycleDefaultValue: 42,
        });
        const packageRequire = createRequire('/cjs-package-reexport-app/entry.cjs');
        assert.strictEqual(packageRequire('#bare-external-exact').importsBareExternal, 'bare-external');
        assert.throws(() => packageRequire('#bare-external-extensionless'), {
            code: 'MODULE_NOT_FOUND',
        });
        try {
            packageRequire('#bare-external-extensionless');
            assert.fail('Expected #bare-external-extensionless to fail');
        } catch (error) {
            assert.match(error.message, /imports-bare-external\/sub/);
        }
        await assert.rejects(() => import('/cjs-package-reexport-app/imports-bare-external-extensionless-entry.mjs'), {
            name: 'SyntaxError',
            message: /Named export 'importsBareExternal' not found/,
        });
        await assert.rejects(() => import('/cjs-package-reexport-app/native-named-entry.mjs'), {
            name: 'SyntaxError',
            message: /Named export 'wrong' not found/,
        });
        await assert.rejects(() => import('/cjs-package-reexport-app/implicit-cjs-entry.mjs'), {
            name: 'SyntaxError',
            message: /Named export 'implicitCjs' not found/,
        });
        await assert.rejects(() => import('/cjs-package-reexport-app/malformed-relative-entry.mjs'), {
            name: 'SyntaxError',
            message: /Named export 'malformedIndex' not found/,
        });
        await assert.rejects(() => import('/cjs-package-reexport-app/json-analysis-entry.mjs'), {
            name: 'SyntaxError',
            message: /Named export 'jsonFalsePositive' not found/,
        });
        await assert.rejects(() => import('/cjs-package-reexport-app/bare-non-string-type-entry.mjs'), {
            name: 'SyntaxError',
            message: /Named export 'bareNonStringType' not found/,
        });
        await assert.rejects(() => import('/cjs-package-reexport-app/bare-null-type-entry.mjs'), {
            name: 'SyntaxError',
            message: /Named export 'bareNullType' not found/,
        });
        await assert.rejects(() => import('/cjs-package-reexport-app/bare-non-string-name-entry.mjs'), {
            name: 'SyntaxError',
            message: /Named export 'bareNonStringName' not found/,
        });
        await assert.rejects(() => import('/cjs-package-reexport-app/bare-null-name-entry.mjs'), {
            name: 'SyntaxError',
            message: /Named export 'bareNullName' not found/,
        });
        assert.strictEqual((await import('/cjs-package-reexport-app/analysis-exports-entry.mjs')).default, 'right');
        await assert.rejects(() => import('/cjs-package-reexport-app/analysis-exports-wrong-entry.mjs'), {
            name: 'SyntaxError',
            message: /Named export 'wrong' not found/,
        });
        return true;
    } catch (error) {
        console.error(error);
        throw error;
    }
};

export const testFindPackageJson = async () => {
    try {
        const { createRequire, findPackageJSON } = await import('node:module');
        const require = createRequire('/find-package-json-app/entry.cjs');

        fs.mkdirSync('/find-package-json-app/node_modules/pkg/subfolder', { recursive: true });
        fs.mkdirSync('/find-package-json-app/node_modules/pkg/subfolder2', { recursive: true });
        fs.mkdirSync('/find-package-json-app/node_modules/pkg2', { recursive: true });
        fs.mkdirSync('/find-package-json-app/node_modules/pkg3/sub-main', { recursive: true });
        fs.mkdirSync('/find-package-json-app/node_modules/pkg4/sub-ext', { recursive: true });
        fs.mkdirSync('/find-package-json-app/node_modules/pkg5/sub-dir-main/entry-dir', { recursive: true });
        fs.mkdirSync('/find-package-json-app/packages/nested/sub-pkg-cjs', { recursive: true });
        fs.mkdirSync('/find-package-json-app/packages/nested/sub-pkg-esm', { recursive: true });
        fs.mkdirSync('/find-package-json-app/packages/self-cjs', { recursive: true });

        fs.writeFileSync('/find-package-json-app/package.json', JSON.stringify({ name: 'root-app' }));
        fs.writeFileSync('/find-package-json-app/packages/nested/package.json', JSON.stringify({ name: 'nested-parent' }));
        fs.writeFileSync('/find-package-json-app/packages/nested/sub-pkg-cjs/index.cjs', [
            'const { findPackageJSON } = require("node:module");',
            'module.exports = findPackageJSON("..", __filename);',
        ].join('\n'));
        fs.writeFileSync('/find-package-json-app/packages/nested/sub-pkg-esm/index.mjs', [
            'import { findPackageJSON } from "node:module";',
            'export default findPackageJSON("..", import.meta.url);',
        ].join('\n'));
        fs.writeFileSync('/find-package-json-app/packages/self-cjs/package.json', JSON.stringify({
            name: 'self-cjs',
            exports: './index.cjs',
        }));
        fs.writeFileSync('/find-package-json-app/packages/self-cjs/index.cjs', [
            'const { findPackageJSON } = require("node:module");',
            'module.exports = findPackageJSON("self-cjs", __filename);',
        ].join('\n'));

        fs.writeFileSync('/find-package-json-app/node_modules/pkg/subfolder/index.js', 'module.exports = { subfolder: true };');
        fs.writeFileSync('/find-package-json-app/node_modules/pkg/subfolder/package.json', JSON.stringify({
            name: 'pkg-subfolder',
            secretNumberSubfolder: 11,
        }));
        fs.writeFileSync('/find-package-json-app/node_modules/pkg/subfolder2/index.js', 'module.exports = { subfolder2: true };');
        fs.writeFileSync('/find-package-json-app/node_modules/pkg/subfolder2/package.json', JSON.stringify({
            name: 'pkg-subfolder2',
            secretNumberSubfolder2: 22,
        }));
        fs.writeFileSync('/find-package-json-app/node_modules/pkg/package.json', JSON.stringify({
            name: 'pkg',
            exports: './subfolder/index.js',
            secretNumberPkgRoot: 33,
        }));
        fs.writeFileSync('/find-package-json-app/node_modules/pkg2/package.json', JSON.stringify({
            name: 'pkg2',
            main: '/find-package-json-app/node_modules/pkg/subfolder2/index.js',
            secretNumberPkg2: 44,
        }));
        fs.writeFileSync('/find-package-json-app/node_modules/pkg3/package.json', JSON.stringify({
            name: 'pkg3',
        }));
        fs.writeFileSync('/find-package-json-app/node_modules/pkg3/sub-main/package.json', JSON.stringify({
            main: 'main.js',
        }));
        fs.writeFileSync('/find-package-json-app/node_modules/pkg3/sub-main/main.js', 'module.exports = { subMain: true };');
        fs.writeFileSync('/find-package-json-app/node_modules/pkg4/package.json', JSON.stringify({
            name: 'pkg4',
        }));
        fs.writeFileSync('/find-package-json-app/node_modules/pkg4/sub-ext/package.json', JSON.stringify({
            main: 'main',
        }));
        fs.writeFileSync('/find-package-json-app/node_modules/pkg4/sub-ext/main.test', 'module.exports = { subExt: true };');
        fs.writeFileSync('/find-package-json-app/node_modules/pkg5/package.json', JSON.stringify({
            name: 'pkg5',
        }));
        fs.writeFileSync('/find-package-json-app/node_modules/pkg5/sub-dir-main/package.json', JSON.stringify({
            main: 'entry-dir',
        }));
        fs.writeFileSync('/find-package-json-app/node_modules/pkg5/sub-dir-main/entry-dir/index.js', 'module.exports = { subDirMain: true };');

        assert.throws(
            () => findPackageJSON(),
            { code: 'ERR_MISSING_ARGS' },
        );

        for (const invalidBase of [null, {}, [], Symbol('invalid'), () => {}, true, false, 1, 0]) {
            assert.throws(
                () => findPackageJSON('', invalidBase),
                { code: 'ERR_INVALID_ARG_TYPE' },
            );
        }

        const basePath = '/find-package-json-app/entry.mjs';
        const baseUrl = pathToFileURL(basePath);
        const subfolderPackageJson = '/find-package-json-app/node_modules/pkg/subfolder/package.json';
        const nestedPackageJson = '/find-package-json-app/packages/nested/package.json';
        const pkgRootPackageJson = '/find-package-json-app/node_modules/pkg/package.json';
        const pkg2RootPackageJson = '/find-package-json-app/node_modules/pkg2/package.json';
        const pkg3RootPackageJson = '/find-package-json-app/node_modules/pkg3/package.json';
        const pkg4RootPackageJson = '/find-package-json-app/node_modules/pkg4/package.json';
        const pkg5RootPackageJson = '/find-package-json-app/node_modules/pkg5/package.json';
        const selfCjsPackageJson = '/find-package-json-app/packages/self-cjs/package.json';

        assert.strictEqual(
            findPackageJSON('./node_modules/pkg/subfolder/index.js', baseUrl.href),
            subfolderPackageJson,
        );
        assert.strictEqual(
            findPackageJSON(new URL('./node_modules/pkg/subfolder/index.js', baseUrl), baseUrl),
            subfolderPackageJson,
        );
        assert.strictEqual(
            findPackageJSON('./node_modules/pkg/subfolder/index.js', basePath),
            subfolderPackageJson,
        );

        const cjsParentPackageJson = require('/find-package-json-app/packages/nested/sub-pkg-cjs/index.cjs');
        assert.strictEqual(cjsParentPackageJson, nestedPackageJson);

        const esmParentPackageJson = (await import('/find-package-json-app/packages/nested/sub-pkg-esm/index.mjs')).default;
        assert.strictEqual(esmParentPackageJson, nestedPackageJson);

        const selfCjsPackageJsonResult = require('/find-package-json-app/packages/self-cjs/index.cjs');
        assert.strictEqual(selfCjsPackageJsonResult, selfCjsPackageJson);

        assert.strictEqual(findPackageJSON('pkg', baseUrl), pkgRootPackageJson);
        assert.strictEqual(findPackageJSON('pkg2', baseUrl), pkg2RootPackageJson);
        assert.strictEqual(findPackageJSON('pkg3/sub-main', baseUrl), pkg3RootPackageJson);
        const originalTestExtension = require.extensions['.test'];
        require.extensions['.test'] = require.extensions['.js'];
        try {
            assert.strictEqual(findPackageJSON('pkg4/sub-ext', baseUrl), pkg4RootPackageJson);
            assert.strictEqual(findPackageJSON('pkg5/sub-dir-main', baseUrl), pkg5RootPackageJson);
        } finally {
            if (originalTestExtension === undefined) {
                delete require.extensions['.test'];
            } else {
                require.extensions['.test'] = originalTestExtension;
            }
        }

        const pkgResolved = require.resolve('pkg', { paths: ['/find-package-json-app'] });
        assert.strictEqual(findPackageJSON(pkgResolved), subfolderPackageJson);
        assert.strictEqual(findPackageJSON(pathToFileURL(pkgResolved).href), subfolderPackageJson);
        assert.strictEqual(findPackageJSON(pathToFileURL(pkgResolved)), subfolderPackageJson);

        return true;
    } catch (error) {
        console.error(error);
        throw error;
    }
};

export const testVmMainContextDefaultLoader = async () => {
    try {
        const vm = await import('node:vm');
        const { default: assert } = await import('node:assert');
        const { pathToFileURL } = await import('node:url');

        fs.mkdirSync('/vm-default-loader-app/subdir', { recursive: true });
        fs.mkdirSync('/vm-default-loader-app/other', { recursive: true });
        fs.mkdirSync('/vm-default-loader-app/missing', { recursive: true });
        fs.mkdirSync('/vm-default-loader-app/space dir', { recursive: true });
        fs.writeFileSync('/vm-default-loader-app/subdir/message.mjs', [
            'export const value = "from-subdir";',
            'export default { value };',
        ].join('\n'));
        fs.writeFileSync('/vm-default-loader-app/other/message.mjs', [
            'export const value = "from-other";',
            'export default { value };',
        ].join('\n'));
        fs.writeFileSync('/vm-default-loader-app/space dir/message.mjs', [
            'export const value = "from-space";',
            'export default { value };',
        ].join('\n'));
        fs.writeFileSync('/vm-default-loader-app/message.mjs', [
            'export const value = "from-cwd";',
            'export default { value };',
        ].join('\n'));
        fs.writeFileSync('/vm-default-loader-app/subdir/data.json', '{"value":"from-json"}');

        assert.strictEqual(typeof vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER, 'symbol');
        assert.strictEqual(typeof vm.Module, 'function');
        assert.strictEqual(typeof vm.SourceTextModule, 'function');
        assert.strictEqual(typeof vm.SyntheticModule, 'function');
        assert.throws(() => new vm.Module(), {
            name: 'TypeError',
            message: 'Module is not a constructor',
        });
        assert.throws(() => new vm.SourceTextModule(null), { code: 'ERR_INVALID_ARG_TYPE' });
        assert.strictEqual(new vm.SourceTextModule('') instanceof vm.Module, true);
        const util = await import('node:util');
        const inspectContext = vm.createContext({ foo: 'bar' });
        const inspectSourceTextModule = new vm.SourceTextModule('1', { context: inspectContext });
        assert.strictEqual(util.inspect(inspectSourceTextModule), [
            'SourceTextModule {',
            "  status: 'unlinked',",
            "  identifier: 'vm:module(0)',",
            "  context: { foo: 'bar' }",
            '}',
        ].join('\n'));
        assert.strictEqual(util.inspect(inspectSourceTextModule, { depth: -1 }), '[SourceTextModule]');
        const inspectSyntheticModule = new vm.SyntheticModule([], () => {}, { context: inspectContext });
        // Node 26 links a SyntheticModule when it is constructed.
        assert.strictEqual(util.inspect(inspectSyntheticModule), [
            'SyntheticModule {',
            "  status: 'linked',",
            "  identifier: 'vm:module(0)',",
            "  context: { foo: 'bar' }",
            '}',
        ].join('\n'));
        assert.strictEqual(util.inspect(inspectSyntheticModule, { depth: -1 }), '[SyntheticModule]');
        for (const invalidThis of [null, { __proto__: null }, vm.SourceTextModule.prototype]) {
            assert.throws(() => inspectSourceTextModule[util.inspect.custom].call(invalidThis), {
                name: 'TypeError',
                code: 'ERR_INVALID_THIS',
                message: 'Value of "this" must be of type Module',
            });
        }
        assert.throws(() => new vm.SyntheticModule(undefined, () => {}, {}), {
            name: 'TypeError',
            code: 'ERR_INVALID_ARG_TYPE',
            message: 'The "exportNames" argument must be an Array of unique strings. Received undefined',
        });
        assert.throws(() => new vm.SyntheticModule(['x', 'x'], () => {}, {}), {
            name: 'TypeError',
            code: 'ERR_INVALID_ARG_VALUE',
            message: "The property 'exportNames.x' is duplicated. Received 'x'",
        });
        assert.throws(() => new vm.SyntheticModule([], undefined, {}), {
            name: 'TypeError',
            code: 'ERR_INVALID_ARG_TYPE',
        });
        assert.throws(() => new vm.SyntheticModule([], () => {}, null), {
            name: 'TypeError',
            code: 'ERR_INVALID_ARG_TYPE',
        });
        for (const invalidInitializeImportMeta of [null, {}, 0, Symbol.iterator, [], 'string', false]) {
            assert.throws(() => new vm.SourceTextModule('', {
                initializeImportMeta: invalidInitializeImportMeta,
            }), {
                name: 'TypeError',
                code: 'ERR_INVALID_ARG_TYPE',
            });
        }

        const importMetaModule = new vm.SourceTextModule('globalThis.vmImportMetaResult = import.meta;', {
            initializeImportMeta(meta, module) {
                assert.strictEqual(module, importMetaModule);
                assert.strictEqual(this, undefined);
                meta.prop = 42;
            },
        });
        await importMetaModule.link(() => {});
        await importMetaModule.evaluate();
        assert.strictEqual(typeof globalThis.vmImportMetaResult, 'object');
        assert.strictEqual(Object.getPrototypeOf(globalThis.vmImportMetaResult), null);
        assert.deepStrictEqual(Reflect.ownKeys(globalThis.vmImportMetaResult), ['prop']);
        assert.strictEqual(globalThis.vmImportMetaResult.prop, 42);
        delete globalThis.vmImportMetaResult;

        const importMetaSloppyThisModule = new vm.SourceTextModule('globalThis.vmImportMetaSloppyThis = import.meta.value;', {
            initializeImportMeta: Function('meta', 'module', 'meta.value = this === globalThis;'),
        });
        await importMetaSloppyThisModule.link(() => {});
        await importMetaSloppyThisModule.evaluate();
        assert.strictEqual(globalThis.vmImportMetaSloppyThis, true);
        delete globalThis.vmImportMetaSloppyThis;

        const importMetaTemplateModule = new vm.SourceTextModule('globalThis.vmImportMetaTemplate = `${import.meta.prop}:${`${import.meta.prop}`}`;', {
            initializeImportMeta(meta) {
                meta.prop = 'template';
            },
        });
        await importMetaTemplateModule.link(() => {});
        await importMetaTemplateModule.evaluate();
        assert.strictEqual(globalThis.vmImportMetaTemplate, 'template:template');
        delete globalThis.vmImportMetaTemplate;

        const importMetaFalsePositiveModule = new vm.SourceTextModule(`
            globalThis.vmImportMetaFalsePositives = [
                "import.meta",
                /import.meta/.source,
                Array.from(/import.meta/.source).join(""),
                ({ import: { meta: 7 } }). /* comment */ import.meta,
                typeof importMeta,
            ];
            // import.meta
            /* import.meta */
            for (const ch of /import.meta/.source) {}
            for (const ch of /* comment */ /import.meta/.source) {}
        `, {
            initializeImportMeta() {
                throw new Error('unreachable');
            },
        });
        await importMetaFalsePositiveModule.link(() => {});
        await importMetaFalsePositiveModule.evaluate();
        assert.deepStrictEqual(globalThis.vmImportMetaFalsePositives, ['import.meta', 'import.meta', 'import.meta', 7, 'undefined']);
        delete globalThis.vmImportMetaFalsePositives;

        const sourceTextParserFalsePositiveModule = new vm.SourceTextModule(`
            const text = "import { x } from 'dep'; export const wrong = 1;";
            const regex = /import "dep"; export const wrong = 1;/;
            // import "dep"; export const wrong = 1;
            /* import "dep"; export const wrong = 1; */
            globalThis.vmSourceTextParserFalsePositives = [text.includes("export const wrong"), regex.test('import "dep"; export const wrong = 1;')];
        `);
        assert.deepStrictEqual(sourceTextParserFalsePositiveModule.dependencySpecifiers, []);
        await sourceTextParserFalsePositiveModule.link(() => {
            throw new Error('unreachable');
        });
        await sourceTextParserFalsePositiveModule.evaluate();
        assert.deepStrictEqual(globalThis.vmSourceTextParserFalsePositives, [true, true]);
        delete globalThis.vmSourceTextParserFalsePositives;

        const sourceTextExportRegexModule = new vm.SourceTextModule('export const r = /import "dep"; export const wrong = 1;/;');
        assert.deepStrictEqual(sourceTextExportRegexModule.dependencySpecifiers, []);
        await sourceTextExportRegexModule.link(() => {
            throw new Error('unreachable');
        });
        await sourceTextExportRegexModule.evaluate();
        assert.strictEqual(sourceTextExportRegexModule.namespace.r.test('import "dep"; export const wrong = 1;'), true);
        assert.strictEqual(Object.prototype.hasOwnProperty.call(sourceTextExportRegexModule.namespace, 'wrong'), false);

        const sourceTextPropertyExportModule = new vm.SourceTextModule(`
            const o = { export: 1 };
            class C { export() { return 2; } }
            globalThis.vmSourceTextPropertyExport = [o.export, new C().export()];
        `);
        await sourceTextPropertyExportModule.link(() => {});
        await sourceTextPropertyExportModule.evaluate();
        assert.deepStrictEqual(globalThis.vmSourceTextPropertyExport, [1, 2]);
        delete globalThis.vmSourceTextPropertyExport;

        const sourceTextMultilineExportModule = new vm.SourceTextModule(`
            export const a = 1,
                b = 2;
        `);
        await sourceTextMultilineExportModule.link(() => {});
        await sourceTextMultilineExportModule.evaluate();
        assert.strictEqual(sourceTextMultilineExportModule.namespace.a, 1);
        assert.strictEqual(sourceTextMultilineExportModule.namespace.b, 2);

        const sourceTextNestedTemplateModule = new vm.SourceTextModule('const s = `${`import "dep"; export const wrong = 1;`}`; globalThis.vmSourceTextNestedTemplate = s;');
        assert.deepStrictEqual(sourceTextNestedTemplateModule.dependencySpecifiers, []);
        await sourceTextNestedTemplateModule.link(() => {
            throw new Error('unreachable');
        });
        await sourceTextNestedTemplateModule.evaluate();
        assert.strictEqual(globalThis.vmSourceTextNestedTemplate, 'import "dep"; export const wrong = 1;');
        delete globalThis.vmSourceTextNestedTemplate;

        const syntheticModule = new vm.SyntheticModule(['x'], function() {
            syntheticEvaluateCalled = true;
            this.setExport('x', 1);
        });
        var syntheticEvaluateCalled = false;
        assert.strictEqual(syntheticModule instanceof vm.Module, true);
        assert.strictEqual(syntheticModule instanceof vm.SourceTextModule, false);
        assert.strictEqual(typeof syntheticModule.setExport, 'function');
        await syntheticModule.link(() => {});
        assert.strictEqual(syntheticModule.namespace.x, undefined);
        await syntheticModule.evaluate();
        assert.strictEqual(syntheticEvaluateCalled, true);
        assert.strictEqual(syntheticModule.namespace.x, 1);
        assert.strictEqual(Object.getOwnPropertyDescriptor(syntheticModule.namespace, 'x').configurable, false);
        assert.throws(() => syntheticModule.setExport(1, 2), TypeError);
        assert.throws(() => syntheticModule.setExport('missing', 2), ReferenceError);

        // Node 26 links a SyntheticModule at construction, so exports can be set before evaluate().
        const prelinkedSynthetic = new vm.SyntheticModule(['x'], function() {});
        assert.strictEqual(prelinkedSynthetic.status, 'linked');
        prelinkedSynthetic.setExport('x', 1);
        assert.strictEqual(prelinkedSynthetic.namespace.x, 1);
        await prelinkedSynthetic.evaluate();
        assert.strictEqual(prelinkedSynthetic.status, 'evaluated');
        assert.strictEqual(prelinkedSynthetic.namespace.x, 1);

        const rejectedSynthetic = new vm.SyntheticModule([], function() {
            const promise = Promise.reject(new Error('ignored'));
            promise.catch(() => {});
            return promise;
        });
        await rejectedSynthetic.link(() => {});
        assert.strictEqual(await rejectedSynthetic.evaluate(), undefined);

        const liveSynthetic = new vm.SyntheticModule(['x'], function() {
            liveSynthetic.setExport('x', 1);
        });
        const liveSyntheticUser = new vm.SourceTextModule('import { x } from "synthetic"; export const getX = () => x;');
        await liveSyntheticUser.link((specifier) => {
            assert.strictEqual(specifier, 'synthetic');
            return liveSynthetic;
        });
        await liveSyntheticUser.evaluate();
        assert.strictEqual(liveSyntheticUser.namespace.getX(), 1);
        liveSynthetic.setExport('x', 42);
        assert.strictEqual(liveSyntheticUser.namespace.getX(), 42);

        const dedupedSyntheticUser = new vm.SourceTextModule('import { x } from "synthetic"; import "synthetic"; export const getX = () => x;');
        assert.deepStrictEqual(dedupedSyntheticUser.dependencySpecifiers, ['synthetic']);
        let dedupedSyntheticLinkCalls = 0;
        await dedupedSyntheticUser.link((specifier) => {
            dedupedSyntheticLinkCalls++;
            assert.strictEqual(specifier, 'synthetic');
            return liveSynthetic;
        });
        assert.strictEqual(dedupedSyntheticLinkCalls, 1);
        await dedupedSyntheticUser.evaluate();
        assert.strictEqual(dedupedSyntheticUser.namespace.getX(), 42);

        const aliasSyntheticUser = new vm.SourceTextModule('import { x as y } from "synthetic"; export const getY = () => y;');
        await aliasSyntheticUser.link(() => liveSynthetic);
        await aliasSyntheticUser.evaluate();
        assert.strictEqual(aliasSyntheticUser.namespace.getY(), 42);
        liveSynthetic.setExport('x', 7);
        assert.strictEqual(aliasSyntheticUser.namespace.getY(), 7);

        const scopedSyntheticUser = new vm.SourceTextModule(`
            import { x } from "synthetic";
            export const shadow = (x) => x;
            export const property = () => ({ x: 1 }).x;
            export const shorthand = () => ({ x }).x;
            export const regex = () => /x/.test("x");
        `);
        await scopedSyntheticUser.link(() => liveSynthetic);
        await scopedSyntheticUser.evaluate();
        assert.strictEqual(scopedSyntheticUser.namespace.shadow(3), 3);
        assert.strictEqual(scopedSyntheticUser.namespace.property(), 1);
        assert.strictEqual(scopedSyntheticUser.namespace.shorthand(), 7);
        assert.strictEqual(scopedSyntheticUser.namespace.regex(), true);
        liveSynthetic.setExport('x', 8);
        assert.strictEqual(scopedSyntheticUser.namespace.shorthand(), 8);

        const unicodeSyntheticUser = new vm.SourceTextModule('import { x as π } from "synthetic"; export const get = () => π;');
        await unicodeSyntheticUser.link(() => liveSynthetic);
        await unicodeSyntheticUser.evaluate();
        assert.strictEqual(unicodeSyntheticUser.namespace.get(), 8);

        const internalNameSyntheticUser = new vm.SourceTextModule('import { x } from "synthetic"; export const leak = __wasm_rquickjs_vm_imports;');
        await internalNameSyntheticUser.link(() => liveSynthetic);
        await assert.rejects(internalNameSyntheticUser.evaluate(), ReferenceError);

        const missingImportHelperCount = () => Object.getOwnPropertyNames(globalThis)
            .filter((name) => name.indexOf('__wasm_rquickjs_vm_missing_dynamic_import__') !== -1)
            .length;
        const missingImportFlagHelperCount = () => Object.getOwnPropertyNames(globalThis)
            .filter((name) => name.indexOf('__wasm_rquickjs_vm_missing_dynamic_import_flag__') !== -1)
            .length;
        const missingImportHelperCountBefore = missingImportHelperCount();
        const missingImportFlagHelperCountBefore = missingImportFlagHelperCount();
        assert.strictEqual(new vm.Script('1 + 1').runInThisContext(), 2);
        assert.strictEqual(new vm.Script('1 + 1').sourceMapURL, undefined);
        assert.strictEqual(new vm.Script('1 + 1\n// sourceMappingURL=wrong.map').sourceMapURL, undefined);
        assert.strictEqual(new vm.Script('1 + 1\n//#sourceMappingURL=nospace.map').sourceMapURL, undefined);
        assert.strictEqual(new vm.Script('1 + 1\n//#    sourceMappingURL=multi-space.map').sourceMapURL, undefined);
        assert.strictEqual(new vm.Script('const s = "//# sourceMappingURL=string.map";').sourceMapURL, undefined);
        assert.strictEqual(new vm.Script('const s = `//# sourceMappingURL=template.map`;').sourceMapURL, undefined);
        assert.strictEqual(new vm.Script('/[//# sourceMappingURL=regex.map]/;').sourceMapURL, undefined);
        assert.strictEqual(new vm.Script('/*\n//# sourceMappingURL=inside-block.map\n*/').sourceMapURL, undefined);
        assert.strictEqual(new vm.Script('1 + 1\n/*# sourceMappingURL=block.map */').sourceMapURL, undefined);
        assert.strictEqual(new vm.Script('1 + 1\n//# sourceMappingURL=bad.map trailing').sourceMapURL, undefined);
        assert.strictEqual(new vm.Script('1 + 1\n//# sourceMappingURL=good.map   \t').sourceMapURL, 'good.map');
        assert.strictEqual(new vm.Script('1 + 1\n//# sourceMappingURL=script.map').sourceMapURL, 'script.map');
        assert.strictEqual(new vm.Script('1;\n//# sourceMappingURL=semi.map').sourceMapURL, 'semi.map');
        assert.strictEqual(new vm.Script('1 + 1\n//#\tsourceMappingURL=tab.map').sourceMapURL, 'tab.map');
        assert.strictEqual(new vm.Script('1 + 1\n//#\vsourceMappingURL=vertical-tab.map').sourceMapURL, 'vertical-tab.map');
        assert.strictEqual(new vm.Script('1 + 1\n//#\fsourceMappingURL=form-feed.map').sourceMapURL, 'form-feed.map');
        assert.strictEqual(new vm.Script('1 + 1\n//#\u00a0sourceMappingURL=nbsp.map').sourceMapURL, 'nbsp.map');
        assert.strictEqual(new vm.Script('const s = `${1 //# sourceMappingURL=expr.map\n}`;').sourceMapURL, 'expr.map');
        const receiverScript = new vm.Script('');
        assert.throws(() => receiverScript.runInNewContext.call('hello'), {
            name: 'TypeError',
            message: 'this.runInContext is not a function',
        });
        assert.throws(() => receiverScript.runInNewContext.call(null), {
            name: 'TypeError',
            message: "Cannot read properties of null (reading 'runInContext')",
        });
        assert.throws(() => receiverScript.runInNewContext.call(undefined), {
            name: 'TypeError',
            message: "Cannot read properties of undefined (reading 'runInContext')",
        });
        const overriddenReceiverScript = new vm.Script('41');
        overriddenReceiverScript.runInContext = function(context, options) {
            assert.strictEqual(vm.isContext(context), true);
            assert.deepStrictEqual(options, { displayErrors: false });
            return 99;
        };
        assert.strictEqual(overriddenReceiverScript.runInNewContext({}, { displayErrors: false }), 99);
        for (const invalidSandbox of [null, 1, 'x']) {
            assert.throws(() => receiverScript.runInNewContext(invalidSandbox), {
                name: 'TypeError',
                code: 'ERR_INVALID_ARG_TYPE',
            });
        }
        const genericReceiverSandbox = {};
        assert.strictEqual(vm.Script.prototype.runInNewContext.call({
            runInContext(context, options) {
                assert.strictEqual(context, genericReceiverSandbox);
                assert.strictEqual(vm.isContext(context), true);
                assert.deepStrictEqual(options, { displayErrors: false });
                return 42;
            },
        }, genericReceiverSandbox, { displayErrors: false }), 42);
        let genericReceiverWasCalled = false;
        assert.strictEqual(vm.Script.prototype.runInNewContext.call({
            runInContext(context) {
                genericReceiverWasCalled = true;
                assert.strictEqual(vm.isContext(context), true);
                return 43;
            },
        }), 43);
        assert.strictEqual(genericReceiverWasCalled, true);
        for (const invalidSandbox of [null, 1, 'x']) {
            genericReceiverWasCalled = false;
            assert.throws(() => vm.Script.prototype.runInNewContext.call({
                runInContext() {
                    genericReceiverWasCalled = true;
                },
            }, invalidSandbox), {
                name: 'TypeError',
                code: 'ERR_INVALID_ARG_TYPE',
            });
            assert.strictEqual(genericReceiverWasCalled, false);
        }
        for (const invalidOptions of [
            { contextName: null },
            { contextOrigin: null },
            { contextCodeGeneration: null },
            { contextCodeGeneration: 1 },
            { contextCodeGeneration: { strings: null } },
            { contextCodeGeneration: { strings: 1 } },
            { contextCodeGeneration: { wasm: null } },
            { contextCodeGeneration: { wasm: 1 } },
            { microtaskMode: 'bad' },
        ]) {
            genericReceiverWasCalled = false;
            const expectedCode = invalidOptions.microtaskMode === 'bad' ? 'ERR_INVALID_ARG_VALUE' : 'ERR_INVALID_ARG_TYPE';
            assert.throws(() => vm.Script.prototype.runInNewContext.call({
                runInContext() {
                    genericReceiverWasCalled = true;
                },
            }, {}, invalidOptions), {
                name: 'TypeError',
                code: expectedCode,
            });
            assert.strictEqual(genericReceiverWasCalled, false);
            assert.throws(() => receiverScript.runInNewContext({}, invalidOptions), {
                name: 'TypeError',
                code: expectedCode,
            });
        }
        assert.throws(() => receiverScript.runInNewContext(null, { microtaskMode: 'bad' }), {
            name: 'TypeError',
            code: 'ERR_INVALID_ARG_TYPE',
        });
        assert.throws(() => receiverScript.runInNewContext(null, { contextCodeGeneration: 1 }), {
            name: 'TypeError',
            code: 'ERR_INVALID_ARG_TYPE',
        });
        assert.throws(() => receiverScript.runInContext.call('hello', vm.createContext({})), {
            name: 'TypeError',
            message: 'Illegal invocation',
        });
        assert.throws(() => receiverScript.runInThisContext.call('hello'), {
            name: 'TypeError',
            message: 'Illegal invocation',
        });
        assert.throws(() => receiverScript.createCachedData.call('hello'), {
            name: 'TypeError',
            message: 'Illegal invocation',
        });
        assert.deepStrictEqual(Object.getOwnPropertySymbols(receiverScript), []);
        assert.throws(() => vm.Script.prototype.runInThisContext.call({ _code: '40 + 2' }), {
            name: 'TypeError',
            message: 'Illegal invocation',
        });
        const sandboxWriteBack = { foo: 0, baz: 3 };
        globalThis.vmWriteBackOuterFoo = 2;
        assert.strictEqual(new vm.Script('foo = 1; bar = 2; if (baz !== 3) throw new Error("bad baz");').runInNewContext(sandboxWriteBack), undefined);
        assert.strictEqual(sandboxWriteBack.foo, 1);
        assert.strictEqual(sandboxWriteBack.bar, 2);
        assert.strictEqual(globalThis.vmWriteBackOuterFoo, 2);
        delete globalThis.vmWriteBackOuterFoo;
        const directWriteBack = { foo: 0 };
        assert.strictEqual(vm.runInNewContext('foo = 3; bar = 4; "ok"', directWriteBack), 'ok');
        assert.deepStrictEqual(directWriteBack, { foo: 3, bar: 4 });
        const throwWriteBack = { foo: 0 };
        assert.throws(() => vm.runInNewContext('foo = 5; throw new Error("boom")', throwWriteBack), {
            name: 'Error',
            message: 'boom',
        });
        assert.strictEqual(throwWriteBack.foo, 5);
        const deleteWriteBack = { foo: 0, bar: 1 };
        assert.strictEqual(vm.runInNewContext('foo = 6; delete globalThis.foo; bar = 2', deleteWriteBack), 2);
        assert.deepStrictEqual(deleteWriteBack, { bar: 2 });
        const poisonedWriteBack = { foo: 0 };
        assert.strictEqual(vm.runInNewContext('Object.keys = () => []; foo = 7; bar = 8', poisonedWriteBack), 8);
        assert.deepStrictEqual(poisonedWriteBack, { foo: 7, bar: 8 });
        const accessorWriteBack = {};
        assert.strictEqual(vm.runInNewContext('Object.defineProperty(globalThis, "boom", { enumerable: true, configurable: true, get() { throw new Error("getter"); } }); "ok"', accessorWriteBack), 'ok');
        const boomDescriptor = Object.getOwnPropertyDescriptor(accessorWriteBack, 'boom');
        assert.strictEqual(boomDescriptor.enumerable, true);
        assert.strictEqual(typeof boomDescriptor.get, 'function');
        assert.throws(() => accessorWriteBack.boom, {
            name: 'Error',
            message: 'getter',
        });
        const nonEnumerableWriteBack = { x: 1 };
        assert.strictEqual(vm.runInNewContext('delete globalThis.x; Object.defineProperty(globalThis, "x", { value: 2, configurable: true }); "ok"', nonEnumerableWriteBack), 'ok');
        assert.deepStrictEqual(Object.getOwnPropertyDescriptor(nonEnumerableWriteBack, 'x'), {
            value: 2,
            writable: false,
            enumerable: false,
            configurable: true,
        });
        const callPoisonWriteBack = { foo: 0 };
        assert.strictEqual(vm.runInNewContext('Function.prototype.call = () => { throw new Error("poison"); }; foo = 9; bar = 10', callPoisonWriteBack), 10);
        assert.strictEqual(callPoisonWriteBack.foo, 9);
        assert.strictEqual(callPoisonWriteBack.bar, 10);
        const originalErrorWriteBack = {};
        Object.defineProperty(originalErrorWriteBack, 'foo', {
            value: 0,
            writable: false,
            enumerable: true,
            configurable: false,
        });
        assert.throws(() => vm.runInNewContext('foo = 1; throw new Error("boom")', originalErrorWriteBack), {
            name: 'Error',
            message: 'boom',
        });
        assert.strictEqual(originalErrorWriteBack.foo, 0);
        const readonlyWriteBack = {};
        Object.defineProperty(readonlyWriteBack, 'foo', {
            value: 0,
            writable: false,
            enumerable: true,
            configurable: false,
        });
        assert.strictEqual(vm.runInNewContext('foo = 1; bar = 2', readonlyWriteBack), 2);
        assert.strictEqual(readonlyWriteBack.foo, 0);
        assert.strictEqual(readonlyWriteBack.bar, 2);
        assert.strictEqual(vm.compileFunction('return 1')(), 1);
        assert.strictEqual(vm.compileFunction('console.log("Hello, World!")').toString(), 'function () {\nconsole.log("Hello, World!")\n}');
        assert.throws(() => vm.compileFunction('});\n\n(function() {\nthrow new Error("unreachable");\n})();\n\n(function() {'), {
            name: 'SyntaxError',
            message: "Unexpected token '}'",
        });
        assert.throws(() => vm.compileFunction('', undefined, { filename: null }), {
            name: 'TypeError',
            code: 'ERR_INVALID_ARG_TYPE',
            message: 'The "options.filename" property must be of type string. Received null',
        });
        assert.throws(() => vm.compileFunction('', undefined, { columnOffset: null }), {
            name: 'TypeError',
            code: 'ERR_INVALID_ARG_TYPE',
            message: 'The "options.columnOffset" property must be of type number. Received null',
        });
        assert.strictEqual(vm.compileFunction('return a;', undefined, { contextExtensions: [{ a: 5 }] })(), 5);
        let compileFunctionSetterValue;
        const compileFunctionExtension = {};
        Object.defineProperty(compileFunctionExtension, 'x', {
            enumerable: true,
            configurable: true,
            get() { return 42; },
            set(value) { compileFunctionSetterValue = value; },
        });
        assert.strictEqual(vm.compileFunction('return x', [], { contextExtensions: [compileFunctionExtension] })(), 42);
        assert.strictEqual(compileFunctionSetterValue, undefined);
        assert.strictEqual(vm.compileFunction('return varInContext', [], {
            parsingContext: vm.createContext({ varInContext: 'abc' }),
        })(), 'abc');
        const cachedFunction = vm.compileFunction('return 3', [], { produceCachedData: true });
        assert.strictEqual(cachedFunction.cachedDataProduced, true);
        assert.ok(cachedFunction.cachedData.length > 0);
        assert.strictEqual(vm.compileFunction('return 3', [], { cachedData: cachedFunction.cachedData }).cachedDataRejected, false);
        assert.strictEqual(vm.compileFunction('return 4', [], { cachedData: cachedFunction.cachedData }).cachedDataRejected, true);
        const oldStackTraceLimit = Error.stackTraceLimit;
        Error.stackTraceLimit = 1;
        try {
            assert.throws(() => vm.compileFunction('throw new Error("Sample Error")')(), {
                message: 'Sample Error',
                stack: 'Error: Sample Error\n    at <anonymous>:1:7',
            });
            assert.throws(() => vm.compileFunction('throw new Error("Sample Error")', [], { lineOffset: 3 })(), {
                message: 'Sample Error',
                stack: 'Error: Sample Error\n    at <anonymous>:4:7',
            });
            assert.throws(() => vm.compileFunction('throw new Error("Sample Error")', [], { columnOffset: 3 })(), {
                message: 'Sample Error',
                stack: 'Error: Sample Error\n    at <anonymous>:1:10',
            });
        } finally {
            Error.stackTraceLimit = oldStackTraceLimit;
        }
        const runFilenameContext = vm.createContext({});
        function hasVmFilenameStack(err) {
            return typeof err.stack === 'string' && err.stack.startsWith('runtime-boom.js:1');
        }
        assert.throws(() => vm.runInThisContext('throw new Error("boom")', 'runtime-boom.js'), hasVmFilenameStack);
        assert.throws(() => vm.runInNewContext('throw new Error("boom")', {}, 'runtime-boom.js'), hasVmFilenameStack);
        assert.strictEqual(vm.runInNewContext('1 + 1', undefined), 2);
        assert.throws(() => vm.runInNewContext('', null, 'runtime-null-sandbox.js'), {
            code: 'ERR_INVALID_ARG_TYPE',
            name: 'TypeError',
        });
        for (const invalidSandbox of [0, '', true, Symbol('sandbox'), function invalidSandbox() {}]) {
            assert.throws(() => vm.runInNewContext('1 + 1', invalidSandbox), {
                code: 'ERR_INVALID_ARG_TYPE',
                name: 'TypeError',
            });
        }
        assert.throws(() => vm.runInNewContext('', {}, { filename: 1 }), { code: 'ERR_INVALID_ARG_TYPE', name: 'TypeError' });
        assert.throws(() => vm.runInNewContext('', {}, { filename: 1, get lineOffset() { throw new Error('wrong order'); } }), { code: 'ERR_INVALID_ARG_TYPE', name: 'TypeError' });
        assert.throws(() => vm.runInContext('', runFilenameContext, { lineOffset: 1.5 }), { code: 'ERR_OUT_OF_RANGE', name: 'RangeError' });
        assert.throws(() => vm.runInThisContext('', { columnOffset: 'bad' }), { code: 'ERR_INVALID_ARG_TYPE', name: 'TypeError' });
        assert.throws(() => vm.runInContext('throw new Error("boom")', runFilenameContext, 'runtime-boom.js'), hasVmFilenameStack);
        assert.throws(() => vm.runInContext('', {}), {
            code: 'ERR_INVALID_ARG_TYPE',
            name: 'TypeError',
            message: /contextifiedObject.*vm\.Context/,
        });
        assert.throws(() => new vm.Script('').runInContext([]), {
            code: 'ERR_INVALID_ARG_TYPE',
            name: 'TypeError',
            message: /contextifiedObject.*vm\.Context/,
        });
        function assertEmptyVmRunDoesNotTouchProxy(run) {
            const emptyRunProxyTraps = { ownKeys: 0, getOwnPropertyDescriptor: 0, get: 0 };
            const descriptorThrowingProxy = new Proxy({ foo: 'bar' }, {
                ownKeys() {
                    emptyRunProxyTraps.ownKeys++;
                    throw new Error('ownKeys trap should not run');
                },
                getOwnPropertyDescriptor() {
                    emptyRunProxyTraps.getOwnPropertyDescriptor++;
                    throw new Error('descriptor trap should not run');
                },
                get() {
                    emptyRunProxyTraps.get++;
                    throw new Error('get trap should not run');
                },
            });
            assert.strictEqual(run(descriptorThrowingProxy), undefined);
            assert.deepStrictEqual(emptyRunProxyTraps, { ownKeys: 0, getOwnPropertyDescriptor: 0, get: 0 });
        }
        assertEmptyVmRunDoesNotTouchProxy((proxy) => vm.runInContext('', vm.createContext(proxy)));
        assertEmptyVmRunDoesNotTouchProxy((proxy) => vm.runInContext(' \n/* comment */\n// line comment', vm.createContext(proxy)));
        assertEmptyVmRunDoesNotTouchProxy((proxy) => vm.runInContext('\uFEFF\u00A0\u2028', vm.createContext(proxy)));
        assertEmptyVmRunDoesNotTouchProxy((proxy) => vm.runInContext('#!/usr/bin/env node', vm.createContext(proxy)));
        assertEmptyVmRunDoesNotTouchProxy((proxy) => vm.runInContext('<!-- html comment\n--> html close comment', vm.createContext(proxy)));
        assertEmptyVmRunDoesNotTouchProxy((proxy) => vm.runInNewContext('', proxy));
        assertEmptyVmRunDoesNotTouchProxy((proxy) => new vm.Script('/* script comment */').runInContext(vm.createContext(proxy)));
        const vmRegex = vm.runInNewContext('/hello/');
        assert.throws(() => { throw 'hello world'; }, vmRegex);
        assert.throws(() => assert.match('hello', { [Symbol.toStringTag]: 'RegExp', test() { return true; } }), {
            code: 'ERR_INVALID_ARG_TYPE',
            name: 'TypeError',
        });
        assert.throws(() => assert.match('hello', Object.create(/hello/)), {
            code: 'ERR_INVALID_ARG_TYPE',
            name: 'TypeError',
        });
        assert.throws(() => assert.match('hello', new Proxy(/hello/, {})), {
            code: 'ERR_INVALID_ARG_TYPE',
            name: 'TypeError',
        });
        const poisonedRegex = /hello/;
        poisonedRegex.test = () => false;
        assert.match('hello', poisonedRegex);
        assert.throws(() => { throw 'hello world'; }, poisonedRegex);
        const originalRegExpSource = Object.getOwnPropertyDescriptor(RegExp.prototype, 'source');
        try {
            Object.defineProperty(RegExp.prototype, 'source', {
                configurable: true,
                get() { return ''; },
            });
            assert.throws(() => assert.match('hello', { test() { return true; } }), {
                code: 'ERR_INVALID_ARG_TYPE',
                name: 'TypeError',
            });
        } finally {
            Object.defineProperty(RegExp.prototype, 'source', originalRegExpSource);
        }
        const sloppyMainResult = vm.runInThisContext([
            'var __wasm_rquickjs_sloppy_main_value = "main";',
            '[delete __wasm_rquickjs_sloppy_main_value, __wasm_rquickjs_sloppy_main_value];',
        ].join('\n'));
        assert.deepStrictEqual(sloppyMainResult, [false, 'main']);
        assert.deepStrictEqual(Object.getOwnPropertyDescriptor(globalThis, '__wasm_rquickjs_sloppy_main_value'), {
            value: 'main',
            writable: true,
            enumerable: true,
            configurable: false,
        });
        const sloppyScriptResult = new vm.Script([
            'var __wasm_rquickjs_sloppy_script_value = "script";',
            '[delete __wasm_rquickjs_sloppy_script_value, __wasm_rquickjs_sloppy_script_value];',
        ].join('\n')).runInThisContext();
        assert.deepStrictEqual(sloppyScriptResult, [false, 'script']);
        const sloppyConstructorFilenameResult = new vm.Script([
            'var __wasm_rquickjs_sloppy_constructor_filename_value = "constructor";',
            '[delete __wasm_rquickjs_sloppy_constructor_filename_value, __wasm_rquickjs_sloppy_constructor_filename_value];',
        ].join('\n'), 'runtime-script-sloppy.js').runInThisContext();
        assert.deepStrictEqual(sloppyConstructorFilenameResult, [false, 'constructor']);
        assert.throws(() => new vm.Script('throw new Error("script filename")', {
            filename: 'runtime-script-sloppy-stack.js',
        }).runInThisContext(), (err) => {
            return typeof err.stack === 'string' && err.stack.startsWith('runtime-script-sloppy-stack.js:1');
        });
        assert.throws(() => new vm.Script('throw new Error("empty script filename")', {
            filename: '',
        }).runInThisContext(), (err) => {
            return typeof err.stack === 'string' && err.stack.startsWith(':1');
        });
        globalThis.__wasm_rquickjs_sloppy_main_value = undefined;
        globalThis.__wasm_rquickjs_sloppy_script_value = undefined;
        globalThis.__wasm_rquickjs_sloppy_constructor_filename_value = undefined;
        assert.throws(() => vm.createContext('bad'), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' });
        assert.throws(() => vm.createContext(function badSandbox() {}), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' });
        assert.throws(() => new vm.Script('void 0', 42), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' });
        assert.throws(() => new vm.Script('void 0', { lineOffset: null }), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' });
        assert.throws(() => new vm.Script('void 0', { lineOffset: 0.5 }), { name: 'RangeError', code: 'ERR_OUT_OF_RANGE' });
        assert.throws(() => new vm.Script('void 0', { columnOffset: 2 ** 32 }), { name: 'RangeError', code: 'ERR_OUT_OF_RANGE' });
        assert.throws(() => new vm.Script('void 0', { filename: 123 }), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' });
        assert.throws(() => new vm.Script('void 0', { produceCachedData: 1 }), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' });
        assert.throws(() => new vm.Script('void 0', { cachedData: {} }), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' });
        assert.throws(() => new vm.Script('void 0', { importModuleDynamically: 123 }), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' });
        assert.throws(() => new vm.Script({ toString() { throw new Error('code toString'); } }, 42), {
            name: 'Error',
            message: 'code toString',
        });
        assert.doesNotThrow(() => new vm.Script('void 0', 'runtime-script.js'));
        const runOptionScript = new vm.Script('void 0');
        const runOptionContext = vm.createContext({});
        assert.throws(() => runOptionScript.runInThisContext(null), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' });
        assert.throws(() => runOptionScript.runInContext(runOptionContext, { timeout: 0 }), { name: 'RangeError', code: 'ERR_OUT_OF_RANGE' });
        assert.doesNotThrow(() => runOptionScript.runInThisContext({ timeout: 4294967295 }));
        assert.throws(() => runOptionScript.runInThisContext({ timeout: 4294967296 }), { name: 'RangeError', code: 'ERR_OUT_OF_RANGE' });
        assert.throws(() => runOptionScript.runInContext({}, { get timeout() { throw new Error('bad order'); } }), {
            name: 'TypeError',
            code: 'ERR_INVALID_ARG_TYPE',
            message: /contextifiedObject.*vm\.Context/,
        });
        assert.throws(() => runOptionScript.runInNewContext({}, { displayErrors: null }), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' });
        assert.throws(() => runOptionScript.runInNewContext({}, { breakOnSigint: 1 }), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' });
        assert.strictEqual(vm.isContext({}), false);
        assert.strictEqual(vm.isContext([]), false);
        for (const invalidContext of ['string', null, undefined, 8.9, Symbol('sym'), true, function invalidContext() {}]) {
            assert.throws(() => vm.isContext(invalidContext), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' });
        }
        const contextSandbox = {};
        assert.strictEqual(vm.isContext(vm.createContext(contextSandbox)), true);
        assert.strictEqual(vm.isContext(contextSandbox), true);
        assert.strictEqual(vm.isContext(Object.create(contextSandbox)), false);
        assert.deepStrictEqual(Reflect.ownKeys(contextSandbox), []);
        const contextSymbolA = Symbol('context-a');
        const contextSymbolB = Symbol('context-b');
        const keyedContextSandbox = {
            visible: true,
            [contextSymbolA]: true,
        };
        Object.defineProperty(keyedContextSandbox, 'hidden', { value: true });
        Object.defineProperty(keyedContextSandbox, contextSymbolB, { value: true });
        vm.createContext(keyedContextSandbox);
        assert.deepStrictEqual(Reflect.ownKeys(keyedContextSandbox), ['visible', 'hidden', contextSymbolA, contextSymbolB]);
        assert.deepStrictEqual(Object.getOwnPropertyNames(keyedContextSandbox), ['visible', 'hidden']);
        assert.deepStrictEqual(Object.getOwnPropertySymbols(keyedContextSandbox), [contextSymbolA, contextSymbolB]);
        const nativeContextNames = vm.runInNewContext('Object.getOwnPropertyNames(this)');
        const keyedContextNames = vm.runInContext('Object.getOwnPropertyNames(this)', keyedContextSandbox);
        const keyedContextOwnNames = keyedContextNames.filter((name) => !nativeContextNames.includes(name));
        assert.strictEqual(keyedContextOwnNames.length, 2);
        assert.strictEqual(keyedContextOwnNames[0], 'visible');
        assert.strictEqual(keyedContextOwnNames[1], 'hidden');
        const nativeContextSymbols = vm.runInNewContext('Object.getOwnPropertySymbols(this)');
        const keyedContextSymbols = vm.runInContext('Object.getOwnPropertySymbols(this)', keyedContextSandbox);
        const keyedContextOwnSymbols = keyedContextSymbols.filter((symbol) => !nativeContextSymbols.includes(symbol));
        assert.strictEqual(keyedContextOwnSymbols.length, 2);
        assert.strictEqual(keyedContextOwnSymbols[0], contextSymbolA);
        assert.strictEqual(keyedContextOwnSymbols[1], contextSymbolB);
        assert.strictEqual(vm.runInContext('const symbols = Object.getOwnPropertySymbols(this); const symbol = symbols.find((value) => String(value) === "Symbol(context-a)"); this[symbol] = "updated"; this[symbol]', keyedContextSandbox), 'updated');
        assert.strictEqual(keyedContextSandbox[contextSymbolA], 'updated');
        assert.strictEqual(keyedContextSandbox[contextSymbolB], true);
        const newSymbolSandbox = vm.createContext({});
        const assignedSymbol = vm.runInContext('const symbol = Symbol("assigned"); this[symbol] = 1; symbol', newSymbolSandbox);
        assert.deepStrictEqual(Object.getOwnPropertySymbols(newSymbolSandbox), []);
        assert.strictEqual(newSymbolSandbox[assignedSymbol], undefined);
        const hiddenDescriptor = vm.runInContext('Object.getOwnPropertyDescriptor(this, "hidden")', keyedContextSandbox);
        assert.strictEqual(hiddenDescriptor.value, true);
        assert.strictEqual(hiddenDescriptor.writable, false);
        assert.strictEqual(hiddenDescriptor.enumerable, false);
        assert.strictEqual(hiddenDescriptor.configurable, false);
        assert.strictEqual(vm.runInNewContext('typeof performance'), 'undefined');
        assert.strictEqual(vm.runInContext('Object.keys(this).join(",")', vm.createContext({ key: 'value', 1: 'one' })), '1,key');
        const hiddenVmGlobalNames = ['AsyncDisposableStack', 'DOMException', 'DisposableStack', 'Float16Array', 'InternalError', 'SuppressedError', 'atob', 'btoa', 'performance', 'queueMicrotask'];
        assert.strictEqual(vm.runInNewContext(`${JSON.stringify(hiddenVmGlobalNames)}.filter((name) => Object.hasOwn(this, name)).join(",")`), '');
        for (const hiddenName of hiddenVmGlobalNames) {
            assert.strictEqual(vm.runInContext(hiddenName + '.marker', vm.createContext({
                [hiddenName]: { marker: hiddenName },
            })), hiddenName);
        }
        const baselineGlobalSandbox = {};
        assert.strictEqual(vm.runInNewContext('Object.defineProperty(this, "encodeURI", { value: 42, configurable: true }); "ok"', baselineGlobalSandbox), 'ok');
        assert.strictEqual(baselineGlobalSandbox.encodeURI, 42);
        const baselineGlobalDescriptor = Object.getOwnPropertyDescriptor(baselineGlobalSandbox, 'encodeURI');
        assert.strictEqual(baselineGlobalDescriptor.value, 42);
        assert.strictEqual(baselineGlobalDescriptor.configurable, true);
        const untouchedGlobalSandbox = {};
        assert.strictEqual(vm.runInNewContext('1 + 1', untouchedGlobalSandbox), 2);
        assert.strictEqual(Object.hasOwn(untouchedGlobalSandbox, 'encodeURI'), false);
        const deletedBaselineGlobalSandbox = vm.createContext({});
        assert.strictEqual(vm.runInContext('delete this.encodeURI', deletedBaselineGlobalSandbox), true);
        assert.strictEqual(vm.runInContext('typeof encodeURI', deletedBaselineGlobalSandbox), 'undefined');
        assert.strictEqual(vm.runInContext('this.encodeURI = 7; encodeURI', deletedBaselineGlobalSandbox), 7);
        assert.strictEqual(deletedBaselineGlobalSandbox.encodeURI, 7);
        assert.strictEqual(vm.runInContext('encodeURI', deletedBaselineGlobalSandbox), 7);
        assert.strictEqual(new vm.Script('2 + 1', { importModuleDynamically() { throw new Error('unreachable'); } }).runInThisContext(), 3);
        assert.strictEqual(vm.compileFunction('return 2', [], { importModuleDynamically() { throw new Error('unreachable'); } })(), 2);
        assert.strictEqual(missingImportHelperCount(), missingImportHelperCountBefore);
        assert.strictEqual(missingImportFlagHelperCount(), missingImportFlagHelperCountBefore);
        assert.strictEqual(
            new vm.Script('"import(\\"node:fs\\")"; /import\\("node:fs"\\)/; ({ import() { return 3; } }).import();').runInThisContext(),
            3,
        );
        assert.strictEqual(
            new vm.Script('({ import(value = /[)]/) { return value.test(")"); } }).import();').runInThisContext(),
            true,
        );
        assert.strictEqual(
            await new vm.Script('({ async import() { return 4; } }).import().then((value) => value);').runInThisContext(),
            4,
        );
        assert.strictEqual(
            new vm.Script('({ *import() { yield 5; } }).import().next().value;').runInThisContext(),
            5,
        );
        assert.strictEqual(
            await new vm.Script('({ async *import() { yield 6; } }).import().next().then((result) => result.value);').runInThisContext(),
            6,
        );
        assert.strictEqual(
            new vm.Script('const target = {}; ({ set import(value) { target.value = value; } }).import = 7; target.value;').runInThisContext(),
            7,
        );
        assert.strictEqual(
            new vm.Script('class Example { static import() { return 8; } } Example.import();').runInThisContext(),
            8,
        );
        assert.strictEqual(
            await new vm.Script('class AsyncExample { static async import() { return 9; } } AsyncExample.import();').runInThisContext(),
            9,
        );

        await assert.rejects(
            new vm.Script('import("./message.mjs")').runInThisContext(),
            { code: 'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING' },
            'vm.Script without importModuleDynamically rejects dynamic import',
        );
        await assert.rejects(
            vm.compileFunction('return import("./message.mjs")')(),
            { code: 'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING' },
            'vm.compileFunction without importModuleDynamically rejects dynamic import',
        );
        await assert.rejects(
            vm.runInThisContext('import("./message.mjs")'),
            { code: 'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING' },
            'vm.runInThisContext without importModuleDynamically rejects dynamic import',
        );
        await assert.rejects(
            new vm.Script('import("./message.mjs")').runInNewContext({}),
            { code: 'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING' },
            'vm.Script.runInNewContext without importModuleDynamically rejects dynamic import',
        );
        await assert.rejects(
            new vm.Script('import("./message.mjs")').runInContext(vm.createContext({})),
            { code: 'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING' },
            'vm.Script.runInContext without importModuleDynamically rejects dynamic import',
        );
        await assert.rejects(
            new vm.Script('import("./message.mjs")', {
                importModuleDynamically() { throw new Error('unreachable'); },
            }).runInThisContext(),
            { code: 'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING_FLAG' },
            'vm.Script with importModuleDynamically callback rejects without VM modules flag',
        );
        await assert.rejects(
            vm.compileFunction('return import("./message.mjs")', [], {
                importModuleDynamically() { throw new Error('unreachable'); },
            })(),
            { code: 'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING_FLAG' },
            'vm.compileFunction with importModuleDynamically callback rejects without VM modules flag',
        );
        await assert.rejects(
            vm.runInThisContext('import("./message.mjs")', {
                importModuleDynamically() { throw new Error('unreachable'); },
            }),
            { code: 'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING_FLAG' },
            'vm.runInThisContext with importModuleDynamically callback rejects without VM modules flag',
        );
        await assert.rejects(
            new vm.Script('import("./message.mjs")', {
                importModuleDynamically() { throw new Error('unreachable'); },
            }).runInNewContext({}),
            { code: 'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING_FLAG' },
            'vm.Script.runInNewContext with importModuleDynamically callback rejects without VM modules flag',
        );
        await assert.rejects(
            new vm.Script('import("./message.mjs")', {
                importModuleDynamically() { throw new Error('unreachable'); },
            }).runInContext(vm.createContext({})),
            { code: 'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING_FLAG' },
            'vm.Script.runInContext with importModuleDynamically callback rejects without VM modules flag',
        );

        const missingSourceTextModule = new vm.SourceTextModule('globalThis.vmModuleImportResult = import("dep");');
        await missingSourceTextModule.link(() => {});
        await missingSourceTextModule.evaluate();
        await assert.rejects(globalThis.vmModuleImportResult, { code: 'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING' });
        delete globalThis.vmModuleImportResult;

        const missingFlagSourceTextModule = new vm.SourceTextModule('globalThis.vmModuleImportResult = import("dep");', {
            importModuleDynamically() { throw new Error('unreachable'); },
        });
        await missingFlagSourceTextModule.link(() => {});
        await missingFlagSourceTextModule.evaluate();
        await assert.rejects(globalThis.vmModuleImportResult, { code: 'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING_FLAG' });
        delete globalThis.vmModuleImportResult;

        const stateModule = new vm.SourceTextModule('throw new Error("vm-state-error");');
        assert.strictEqual(stateModule.status, 'unlinked');
        assert.throws(() => stateModule.namespace, {
            code: 'ERR_VM_MODULE_STATUS',
            message: 'Module status must not be unlinked or linking',
        });
        assert.throws(() => stateModule.error, {
            code: 'ERR_VM_MODULE_STATUS',
            message: 'Module status must be errored',
        });
        await assert.rejects(stateModule.link(undefined), { code: 'ERR_INVALID_ARG_TYPE' });
        await stateModule.link(() => {});
        assert.strictEqual(stateModule.status, 'linked');
        await assert.rejects(stateModule.link(() => {}), { code: 'ERR_VM_MODULE_ALREADY_LINKED' });
        await assert.rejects(stateModule.evaluate(false), {
            code: 'ERR_INVALID_ARG_TYPE',
            message: 'The "options" argument must be of type object. Received type boolean (false)',
        });
        await assert.rejects(stateModule.evaluate({ breakOnSigint: 'a-string' }), {
            code: 'ERR_INVALID_ARG_TYPE',
            message: "The \"options.breakOnSigint\" property must be of type boolean. Received type string ('a-string')",
        });
        await assert.rejects(stateModule.evaluate(), { message: 'vm-state-error' });
        assert.strictEqual(stateModule.status, 'errored');
        assert.strictEqual(stateModule.error.message, 'vm-state-error');

        const invalidLinkedModule = new vm.SourceTextModule('import "dep";');
        assert.deepStrictEqual(invalidLinkedModule.dependencySpecifiers, ['dep']);
        await assert.rejects(invalidLinkedModule.link(() => ({})), { code: 'ERR_VM_MODULE_NOT_MODULE' });
        assert.strictEqual(invalidLinkedModule.status, 'errored');
        assert.deepStrictEqual(new vm.SourceTextModule('// import "dep";').dependencySpecifiers, []);

        const linkedContext = vm.createContext({});
        const contextDepModule = new vm.SourceTextModule('', { context: linkedContext });
        await contextDepModule.link(() => {});
        const differentContextModule = new vm.SourceTextModule('import "dep";');
        await assert.rejects(differentContextModule.link(() => contextDepModule), { code: 'ERR_VM_MODULE_DIFFERENT_CONTEXT' });
        assert.strictEqual(differentContextModule.status, 'errored');

        const erroredDep = new vm.SourceTextModule('throw new Error("dep-error");');
        await erroredDep.link(() => {});
        await assert.rejects(erroredDep.evaluate(), { message: 'dep-error' });
        const rootWithErroredDep = new vm.SourceTextModule('import "dep";');
        await assert.rejects(rootWithErroredDep.link(() => erroredDep), {
            code: 'ERR_VM_MODULE_LINK_FAILURE',
            cause: erroredDep.error,
        });

        const originalExecArgv = process.execArgv.slice();
        try {
            process.execArgv.push('--experimental-vm-modules');
            const vmDynamicDep = new vm.SourceTextModule('export const value = 7;');
            await vmDynamicDep.link(() => {});
            await vmDynamicDep.evaluate();

            const moduleCallbackSourceTextModule = new vm.SourceTextModule('globalThis.vmModuleImportResult = import("dep", { with: { kind: "runtime" } });', {
                importModuleDynamically(specifier, wrap, attributes) {
                    assert.strictEqual(specifier, 'dep');
                    assert.strictEqual(wrap, moduleCallbackSourceTextModule);
                    assert.deepStrictEqual(attributes, { __proto__: null, kind: 'runtime' });
                    return vmDynamicDep;
                },
            });
            await moduleCallbackSourceTextModule.link(() => {});
            await moduleCallbackSourceTextModule.evaluate();
            assert.strictEqual(await globalThis.vmModuleImportResult, vmDynamicDep.namespace);
            delete globalThis.vmModuleImportResult;

            const namespaceCallbackSourceTextModule = new vm.SourceTextModule('globalThis.vmModuleImportResult = import("dep");', {
                importModuleDynamically(specifier, wrap) {
                    assert.strictEqual(specifier, 'dep');
                    assert.strictEqual(wrap, namespaceCallbackSourceTextModule);
                    return vmDynamicDep.namespace;
                },
            });
            await namespaceCallbackSourceTextModule.link(() => {});
            await namespaceCallbackSourceTextModule.evaluate();
            assert.strictEqual(await globalThis.vmModuleImportResult, vmDynamicDep.namespace);
            delete globalThis.vmModuleImportResult;

            const namespaceCallbackScript = new vm.Script('import("dep")', {
                importModuleDynamically(specifier, wrap) {
                    assert.strictEqual(specifier, 'dep');
                    assert.strictEqual(wrap, namespaceCallbackScript);
                    return vmDynamicDep.namespace;
                },
            });
            assert.strictEqual(await namespaceCallbackScript.runInThisContext(), vmDynamicDep.namespace);

            const namespaceCallbackFunction = vm.compileFunction('return import("dep")', [], {
                importModuleDynamically(specifier, wrap) {
                    assert.strictEqual(specifier, 'dep');
                    assert.strictEqual(wrap, namespaceCallbackFunction);
                    return vmDynamicDep.namespace;
                },
            });
            assert.strictEqual(await namespaceCallbackFunction(), vmDynamicDep.namespace);

            const namespaceBrand = Symbol.for('wasm-rquickjs.vm.namespaceBindings');
            const spoofedNamespaceSourceTextModule = new vm.SourceTextModule('globalThis.vmModuleImportResult = import("dep");', {
                importModuleDynamically() {
                    return { [namespaceBrand]: {} };
                },
            });
            await spoofedNamespaceSourceTextModule.link(() => {});
            await spoofedNamespaceSourceTextModule.evaluate();
            await assert.rejects(globalThis.vmModuleImportResult, { code: 'ERR_VM_MODULE_NOT_MODULE' });
            delete globalThis.vmModuleImportResult;

            const reusableScript = new vm.Script('import("dep")', {
                importModuleDynamically(specifier, wrap) {
                    assert.strictEqual(specifier, 'dep');
                    assert.strictEqual(wrap, reusableScript);
                    return vmDynamicDep;
                },
            });
            assert.strictEqual(await reusableScript.runInThisContext(), vmDynamicDep.namespace);
            assert.strictEqual(await reusableScript.runInThisContext(), vmDynamicDep.namespace);

            const reusableFunction = vm.compileFunction('return import("dep")', [], {
                importModuleDynamically(specifier, wrap) {
                    assert.strictEqual(specifier, 'dep');
                    assert.strictEqual(wrap, reusableFunction);
                    return vmDynamicDep;
                },
            });
            assert.strictEqual(await reusableFunction(), vmDynamicDep.namespace);
            assert.strictEqual(await reusableFunction(), vmDynamicDep.namespace);

            const sequentialSourceTextModule = new vm.SourceTextModule([
                'globalThis.vmModuleImportResult = (async () => {',
                '  const first = await import("dep");',
                '  const second = await import("dep");',
                '  return [first, second];',
                '})();',
            ].join('\n'), {
                importModuleDynamically(specifier, wrap) {
                    assert.strictEqual(specifier, 'dep');
                    assert.strictEqual(wrap, sequentialSourceTextModule);
                    return vmDynamicDep;
                },
            });
            await sequentialSourceTextModule.link(() => {});
            await sequentialSourceTextModule.evaluate();
            assert.deepStrictEqual(await globalThis.vmModuleImportResult, [vmDynamicDep.namespace, vmDynamicDep.namespace]);
            delete globalThis.vmModuleImportResult;
        } finally {
            process.execArgv.length = 0;
            for (let i = 0; i < originalExecArgv.length; i++) {
                process.execArgv.push(originalExecArgv[i]);
            }
            delete globalThis.vmModuleImportResult;
        }

        const script = new vm.Script('import("./message.mjs")', {
            filename: '/vm-default-loader-app/subdir/index.js',
            importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
        });
        assert.deepStrictEqual((await script.runInThisContext()).default, { value: 'from-subdir' });

        const queryCacheDirectory = '/vm-default-loader-app/query-cache';
        const queryCacheModule = queryCacheDirectory + '/message.mjs';
        const queryCacheReferrer = pathToFileURL(queryCacheDirectory + '/index.js').href;
        fs.mkdirSync(queryCacheDirectory, { recursive: true });
        fs.writeFileSync(queryCacheModule, 'export const identity = {};');
        const firstQueryNamespace = await new vm.Script('import("./message.mjs")', {
            filename: queryCacheReferrer + '?first',
            importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
        }).runInThisContext();
        fs.unlinkSync(queryCacheModule);
        await assert.rejects(
            new vm.Script('import("./message.mjs")', {
                filename: queryCacheReferrer + '?missing',
                importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
            }).runInThisContext(),
            { code: 'ERR_MODULE_NOT_FOUND' },
        );
        fs.writeFileSync(queryCacheModule, 'export const identity = {};');
        const secondQueryNamespace = await new vm.Script('import("./message.mjs")', {
            filename: queryCacheReferrer + '?second',
            importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
        }).runInThisContext();
        assert.strictEqual(secondQueryNamespace, firstQueryNamespace);
        assert.strictEqual(secondQueryNamespace.identity, firstQueryNamespace.identity);

        const mutableOptions = {
            filename: '/vm-default-loader-app/subdir/mutable.js',
            importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
        };
        const mutableScript = new vm.Script('import("./message.mjs")', mutableOptions);
        mutableOptions.filename = '/vm-default-loader-app/other/mutable.js';
        assert.deepStrictEqual((await mutableScript.runInThisContext()).default, { value: 'from-subdir' });

        const expressionScript = new vm.Script([
            'const name = "message.mjs";',
            'import("./" + name);',
        ].join('\n'), {
            filename: '/vm-default-loader-app/subdir/expression.js',
            importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
        });
        assert.deepStrictEqual((await expressionScript.runInThisContext()).default, { value: 'from-subdir' });

        const templateScript = new vm.Script('import(`./message.mjs`)', {
            filename: '/vm-default-loader-app/subdir/template.js',
            importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
        });
        assert.deepStrictEqual((await templateScript.runInThisContext()).default, { value: 'from-subdir' });

        const commentScript = new vm.Script('import /* comment */ ("./message.mjs")', {
            filename: '/vm-default-loader-app/subdir/comment.js',
            importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
        });
        assert.deepStrictEqual((await commentScript.runInThisContext()).default, { value: 'from-subdir' });

        const templateExpressionScript = new vm.Script([
            'let imported;',
            '`${imported = import("./message.mjs")}`;',
            'imported;',
        ].join('\n'), {
            filename: '/vm-default-loader-app/subdir/template-expression.js',
            importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
        });
        assert.deepStrictEqual((await templateExpressionScript.runInThisContext()).default, { value: 'from-subdir' });

        const dataScript = new vm.Script([
            'const literal = "import(\\"./message.mjs\\")";',
            'const regex = /import\\("\\.\\/message\\.mjs"\\)/;',
            'function readRegex() { return /import\\("\\.\\/message\\.mjs"\\)/; }',
            'if (true) /import\\("\\.\\/message\\.mjs"\\)/.test(literal);',
            'literal + String(regex) + String(readRegex());',
        ].join('\n'), {
            filename: '/vm-default-loader-app/subdir/string-regex.js',
            importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
        });
        assert.match(dataScript.runInThisContext(), /import/);

        const divisionScript = new vm.Script([
            'const a = 1, b = 2;',
            'a / b;',
            'import("./message.mjs");',
        ].join('\n'), {
            filename: '/vm-default-loader-app/subdir/division.js',
            importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
        });
        assert.deepStrictEqual((await divisionScript.runInThisContext()).default, { value: 'from-subdir' });

        const propertyScript = new vm.Script([
            'const obj = { "import"(specifier) { return specifier; } };',
            'obj.import("./message.mjs");',
        ].join('\n'), {
            filename: '/vm-default-loader-app/subdir/property.js',
            importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
        });
        assert.strictEqual(propertyScript.runInThisContext(), './message.mjs');

        const privatePropertyScript = new vm.Script([
            'class C {',
            '  #import(specifier) { return specifier; }',
            '  m() { return this.#import("./message.mjs"); }',
            '}',
            'new C().m();',
        ].join('\n'), {
            filename: '/vm-default-loader-app/subdir/private-property.js',
            importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
        });
        assert.strictEqual(privatePropertyScript.runInThisContext(), './message.mjs');

        const strictScript = new vm.Script([
            '"use strict";',
            'Promise.all([import("./message.mjs"), Promise.resolve((function() { return this; })())]);',
        ].join('\n'), {
            filename: '/vm-default-loader-app/subdir/strict.js',
            importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
        });
        const [strictImport, strictThis] = await strictScript.runInThisContext();
        assert.deepStrictEqual(strictImport.default, { value: 'from-subdir' });
        assert.strictEqual(strictThis, undefined);

        const collisionScript = new vm.Script([
            'let __wasm_rquickjs_vm_import__ = 1;',
            'import("./message.mjs");',
        ].join('\n'), {
            filename: '/vm-default-loader-app/subdir/collision.js',
            importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
        });
        assert.deepStrictEqual((await collisionScript.runInThisContext()).default, { value: 'from-subdir' });

        const helperNameCollisionScript = new vm.Script([
            'let __wasm_rquickjs_vm_default_loader_import__ = 1;',
            'import("./message.mjs");',
        ].join('\n'), {
            filename: '/vm-default-loader-app/subdir/helper-name-collision.js',
            importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
        });
        assert.deepStrictEqual((await helperNameCollisionScript.runInThisContext()).default, { value: 'from-subdir' });

        const publicFsNamespace = await import('node:fs');
        const builtinScript = new vm.Script('import("node:fs")', {
            filename: '/vm-default-loader-app/subdir/builtin.js',
            importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
        });
        const builtinNamespace = await builtinScript.runInThisContext();
        assert.strictEqual(builtinNamespace, publicFsNamespace);
        assert.strictEqual(builtinNamespace.existsSync('/vm-default-loader-app'), true);

        const bareBuiltinScript = new vm.Script('import("fs")', {
            filename: '/vm-default-loader-app/subdir/bare-builtin.js',
            importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
        });
        assert.strictEqual(await bareBuiltinScript.runInThisContext(), publicFsNamespace);

        for (const specifier of ['test', 'sqlite']) {
            await assert.rejects(
                new vm.Script(`import(${JSON.stringify(specifier)})`, {
                    filename: '/vm-default-loader-app/subdir/node-only-builtin.js',
                    importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
                }).runInThisContext(),
                { code: 'ERR_MODULE_NOT_FOUND' },
            );
        }

        await assert.rejects(
            new vm.Script('import("__wasm_rquickjs_builtin/public-facade/node:fs")', {
                filename: '/vm-default-loader-app/subdir/private-facade.js',
                importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
            }).runInThisContext(),
            { code: 'ERR_MODULE_NOT_FOUND' },
        );

        const { mock } = await import('node:test');
        const mockedExistsSync = () => 'mocked-exists-sync';
        const fsMock = mock.module('node:fs', {
            namedExports: { existsSync: mockedExistsSync },
        });
        try {
            for (const specifier of ['node:fs', 'fs']) {
                const mockedBuiltinScript = new vm.Script(`import(${JSON.stringify(specifier)})`, {
                    filename: '/vm-default-loader-app/subdir/mocked-builtin.js',
                    importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
                });
                const mockedNamespace = await mockedBuiltinScript.runInThisContext();
                assert.strictEqual(mockedNamespace.existsSync, mockedExistsSync);
            }
        } finally {
            fsMock.restore();
        }
        const restoredBuiltinScript = new vm.Script('import("node:fs")', {
            filename: '/vm-default-loader-app/subdir/restored-builtin.js',
            importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
        });
        assert.strictEqual(await restoredBuiltinScript.runInThisContext(), publicFsNamespace);

        const jsonScript = new vm.Script('import("./data.json", { with: { type: "json" } })', {
            filename: '/vm-default-loader-app/subdir/json.js',
            importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
        });
        assert.deepStrictEqual((await jsonScript.runInThisContext()).default, { value: 'from-json' });

        const { register } = await import('node:module');
        const publicPathNamespace = await import('node:path');
        globalThis.__vmDefaultLoaderBuiltinHookCalls = 0;
        const hookSource = [
            'export function resolve(specifier, context, next) {',
            '  if (specifier === "node:path") {',
            '    globalThis.__vmDefaultLoaderBuiltinHookCalls++;',
            '    return next(specifier, context);',
            '  }',
            '  if (specifier === "virtual:vm-default-loader-hook") {',
            '    if (context.parentURL !== "file:///vm-default-loader-app/subdir/hooked.js") {',
            '      throw new Error("unexpected vm default-loader parentURL: " + context.parentURL);',
            '    }',
            '    return { shortCircuit: true, format: "module", url: "file:///vm-default-loader-app/subdir/message.mjs" };',
            '  }',
            '  return next(specifier, context);',
            '}',
        ].join('\n');
        register('data:text/javascript,' + encodeURIComponent(hookSource));
        const hookedScript = new vm.Script('import("virtual:vm-default-loader-hook")', {
            filename: '/vm-default-loader-app/subdir/hooked.js',
            importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
        });
        assert.deepStrictEqual(
            (await hookedScript.runInThisContext()).default,
            { value: 'from-subdir' }
        );
        const hookedBuiltinScript = new vm.Script('import("node:path")', {
            filename: '/vm-default-loader-app/subdir/hooked-builtin.js',
            importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
        });
        assert.strictEqual(await hookedBuiltinScript.runInThisContext(), publicPathNamespace);
        assert.strictEqual(globalThis.__vmDefaultLoaderBuiltinHookCalls, 1);
        delete globalThis.__vmDefaultLoaderBuiltinHookCalls;

        const fileUrlScript = new vm.Script('import("./message.mjs")', {
            filename: pathToFileURL('/vm-default-loader-app/space dir/index.js').href + '?cache=1',
            importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
        });
        assert.deepStrictEqual((await fileUrlScript.runInThisContext()).default, { value: 'from-space' });

        assert.deepStrictEqual((await vm.runInNewContext('import("./message.mjs")', {}, {
            filename: '/vm-default-loader-app/subdir/run-in-new-context.js',
            importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
        })).default, { value: 'from-subdir' });

        assert.deepStrictEqual((await vm.runInNewContext('import("./message.mjs")', { globalThis: {} }, {
            filename: '/vm-default-loader-app/subdir/shadow-globalthis.js',
            importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
        })).default, { value: 'from-subdir' });

        const newContextScript = new vm.Script('import("./message.mjs")', {
            filename: '/vm-default-loader-app/subdir/script-new-context.js',
            importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
        });
        assert.deepStrictEqual((await newContextScript.runInNewContext({})).default, { value: 'from-subdir' });

        const scriptContext = vm.createContext({});
        const contextDefaultScript = new vm.Script('import("./message.mjs")', {
            filename: '/vm-default-loader-app/subdir/script-context.js',
            importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
        });
        assert.deepStrictEqual((await contextDefaultScript.runInContext(scriptContext)).default, { value: 'from-subdir' });

        const shadowGlobalContext = vm.createContext({ globalThis: {} });
        const shadowGlobalContextScript = new vm.Script('import("./message.mjs")', {
            filename: '/vm-default-loader-app/subdir/script-context-shadow-globalthis.js',
            importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
        });
        assert.deepStrictEqual((await shadowGlobalContextScript.runInContext(shadowGlobalContext)).default, { value: 'from-subdir' });

        const context = vm.createContext({}, {
            importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
        });
        const contextScript = new vm.Script('import("./message.mjs")');
        await assert.rejects(contextScript.runInContext(context));
        const originalContextCwd = process.cwd();
        try {
            let scriptCallbackCalls = 0;
            const indirectEvalScript = new vm.Script(
                'Promise.resolve("import(\\"./message.mjs\\")").then(eval)',
                {
                    importModuleDynamically() {
                        scriptCallbackCalls++;
                        throw new Error('script loader callback must not handle indirect eval');
                    },
                },
            );
            process.chdir('/vm-default-loader-app/missing');
            await assert.rejects(
                indirectEvalScript.runInContext(context),
                { code: 'ERR_MODULE_NOT_FOUND' },
            );
            assert.strictEqual(scriptCallbackCalls, 0);
            process.chdir('/vm-default-loader-app/subdir');
            const indirectEvalResult = await indirectEvalScript.runInContext(context);
            assert.strictEqual(
                JSON.stringify(indirectEvalResult.default || indirectEvalResult),
                '{"value":"from-subdir"}',
            );
            assert.strictEqual(scriptCallbackCalls, 0);
            const contextEvalScript = new vm.Script('Promise.resolve("import(\\"./message.mjs\\")").then(eval)');
            const contextEvalResult = await contextEvalScript.runInContext(context);
            assert.strictEqual(JSON.stringify(contextEvalResult.default || contextEvalResult), '{"value":"from-subdir"}');
        } finally {
            process.chdir(originalContextCwd);
        }

        const compiled = vm.compileFunction('return import("./" + name)', ['name'], {
            filename: '/vm-default-loader-app/subdir/function.js',
            importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
        });
        assert.deepStrictEqual((await compiled('message.mjs')).default, { value: 'from-subdir' });

        const compiledMissing = vm.compileFunction('return import("./missing.mjs")', [], {
            filename: '/vm-default-loader-app/subdir/function-missing.js',
            importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
        });
        await assert.rejects(compiledMissing(), { code: 'ERR_MODULE_NOT_FOUND' });

        const lateCwdScript = new vm.Script('import("./message.mjs")', {
            importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
        });
        const lateCwdFunctions = [undefined, 'relative-function.js', 'subdir/relative.js', '[eval]']
            .map(filename => vm.compileFunction('return import("./message.mjs")', [], {
                filename,
                importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
            }));
        const originalCwd = process.cwd();
        try {
            process.chdir('/vm-default-loader-app');
            assert.deepStrictEqual((await lateCwdScript.runInThisContext()).default, { value: 'from-cwd' });
            for (const lateCwdFunction of lateCwdFunctions) {
                assert.deepStrictEqual((await lateCwdFunction()).default, { value: 'from-cwd' });
            }

            const relativeFilenameScript = new vm.Script('import("./message.mjs")', {
                filename: 'subdir/relative.js',
                importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
            });
            assert.deepStrictEqual((await relativeFilenameScript.runInThisContext()).default, { value: 'from-cwd' });

            const relativeFilenameFunction = vm.compileFunction('return import("./message.mjs")', [], {
                filename: 'relative-function.js',
                importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
            });
            assert.deepStrictEqual((await relativeFilenameFunction()).default, { value: 'from-cwd' });

            const cwdScript = new vm.Script('import("./message.mjs")', {
                importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
            });
            assert.deepStrictEqual((await cwdScript.runInThisContext()).default, { value: 'from-cwd' });
        } finally {
            process.chdir(originalCwd);
        }

        await assert.rejects(
            new vm.Script('import("./missing.mjs")', {
                filename: '/vm-default-loader-app/subdir/index.js',
                importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
            }).runInThisContext(),
            { code: 'ERR_MODULE_NOT_FOUND' },
        );

        return true;
    } catch (error) {
        console.error(error);
        throw error;
    }
};

export const testVmSourceTextModuleLinkSemantics = async () => {
    try {
        const { SourceTextModule } = await import('node:vm');

        const defaultSource = new SourceTextModule([
            'const __wasm_rquickjs_vm_default_export = "local";',
            'export default 5;',
        ].join('\n'));
        const defaultConsumer = new SourceTextModule([
            'import five from "default-source";',
            'export const value = five;',
        ].join('\n'));
        await defaultConsumer.link((specifier) => {
            assert.strictEqual(specifier, 'default-source');
            return defaultSource;
        });
        await defaultConsumer.evaluate();
        assert.strictEqual(defaultConsumer.namespace.value, 5);

        const namedDefault = new SourceTextModule([
            'export default function getAnswer() { return 42; }',
            'export const visible = getAnswer();',
        ].join('\n'));
        await namedDefault.link(() => {
            throw new Error('unexpected dependency');
        });
        await namedDefault.evaluate();
        assert.strictEqual(namedDefault.namespace.default(), 42);
        assert.strictEqual(namedDefault.namespace.visible, 42);

        const dependency = new SourceTextModule([
            'export default "default-value";',
            'export const named = "named-value";',
        ].join('\n'));
        const namespaceConsumer = new SourceTextModule([
            'import value, { named } from "dependency";',
            'import * as ns from "dependency";',
            'export const combined = value + ":" + named + ":" + ns.default + ":" + ns.named;',
        ].join('\n'));
        await namespaceConsumer.link((specifier) => {
            assert.strictEqual(specifier, 'dependency');
            return dependency;
        });
        await namespaceConsumer.evaluate();
        assert.strictEqual(namespaceConsumer.namespace.combined, 'default-value:named-value:default-value:named-value');

        const ambiguousA = new SourceTextModule('export const shared = "a"; export const onlyA = "a";');
        const ambiguousB = new SourceTextModule('export const shared = "b"; export const onlyB = "b";');
        const star = new SourceTextModule('export * from "a"; export * from "b";');
        await star.link((specifier) => specifier === 'a' ? ambiguousA : ambiguousB);
        await star.evaluate();
        assert.strictEqual('shared' in star.namespace, false);
        assert.strictEqual(star.namespace.onlyA, 'a');
        assert.strictEqual(star.namespace.onlyB, 'b');

        const common = new SourceTextModule('export const x = 1;');
        const starA = new SourceTextModule('export * from "common";');
        const starB = new SourceTextModule('export * from "common";');
        const duplicateSameBinding = new SourceTextModule('export * from "star-a"; export * from "star-b";');
        await duplicateSameBinding.link((specifier) => {
            if (specifier === 'common') return common;
            if (specifier === 'star-a') return starA;
            if (specifier === 'star-b') return starB;
            throw new Error(`unexpected specifier: ${specifier}`);
        });
        await duplicateSameBinding.evaluate();
        assert.strictEqual(duplicateSameBinding.namespace.x, 1);

        const fromExport = new SourceTextModule('export const from = "from-name";');
        const fromImport = new SourceTextModule('import { from as x } from "from-export"; export const value = x;');
        await fromImport.link(() => fromExport);
        await fromImport.evaluate();
        assert.strictEqual(fromImport.namespace.value, 'from-name');

        const multilineDependency = new SourceTextModule('export default "default"; export const a = "a";');
        const multilineImport = new SourceTextModule([
            'import value',
            'from "multiline-dependency";',
            'import { a }',
            'from "multiline-dependency";',
            'export const result = value + a;',
        ].join('\n'));
        await multilineImport.link(() => multilineDependency);
        await multilineImport.evaluate();
        assert.strictEqual(multilineImport.namespace.result, 'defaulta');

        const multilineExport = new SourceTextModule([
            'export *',
            'from "multiline-dependency";',
        ].join('\n'));
        await multilineExport.link(() => multilineDependency);
        await multilineExport.evaluate();
        assert.strictEqual(multilineExport.namespace.a, 'a');
        assert.strictEqual('default' in multilineExport.namespace, false);

        let attributesSeen = null;
        const attributes = new SourceTextModule('import "dep" with { n1: "v1", "n-two": "v2" };');
        await attributes.link((specifier, _module, extra) => {
            assert.strictEqual(specifier, 'dep');
            attributesSeen = extra;
            return new SourceTextModule('');
        });
        assert.strictEqual(attributesSeen.attributes.n1, 'v1');
        assert.strictEqual(attributesSeen.assert.n1, 'v1');
        assert.strictEqual(attributesSeen.attributes['n-two'], 'v2');

        const cycleA = new SourceTextModule([
            'import getValue from "cycle-b";',
            'export let value = 1;',
            'value = 2;',
            'export default getValue();',
        ].join('\n'));
        const cycleB = new SourceTextModule([
            'import { value } from "cycle-a";',
            'export default function getValue() { return value; }',
        ].join('\n'));
        await cycleA.link((specifier) => specifier === 'cycle-b' ? cycleB : cycleA);
        await cycleA.evaluate();
        assert.strictEqual(cycleA.namespace.default, 2);

        const compoundA = new SourceTextModule([
            'import getValue from "compound-b";',
            'export let value = 1;',
            'value += 2;',
            'value++;',
            'if (true) { value = 7; }',
            'export default getValue();',
        ].join('\n'));
        const compoundB = new SourceTextModule([
            'import { value } from "compound-a";',
            'export default function getValue() { return value; }',
        ].join('\n'));
        await compoundA.link((specifier) => specifier === 'compound-b' ? compoundB : compoundA);
        await compoundA.evaluate();
        assert.strictEqual(compoundA.namespace.default, 7);

        const shadowA = new SourceTextModule([
            'import getValue from "shadow-b";',
            'export let value = 1;',
            'function f(value) { value = 2; }',
            'f(0);',
            'export default getValue();',
        ].join('\n'));
        const shadowB = new SourceTextModule([
            'import { value } from "shadow-a";',
            'export default function getValue() { return value; }',
        ].join('\n'));
        await shadowA.link((specifier) => specifier === 'shadow-b' ? shadowB : shadowA);
        await shadowA.evaluate();
        assert.strictEqual(shadowA.namespace.default, 1);

        const closureA = new SourceTextModule([
            'import getValue from "closure-b";',
            'export let value = 1;',
            'function setValue() { value = 2; }',
            'setValue();',
            'export default getValue();',
        ].join('\n'));
        const closureB = new SourceTextModule([
            'import { value } from "closure-a";',
            'export default function getValue() { return value; }',
        ].join('\n'));
        await closureA.link((specifier) => specifier === 'closure-b' ? closureB : closureA);
        await closureA.evaluate();
        assert.strictEqual(closureA.namespace.default, 2);

        const localShadowA = new SourceTextModule([
            'import getValue from "local-shadow-b";',
            'export let value = 1;',
            'function f() { let value = 0; value = 2; }',
            'f();',
            'export default getValue();',
        ].join('\n'));
        const localShadowB = new SourceTextModule([
            'import { value } from "local-shadow-a";',
            'export default function getValue() { return value; }',
        ].join('\n'));
        await localShadowA.link((specifier) => specifier === 'local-shadow-b' ? localShadowB : localShadowA);
        await localShadowA.evaluate();
        assert.strictEqual(localShadowA.namespace.default, 1);

        const multilineAssignmentA = new SourceTextModule([
            'import getValue from "multiline-assignment-b";',
            'export let value = 0;',
            'value = 1',
            '  + 2;',
            'export default getValue();',
        ].join('\n'));
        const multilineAssignmentB = new SourceTextModule([
            'import { value } from "multiline-assignment-a";',
            'export default function getValue() { return value; }',
        ].join('\n'));
        await multilineAssignmentA.link((specifier) => specifier === 'multiline-assignment-b' ? multilineAssignmentB : multilineAssignmentA);
        await multilineAssignmentA.evaluate();
        assert.strictEqual(multilineAssignmentA.namespace.default, 3);

        return true;
    } catch (error) {
        console.error(error);
        throw error;
    }
};

export const testRequireEsmErrorHandling = async () => {
    try {
        fs.mkdirSync('/require-esm-errors-app', { recursive: true });
        fs.writeFileSync('/require-esm-errors-app/runtime-error.mjs', [
            'throw new Error("hello");',
        ].join('\n'));
        fs.writeFileSync('/require-esm-errors-app/reference-error.mjs', [
            'Object.defineProperty(exports, "__esModule", { value: true });',
        ].join('\n'));
        fs.writeFileSync('/require-esm-errors-app/ambiguous-reference.js', [
            'Object.defineProperty(exports, "__esModule", { value: true });',
            'const require = () => {};',
        ].join('\n'));
        fs.writeFileSync('/require-esm-errors-app/valid-transpiled.js', [
            'Object.defineProperty(exports, "__esModule", { value: true });',
            'exports.foo = "foo";',
        ].join('\n'));
        fs.writeFileSync('/require-esm-errors-app/module-exports-marker.mjs', [
            'const value = { marker: true };',
            'export default "namespace default";',
            'export { value as "module.exports" };',
        ].join('\n'));
        fs.writeFileSync('/require-esm-errors-app/cjs-missing-named.cjs', [
            'module.exports = { missing: "runtime" };',
        ].join('\n'));
        fs.writeFileSync('/require-esm-errors-app/cjs-default-named.cjs', [
            'module.exports = { defaultNamed: true };',
        ].join('\n'));
        fs.writeFileSync('/require-esm-errors-app/cjs-quoted-named.cjs', [
            'module.exports = {};',
        ].join('\n'));
        fs.writeFileSync('/require-esm-errors-app/import-missing-named.mjs', [
            'import { missing } from "./cjs-missing-named.cjs";',
            'export default missing;',
        ].join('\n'));
        fs.writeFileSync('/require-esm-errors-app/import-default-named.mjs', [
            'import { default as cjsDefault } from "./cjs-default-named.cjs";',
            'export default cjsDefault;',
        ].join('\n'));
        fs.writeFileSync('/require-esm-errors-app/import-quoted-named.mjs', [
            'import { "missing-name" as missingName } from "./cjs-quoted-named.cjs";',
            'export default missingName;',
        ].join('\n'));
        fs.mkdirSync('/require-esm-errors-app/node_modules/warn-pkg/trailing-pattern-slash', { recursive: true });
        fs.writeFileSync('/require-esm-errors-app/node_modules/warn-pkg/package.json', JSON.stringify({
            type: 'module',
            exports: {
                './trailing-pattern-slash*': './trailing-pattern-slash*index.mjs',
            },
        }));
        fs.writeFileSync('/require-esm-errors-app/node_modules/warn-pkg/trailing-pattern-slash/index.mjs', 'export default { warned: true };');
        fs.writeFileSync('/require-esm-errors-app/import-warn-pkg.mjs', [
            'import warned from "warn-pkg/trailing-pattern-slash/";',
            'export default warned;',
        ].join('\n'));

        const { createRequire } = await import('node:module');
        const require = createRequire('/require-esm-errors-app/main.cjs');

        assert.throws(() => require('/require-esm-errors-app/runtime-error.mjs'), {
            message: 'hello',
        });
        assert.throws(() => require('/require-esm-errors-app/reference-error.mjs'), {
            name: 'ReferenceError',
        });
        assert.throws(() => require('/require-esm-errors-app/ambiguous-reference.js'), {
            name: 'ReferenceError',
        });
        assert.strictEqual(require('/require-esm-errors-app/valid-transpiled.js').foo, 'foo');
        assert.deepStrictEqual(require('/require-esm-errors-app/module-exports-marker.mjs'), { marker: true });
        assert.deepStrictEqual((await import('/require-esm-errors-app/import-default-named.mjs')).default, {
            defaultNamed: true,
        });
        const requireEsmPackageWarnings = [];
        const onRequireEsmPackageWarning = (warning) => requireEsmPackageWarnings.push(warning);
        process.on('warning', onRequireEsmPackageWarning);
        try {
            assert.deepStrictEqual(require('/require-esm-errors-app/import-warn-pkg.mjs').default, { warned: true });
            await new Promise((resolve) => process.nextTick(resolve));
        } finally {
            process.removeListener('warning', onRequireEsmPackageWarning);
        }
        assert.deepStrictEqual(requireEsmPackageWarnings.map((warning) => warning.code), ['DEP0155']);
        assert.match(requireEsmPackageWarnings[0].message, /package\.json imported from \/require-esm-errors-app\/import-warn-pkg\.mjs\./);
        await assert.rejects(() => import('/require-esm-errors-app/import-missing-named.mjs'), {
            name: 'SyntaxError',
            message: [
                "Named export 'missing' not found. The requested module './cjs-missing-named.cjs' is a CommonJS module, which may not support all module.exports as named exports.",
                'CommonJS modules can always be imported via the default export, for example using:',
                '',
                "import pkg from './cjs-missing-named.cjs';",
                'const { missing } = pkg;',
                '',
            ].join('\n'),
        });
        await assert.rejects(() => import('/require-esm-errors-app/import-quoted-named.mjs'), {
            name: 'SyntaxError',
            message: [
                'Named export \'missing-name\' not found. The requested module \'./cjs-quoted-named.cjs\' is a CommonJS module, which may not support all module.exports as named exports.',
                'CommonJS modules can always be imported via the default export, for example using:',
                '',
                "import pkg from './cjs-quoted-named.cjs';",
                'const { "missing-name": missingName } = pkg;',
                '',
            ].join('\n'),
        });

        return true;
    } catch (error) {
        console.error(error);
        throw error;
    }
};

export const testRequireEsmTlaRetry = async () => {
    try {
        fs.mkdirSync('/require-esm-tla-app', { recursive: true });
        fs.writeFileSync('/require-esm-tla-app/tla-success.mjs', [
            'globalThis.__requireEsmDirectTlaSideEffect = (globalThis.__requireEsmDirectTlaSideEffect || 0) + 1;',
            'await Promise.resolve();',
            'export const hello = "world";',
        ].join('\n'));
        fs.writeFileSync('/require-esm-tla-app/transitive-tla.mjs', [
            'globalThis.__requireEsmTransitiveTlaSideEffect = (globalThis.__requireEsmTransitiveTlaSideEffect || 0) + 1;',
            'await Promise.resolve();',
            'export const value = "dependency";',
        ].join('\n'));
        fs.writeFileSync('/require-esm-tla-app/transitive-root.mjs', [
            'import { value } from "./transitive-tla.mjs";',
            'globalThis.__requireEsmTransitiveRootSideEffect = (globalThis.__requireEsmTransitiveRootSideEffect || 0) + 1;',
            'export { value };',
        ].join('\n'));

        const { createRequire } = await import('node:module');
        const require = createRequire('/require-esm-tla-app/main.cjs');

        assert.throws(() => require('/require-esm-tla-app/tla-success.mjs'), {
            code: 'ERR_REQUIRE_ASYNC_MODULE',
        });
        assert.strictEqual(globalThis.__requireEsmDirectTlaSideEffect, undefined);
        assert.throws(() => require('/require-esm-tla-app/transitive-root.mjs'), {
            code: 'ERR_REQUIRE_ASYNC_MODULE',
        });
        assert.strictEqual(globalThis.__requireEsmTransitiveTlaSideEffect, undefined);
        assert.strictEqual(globalThis.__requireEsmTransitiveRootSideEffect, undefined);

        const first = await import('/require-esm-tla-app/tla-success.mjs');
        const second = await import('/require-esm-tla-app/tla-success.mjs');
        assert.strictEqual(first.hello, 'world');
        assert.strictEqual(second.hello, 'world');
        assert.strictEqual(first, second);
        assert.strictEqual(globalThis.__requireEsmDirectTlaSideEffect, 1);

        const transitive = await import('/require-esm-tla-app/transitive-root.mjs');
        assert.strictEqual(transitive.value, 'dependency');
        assert.strictEqual(globalThis.__requireEsmTransitiveTlaSideEffect, 1);
        assert.strictEqual(globalThis.__requireEsmTransitiveRootSideEffect, 1);

        return true;
    } catch (error) {
        console.error(error);
        throw error;
    }
};

export const testRequireEsmRejectionTracking = async () => {
    try {
        fs.mkdirSync('/require-esm-rejection-app', { recursive: true });
        fs.writeFileSync('/require-esm-rejection-app/pending-tla.mjs', [
            'await new Promise(() => {});',
            'export const value = 1;',
        ].join('\n'));
        fs.writeFileSync('/require-esm-rejection-app/throw-with-unhandled.mjs', [
            'globalThis.__requireEsmSidePromise = Promise.reject(new Error("side rejection"));',
            'throw new Error("module failure");',
        ].join('\n'));
        fs.writeFileSync('/require-esm-rejection-app/shared-reason.mjs', [
            'const shared = new Error("shared reason");',
            'Promise.reject(shared);',
            'throw shared;',
        ].join('\n'));
        fs.writeFileSync('/require-esm-rejection-app/nan-reason.mjs', [
            'globalThis.__requireEsmNaNPromise = Promise.reject(NaN);',
            'throw NaN;',
        ].join('\n'));
        fs.writeFileSync('/require-esm-rejection-app/saved-reason.mjs', [
            'throw globalThis.__requireEsmSavedReason;',
        ].join('\n'));
        fs.writeFileSync('/require-esm-rejection-app/queued-shared-reason.mjs', [
            'queueMicrotask(() => Promise.reject(globalThis.__requireEsmQueuedReason));',
            'throw globalThis.__requireEsmQueuedReason;',
        ].join('\n'));
        fs.writeFileSync('/require-esm-rejection-app/preexisting-reason.mjs', [
            'throw globalThis.__requireEsmPreexistingReason;',
        ].join('\n'));

        const { createRequire } = await import('node:module');
        const require = createRequire('/require-esm-rejection-app/main.cjs');

        const originalCatch = Object.getOwnPropertyDescriptor(Promise.prototype, 'catch');
        Object.defineProperty(Promise.prototype, 'catch', {
            configurable: true,
            get() {
                throw new Error('poisoned Promise.prototype.catch');
            },
        });
        try {
            assert.throws(() => require('/require-esm-rejection-app/pending-tla.mjs'), {
                code: 'ERR_REQUIRE_ASYNC_MODULE',
            });
        } finally {
            Object.defineProperty(Promise.prototype, 'catch', originalCatch);
        }

        const unhandled = [];
        const onUnhandled = (reason, promise) => unhandled.push({
            reason: reason && reason.message,
            promise,
        });
        process.on('unhandledRejection', onUnhandled);
        try {
            globalThis.__requireEsmPreexistingReason = new Error('preexisting reason');
            Promise.reject(globalThis.__requireEsmPreexistingReason);
            assert.throws(() => require('/require-esm-rejection-app/preexisting-reason.mjs'), {
                message: 'preexisting reason',
            });
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
            const originalLastIndexOf = Object.getOwnPropertyDescriptor(Array.prototype, 'lastIndexOf');
            Object.defineProperty(Array.prototype, 'lastIndexOf', {
                configurable: true,
                value() {
                    throw new Error('poisoned Array.prototype.lastIndexOf');
                },
            });
            try {
                assert.throws(() => require('/require-esm-rejection-app/throw-with-unhandled.mjs'), {
                    message: 'module failure',
                });
            } finally {
                Object.defineProperty(Array.prototype, 'lastIndexOf', originalLastIndexOf);
            }
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
            assert.throws(() => require('/require-esm-rejection-app/shared-reason.mjs'), {
                message: 'shared reason',
            });
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
            let nanThrown = false;
            try {
                require('/require-esm-rejection-app/nan-reason.mjs');
            } catch (error) {
                nanThrown = true;
                assert.strictEqual(Object.is(error, NaN), true);
            }
            assert.strictEqual(nanThrown, true);
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
            globalThis.__requireEsmQueuedReason = new Error('queued shared reason');
            assert.throws(() => require('/require-esm-rejection-app/queued-shared-reason.mjs'), {
                message: 'queued shared reason',
            });
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
            globalThis.__requireEsmSavedReason = new Error('saved reason');
            assert.throws(() => require('/require-esm-rejection-app/saved-reason.mjs'), {
                message: 'saved reason',
            });
            Promise.reject(globalThis.__requireEsmSavedReason);
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
            await new Promise((resolve) => setTimeout(resolve, 0));
        } finally {
            process.removeListener('unhandledRejection', onUnhandled);
        }
        assert.deepStrictEqual(unhandled.map(({ reason }) => reason), [
            'preexisting reason',
            'side rejection',
            'shared reason',
            NaN,
            'queued shared reason',
            'saved reason',
        ]);
        assert.strictEqual(unhandled[1].promise, globalThis.__requireEsmSidePromise);
        assert.strictEqual(unhandled[3].promise, globalThis.__requireEsmNaNPromise);

        return true;
    } catch (error) {
        console.error(error);
        throw error;
    }
};

export const testUnhandledRejectionTurnOrdering = async () => {
    const order = [];
    const unhandled = [];
    const handled = [];
    const onUnhandled = (reason, promise) => {
        unhandled.push({ reason, promise });
        order.push(`unhandled:${reason.message}`);
    };
    const onHandled = (promise) => {
        handled.push(promise);
        order.push('rejectionHandled');
    };
    process.on('unhandledRejection', onUnhandled);
    process.on('rejectionHandled', onHandled);

    let onFixpointUnhandled;
    let onThrowingUnhandled;
    let onThrowingHandled;
    let onUncaughtException;
    let onCancellingUnhandled;

    try {
        const refTimerCount = globalThis.__wasm_rquickjs_ref_timer_count;
        assert.strictEqual(typeof refTimerCount, 'function');
        const timersBefore = refTimerCount();

        const handledInNextTick = Promise.reject(new Error('handled in nextTick'));
        const handledLate = Promise.reject(new Error('handled late'));
        const timersAfterRejection = refTimerCount();
        assert.strictEqual(timersAfterRejection, timersBefore);

        process.nextTick(() => {
            order.push('nextTick');
            handledInNextTick.catch(() => {
                order.push('nextTick catch job');
            });
        });
        Promise.resolve().then(() => order.push('microtask'));

        await new Promise((resolve, reject) => {
            setTimeout(() => {
                try {
                    order.push('first timer');
                    assert.deepStrictEqual(order, [
                        'nextTick',
                        'microtask',
                        'nextTick catch job',
                        'unhandled:handled late',
                        'first timer',
                    ]);
                    assert.strictEqual(unhandled.length, 1);
                    assert.strictEqual(unhandled[0].promise, handledLate);
                    assert.strictEqual(handled.length, 0);

                    handledLate.catch(() => order.push('late catch job'));
                    const rejectedInTimer = Promise.reject(new Error('timer rejection'));
                    process.nextTick(() => order.push('timer nextTick'));
                    Promise.resolve().then(() => order.push('timer microtask'));

                    setTimeout(() => {
                        try {
                            order.push('second timer');
                            assert.deepStrictEqual(order, [
                                'nextTick',
                                'microtask',
                                'nextTick catch job',
                                'unhandled:handled late',
                                'first timer',
                                'timer nextTick',
                                'late catch job',
                                'timer microtask',
                                'rejectionHandled',
                                'unhandled:timer rejection',
                                'second timer',
                            ]);
                            assert.deepStrictEqual(handled, [handledLate]);
                            assert.strictEqual(unhandled.length, 2);
                            assert.strictEqual(unhandled[1].promise, rejectedInTimer);
                            rejectedInTimer.catch(() => {});
                            resolve();
                        } catch (error) {
                            reject(error);
                        }
                    }, 0);
                } catch (error) {
                    reject(error);
                }
            }, 0);
        });

        process.removeListener('unhandledRejection', onUnhandled);
        process.removeListener('rejectionHandled', onHandled);

        // Inside an existing microtask, Node finishes Promise jobs before nextTick.
        const insideMicrotask = [];
        await Promise.resolve().then(() => {
            process.nextTick(() => insideMicrotask.push('nextTick'));
            Promise.resolve().then(() => insideMicrotask.push('microtask'));
        });
        await new Promise(resolve => setImmediate(resolve));
        assert.deepStrictEqual(insideMicrotask, ['microtask', 'nextTick']);

        const fixpointOrder = [];
        let listenerChild;
        let handledFromNextTick;
        onFixpointUnhandled = (reason) => {
            fixpointOrder.push(`unhandled:${reason.message}`);
            if (reason.message === 'listener root') {
                listenerChild = Promise.reject(new Error('listener child'));
                handledFromNextTick = Promise.reject(new Error('listener handled'));
                process.nextTick(() => {
                    fixpointOrder.push('listener nextTick');
                    handledFromNextTick.catch(() => fixpointOrder.push('listener catch job'));
                });
            }
        };
        process.on('unhandledRejection', onFixpointUnhandled);
        Promise.reject(new Error('listener root'));
        await new Promise((resolve, reject) => {
            setTimeout(() => {
                try {
                    fixpointOrder.push('listener timer');
                    assert.deepStrictEqual(fixpointOrder, [
                        'unhandled:listener root',
                        'listener nextTick',
                        'listener catch job',
                        'unhandled:listener child',
                        'listener timer',
                    ]);
                    listenerChild.catch(() => {});
                    resolve();
                } catch (error) {
                    reject(error);
                }
            }, 0);
        });
        process.removeListener('unhandledRejection', onFixpointUnhandled);

        const exceptionOrder = [];
        const unhandledListenerError = new Error('unhandled listener threw');
        const handledListenerError = new Error('handled listener threw');
        let lateHandledPromise;
        onUncaughtException = (error, origin) => {
            exceptionOrder.push(`uncaught:${error.message}:${origin}`);
        };
        onThrowingUnhandled = (reason) => {
            if (reason.message === 'throwing listener root') {
                exceptionOrder.push('throwing unhandled');
                throw unhandledListenerError;
            }
        };
        onThrowingHandled = (promise) => {
            if (promise === lateHandledPromise) {
                exceptionOrder.push('throwing handled');
                throw handledListenerError;
            }
        };
        process.on('uncaughtException', onUncaughtException);
        process.on('unhandledRejection', onThrowingUnhandled);
        process.on('rejectionHandled', onThrowingHandled);
        lateHandledPromise = Promise.reject(new Error('throwing listener root'));

        await new Promise((resolve, reject) => {
            setTimeout(() => {
                try {
                    exceptionOrder.push('exception first timer');
                    lateHandledPromise.catch(() => exceptionOrder.push('exception catch job'));
                    setTimeout(() => {
                        try {
                            exceptionOrder.push('exception second timer');
                            assert.deepStrictEqual(exceptionOrder, [
                                'throwing unhandled',
                                'uncaught:unhandled listener threw:uncaughtException',
                                'exception first timer',
                                'exception catch job',
                                'throwing handled',
                                'uncaught:handled listener threw:uncaughtException',
                                'exception second timer',
                            ]);
                            resolve();
                        } catch (error) {
                            reject(error);
                        }
                    }, 0);
                } catch (error) {
                    reject(error);
                }
            }, 0);
        });

        let cancellationCase;
        onCancellingUnhandled = (reason) => {
            if (!cancellationCase || reason !== cancellationCase.reason) return;
            const activeCase = cancellationCase;
            activeCase.order.push('unhandled');
            activeCase.cancel(activeCase.handle);
            setTimeout(() => {
                try {
                    activeCase.order.push('later timer');
                    assert.deepStrictEqual(activeCase.order, ['unhandled', 'later timer']);
                    activeCase.resolve();
                } catch (error) {
                    activeCase.reject(error);
                }
            }, 0);
        };
        process.on('unhandledRejection', onCancellingUnhandled);

        const assertCurrentTimerCancelled = async (kind, schedule, cancel) => {
            const reason = new Error(`cancel current ${kind}`);
            const order = [];
            let resolveCancellation;
            let rejectCancellation;
            const cancellationComplete = new Promise((resolve, reject) => {
                resolveCancellation = resolve;
                rejectCancellation = reject;
            });
            cancellationCase = {
                reason,
                order,
                cancel,
                resolve: resolveCancellation,
                reject: rejectCancellation,
            };
            Promise.reject(reason);
            cancellationCase.handle = schedule(() => {
                order.push(`cancelled ${kind} ran`);
                rejectCancellation(new Error(`the ${kind} cleared during its checkpoint ran`));
            }, 0);
            await cancellationComplete;
            cancellationCase = undefined;
        };

        await assertCurrentTimerCancelled('timeout', setTimeout, clearTimeout);
        await assertCurrentTimerCancelled('interval', setInterval, clearInterval);
        process.removeListener('unhandledRejection', onCancellingUnhandled);

        return true;
    } finally {
        process.removeListener('unhandledRejection', onUnhandled);
        process.removeListener('rejectionHandled', onHandled);
        if (onFixpointUnhandled) process.removeListener('unhandledRejection', onFixpointUnhandled);
        if (onThrowingUnhandled) process.removeListener('unhandledRejection', onThrowingUnhandled);
        if (onThrowingHandled) process.removeListener('rejectionHandled', onThrowingHandled);
        if (onUncaughtException) process.removeListener('uncaughtException', onUncaughtException);
        if (onCancellingUnhandled) process.removeListener('unhandledRejection', onCancellingUnhandled);
    }
};

export const testRequireEsmCycleGuards = async () => {
    try {
        fs.mkdirSync('/require-esm-cycle-app', { recursive: true });
        fs.mkdirSync('/require-esm-cycle-app/node_modules/graph-cycle-pkg', { recursive: true });
        fs.mkdirSync('/require-esm-cycle-app/node_modules/blocked-graph-pkg', { recursive: true });
        fs.writeFileSync('/require-esm-cycle-app/package.json', JSON.stringify({
            imports: {
                '#graph-cycle-import': './imports-cycle-target.mjs',
            },
        }));
        fs.writeFileSync('/require-esm-cycle-app/node_modules/graph-cycle-pkg/package.json', JSON.stringify({
            exports: './index.mjs',
        }));
        fs.writeFileSync('/require-esm-cycle-app/node_modules/blocked-graph-pkg/package.json', JSON.stringify({
            exports: {
                './allowed': './allowed.mjs',
            },
        }));
        fs.writeFileSync('/require-esm-cycle-app/node_modules/blocked-graph-pkg/allowed.mjs', [
            'export const allowed = true;',
        ].join('\n'));
        fs.writeFileSync('/require-esm-cycle-app/node_modules/graph-cycle-pkg/index.mjs', [
            'import { createRequire } from "node:module";',
            'const require = createRequire(import.meta.url);',
            'let cycleCode;',
            'try {',
            '  require("/require-esm-cycle-app/package-cycle-entry.mjs");',
            '} catch (error) {',
            '  cycleCode = error && error.code;',
            '}',
            'export { cycleCode };',
        ].join('\n'));
        fs.writeFileSync('/require-esm-cycle-app/a.mjs', [
            'import { createRequire } from "node:module";',
            'const require = createRequire(import.meta.url);',
            'let cycleCode;',
            'try {',
            '  require("./a.mjs");',
            '} catch (error) {',
            '  cycleCode = error && error.code;',
            '}',
            'export const value = 1;',
            'export { cycleCode };',
        ].join('\n'));
        fs.writeFileSync('/require-esm-cycle-app/syntax-detected.js', [
            'import { createRequire } from "node:module";',
            'const require = createRequire(import.meta.url);',
            'let cycleCode;',
            'try {',
            '  require("./syntax-detected.js");',
            '} catch (error) {',
            '  cycleCode = error && error.code;',
            '}',
            'export const value = 2;',
            'export { cycleCode };',
        ].join('\n'));
        fs.writeFileSync('/require-esm-cycle-app/commented-alias.mjs', [
            'import { createRequire /* comment */ as makeRequire } from "node:module";',
            'const require = makeRequire /* comment */ (import.meta.url);',
            'let cycleCode;',
            'try {',
            '  require("./commented-alias.mjs");',
            '} catch (error) {',
            '  cycleCode = error && error.code;',
            '}',
            'export const value = 3;',
            'export { cycleCode };',
        ].join('\n'));
        fs.writeFileSync('/require-esm-cycle-app/string-name-alias.mjs', [
            'import { "createRequire" as makeRequire } from "node:module";',
            'const require = makeRequire(import.meta.url);',
            'let cycleCode;',
            'try {',
            '  require("./string-name-alias.mjs");',
            '} catch (error) {',
            '  cycleCode = error && error.code;',
            '}',
            'export const value = 4;',
            'export { cycleCode };',
        ].join('\n'));
        fs.writeFileSync('/require-esm-cycle-app/commented-static-edge-a.mjs', [
            'import { cycleCode } from /* graph edge */ "./commented-static-edge-b.mjs";',
            'export const value = 5;',
            'export { cycleCode };',
        ].join('\n'));
        fs.writeFileSync('/require-esm-cycle-app/package-cycle-entry.mjs', [
            'import { cycleCode } from "graph-cycle-pkg";',
            'export const value = 6;',
            'export { cycleCode };',
        ].join('\n'));
        fs.writeFileSync('/require-esm-cycle-app/imports-cycle-entry.mjs', [
            'import { cycleCode } from "#graph-cycle-import";',
            'export const value = 7;',
            'export { cycleCode };',
        ].join('\n'));
        fs.writeFileSync('/require-esm-cycle-app/imports-cycle-target.mjs', [
            'import { createRequire } from "node:module";',
            'const require = createRequire(import.meta.url);',
            'let cycleCode;',
            'try {',
            '  require("/require-esm-cycle-app/imports-cycle-entry.mjs");',
            '} catch (error) {',
            '  cycleCode = error && error.code;',
            '}',
            'export { cycleCode };',
        ].join('\n'));
        fs.writeFileSync('/require-esm-cycle-app/blocked-export-entry.mjs', [
            'import "blocked-graph-pkg/blocked";',
            'export const value = 8;',
        ].join('\n'));
        fs.writeFileSync('/require-esm-cycle-app/commented-static-edge-b.mjs', [
            'import { createRequire } from "node:module";',
            'const require = createRequire(import.meta.url);',
            'let cycleCode;',
            'try {',
            '  require("./commented-static-edge-b.mjs");',
            '} catch (error) {',
            '  cycleCode = error && error.code;',
            '}',
            'export { cycleCode };',
        ].join('\n'));
        fs.writeFileSync('/require-esm-cycle-app/contextual-from-edge-a.mjs', [
            'import { from as cycleCode } from "./contextual-from-edge-b.mjs";',
            'export { cycleCode };',
        ].join('\n'));
        fs.writeFileSync('/require-esm-cycle-app/contextual-from-edge-b.mjs', [
            'import { createRequire } from "node:module";',
            'const require = createRequire(import.meta.url);',
            'let cycleCode;',
            'try {',
            '  require("./contextual-from-edge-b.mjs");',
            '} catch (error) {',
            '  cycleCode = error && error.code;',
            '}',
            'export { cycleCode as from };',
        ].join('\n'));

        const { createRequire } = await import('node:module');
        const require = createRequire('/require-esm-cycle-app/main.cjs');

        const arrayIterator = Array.prototype[Symbol.iterator];
        delete Array.prototype[Symbol.iterator];
        try {
            const ns = require('/require-esm-cycle-app/a.mjs');
            assert.strictEqual(ns.value, 1);
            assert.strictEqual(ns.cycleCode, 'ERR_REQUIRE_CYCLE_MODULE');
            const detected = require('/require-esm-cycle-app/syntax-detected.js');
            assert.strictEqual(detected.value, 2);
            assert.strictEqual(detected.cycleCode, 'ERR_REQUIRE_CYCLE_MODULE');
            const commentedAlias = require('/require-esm-cycle-app/commented-alias.mjs');
            assert.strictEqual(commentedAlias.value, 3);
            assert.strictEqual(commentedAlias.cycleCode, 'ERR_REQUIRE_CYCLE_MODULE');
            const stringNameAlias = require('/require-esm-cycle-app/string-name-alias.mjs');
            assert.strictEqual(stringNameAlias.value, 4);
            assert.strictEqual(stringNameAlias.cycleCode, 'ERR_REQUIRE_CYCLE_MODULE');
            const commentedStaticEdge = require('/require-esm-cycle-app/commented-static-edge-a.mjs');
            assert.strictEqual(commentedStaticEdge.value, 5);
            assert.strictEqual(commentedStaticEdge.cycleCode, 'ERR_REQUIRE_CYCLE_MODULE');
            const contextualFromEdge = require('/require-esm-cycle-app/contextual-from-edge-a.mjs');
            assert.strictEqual(contextualFromEdge.cycleCode, 'ERR_REQUIRE_CYCLE_MODULE');
            const packageCycle = require('/require-esm-cycle-app/package-cycle-entry.mjs');
            assert.strictEqual(packageCycle.value, 6);
            assert.strictEqual(packageCycle.cycleCode, 'ERR_REQUIRE_CYCLE_MODULE');
            const importsCycle = require('/require-esm-cycle-app/imports-cycle-entry.mjs');
            assert.strictEqual(importsCycle.value, 7);
            assert.strictEqual(importsCycle.cycleCode, 'ERR_REQUIRE_CYCLE_MODULE');
        } finally {
            Array.prototype[Symbol.iterator] = arrayIterator;
        }
        assert.throws(() => require('/require-esm-cycle-app/blocked-export-entry.mjs'), {
            code: 'ERR_PACKAGE_PATH_NOT_EXPORTED',
        });
        return true;
    } catch (error) {
        console.error(error);
        throw error;
    }
};

export const testCjsEsmDefaultSnapshotTiming = async () => {
    try {
        const root = '/cjs-esm-default-snapshot-app';
        fs.mkdirSync(root, { recursive: true });
        fs.writeFileSync(`${root}/primitive.js`, 'module.exports = 1;');
        fs.writeFileSync(`${root}/primitive-mutator.js`, [
            'const filename = require.resolve("./primitive.js");',
            'require("./primitive.js");',
            'require.cache[filename].exports++;',
        ].join('\n'));
        fs.writeFileSync(`${root}/primitive-entry.mjs`, [
            'import "./primitive-mutator.js";',
            'import value from "./primitive.js";',
            'globalThis.__cjsEsmPrimitiveSnapshot = value;',
        ].join('\n'));

        fs.writeFileSync(`${root}/object.js`, 'module.exports = { value: 1 };');
        fs.writeFileSync(`${root}/object-mutator.js`, [
            'const filename = require.resolve("./object.js");',
            'require("./object.js");',
            'require.cache[filename].exports.value = 2;',
        ].join('\n'));
        fs.writeFileSync(`${root}/object-entry.mjs`, [
            'import "./object-mutator.js";',
            'import value from "./object.js";',
            'globalThis.__cjsEsmObjectSnapshot = value.value;',
        ].join('\n'));

        fs.writeFileSync(`${root}/replace.js`, 'module.exports = { value: 1 };');
        fs.writeFileSync(`${root}/replace-mutator.js`, [
            'const filename = require.resolve("./replace.js");',
            'require("./replace.js");',
            'require.cache[filename].exports = { value: 2 };',
        ].join('\n'));
        fs.writeFileSync(`${root}/replace-entry.mjs`, [
            'import "./replace-mutator.js";',
            'import value from "./replace.js";',
            'globalThis.__cjsEsmReplaceSnapshot = value.value;',
        ].join('\n'));

        await import(`${root}/primitive-entry.mjs`);
        assert.strictEqual(globalThis.__cjsEsmPrimitiveSnapshot, 1);
        await import(`${root}/object-entry.mjs`);
        assert.strictEqual(globalThis.__cjsEsmObjectSnapshot, 2);
        await import(`${root}/replace-entry.mjs`);
        assert.strictEqual(globalThis.__cjsEsmReplaceSnapshot, 1);

        const { createRequire } = await import('node:module');
        const require = createRequire(`${root}/main.cjs`);
        fs.writeFileSync(`${root}/dynamic-primitive.js`, 'module.exports = 1;');
        const dynamicPrimitive = require.resolve(`${root}/dynamic-primitive.js`);
        require(dynamicPrimitive);
        require.cache[dynamicPrimitive].exports++;
        assert.strictEqual((await import(`${root}/dynamic-primitive.js`)).default, 1);

        fs.writeFileSync(`${root}/dynamic-object.js`, 'module.exports = { value: 1 };');
        const dynamicObject = require.resolve(`${root}/dynamic-object.js`);
        require(dynamicObject);
        require.cache[dynamicObject].exports.value = 2;
        assert.strictEqual((await import(`${root}/dynamic-object.js`)).default.value, 2);

        fs.writeFileSync(`${root}/dynamic-replace.js`, 'module.exports = { value: 1 };');
        const dynamicReplace = require.resolve(`${root}/dynamic-replace.js`);
        require(dynamicReplace);
        require.cache[dynamicReplace].exports = { value: 2 };
        assert.strictEqual((await import(`${root}/dynamic-replace.js`)).default.value, 1);

        fs.writeFileSync(`${root}/prevent-extensions-module.js`, [
            'module.exports = { value: 1 };',
            'Object.preventExtensions(module);',
        ].join('\n'));
        const preventExtensionsModule = require.resolve(`${root}/prevent-extensions-module.js`);
        require(preventExtensionsModule);
        assert.strictEqual((await import(`${root}/prevent-extensions-module.js`)).default.value, 1);

        fs.writeFileSync(`${root}/snapshot-tamper.js`, 'module.exports = { value: 1 };');
        const snapshotTamper = require.resolve(`${root}/snapshot-tamper.js`);
        require(snapshotTamper);
        for (const symbol of Object.getOwnPropertySymbols(require.cache[snapshotTamper])) {
            try {
                require.cache[snapshotTamper][symbol] = () => ({ value: 99 });
            } catch (_) {}
            try {
                delete require.cache[snapshotTamper][symbol];
            } catch (_) {}
            const value = require.cache[snapshotTamper][symbol];
            if (typeof value === 'function') {
                try {
                    value({}, 'set', { value: 99 });
                } catch (_) {}
            }
        }
        require.cache[snapshotTamper].exports = { value: 2 };
        assert.strictEqual((await import(`${root}/snapshot-tamper.js`)).default.value, 1);

        fs.writeFileSync(`${root}/delete-before-import.js`, 'module.exports = 1;');
        const deleteBeforeImport = require.resolve(`${root}/delete-before-import.js`);
        require(deleteBeforeImport);
        delete require.cache[deleteBeforeImport];
        fs.writeFileSync(`${root}/delete-before-import.js`, 'module.exports = 5;');
        assert.strictEqual((await import(`${root}/delete-before-import.js`)).default, 5);

        fs.writeFileSync(`${root}/delete-rerequire-primitive.js`, 'module.exports = 1;');
        const deleteRerequirePrimitive = require.resolve(`${root}/delete-rerequire-primitive.js`);
        require(deleteRerequirePrimitive);
        delete require.cache[deleteRerequirePrimitive];
        fs.writeFileSync(`${root}/delete-rerequire-primitive.js`, 'module.exports = 3;');
        require(deleteRerequirePrimitive);
        require.cache[deleteRerequirePrimitive].exports++;
        assert.strictEqual((await import(`${root}/delete-rerequire-primitive.js`)).default, 3);

        fs.writeFileSync(`${root}/delete-rerequire-replace.js`, 'module.exports = { value: 1 };');
        const deleteRerequireReplace = require.resolve(`${root}/delete-rerequire-replace.js`);
        require(deleteRerequireReplace);
        delete require.cache[deleteRerequireReplace];
        fs.writeFileSync(`${root}/delete-rerequire-replace.js`, 'module.exports = { value: 3 };');
        require(deleteRerequireReplace);
        require.cache[deleteRerequireReplace].exports = { value: 4 };
        assert.strictEqual((await import(`${root}/delete-rerequire-replace.js`)).default.value, 3);

        fs.writeFileSync(`${root}/symlink-target.js`, 'module.exports = { value: 1 };');
        try {
            fs.symlinkSync('symlink-target.js', `${root}/symlink-link.js`);
        } catch (error) {
            if (!error || error.code !== 'EEXIST') {
                throw error;
            }
        }
        const symlinkResolved = require.resolve(`${root}/symlink-link.js`);
        require(`${root}/symlink-link.js`);
        require.cache[symlinkResolved].exports = { value: 2 };
        assert.strictEqual((await import(`${root}/symlink-link.js`)).default.value, 1);

        const originalHasSnapshot = globalThis.__wasm_rquickjs_has_cjs_esm_default_snapshot;
        const originalGetSnapshot = globalThis.__wasm_rquickjs_get_cjs_esm_default_snapshot;
        try {
            globalThis.__wasm_rquickjs_has_cjs_esm_default_snapshot = () => false;
        } catch (_) {}
        try {
            globalThis.__wasm_rquickjs_get_cjs_esm_default_snapshot = () => ({ value: 99 });
        } catch (_) {}
        try {
            delete globalThis.__wasm_rquickjs_has_cjs_esm_default_snapshot;
        } catch (_) {}
        try {
            delete globalThis.__wasm_rquickjs_get_cjs_esm_default_snapshot;
        } catch (_) {}
        assert.strictEqual(globalThis.__wasm_rquickjs_has_cjs_esm_default_snapshot, originalHasSnapshot);
        assert.strictEqual(globalThis.__wasm_rquickjs_get_cjs_esm_default_snapshot, originalGetSnapshot);

        const moduleBuiltin = require('node:module');
        const originalCreateRequire = moduleBuiltin.createRequire;
        try {
            moduleBuiltin.createRequire = () => {
                throw new Error('public createRequire should not drive generated CJS facades');
            };
            moduleBuiltin.syncBuiltinESMExports();
            fs.writeFileSync(`${root}/public-create-require-poison.js`, 'module.exports = { value: 1 };');
            assert.strictEqual((await import(`${root}/public-create-require-poison.js`)).default.value, 1);
        } finally {
            moduleBuiltin.createRequire = originalCreateRequire;
            moduleBuiltin.syncBuiltinESMExports();
        }

        return true;
    } catch (error) {
        console.error(error);
        throw error;
    }
};

export const testCjsSymlinkCircularCache = async () => {
    try {
        const { createRequire } = await import('node:module');
        const root = '/cjs-symlink-cycle-app';
        const moduleA = `${root}/node_modules/moduleA`;
        const moduleB = `${root}/node_modules/moduleB`;
        const moduleALink = `${moduleB}/node_modules/moduleA`;
        const moduleBLink = `${moduleA}/node_modules/moduleB`;

        fs.mkdirSync(`${moduleA}/node_modules`, { recursive: true });
        fs.mkdirSync(`${moduleB}/node_modules`, { recursive: true });
        fs.symlinkSync('../../moduleA', moduleALink);
        fs.symlinkSync('../../moduleB', moduleBLink);
        fs.writeFileSync(`${root}/index.cjs`, 'module.exports = require("moduleA");');
        fs.writeFileSync(`${moduleA}/index.js`, 'module.exports = { b: require("moduleB") };');
        fs.writeFileSync(`${moduleB}/index.js`, 'module.exports = { a: require("moduleA") };');

        const require = createRequire(`${root}/index.cjs`);
        const obj = require(`${root}/index.cjs`);
        assert.ok(obj);
        assert.ok(obj.b);
        assert.ok(obj.b.a);
        assert.ok(!obj.b.a.b);

        const cacheKeys = Object.keys(require.cache).filter((key) => key.startsWith(root));
        assert.strictEqual(cacheKeys.some((key) => key.includes('/moduleA/node_modules/moduleB/')), false);
        assert.strictEqual(cacheKeys.some((key) => key.includes('/moduleB/node_modules/moduleA/')), false);

        return true;
    } catch (error) {
        console.error(error);
        throw error;
    }
};

export const testEsmSymlinkModuleIdentity = async () => {
    try {
        const root = '/esm-symlink-identity-app';
        fs.mkdirSync(root, { recursive: true });
        fs.writeFileSync(`${root}/real.mjs`, 'export const url = import.meta.url; export default [];');
        try {
            fs.symlinkSync('real.mjs', `${root}/link.mjs`);
        } catch (error) {
            if (!error || error.code !== 'EEXIST') {
                throw error;
            }
        }

        const real = await import(`${root}/real.mjs`);
        const linked = await import(`${root}/link.mjs`);
        const linkedByUrl = await import(pathToFileURL(`${root}/link.mjs`).href);
        assert.strictEqual(linked.default, real.default);
        assert.strictEqual(linked.url, real.url);
        assert.strictEqual(linkedByUrl.default, real.default);
        assert.strictEqual(linkedByUrl.url, real.url);

        fs.mkdirSync(`${root}/packages/pkg`, { recursive: true });
        fs.mkdirSync(`${root}/app/node_modules`, { recursive: true });
        fs.writeFileSync(`${root}/packages/pkg/package.json`, JSON.stringify({
            type: 'module',
            exports: './index.mjs',
        }));
        fs.writeFileSync(`${root}/packages/pkg/index.mjs`, 'export const url = import.meta.url; export default [];');
        fs.writeFileSync(`${root}/app/entry.mjs`, "export default await import('pkg');");
        try {
            fs.symlinkSync('../../packages/pkg', `${root}/app/node_modules/pkg`, 'dir');
        } catch (error) {
            if (!error || error.code !== 'EEXIST') {
                throw error;
            }
        }
        const directPackage = await import(`${root}/packages/pkg/index.mjs`);
        const packageThroughSymlink = (await import(`${root}/app/entry.mjs`)).default;
        assert.strictEqual(packageThroughSymlink.default, directPackage.default);
        assert.strictEqual(packageThroughSymlink.url, directPackage.url);

        const preserveRoot = '/esm-symlink-preserve-app';
        fs.mkdirSync(`${preserveRoot}/packages/preserve-pkg`, { recursive: true });
        fs.mkdirSync(`${preserveRoot}/app/node_modules`, { recursive: true });
        fs.writeFileSync(`${preserveRoot}/packages/preserve-pkg/package.json`, JSON.stringify({
            type: 'module',
            exports: './index.mjs',
        }));
        fs.writeFileSync(
            `${preserveRoot}/packages/preserve-pkg/index.mjs`,
            "import childUrl from './child.mjs'; export { childUrl }; export const url = import.meta.url; export default [];",
        );
        fs.writeFileSync(`${preserveRoot}/packages/preserve-pkg/child.mjs`, 'export default import.meta.url;');
        fs.writeFileSync(`${preserveRoot}/app/entry.mjs`, "export default await import('preserve-pkg');");
        try {
            fs.symlinkSync('../../packages/preserve-pkg', `${preserveRoot}/app/node_modules/preserve-pkg`, 'dir');
        } catch (error) {
            if (!error || error.code !== 'EEXIST') {
                throw error;
            }
        }
        const originalExecArgv = process.execArgv.slice();
        try {
            process.execArgv.push('--preserve-symlinks');
            const directPreservePackage = await import(`${preserveRoot}/packages/preserve-pkg/index.mjs`);
            const preservedPackageThroughSymlink = (await import(`${preserveRoot}/app/entry.mjs`)).default;
            assert.notStrictEqual(preservedPackageThroughSymlink.default, directPreservePackage.default);
            assert.strictEqual(
                preservedPackageThroughSymlink.url,
                pathToFileURL(`${preserveRoot}/app/node_modules/preserve-pkg/index.mjs`).href,
            );
            assert.strictEqual(
                preservedPackageThroughSymlink.childUrl,
                pathToFileURL(`${preserveRoot}/app/node_modules/preserve-pkg/child.mjs`).href,
            );
        } finally {
            process.execArgv.length = 0;
            for (const arg of originalExecArgv) {
                process.execArgv.push(arg);
            }
        }

        return true;
    } catch (error) {
        console.error(error);
        throw error;
    }
};

export const testCjsNodeModuleLoadingCompat = async () => {
    try {
        const moduleBuiltin = await import('node:module');
        const { createRequire } = moduleBuiltin;
        const root = '/cjs-node-module-loading-app';
        const require = createRequire(`${root}/entry.cjs`);
        fs.mkdirSync(root, { recursive: true });

        fs.writeFileSync(
            `${root}/module-instance.js`,
            [
                'module.exports = {',
                '  moduleIsInstance: module instanceof require("node:module"),',
                '  cacheIsInstance: require.cache[__filename] instanceof require("node:module"),',
                '  constructorIsModule: module.constructor === require("node:module"),',
                '  prototypeMarker: module.prototypeMarker,',
                '};',
            ].join('\n'),
        );
        moduleBuiltin.default.prototype.prototypeMarker = 'from-module-prototype';
        try {
            assert.deepStrictEqual(require(`${root}/module-instance.js`), {
                moduleIsInstance: true,
                cacheIsInstance: true,
                constructorIsModule: true,
                prototypeMarker: 'from-module-prototype',
            });
        } finally {
            delete moduleBuiltin.default.prototype.prototypeMarker;
        }

        const Module = moduleBuiltin.default;
        const hooksRoot = `${root}/public-hooks`;
        fs.mkdirSync(hooksRoot, { recursive: true });
        fs.writeFileSync(`${hooksRoot}/child.cjs`, 'module.exports = { value: "original" };');
        fs.writeFileSync(`${hooksRoot}/implicit.js`, 'module.exports = { format: "implicit" };');
        fs.writeFileSync(`${hooksRoot}/pass-through-esm.js`, 'export const value = 7;');
        fs.writeFileSync(`${hooksRoot}/rewritten-esm.js`, 'module.exports = { value: "commonjs" };');
        fs.writeFileSync(`${hooksRoot}/explicit-commonjs-format.js`, 'export default 10;');
        fs.writeFileSync(`${hooksRoot}/explicit-module-format.js`, 'module.exports = { value: "commonjs" };');
        fs.writeFileSync(`${hooksRoot}/runtime-syntax.js`, 'JSON.parse("{");');
        fs.writeFileSync(`${hooksRoot}/runtime-normalization.js`, 'throw new Error("return not in a function");');
        fs.mkdirSync(`${hooksRoot}/explicit-commonjs`, { recursive: true });
        fs.writeFileSync(
            `${hooksRoot}/explicit-commonjs/package.json`,
            JSON.stringify({ type: 'commonjs' }),
        );
        fs.writeFileSync(
            `${hooksRoot}/explicit-commonjs/entry.js`,
            'module.exports = { format: "commonjs" };',
        );
        fs.writeFileSync(`${hooksRoot}/instance.cjs`, 'module.exports = { instance: true };');
        fs.writeFileSync(
            `${hooksRoot}/non-callable.cjs`,
            'module.require = null; require("./child.cjs");',
        );
        fs.writeFileSync(`${hooksRoot}/retry.cjs`, 'module.exports = { retry: true };');
        fs.writeFileSync(`${hooksRoot}/cycle-a.cjs`, [
            'exports.phase = "a-start";',
            'const b = require("./cycle-b.cjs");',
            'exports.seen = b.seen;',
            'exports.phase = "a-done";',
        ].join('\n'));
        fs.writeFileSync(`${hooksRoot}/cycle-b.cjs`, [
            'exports.seen = require("./cycle-a.cjs").phase;',
        ].join('\n'));
        fs.writeFileSync(`${hooksRoot}/custom.hook`, 'module.exports = { custom: true };');
        fs.writeFileSync(`${hooksRoot}/entry.cjs`, [
            'const inheritedRequire = module.require;',
            'module.require = function(request) {',
            '  if (request === "./instance.cjs") globalThis.__cjsInstanceRequireCalls = (globalThis.__cjsInstanceRequireCalls || 0) + 1;',
            '  return inheritedRequire.call(this, request);',
            '};',
            'exports.child = require("./child.cjs");',
            'exports.childAgain = require("./child.cjs");',
            'exports.implicit = require("./implicit.js");',
            'exports.explicitCommonJs = require("./explicit-commonjs/entry.js");',
            'exports.instance = require("./instance.cjs");',
            'exports.virtual = require("virtual:public-hook");',
            'try { require("virtual:public-hook-error"); } catch (error) { exports.virtualError = error.message; }',
            'try { require("./retry.cjs"); } catch (error) { exports.retryError = error.message; }',
            'exports.retry = require("./retry.cjs");',
            'exports.cycle = require("./cycle-a.cjs");',
            'exports.custom = require("./custom.hook");',
            'exports.module = module;',
        ].join('\n'));

        const originalPrototypeRequire = Module.prototype.require;
        const originalLoad = Module._load;
        const originalCompile = Module.prototype._compile;
        const originalHookExtension = require.extensions['.hook'];
        const hookEvents = [];
        const requireHookCalls = [];
        const loadHookCalls = [];
        const compileHookCalls = [];
        const compileHookThrows = [];
        const runtimeErrorsFromHook = Object.create(null);
        let retryCompileCalls = 0;
        try {
            Module.prototype.require = function(request) {
                if (typeof request === 'string' && (request.includes('public-hooks') || request.startsWith('./') || request.startsWith('virtual:public-hook'))) {
                    hookEvents.push(`require:${request}`);
                    requireHookCalls.push({
                        request,
                        receiver: this,
                        receiverIsModule: this instanceof Module,
                        argumentCount: arguments.length,
                    });
                }
                return originalPrototypeRequire.apply(this, arguments);
            };
            Module._load = function(request, parent, isMain) {
                if (typeof request === 'string' && (request.includes('public-hooks') || request.startsWith('./') || request.startsWith('virtual:public-hook'))) {
                    hookEvents.push(`load:${request}`);
                    loadHookCalls.push({
                        request,
                        receiverIsModuleConstructor: this === Module,
                        parent,
                        parentIsModule: parent instanceof Module,
                        isMain,
                        argumentCount: arguments.length,
                    });
                }
                if (request === 'virtual:public-hook') return { intercepted: true };
                if (request === 'virtual:public-hook-error') throw new Error('public hook load error');
                return originalLoad.apply(this, arguments);
            };
            Module.prototype._compile = function(content, filename, format) {
                if (typeof filename === 'string' && filename.startsWith(hooksRoot)) {
                    hookEvents.push(`compile:${filename}`);
                    compileHookCalls.push({
                        filename,
                        receiver: this,
                        receiverIsModule: this instanceof Module,
                        format,
                        argumentCount: arguments.length,
                    });
                }
                if (filename === `${hooksRoot}/retry.cjs` && retryCompileCalls++ === 0) {
                    throw new Error('public hook compile error');
                }
                if (filename === `${hooksRoot}/child.cjs`) {
                    content = String(content).replace('"original"', '"instrumented"');
                }
                if (filename === `${hooksRoot}/rewritten-esm.js`) {
                    content = 'export default 9;';
                }
                if (filename === `${hooksRoot}/explicit-commonjs-format.js`) {
                    format = 'commonjs';
                }
                if (filename === `${hooksRoot}/explicit-module-format.js`) {
                    content = 'export default 11;';
                    format = 'module';
                }
                try {
                    return originalCompile.call(this, content, filename, format);
                } catch (error) {
                    if (filename === `${hooksRoot}/runtime-syntax.js` ||
                        filename === `${hooksRoot}/runtime-normalization.js`) {
                        runtimeErrorsFromHook[filename] = error;
                    }
                    compileHookThrows.push({ filename, name: error && error.name });
                    throw error;
                }
            };
            require.extensions['.hook'] = function(mod, filename) {
                mod._compile(fs.readFileSync(filename, 'utf8'), filename);
            };

            assert.strictEqual(require.resolve(`${hooksRoot}/child.cjs`), `${hooksRoot}/child.cjs`);
            assert.deepStrictEqual(hookEvents, []);

            const hooked = require(`${hooksRoot}/entry.cjs`);
            assert.deepStrictEqual(hooked.child, { value: 'instrumented' });
            assert.strictEqual(hooked.child, hooked.childAgain);
            assert.deepStrictEqual(hooked.implicit, { format: 'implicit' });
            assert.deepStrictEqual(hooked.explicitCommonJs, { format: 'commonjs' });
            assert.deepStrictEqual(hooked.instance, { instance: true });
            assert.strictEqual(globalThis.__cjsInstanceRequireCalls, 1);
            assert.throws(
                () => require(`${hooksRoot}/non-callable.cjs`),
                TypeError,
            );
            assert.deepStrictEqual(hooked.virtual, { intercepted: true });
            assert.strictEqual(hooked.virtualError, 'public hook load error');
            assert.strictEqual(hooked.retryError, 'public hook compile error');
            assert.deepStrictEqual(hooked.retry, { retry: true });
            assert.strictEqual(retryCompileCalls, 2);
            assert.deepStrictEqual(hooked.cycle, { phase: 'a-done', seen: 'a-start' });
            assert.deepStrictEqual(hooked.custom, { custom: true });
            assert.strictEqual(require(`${hooksRoot}/pass-through-esm.js`).value, 7);
            const rewrittenEsm = require(`${hooksRoot}/rewritten-esm.js`);
            assert.strictEqual(rewrittenEsm.__esModule, true);
            assert.strictEqual(rewrittenEsm.default, 9);
            assert.throws(
                () => require(`${hooksRoot}/explicit-commonjs-format.js`),
                SyntaxError,
            );
            const explicitModule = require(`${hooksRoot}/explicit-module-format.js`);
            assert.strictEqual(explicitModule.__esModule, true);
            assert.strictEqual(explicitModule.default, 11);
            let runtimeSyntaxError;
            try {
                require(`${hooksRoot}/runtime-syntax.js`);
            } catch (error) {
                runtimeSyntaxError = error;
            }
            assert(runtimeSyntaxError instanceof SyntaxError);
            assert.strictEqual(
                runtimeSyntaxError,
                runtimeErrorsFromHook[`${hooksRoot}/runtime-syntax.js`],
            );
            let runtimeNormalizationError;
            try {
                require(`${hooksRoot}/runtime-normalization.js`);
            } catch (error) {
                runtimeNormalizationError = error;
            }
            assert(runtimeNormalizationError instanceof Error);
            assert.strictEqual(runtimeNormalizationError.name, 'Error');
            assert.strictEqual(runtimeNormalizationError.message, 'return not in a function');
            assert.strictEqual(
                runtimeNormalizationError,
                runtimeErrorsFromHook[`${hooksRoot}/runtime-normalization.js`],
            );
            assert.deepStrictEqual(compileHookThrows, [
                { filename: `${hooksRoot}/non-callable.cjs`, name: 'TypeError' },
                { filename: `${hooksRoot}/explicit-commonjs-format.js`, name: 'SyntaxError' },
                { filename: `${hooksRoot}/runtime-syntax.js`, name: 'SyntaxError' },
                { filename: `${hooksRoot}/runtime-normalization.js`, name: 'Error' },
            ]);
            assert.strictEqual(
                hooked.module.children.filter((child) => child.filename === `${hooksRoot}/retry.cjs`).length,
                1,
            );

            assert.deepStrictEqual(
                hookEvents.filter((event) => event === 'require:./child.cjs' ||
                    event === 'load:./child.cjs' ||
                    event === `compile:${hooksRoot}/child.cjs`),
                [
                    'require:./child.cjs',
                    'load:./child.cjs',
                    `compile:${hooksRoot}/child.cjs`,
                    'require:./child.cjs',
                    'load:./child.cjs',
                ],
            );
            assert.strictEqual(
                hookEvents.filter((event) => event === `compile:${hooksRoot}/cycle-a.cjs`).length,
                1,
            );
            assert.strictEqual(
                hookEvents.filter((event) => event === `compile:${hooksRoot}/cycle-b.cjs`).length,
                1,
            );
            assert.strictEqual(
                hookEvents.filter((event) => event === `compile:${hooksRoot}/custom.hook`).length,
                1,
            );
            hookEvents.length = 0;
            assert.strictEqual(require(`${hooksRoot}/entry.cjs`), hooked);
            assert.deepStrictEqual(hookEvents, [
                `require:${hooksRoot}/entry.cjs`,
                `load:${hooksRoot}/entry.cjs`,
            ]);
            hookEvents.length = 0;
            const explicitCreateRequire = createRequire(`${hooksRoot}/create-require-entry.cjs`);
            assert.strictEqual(explicitCreateRequire(`${hooksRoot}/child.cjs`), hooked.child);
            assert.deepStrictEqual(hookEvents, [
                `require:${hooksRoot}/child.cjs`,
                `load:${hooksRoot}/child.cjs`,
            ]);
            assert(requireHookCalls.every((call) => call.receiverIsModule && call.argumentCount === 1));
            assert(loadHookCalls.every((call) =>
                call.receiverIsModuleConstructor &&
                call.parentIsModule &&
                call.isMain === false &&
                call.argumentCount === 3));
            assert(compileHookCalls
                .filter((call) => call.filename.endsWith('.cjs'))
                .every((call) =>
                    call.receiverIsModule &&
                    call.receiver.filename === call.filename &&
                    call.format === 'commonjs' &&
                    call.argumentCount === 3));
            const customCompileCall = compileHookCalls.find((call) => call.filename === `${hooksRoot}/custom.hook`);
            assert.strictEqual(customCompileCall.receiverIsModule, true);
            assert.strictEqual(customCompileCall.receiver.filename, customCompileCall.filename);
            assert.strictEqual(customCompileCall.format, undefined);
            assert.strictEqual(customCompileCall.argumentCount, 2);
            const implicitCompileCall = compileHookCalls.find((call) => call.filename === `${hooksRoot}/implicit.js`);
            assert.strictEqual(implicitCompileCall.format, undefined);
            assert.strictEqual(implicitCompileCall.argumentCount, 3);
            const explicitCommonJsCompileCall = compileHookCalls.find((call) =>
                call.filename === `${hooksRoot}/explicit-commonjs/entry.js`);
            assert.strictEqual(explicitCommonJsCompileCall.format, 'commonjs');
            assert.strictEqual(explicitCommonJsCompileCall.argumentCount, 3);
            const entryRequireCall = requireHookCalls.find((call) => call.request === `${hooksRoot}/entry.cjs`);
            const entryLoadCall = loadHookCalls.find((call) => call.request === `${hooksRoot}/entry.cjs`);
            assert.strictEqual(entryRequireCall.receiver.filename, `${root}/entry.cjs`);
            assert.strictEqual(entryLoadCall.parent, entryRequireCall.receiver);
            assert(requireHookCalls
                .filter((call) => call.request === './child.cjs')
                .every((call) => call.receiver === hooked.module));
            assert(loadHookCalls
                .filter((call) => call.request === './child.cjs')
                .every((call) => call.parent === hooked.module));
        } finally {
            Module.prototype.require = originalPrototypeRequire;
            Module._load = originalLoad;
            Module.prototype._compile = originalCompile;
            if (originalHookExtension === undefined) delete require.extensions['.hook'];
            else require.extensions['.hook'] = originalHookExtension;
            delete globalThis.__cjsInstanceRequireCalls;
        }

        fs.mkdirSync(`${root}/missing-main-with-index`, { recursive: true });
        fs.writeFileSync(`${root}/missing-main-with-index/package.json`, JSON.stringify({ main: 'missing.js' }));
        fs.writeFileSync(`${root}/missing-main-with-index/index.js`, 'module.exports = { ok: true };');
        assert.deepStrictEqual(require(`${root}/missing-main-with-index`), { ok: true });

        fs.mkdirSync(`${root}/missing-main-no-index`, { recursive: true });
        fs.writeFileSync(`${root}/missing-main-no-index/package.json`, JSON.stringify({ main: 'missing.js' }));
        assert.throws(() => require(`${root}/missing-main-no-index`), {
            code: 'MODULE_NOT_FOUND',
            path: `${root}/missing-main-no-index/package.json`,
            requestPath: `${root}/missing-main-no-index`,
        });

        require.extensions['.test'] = function(module, filename) {
            const content = fs.readFileSync(filename, 'utf8').replace('VALUE', 'module.exports.value');
            module._compile(content, filename);
        };
        fs.writeFileSync(`${root}/custom.test`, 'VALUE = 42;');
        assert.strictEqual(require(`${root}/custom`).value, 42);
        fs.mkdirSync(`${root}/node_modules/custom-ext-main`, { recursive: true });
        fs.writeFileSync(`${root}/node_modules/custom-ext-main/package.json`, JSON.stringify({ main: 'main' }));
        fs.writeFileSync(`${root}/node_modules/custom-ext-main/main.test`, 'VALUE = "main";');
        fs.mkdirSync(`${root}/node_modules/custom-ext-sub/subdir`, { recursive: true });
        fs.writeFileSync(`${root}/node_modules/custom-ext-sub/package.json`, JSON.stringify({}));
        fs.writeFileSync(`${root}/node_modules/custom-ext-sub/subdir/index.test`, 'VALUE = "subdir";');
        fs.mkdirSync(`${root}/node_modules/custom-ext-sub-main/subdir`, { recursive: true });
        fs.writeFileSync(`${root}/node_modules/custom-ext-sub-main/package.json`, JSON.stringify({}));
        fs.writeFileSync(`${root}/node_modules/custom-ext-sub-main/subdir/package.json`, JSON.stringify({ main: 'main' }));
        fs.writeFileSync(`${root}/node_modules/custom-ext-sub-main/subdir/main.test`, 'VALUE = "subdir-main";');
        fs.mkdirSync(`${root}/node_modules/custom-ext-index`, { recursive: true });
        fs.writeFileSync(`${root}/node_modules/custom-ext-index/package.json`, JSON.stringify({}));
        fs.writeFileSync(`${root}/node_modules/custom-ext-index/index.test`, 'VALUE = "index";');
        fs.mkdirSync(`${root}/node_modules/double-slash-sub/sub`, { recursive: true });
        fs.writeFileSync(`${root}/node_modules/double-slash-sub/package.json`, JSON.stringify({}));
        fs.writeFileSync(`${root}/node_modules/double-slash-sub/sub/index.test`, 'VALUE = "package-sub";');
        fs.mkdirSync('/sub', { recursive: true });
        fs.writeFileSync('/sub/index.test', 'VALUE = "escaped-root";');
        assert.strictEqual(require('custom-ext-main').value, 'main');
        assert.strictEqual(require('custom-ext-sub/subdir').value, 'subdir');
        assert.strictEqual(require('custom-ext-sub-main/subdir').value, 'subdir-main');
        assert.strictEqual(require('custom-ext-index').value, 'index');
        assert.strictEqual(require('double-slash-sub//sub').value, 'package-sub');
        require.extensions['.data'] = require.extensions['.json'];
        require.extensions['.jx'] = require.extensions['.js'];
        fs.mkdirSync(`${root}/node_modules/default-json-ext-main`, { recursive: true });
        fs.writeFileSync(`${root}/node_modules/default-json-ext-main/package.json`, JSON.stringify({ main: 'main' }));
        fs.writeFileSync(`${root}/node_modules/default-json-ext-main/main.data`, JSON.stringify({ value: 'json-alias' }));
        fs.mkdirSync(`${root}/node_modules/default-js-ext-main`, { recursive: true });
        fs.writeFileSync(`${root}/node_modules/default-js-ext-main/package.json`, JSON.stringify({ main: 'main' }));
        fs.writeFileSync(`${root}/node_modules/default-js-ext-main/main.jx`, 'module.exports = { value: "js-alias" };');
        assert.deepStrictEqual(require('default-json-ext-main'), { value: 'json-alias' });
        assert.deepStrictEqual(require('default-js-ext-main'), { value: 'js-alias' });
        const originalJsonExtension = require.extensions['.json'];
        const originalNodeExtension = require.extensions['.node'];
        try {
            require.extensions['.json'] = require.extensions['.js'];
            require.extensions['.node'] = require.extensions['.js'];
            fs.mkdirSync(`${root}/node_modules/reassigned-json-ext-main`, { recursive: true });
            fs.writeFileSync(`${root}/node_modules/reassigned-json-ext-main/package.json`, JSON.stringify({ main: 'main.json' }));
            fs.writeFileSync(`${root}/node_modules/reassigned-json-ext-main/main.json`, 'module.exports = { value: "json-as-js" };');
            fs.mkdirSync(`${root}/node_modules/reassigned-node-ext-main`, { recursive: true });
            fs.writeFileSync(`${root}/node_modules/reassigned-node-ext-main/package.json`, JSON.stringify({ main: 'main.node' }));
            fs.writeFileSync(`${root}/node_modules/reassigned-node-ext-main/main.node`, 'module.exports = { value: "node-as-js" };');
            assert.deepStrictEqual(require('reassigned-json-ext-main'), { value: 'json-as-js' });
            assert.deepStrictEqual(require('reassigned-node-ext-main'), { value: 'node-as-js' });
        } finally {
            require.extensions['.json'] = originalJsonExtension;
            require.extensions['.node'] = originalNodeExtension;
        }

        fs.mkdirSync(`${root}/parent/child/node_modules/target`, { recursive: true });
        fs.writeFileSync(`${root}/parent/child/node_modules/target/index.js`, 'module.exports = { from: "child" };');
        fs.writeFileSync(`${root}/parent/child/index.js`, 'exports.module = module; exports.loaded = require("target");');
        fs.writeFileSync(`${root}/parent/index.js`, [
            'const child = require("./child");',
            'module.exports = { fromModuleRequire: child.module.require("target"), fromChildRequire: child.loaded };',
        ].join('\n'));
        const parent = require(`${root}/parent`);
        assert.deepStrictEqual(parent.fromModuleRequire, { from: 'child' });
        assert.strictEqual(parent.fromModuleRequire, parent.fromChildRequire);

        fs.mkdirSync(`${root}/node_modules/no-exports-cjs/subdir`, { recursive: true });
        fs.mkdirSync(`${root}/node_modules/no-exports-cjs/empty-dir`, { recursive: true });
        fs.writeFileSync(`${root}/node_modules/no-exports-cjs/package.json`, JSON.stringify({ type: 'commonjs' }));
        fs.writeFileSync(`${root}/node_modules/no-exports-cjs/exact.js`, 'module.exports = { value: "exact" };');
        fs.writeFileSync(`${root}/node_modules/no-exports-cjs/no-ext.js`, 'module.exports = { value: "extension" };');
        fs.writeFileSync(`${root}/node_modules/no-exports-cjs/subdir/index.js`, 'module.exports = { value: "directory" };');
        fs.writeFileSync(`${root}/node_modules/no-exports-cjs/sp%20ce.js`, 'module.exports = { value: "encoded" };');
        fs.writeFileSync(`${root}/node_modules/no-exports-cjs/native.node`, 'not a native addon');
        fs.mkdirSync(`${root}/node_modules/exports-blocks-cjs`, { recursive: true });
        fs.writeFileSync(`${root}/node_modules/exports-blocks-cjs/package.json`, JSON.stringify({
            exports: './public.js',
        }));
        fs.writeFileSync(`${root}/node_modules/exports-blocks-cjs/public.js`, 'module.exports = { value: "public" };');
        fs.writeFileSync(`${root}/node_modules/exports-blocks-cjs/private.js`, 'module.exports = { value: "private" };');
        for (const [name, exportsValue] of [
            ['primitive-exports-false', false],
            ['primitive-exports-true', true],
            ['primitive-exports-number', 1],
            ['primitive-exports-null', null],
        ]) {
            fs.mkdirSync(`${root}/node_modules/${name}`, { recursive: true });
            fs.writeFileSync(`${root}/node_modules/${name}/package.json`, JSON.stringify({
                exports: exportsValue,
                main: 'main.cjs',
            }));
            fs.writeFileSync(`${root}/node_modules/${name}/main.cjs`, `module.exports = { value: ${JSON.stringify(name)} };`);
        }
        fs.writeFileSync(`${root}/primitive-entry.mjs`, [
            'import falseDefault from "primitive-exports-false";',
            'import trueDefault from "primitive-exports-true";',
            'import numberDefault from "primitive-exports-number";',
            'import nullDefault from "primitive-exports-null";',
            'export default [falseDefault, trueDefault, numberDefault, nullDefault];',
        ].join('\n'));
        fs.mkdirSync(`${root}/node_modules/native-main`, { recursive: true });
        fs.writeFileSync(`${root}/node_modules/native-main/package.json`, JSON.stringify({ main: 'addon' }));
        fs.writeFileSync(`${root}/node_modules/native-main/addon.node`, 'not a native addon');
        fs.mkdirSync(`${root}/node_modules/native-index`, { recursive: true });
        fs.writeFileSync(`${root}/node_modules/native-index/index.node`, 'not a native addon');
        assert.deepStrictEqual(require('no-exports-cjs/exact.js'), { value: 'exact' });
        assert.deepStrictEqual(require('no-exports-cjs/no-ext'), { value: 'extension' });
        assert.deepStrictEqual(require('no-exports-cjs/subdir'), { value: 'directory' });
        assert.deepStrictEqual(require('no-exports-cjs/sp%20ce.js'), { value: 'encoded' });
        assert.throws(() => require('no-exports-cjs/empty-dir'), { code: 'MODULE_NOT_FOUND' });
        assert.throws(() => require('no-exports-cjs/native'), { code: 'ERR_DLOPEN_FAILED', message: /native\.node/ });
        assert.deepStrictEqual(require('exports-blocks-cjs'), { value: 'public' });
        assert.throws(() => require('exports-blocks-cjs/private.js'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
        assert.deepStrictEqual(require('primitive-exports-false'), { value: 'primitive-exports-false' });
        assert.deepStrictEqual(require('primitive-exports-true'), { value: 'primitive-exports-true' });
        assert.deepStrictEqual(require('primitive-exports-number'), { value: 'primitive-exports-number' });
        assert.deepStrictEqual(require('primitive-exports-null'), { value: 'primitive-exports-null' });
        assert.deepStrictEqual((await import(`${root}/primitive-entry.mjs`)).default, [
            { value: 'primitive-exports-false' },
            { value: 'primitive-exports-true' },
            { value: 'primitive-exports-number' },
            { value: 'primitive-exports-null' },
        ]);
        assert.throws(() => require('native-main'), { code: 'ERR_DLOPEN_FAILED', message: /addon\.node/ });
        assert.throws(() => require('native-index'), { code: 'ERR_DLOPEN_FAILED', message: /index\.node/ });

        fs.writeFileSync(`${root}/bom.js`, '\uFEFFmodule.exports = 42;');
        fs.writeFileSync(`${root}/bom.json`, '\uFEFF42');
        fs.writeFileSync(`${root}/bom-shebang-shebang.js`, '\uFEFF#!shebang\n#!shebang\nmodule.exports = 1;');
        fs.writeFileSync(`${root}/shebang-bom.js`, '#!shebang\n\uFEFFmodule.exports = 42;');
        assert.strictEqual(require(`${root}/bom.js`), 42);
        assert.strictEqual(require(`${root}/bom.json`), 42);
        assert.throws(() => require(`${root}/bom-shebang-shebang.js`), { name: 'SyntaxError' });
        assert.strictEqual(require(`${root}/shebang-bom.js`), 42);

        require.extensions['.reg'] = require.extensions['.js'];
        fs.mkdirSync(`${root}/dir-index-reg`, { recursive: true });
        fs.writeFileSync(`${root}/dir-index-reg/index.reg`, 'exports.value = "index.reg";');
        assert.strictEqual(require(`${root}/dir-index-reg`).value, 'index.reg');

        const runMainFile = `${root}/public-run-main.cjs`;
        fs.writeFileSync(runMainFile, [
            'module.exports = {',
            '  id: module.id,',
            '  parent: module.parent,',
            '  requireMain: require.main === module,',
            '  processMain: process.mainModule === module,',
            '};',
        ].join('\n'));
        const originalArgv = process.argv.slice();
        const originalProcessMainModule = process.mainModule;
        const originalRunMainPrototypeRequire = Module.prototype.require;
        const originalRunMainLoad = Module._load;
        assert.strictEqual(require.main, undefined);
        assert.strictEqual(Module.require.main, undefined);
        assert.strictEqual(globalThis.require.main, undefined);
        assert.strictEqual(process.mainModule, undefined);
        let runMainRecord;
        let runMainPrototypeRequireCalls = 0;
        const runMainLoadCalls = [];
        try {
            process.argv[1] = runMainFile;
            Module.prototype.require = function() {
                runMainPrototypeRequireCalls++;
                return originalRunMainPrototypeRequire.apply(this, arguments);
            };
            Module._load = function(request, parent, isMain) {
                runMainLoadCalls.push({
                    request,
                    receiverIsModuleConstructor: this === Module,
                    parent,
                    isMain,
                    argumentCount: arguments.length,
                });
                return originalRunMainLoad.apply(this, arguments);
            };
            assert.strictEqual(Module.runMain(), undefined);
            assert.strictEqual(runMainPrototypeRequireCalls, 0);
            assert.deepStrictEqual(runMainLoadCalls, [{
                request: runMainFile,
                receiverIsModuleConstructor: true,
                parent: null,
                isMain: true,
                argumentCount: 3,
            }]);
            runMainRecord = process.mainModule;
            assert(runMainRecord);
            assert.strictEqual(Module.require.main, runMainRecord);
            assert.strictEqual(globalThis.require.main, runMainRecord);
            assert.deepStrictEqual(Module._cache[runMainFile].exports, {
                id: '.',
                parent: null,
                requireMain: true,
                processMain: true,
            });
        } finally {
            Module.prototype.require = originalRunMainPrototypeRequire;
            Module._load = originalRunMainLoad;
            delete Module._cache[runMainFile];
            const mainRecordToRestore = runMainRecord || process.mainModule;
            if (mainRecordToRestore) {
                Object.assign(mainRecordToRestore, {
                    id: '.',
                    filename: '/',
                    path: '/',
                    exports: {},
                    loaded: true,
                    parent: null,
                    children: [],
                });
                delete mainRecordToRestore.paths;
            }
            Module.require.main = undefined;
            process.argv = originalArgv;
            process.mainModule = originalProcessMainModule;
        }

        return true;
    } catch (error) {
        console.error(error);
        throw error;
    }
};

export const testCjsNestedDependencyCacheShape = async () => {
    try {
        const { createRequire } = await import('node:module');
        const root = '/cjs-nested-dependency-cache-app';

        fs.mkdirSync(`${root}/b/package`, { recursive: true });
        fs.writeFileSync(`${root}/b/package/index.js`, [
            'exports.hello = "world";',
        ].join('\n'));
        fs.writeFileSync(`${root}/b/d.js`, [
            'let value = "D";',
            'exports.D = function() { return value; };',
        ].join('\n'));
        fs.writeFileSync(`${root}/b/c.js`, [
            'const d = require("./d");',
            'const package = require("./package");',
            'if (package.hello !== "world") throw new Error("bad package");',
            'let value = "C";',
            'exports.SomeClass = function() {};',
            'exports.C = function() { return value; };',
            'exports.D = function() { return d.D(); };',
        ].join('\n'));
        fs.writeFileSync(`${root}/a.js`, [
            'const c = require("./b/c");',
            'let value = "A";',
            'exports.SomeClass = c.SomeClass;',
            'exports.A = function() { return value; };',
            'exports.C = function() { return c.C(); };',
            'exports.D = function() { return c.D(); };',
            'exports.number = 42;',
        ].join('\n'));

        const require = createRequire(`${root}/entry.cjs`);
        const withExtension = require(`${root}/a.js`);
        const withoutExtension = require(`${root}/a`);
        const c = require(`${root}/b/c`);
        const d = require(`${root}/b/d`);

        assert.strictEqual(withExtension, withoutExtension);
        assert.strictEqual(withExtension.number, 42);
        assert.strictEqual(withExtension.A(), 'A');
        assert.strictEqual(withExtension.C(), 'C');
        assert.strictEqual(withExtension.D(), 'D');
        assert.ok(new withExtension.SomeClass() instanceof c.SomeClass);
        assert.strictEqual(d.D(), 'D');

        const aCacheKeys = Object.keys(require.cache).filter((key) => key === `${root}/a.js`);
        assert.deepStrictEqual(aCacheKeys, [`${root}/a.js`]);

        return true;
    } catch (error) {
        console.error(error);
        throw error;
    }
};

export const testCjsModuleChildrenGraph = async () => {
    try {
        const { createRequire } = await import('node:module');
        const root = '/cjs-module-children-app';

        fs.mkdirSync(`${root}/nested`, { recursive: true });
        fs.writeFileSync(`${root}/nested/grandchild.js`, 'exports.name = "grandchild";');
        fs.writeFileSync(`${root}/nested/child.js`, [
            'exports.grandchild = require("./grandchild");',
            'exports.module = module;',
        ].join('\n'));
        fs.writeFileSync(`${root}/data.json`, JSON.stringify({ name: 'json' }));
        fs.writeFileSync(`${root}/custom.test`, 'module.exports.name = "custom";');
        fs.writeFileSync(`${root}/module-require-target.js`, 'exports.name = "module-require-target";');
        fs.writeFileSync(`${root}/throws.js`, 'throw new Error("failed child");');
        fs.writeFileSync(`${root}/native.node`, 'not a native module');
        fs.writeFileSync(`${root}/entry.js`, [
            'require.extensions[".test"] = function(mod, filename) {',
            '  mod._compile(require("fs").readFileSync(filename, "utf8"), filename);',
            '};',
            'exports.child = require("./nested/child");',
            'exports.childAgain = require("./nested/child");',
            'exports.json = require("./data.json");',
            'exports.custom = require("./custom.test");',
            'exports.moduleRequireTarget = module.require("./module-require-target");',
            'try { require("./throws"); } catch (err) { exports.throwCode = err.message; }',
            'try { require("./native.node"); } catch (err) { exports.nativeCode = err.code; }',
            'exports.module = module;',
        ].join('\n'));

        const require = createRequire(`${root}/main.cjs`);
        const entry = require(`${root}/entry.js`);
        assert.strictEqual(entry.child, entry.childAgain);
        assert.strictEqual(entry.child.grandchild.name, 'grandchild');
        assert.strictEqual(entry.json.name, 'json');
        assert.strictEqual(entry.custom.name, 'custom');
        assert.strictEqual(entry.moduleRequireTarget.name, 'module-require-target');
        assert.strictEqual(entry.throwCode, 'failed child');
        assert.strictEqual(entry.nativeCode, 'ERR_DLOPEN_FAILED');

        const childIds = entry.module.children.map((child) => child.filename);
        assert.deepStrictEqual(childIds, [
            `${root}/nested/child.js`,
            `${root}/data.json`,
            `${root}/custom.test`,
            `${root}/module-require-target.js`,
        ]);
        assert.strictEqual(childIds.includes(`${root}/throws.js`), false);
        assert.strictEqual(childIds.includes(`${root}/native.node`), false);
        assert.strictEqual(childIds.filter((filename) => filename === `${root}/nested/child.js`).length, 1);

        const nestedChildIds = entry.child.module.children.map((child) => child.filename);
        assert.deepStrictEqual(nestedChildIds, [`${root}/nested/grandchild.js`]);

        return true;
    } catch (error) {
        console.error(error);
        throw error;
    }
};

export const testEsmTemplateTopLevelAwaitDetection = async () => {
    const root = '/esm-template-top-level-await';
    const require = createRequire(`${root}/entry.cjs`);

    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(`${root}/after-template.js`, [
        "const banner = `${`don't`}`;",
        'await Promise.resolve();',
        'globalThis.__templateAfterAwait = banner;',
    ].join('\n'));
    fs.writeFileSync(`${root}/inside-template.mjs`, [
        'const value = `${await Promise.resolve(42)}`;',
        'globalThis.__templateInsideAwait = value;',
    ].join('\n'));

    assert.throws(() => require(`${root}/after-template.js`), {
        code: 'ERR_REQUIRE_ASYNC_MODULE',
    });
    assert.throws(() => require(`${root}/inside-template.mjs`), {
        code: 'ERR_REQUIRE_ASYNC_MODULE',
    });

    await import(`${root}/after-template.js`);
    await import(`${root}/inside-template.mjs`);
    assert.strictEqual(globalThis.__templateAfterAwait, "don't");
    assert.strictEqual(globalThis.__templateInsideAwait, '42');
    return true;
};
