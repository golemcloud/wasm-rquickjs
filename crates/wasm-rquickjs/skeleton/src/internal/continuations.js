((capture, close, intrinsicThen, isPromise, throwJobError) => {
    'use strict';
    const apply = Reflect.apply;
    const NativePromise = Promise;
    const species = Symbol.species;
    const withResolvers = Promise.withResolvers;
    const Invalid = TypeError;
    const pending = new WeakMap();
    const set = pending.set.bind(pending);
    const get = pending.get.bind(pending);
    const remove = pending.delete.bind(pending);
    // Run species construction outside the engine's parent-promise scope. A user
    // constructor can start its own await or create an unrelated promise and throw.
    Promise.prototype.then = {
        then(onFulfilled, onRejected) {
            if (!isPromise(this)) throw new Invalid('not a promise');
            const ctor = this.constructor;
            if (ctor !== undefined && (ctor === null || (typeof ctor !== 'object' && typeof ctor !== 'function'))) {
                throw new Invalid('invalid promise constructor');
            }
            const C = ctor === undefined ? NativePromise : (ctor[species] ?? NativePromise);
            if (C === NativePromise) {
                // The caller can keep the child alive after the source is collected.
                // Move its token to the handlers, whose lifetime follows the reaction.
                const child = intrinsicThen(this, value => {
                    close(task);
                    return typeof onFulfilled === 'function' ? onFulfilled(value) : value;
                }, error => {
                    close(task);
                    if (typeof onRejected === 'function') return onRejected(error);
                    throw error;
                });
                const task = get(child);
                remove(child);
                return child;
            }
            const { promise, resolve, reject } = apply(withResolvers, C, []);
            function run(handler, value, settle) {
                if (typeof handler === 'function') {
                    settle = resolve;
                    try { value = handler(value); }
                    catch (error) { settle = reject; value = error; }
                }
                // A resolver throw fails the job itself, not the private child.
                try { settle(value); }
                catch (error) { throwJobError(error); }
            }
            intrinsicThen(this, value => run(onFulfilled, value, resolve), error => run(onRejected, error, reject));
            return promise;
        }
    }.then;

    // Native await and intrinsicThen both emit INIT with a parent.
    return (child, parent) => {
        if (parent !== undefined) {
            set(child, capture());
        } else {
            const task = get(child);
            if (task) {
                remove(child);
                close(task);
            }
        }
    };
})
