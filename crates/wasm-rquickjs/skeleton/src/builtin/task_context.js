import { capture, is_current, enqueue as enqueueNative, close } from '__wasm_rquickjs_builtin/task_context_native';

export { capture, is_current as isCurrent, close };

export function enqueue(token, callback) {
    if (typeof callback !== 'function') throw new TypeError('callback must be a function');
    enqueueNative(token, () => {
        try {
            callback();
        } catch (error) {
            if (globalThis.__wasm_rquickjs_handleUncaughtError) {
                globalThis.__wasm_rquickjs_handleUncaughtError(error);
            } else {
                console.error(error);
            }
        }
    });
}
