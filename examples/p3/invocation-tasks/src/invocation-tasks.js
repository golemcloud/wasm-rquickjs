import { note, effect, handOver } from 'test:invocation-tasks/effects';
import * as TaskContext from 'wasm-rquickjs:task-context';

let resolveSignal;
let resumeTask;
let finalizerTarget;
const finalizers = new FinalizationRegistry(() => note('finalizer:ran'));
const signal = new Promise((resolve) => {
    resolveSignal = resolve;
});

export async function background(name, delayMs) {
    note(`${name}:sync`);
    Promise.resolve().then(() => note(`${name}:job`));
    queueMicrotask(() => note(`${name}:microtask`));
    process.nextTick(() => note(`${name}:tick`));
    setTimeout(() => {
        note(`${name}:timer`);
        Promise.resolve().then(() => note(`${name}:timer-job`));
    }, delayMs);
    for (let round = 0; round < 5; round++) {
        await effect(`${name}:effect-${round}`, delayMs);
        note(`${name}:after-await-${round}`);
    }
    return name;
}

export async function waitForSignal(name) {
    if (name === 'active') {
        const task = TaskContext.capture();
        resumeTask = () => TaskContext.enqueue(task, () => {
            note(`${name}:ran`);
            resolveSignal('callback');
            TaskContext.close(task);
        });
    }
    note(`${name}:waiting`);
    const sender = await signal;
    note(`${name}:continued-from-${sender}`);
    await Promise.resolve();
    note(`${name}:continued-job`);
    return `${name}:${sender}`;
}

export async function park(name) {
    const task = TaskContext.capture();
    if (!TaskContext.isCurrent(task)) throw new Error('capture lost the current task');
    if (name === 'species' || name === 'nested' || name === 'await') {
        TaskContext.close(task);
        const done = sender => note(`${name}:continued-from-${sender}`);
        const wait = async () => done(await signal);
        if (name === 'await') {
            void wait();
        } else {
            const marker = {};
            signal.constructor = { [Symbol.species]: function Species(executor) {
                if (name === 'nested') {
                    delete signal.constructor;
                    void wait();
                    throw marker;
                }
                const reason = Object.freeze(new Error('resolver failed'));
                process.once('unhandledRejection', () => note(`${name}:unexpected-rejection`));
                executor(() => {
                    note(`${name}:resolve`);
                    queueMicrotask(() => note(`${name}:next-job`));
                    throw reason;
                }, () => note(`${name}:unexpected-reject`));
                return marker;
            } };
            try {
                const result = signal.then(done);
                if (result !== marker || name === 'nested') throw new Error('wrong species result');
            } catch (error) {
                if (error !== marker || name !== 'nested') throw error;
            } finally {
                delete signal.constructor;
            }
        }
        return name;
    }
    if (name === 'throwing-scheduler') {
        process.once('uncaughtException', error => note(`${name}:error:${error.message}`));
        resumeTask = () => {
            TaskContext.enqueue(task, () => {
                note(`${name}:first`);
                throw new Error('scheduler callback failure');
            });
            TaskContext.enqueue(task, () => {
                note(`${name}:second`);
                TaskContext.close(task);
            });
        };
        return name;
    }
    resumeTask = () => TaskContext.enqueue(task, async () => {
        if (!TaskContext.isCurrent(task)) throw new Error('callback ran on the wrong task');
        note(`${name}:framework-current`);
        await effect(`${name}:framework-effect`, 0);
        TaskContext.close(task);
        TaskContext.close(task);
        try {
            TaskContext.enqueue(task, () => { throw new Error('closed task callback ran'); });
            throw new Error('closed task accepted work');
        } catch (error) {
            if (error.message !== 'task context is closed') throw error;
        }
        note(`${name}:framework-done`);
    });
    void signal.then(async sender => {
        note(`${name}:continued-from-${sender}`);
        await effect(`${name}:late-effect`, 0);
        note(`${name}:continued-job`);
    });
    return name;
}

export async function discardReaction(name) {
    if (name === 'incidental') {
        const marker = {};
        signal.constructor = { [Symbol.species]: function Species() {
            globalThis.incidental = new Promise(() => {});
            throw marker;
        } };
        try {
            signal.then(() => note('unexpected'));
            throw new Error('expected species error');
        } catch (error) {
            if (error !== marker) throw error;
        } finally {
            delete signal.constructor;
        }
        return name;
    }
    if (name === 'finalizer') {
        const target = { probe: globalThis.__wasm_rquickjs_new_gc_probe() };
        target.self = target;
        finalizerTarget = new WeakRef(target);
        finalizers.register(target, globalThis.__wasm_rquickjs_new_gc_probe());
        return name;
    }
    TaskContext.capture();
    const abandoned = new Promise(() => {});
    void abandoned.then(() => abandoned);
    return name;
}

export function resumeFramework() {
    resumeTask?.();
}

export async function sendSignal(name, delayMs) {
    if (name === 'enqueue') {
        resumeTask();
        note(`${name}:queued`);
        return await signal;
    }
    await effect(`${name}:effect`, delayMs);
    note(`${name}:send`);
    resolveSignal(name);
    await Promise.resolve();
    note(`${name}:sent`);
    return name;
}

export async function startTimer(name, delayMs) {
    setTimeout(() => {
        note(`${name}:timer`);
        Promise.resolve().then(() => note(`${name}:timer-job`));
    }, delayMs);
    note(`${name}:returning`);
    return name;
}

export const drained = { startTimer };

export async function quick(name) {
    if (name === 'inspect-gc') {
        note(`${name}:collected:${finalizerTarget.deref() === undefined}:drops:${globalThis.__wasm_rquickjs_gc_snapshot()[3]}`);
    }
    note(`${name}:quick`);
    return name;
}

export async function throwing(name, delayMs) {
    queueMicrotask(() => {
        throw new Error(`${name} microtask failure`);
    });
    setTimeout(() => {
        throw new Error(`${name} timer failure`);
    }, delayMs);
    Promise.resolve().then(() => note(`${name}:after-microtask`));
    setTimeout(() => note(`${name}:later-timer`), delayMs * 2);
    await effect(`${name}:effect`, delayMs);
    note(`${name}:after-await`);
    return name;
}

export function syncTimer(name, delayMs) {
    note(`${name}:sync`);
    setTimeout(() => {
        note(`${name}:timer`);
        resolveSignal(name);
    }, delayMs);
}

export function syncHandOver(name, delayMs) {
    note(`${name}:sync`);
    async function* bytes() {
        for (let i = 1; i <= 3; i++) {
            await Promise.resolve();
            yield i;
        }
    }
    setTimeout(async () => {
        note(`${name}:timer`);
        await handOver(`${name}:stream`, bytes());
        note(`${name}:handed-over`);
    }, delayMs);
}

export async function contextFlow(name, value, delayMs) {
    const store = globalThis.__wasm_rquickjs_test_context_store;
    store.enable();
    store.set(value);
    await effect(`${name}:effect-1`, delayMs);
    note(`${name}:after-first:${store.get()}`);
    await effect(`${name}:effect-2`, delayMs);
    note(`${name}:after-second:${store.get()}`);
    return `${name}:${store.get()}`;
}
