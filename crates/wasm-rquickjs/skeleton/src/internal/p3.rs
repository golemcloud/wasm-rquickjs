//! Minimal WASI Preview 3 runtime spine for the generated rquickjs component.
//!
//! This module does NOT depend on `wstd`, `wasip2` pollables, or `block_on`. Exported WIT functions are generated as `async fn`s
//! that `.await` directly on the component-model async executor, and the single
//! shared `rquickjs::AsyncRuntime` is created once via an async init-once guard
//! (`ensure_initialized`) that is safe under concurrent exported calls.

use super::invocation::spawn_local;
use super::{format_caught_error, format_js_exception};
use futures::future::{AbortHandle, Abortable};
use rquickjs::function::{Args, Constructor, IntoArgs, This};
use rquickjs::promise::Promised;
use rquickjs::{
    AsyncContext, AsyncRuntime, CatchResultExt, Ctx, Error, Exception, Filter, FromJs, Function,
    IntoJs, Module, Object, Persistent, Promise, Value,
};
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::pin::Pin;
use std::rc::Rc;
use std::task::{Context as TaskContext, Poll, Wake};
use wit_bindgen_p3::rt::async_support::{FutureReader, FutureWriter, StreamReader, StreamWriter};

use super::runtime_services::{
    OwnedJsRuntime, RuntimeServices, initialize_builtin_wiring, initialize_dispose_symbols,
    initialize_exported_resource_id_map, run_process_turn_checkpoint,
};

/// Global key under which the `Symbol.dispose` value is published. Resource classes generated
/// for imported WIT resources read this global to wire `[Symbol.dispose]` onto their prototype,
/// so it must match the constant the generated resource code uses.
pub const DISPOSE_SYMBOL: &str = "__wasm_rquickjs_symbol_dispose";

/// Global object holding live *exported* resource instances, keyed by the stringified
/// monotonic resource id. Generated exported-resource code stores each constructed JS instance
/// here so the host-facing resource handle (which only carries the numeric id) can be mapped back
/// to the JS object.
pub const RESOURCE_TABLE_NAME: &str = "__wasm_rquickjs_resources";
/// WeakMap from exported JavaScript resource objects to their current native resource ids.
/// Keeping identity outside the resource object allows frozen and sealed instances.
pub const RESOURCE_ID_MAP_NAME: &str = "__wasm_rquickjs_resource_ids";

/// All Rust-side runtime state for the component. A single instance lives in
/// `STATE` and is shared across all (possibly concurrent) exported calls.
pub struct JsState {
    pub rt: AsyncRuntime,
    pub ctx: AsyncContext,
    pub exported_function_cache: RefCell<HashMap<&'static [&'static str], CachedExportedFunction>>,
    /// Ids of exported resource instances whose host handle has been dropped. Populated
    /// synchronously from the resource's `Drop` (which cannot `.await`) and drained at the start
    /// of the next JS entry point, where the corresponding entry is removed from the JS resource
    /// table. See [`enqueue_drop_js_resource`] / [`drain_pending_resource_drops`].
    pub pending_resource_drops: RefCell<Vec<usize>>,
    /// Runtime-level liveness lease for JavaScript producers feeding component futures/streams.
    /// Such producers can remain backpressured after the import or export that created them has
    /// produced its result, so the shared QuickJS scheduler must stay driven until they finish.
    writer_lease: RuntimeWriterLease,
}

pub struct CachedExportedFunction {
    function: Persistent<Function<'static>>,
    parent: Persistent<Object<'static>>,
    parameter_count: usize,
}

impl JsState {
    /// Create the runtime, context, resolvers and loaders. Does NOT evaluate any
    /// JavaScript, so it is safe to publish to `STATE` before `finish_init`.
    async fn new_base() -> Self {
        let OwnedJsRuntime { rt, ctx } = OwnedJsRuntime::new().await;
        AsyncContext::async_with(&ctx, async |ctx| {
            ctx.userdata::<RuntimeServices>()
                .expect("runtime services not initialized")
                .timers
                .component_owned
                .set(true);
            super::invocation::register_component_runtime(&ctx);
        })
        .await;

        Self {
            rt,
            ctx,
            exported_function_cache: RefCell::new(HashMap::new()),
            pending_resource_drops: RefCell::new(Vec::new()),
            writer_lease: RuntimeWriterLease::new(),
        }
    }

    /// Phase 2a: initialize engine builtins — dispose symbols and builtin wiring.
    /// Must run before user module code so bundled CJS-in-ESM shims see
    /// `globalThis.require`, `Buffer`, `process`, timers, and related globals.
    async fn init_engine(&self) {
        initialize_dispose_symbols(&self.ctx)
            .await
            .unwrap_or_else(|error| panic!("{error}"));
        super::runtime_services::with_component_context(&self.ctx, async |ctx| {
            super::promise_hook::track_continuations(&ctx).expect("install continuation tracking");
            // Table holding live exported resource instances (see `RESOURCE_TABLE_NAME`). Must exist
            // before any exported resource is constructed or any resource handle is lowered to JS.
            ctx.globals()
                .set(
                    RESOURCE_TABLE_NAME,
                    Object::new(ctx.clone()).expect("Failed to create the resource table object"),
                )
                .expect("Failed to initialize the exported resource table");
        })
        .await;
        Self::initialize_async_value_helpers(&self.ctx).await;
        initialize_builtin_wiring(&self.ctx)
            .await
            .unwrap_or_else(|error| panic!("{error}"));
        initialize_exported_resource_id_map(&self.ctx, RESOURCE_ID_MAP_NAME)
            .await
            .unwrap_or_else(|error| panic!("{error}"));
        // Use the sentinel-backed drain (not a plain `idle()`): a user module may schedule an
        // unref'd timer at top level (e.g. `setInterval(...).unref()`), which would keep a plain
        // `idle()` from ever returning.
        drain_and_idle(self).await;
    }

    pub(crate) async fn initialize_async_value_helpers(context: &AsyncContext) {
        super::runtime_services::with_component_context(context, async |ctx| {
            // Helpers used by the generated `future<T>`/`stream<T>` bridges. `make_async_iterable`
            // turns Rust-provided `pull()` and `close()` operations into a JS async-iterable;
            // `get_async_iterator` normalizes any (async or sync) iterable passed from JS into an
            // async iterator whose lifecycle operations always return promises.
            Module::evaluate(
                ctx.clone(),
                "__wasm_rquickjs_async_values",
                r#"
                globalThis.__wasm_rquickjs_make_async_iterable = function (pull, close) {
                    let closed = false;
                    let closePromise;
                    const closeOnce = function () {
                        closed = true;
                        if (closePromise === undefined) {
                            try {
                                closePromise = Promise.resolve(close());
                            } catch (error) {
                                closePromise = Promise.reject(error);
                            }
                        }
                        return closePromise;
                    };
                    return {
                        [Symbol.asyncIterator]() {
                            return {
                                next() {
                                    return closed
                                        ? Promise.resolve({ done: true, value: undefined })
                                        : pull();
                                },
                                async return(value) {
                                    await closeOnce();
                                    return { done: true, value };
                                },
                                async throw(reason) {
                                    await closeOnce();
                                    throw reason;
                                },
                            };
                        },
                    };
                };
                globalThis.__wasm_rquickjs_get_async_iterator = function (iterable) {
                    if (iterable != null && typeof iterable[Symbol.asyncIterator] === 'function') {
                        return iterable[Symbol.asyncIterator]();
                    }
                    if (iterable != null && typeof iterable[Symbol.iterator] === 'function') {
                        const it = iterable[Symbol.iterator]();
                        const continueFromSync = async function (result) {
                            if (result == null || typeof result !== 'object') {
                                throw new TypeError('stream sync iterator method did not return an object');
                            }
                            return {
                                done: Boolean(result.done),
                                value: await result.value,
                            };
                        };
                        return {
                            next() { return continueFromSync(it.next()); },
                            return(value) {
                                return typeof it.return === 'function'
                                    ? continueFromSync(it.return(value))
                                    : Promise.resolve({ done: true, value });
                            },
                            throw(reason) {
                                if (typeof it.throw === 'function') {
                                    return continueFromSync(it.throw(reason));
                                }
                                return Promise.reject(reason);
                            },
                        };
                    }
                    throw new TypeError('value provided for a component stream<T> is not (async) iterable');
                };
                globalThis.__wasm_rquickjs_close_async_iterator = async function (iterator) {
                    if (typeof iterator.return !== 'function') {
                        return;
                    }
                    const result = await iterator.return();
                    if (result == null || typeof result !== 'object') {
                        throw new TypeError('stream iterator return() did not resolve to an object');
                    }
                };
                // Drives a JS (async/sync) iterable `source` into a component stream, calling the
                // native `writeOne(item)` for each item and awaiting the promise it returns before
                // pulling the next one (backpressure). `writeOne` resolves to `false` when the
                // component reader hung up, which stops iteration. Runs as ordinary QuickJS jobs so
                // it never becomes a competing async runtime driver.
                globalThis.__wasm_rquickjs_drive_stream_param = async function (source, writeOne) {
                    const value = await source;
                    const iterator = globalThis.__wasm_rquickjs_get_async_iterator(value);
                    while (true) {
                        const result = await iterator.next();
                        if (result == null || typeof result !== 'object') {
                            throw new TypeError('stream iterator next() did not resolve to an object');
                        }
                        if (result.done) {
                            return;
                        }
                        // A sync iterable normalized into an async iterator can still yield
                        // promise-valued items; `for await` awaits each value, so do the same.
                        let keepGoing;
                        try {
                            keepGoing = await writeOne(await result.value);
                        } catch (error) {
                            // This is an abrupt failure while consuming an item, so mirror
                            // AsyncIteratorClose. Keep the payload/write error primary if cleanup
                            // also rejects. A rejection from next() itself is outside this block
                            // and must not call return().
                            try {
                                await globalThis.__wasm_rquickjs_close_async_iterator(iterator);
                            } catch (_cleanupError) {
                                // Preserve the primary consumption failure.
                            }
                            throw error;
                        }
                        if (!keepGoing) {
                            await globalThis.__wasm_rquickjs_close_async_iterator(iterator);
                            return;
                        }
                    }
                };
                "#,
            )
            .catch(&ctx)
            .unwrap_or_else(|e| panic!("Failed to evaluate async-value helpers:\n{}", format_caught_error(e)))
            .finish::<()>()
            .catch(&ctx)
            .unwrap_or_else(|e| panic!("Failed to finish async-value helpers:\n{}", format_caught_error(e)));

        })
        .await;
    }

    /// Phase 2b: import and evaluate the user module. Must run after
    /// `init_engine()`.
    async fn init_user_module(&self) {
        let sync = SYNC_ENTRY.get();
        super::runtime_services::with_component_context(&self.ctx, async |ctx| {
            let evaluation = Module::evaluate(
                ctx.clone(),
                "__wasm_rquickjs_init_entry",
                format!(
                    r#"
                    import * as userModule from '{}';
                    globalThis.userModule = userModule;
                    "#,
                    crate::JS_EXPORT_MODULE_NAME
                ),
            )
            .catch(&ctx)
            .unwrap_or_else(|e| {
                panic!(
                    "Failed to evaluate module initialization:\n{}",
                    format_caught_error(e)
                )
            });
            finish_module_promise(&ctx, evaluation, sync)
                .await
                .catch(&ctx)
                .unwrap_or_else(|e| {
                    panic!(
                        "Failed to finish module initialization:\n{}",
                        format_caught_error(e)
                    )
                });

            for (name, _) in crate::JS_ADDITIONAL_MODULES.iter() {
                if crate::internal::module_loading::is_reserved_embedded_module_name(name) {
                    continue;
                }
                let import = Module::import(&ctx, name.to_string())
                    .catch(&ctx)
                    .unwrap_or_else(|e| {
                        panic!(
                            "Failed to import user module {name}:\n{}",
                            format_caught_error(e)
                        )
                    });
                finish_module_promise(&ctx, import, sync)
                    .await
                    .catch(&ctx)
                    .unwrap_or_else(|e| {
                        panic!(
                            "Failed to finish importing user module {name}:\n{}",
                            format_caught_error(e)
                        )
                    });
            }
        })
        .await;
        // Use the sentinel-backed drain (not a plain `idle()`): a user module may schedule an
        // unref'd timer at top level (e.g. `setInterval(...).unref()`), which would keep a plain
        // `idle()` from ever returning.
        drain_and_idle(self).await;
    }

    /// Evaluate all JavaScript — dispose symbols, builtin wiring, user module
    /// import. Must run after `STATE` is published so re-entrant
    /// `get_js_state()` calls (for example timers scheduled during module init)
    /// find the already-published state instead of recursing.
    async fn finish_init(&self) {
        self.init_engine().await;
        self.init_user_module().await;
    }

    /// Refresh host-derived process state after restoring a Wizer snapshot.
    async fn refresh_process_env(state: &JsState) {
        let argv = wasip3::cli::environment::get_arguments();
        let env_vars: std::collections::HashMap<String, String> =
            wasip3::cli::environment::get_environment()
                .into_iter()
                .collect();

        super::runtime_services::with_component_context(&state.ctx, async |ctx| {
            let globals = ctx.globals();
            if globals.get::<_, rquickjs::Object>("process").is_ok() {
                let new_argv = rquickjs::Array::new(ctx.clone())
                    .expect("failed to create process.argv for Wizer restoration");
                for (i, arg) in argv.iter().enumerate() {
                    new_argv
                        .set(i, arg.as_str())
                        .expect("failed to populate process.argv for Wizer restoration");
                }

                let new_env = rquickjs::Object::new(ctx.clone())
                    .expect("failed to create process.env for Wizer restoration");
                for (key, value) in &env_vars {
                    new_env
                        .set(key.as_str(), value.as_str())
                        .expect("failed to populate process.env for Wizer restoration");
                }

                let refresh_process = ctx
                    .eval::<rquickjs::Function, &str>(
                        "((argv, env) => process[Symbol.for(\
                            '__wasm_rquickjs_refresh_process_state'\
                        )](argv, env))",
                    )
                    .expect("failed to load the Wizer process-state refresh hook");
                assert!(
                    refresh_process
                        .call::<_, bool>((new_argv, new_env))
                        .unwrap_or(false),
                    "failed to restore process state after Wizer pre-initialization"
                );
            }
        })
        .await;
    }
}

async fn finish_module_promise<'js>(
    ctx: &Ctx<'js>,
    promise: Promise<'js>,
    sync: bool,
) -> rquickjs::Result<()> {
    if !sync {
        return promise.into_future().await;
    }
    loop {
        match promise.finish() {
            // `finish` runs only QuickJS jobs. `process.nextTick` callbacks and the rejection
            // checkpoint need no host result, so run them before concluding that the module
            // waits for the host.
            Err(Error::WouldBlock) => {
                if !run_process_turn_checkpoint(ctx)? {
                    panic!(
                        "Module initialization is pending in a synchronous export; use an async export for startup that awaits host work"
                    )
                }
            }
            result => return result,
        }
    }
}

#[derive(Clone, Copy)]
enum InitState {
    NotStarted,
    InProgress,
    /// The runtime and the built-ins are ready, but no application module is loaded.
    WizerBaseInitialized,
    WizerPreInitialized,
    Done,
    Failed,
}

static mut STATE: Option<JsState> = None;
static mut INIT: InitState = InitState::NotStarted;

thread_local! {
    static SYNC_ENTRY: Cell<bool> = const { Cell::new(false) };
    static INIT_WAITERS: RefCell<BTreeMap<u64, futures::channel::oneshot::Sender<()>>> = const { RefCell::new(BTreeMap::new()) };
    static NEXT_INIT_WAITER: Cell<u64> = const { Cell::new(0) };
}

struct Initializing;

impl Initializing {
    fn begin() -> Self {
        unsafe { INIT = InitState::InProgress };
        Self
    }

    fn complete(self, state: InitState) {
        unsafe { INIT = state };
    }
}

impl Drop for Initializing {
    fn drop(&mut self) {
        // A dropped initializer cannot be restarted over partly evaluated JS.
        if matches!(unsafe { INIT }, InitState::InProgress) {
            unsafe { INIT = InitState::Failed };
        }
        for waiter in INIT_WAITERS.with_borrow_mut(std::mem::take).into_values() {
            let _ = waiter.send(());
        }
    }
}

/// A caller waiting for the initializer. Dropping it, also when the caller is cancelled while
/// initialization is still pending, unregisters its channel.
struct InitWaiter(u64);

impl InitWaiter {
    fn register(sender: futures::channel::oneshot::Sender<()>) -> Self {
        let id = NEXT_INIT_WAITER.get();
        NEXT_INIT_WAITER.set(id + 1);
        INIT_WAITERS.with_borrow_mut(|waiters| waiters.insert(id, sender));
        Self(id)
    }
}

impl Drop for InitWaiter {
    fn drop(&mut self) {
        INIT_WAITERS.with_borrow_mut(|waiters| waiters.remove(&self.0));
    }
}

/// Async init-once for the shared runtime. Safe under concurrent exported calls:
/// the component is single-threaded and cooperatively scheduled, so the
/// `NotStarted -> InProgress` transition happens atomically between await points;
/// concurrent callers wait for the initializer to publish its terminal state.
#[allow(static_mut_refs)]
pub async fn ensure_initialized() -> &'static JsState {
    loop {
        match unsafe { INIT } {
            InitState::NotStarted => {
                let initializing = Initializing::begin();
                super::refresh_component_cwd();
                let state = super::invocation::as_runtime(JsState::new_base()).await;
                unsafe {
                    STATE = Some(state);
                }
                // Borrow the published state to evaluate JS. No `&mut STATE` is
                // taken across this await, so concurrent yielding callers are safe.
                super::invocation::as_runtime(unsafe { STATE.as_ref().unwrap() }.finish_init())
                    .await;
                super::invocation::finish(super::invocation::RUNTIME_OWNER);
                initializing.complete(InitState::Done);
                return unsafe { STATE.as_ref().unwrap() };
            }
            InitState::InProgress => {
                assert!(
                    !SYNC_ENTRY.get(),
                    "A synchronous export cannot wait for module initialization"
                );
                let (sender, receiver) = futures::channel::oneshot::channel();
                let waiter = InitWaiter::register(sender);
                let _ = receiver.await;
                drop(waiter);
            }
            InitState::WizerPreInitialized => {
                let initializing = Initializing::begin();
                // Fail closed before process refresh can invoke application JS.
                super::restore_runtime_state();
                let state = unsafe { STATE.as_ref().unwrap() };
                super::invocation::as_runtime(JsState::refresh_process_env(state)).await;
                super::invocation::finish(super::invocation::RUNTIME_OWNER);
                initializing.complete(InitState::Done);
                return state;
            }
            InitState::WizerBaseInitialized => {
                panic!("Only the runtime base is initialized; no application module is loaded")
            }
            InitState::Done => {
                return unsafe { STATE.as_ref().unwrap() };
            }
            InitState::Failed => panic!("Module initialization did not complete"),
        }
    }
}

/// Returns the already-initialized shared state. Only valid to call after
/// `ensure_initialized().await` has completed (i.e. from within an exported call).
#[allow(static_mut_refs)]
pub fn get_js_state() -> &'static JsState {
    unsafe {
        STATE
            .as_ref()
            .expect("JsState accessed before initialization; this is a bug in the generated code")
    }
}

/// Liveness lease for JavaScript producers feeding component futures/streams, kept per
/// invocation. Such producers can remain backpressured after the import or export that created
/// them has produced its result, so the invocation's scheduler must stay driven until they finish.
/// Writer waiters by id, each keyed by the invocation whose writers it watches, or `None` for any
/// invocation's.
type WriterWaiters = RefCell<HashMap<usize, (Option<u64>, futures::channel::oneshot::Sender<()>)>>;

struct RuntimeWriterLease {
    active_writers: RefCell<HashMap<u64, usize>>,
    writer_generation: Cell<usize>,
    next_waiter_id: Cell<usize>,
    activation_waiters: WriterWaiters,
    inactivity_waiters: WriterWaiters,
}

impl RuntimeWriterLease {
    fn new() -> Self {
        Self {
            active_writers: RefCell::new(HashMap::new()),
            writer_generation: Cell::new(0),
            next_waiter_id: Cell::new(0),
            activation_waiters: RefCell::new(HashMap::new()),
            inactivity_waiters: RefCell::new(HashMap::new()),
        }
    }

    fn register_writer(&'static self) -> RuntimeWriterGuard {
        let owner = super::invocation::current();
        if !self.has_active_writers() {
            notify_waiters(&self.activation_waiters, Some(owner));
        }
        if !self.has_any_active_writers() {
            notify_waiters(&self.activation_waiters, None);
        }
        *self.active_writers.borrow_mut().entry(owner).or_default() += 1;
        self.writer_generation.set(
            self.writer_generation
                .get()
                .checked_add(1)
                .expect("runtime writer lease generation overflowed"),
        );
        RuntimeWriterGuard { lease: self, owner }
    }

    /// Whether the current invocation has active writers.
    fn has_active_writers(&self) -> bool {
        self.active_writers
            .borrow()
            .contains_key(&super::invocation::current())
    }

    /// Whether any invocation has active writers.
    fn has_any_active_writers(&self) -> bool {
        !self.active_writers.borrow().is_empty()
    }

    fn writer_generation(&self) -> usize {
        self.writer_generation.get()
    }

    fn add_waiter(
        &self,
        waiters: &WriterWaiters,
        key: Option<u64>,
    ) -> (usize, futures::channel::oneshot::Receiver<()>) {
        let waiter_id = self.next_waiter_id.get();
        self.next_waiter_id.set(
            waiter_id
                .checked_add(1)
                .expect("runtime writer waiter id overflowed"),
        );
        let (sender, receiver) = futures::channel::oneshot::channel();
        let previous = waiters.borrow_mut().insert(waiter_id, (key, sender));
        debug_assert!(previous.is_none());
        (waiter_id, receiver)
    }

    /// Waits until the current invocation, or with `any` any invocation, has an active writer;
    /// `None` when it already has one.
    fn wait_for_activation_if_inactive(&'static self, any: bool) -> Option<WriterActivationWaiter> {
        let key = if any {
            if self.has_any_active_writers() {
                return None;
            }
            None
        } else {
            if self.has_active_writers() {
                return None;
            }
            Some(super::invocation::current())
        };
        let (waiter_id, receiver) = self.add_waiter(&self.activation_waiters, key);
        Some(WriterActivationWaiter {
            lease: self,
            waiter_id,
            receiver,
        })
    }

    fn wait_for_inactivity_if_active(&'static self) -> Option<WriterInactivityWaiter> {
        if !self.has_active_writers() {
            return None;
        }
        let (waiter_id, receiver) =
            self.add_waiter(&self.inactivity_waiters, Some(super::invocation::current()));
        Some(WriterInactivityWaiter {
            lease: self,
            waiter_id,
            receiver,
        })
    }
}

/// Wakes the waiters with `key`.
fn notify_waiters(waiters: &WriterWaiters, key: Option<u64>) {
    let ids: Vec<usize> = waiters
        .borrow()
        .iter()
        .filter(|(_, (waiter_key, _))| *waiter_key == key)
        .map(|(id, _)| *id)
        .collect();
    for id in ids {
        if let Some((_, waiter)) = waiters.borrow_mut().remove(&id) {
            let _ = waiter.send(());
        }
    }
}

struct RuntimeWriterGuard {
    lease: &'static RuntimeWriterLease,
    owner: u64,
}

impl Drop for RuntimeWriterGuard {
    fn drop(&mut self) {
        let mut active_writers = self.lease.active_writers.borrow_mut();
        let count = active_writers
            .get_mut(&self.owner)
            .expect("runtime writer lease count missing");
        *count -= 1;
        if *count == 0 {
            active_writers.remove(&self.owner);
            drop(active_writers);
            notify_waiters(&self.lease.inactivity_waiters, Some(self.owner));
        }
    }
}

struct WriterActivationWaiter {
    lease: &'static RuntimeWriterLease,
    waiter_id: usize,
    receiver: futures::channel::oneshot::Receiver<()>,
}

impl Future for WriterActivationWaiter {
    type Output = ();

    fn poll(mut self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<Self::Output> {
        Pin::new(&mut self.receiver).poll(cx).map(|_| ())
    }
}

impl Drop for WriterActivationWaiter {
    fn drop(&mut self) {
        self.lease
            .activation_waiters
            .borrow_mut()
            .remove(&self.waiter_id);
    }
}

struct WriterInactivityWaiter {
    lease: &'static RuntimeWriterLease,
    waiter_id: usize,
    receiver: futures::channel::oneshot::Receiver<()>,
}

impl Future for WriterInactivityWaiter {
    type Output = ();

    fn poll(mut self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<Self::Output> {
        Pin::new(&mut self.receiver).poll(cx).map(|_| ())
    }
}

impl Drop for WriterInactivityWaiter {
    fn drop(&mut self) {
        self.lease
            .inactivity_waiters
            .borrow_mut()
            .remove(&self.waiter_id);
    }
}

/// RAII guard that keeps a persistent rquickjs scheduler driver (`AsyncRuntime::drive`) running on
/// the component-model async executor for the lifetime of an exported call.
///
/// The rquickjs scheduler (which holds `Promised` / `Ctx::spawn` tasks such as the `future<T>` /
/// `stream<T>` bridges and stream backpressure acknowledgements) is only advanced while some
/// `async_with!` (`WithFuture`) or the `DriveFuture` returned by `drive()` is actively polled. An
/// exported call parks inside `async_with!` awaiting the JS result promise; while parked it stops
/// driving the scheduler, so any scheduler task a JS job spawns after that point (typically a
/// `future<T>` / `stream<T>` produced or consumed by an imported async function) would never be
/// polled again — a cross-executor lost wakeup.
///
/// `DriveFuture` avoids this: it registers its waker with the runtime's spawner on every poll and
/// is re-woken whenever anything is spawned, so keeping one alive for the whole exported call means
/// the scheduler always makes progress. It is spawned as an independent wit-bindgen task (confined
/// to the current call's `FutureState`) and aborted when the guard is dropped so the call's task
/// set can drain once the export body — and any writer tasks it started — have finished.
struct DriveGuard(AbortHandle);

impl Drop for DriveGuard {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Spawns the persistent scheduler driver described on [`DriveGuard`] and returns the guard that
/// aborts it on drop. Must be called from within an exported call's async context (so the spawned
/// driver is polled within that call's `FutureState`).
async fn spawn_drive_guard(rt: &AsyncRuntime, ctx: &AsyncContext) -> DriveGuard {
    let hub = ctx
        .with(|ctx| {
            ctx.userdata::<RuntimeServices>()
                .expect("runtime services not initialized")
                .timers
                .wake_hub
                .clone()
        })
        .await;
    let (handle, registration) = AbortHandle::new_pair();
    let mut drive = Box::pin(Abortable::new(rt.drive(), registration));
    let owner = super::invocation::current();
    spawn_local(async move {
        // `Abortable` resolves to `Err(Aborted)` once the guard is dropped; the driver itself never
        // completes on its own while the runtime is alive. Each poll also adopts work that a
        // synchronous call left, which wakes every driver.
        let drive = futures::future::poll_fn(move |cx| {
            super::invocation::adopt_runtime_work(owner);
            drive.as_mut().poll(cx)
        });
        let _ = super::runtime_services::with_component_wake(drive, hub).await;
    });
    DriveGuard(handle)
}

/// Drains the current invocation's part of the JavaScript event loop.
///
/// An exported call's work can outlive its result: `setTimeout`/`setInterval`/`setImmediate`
/// callbacks, `queueMicrotask`/Promise jobs and `future<T>`/`stream<T>` writer tasks it merely
/// *scheduled*. This waits for the invocation's *ref'd* timers to finish, then aborts its
/// remaining *unref'd* timers (Node's event loop exits once only unref'd timers are left) so that
/// [`AsyncRuntime::idle`], which only considers the current invocation's jobs and futures, can
/// complete. Other invocations' work is neither run nor awaited.
///
/// `idle()` drives the runtime on its own, so this is also used during initialization, as the
/// runtime's own work, where no `DriveGuard` exists. After an exported call the invocation's
/// `DriveGuard` is additionally kept alive across this call, so any scheduler task started by the
/// invocation (`future<T>`/`stream<T>` writers) keeps being polled too.
async fn drain_and_idle(js_state: &JsState) {
    let mut drove_runtime = false;
    loop {
        let checkpoint_did_work = run_turn_checkpoint(js_state).await;
        if drove_runtime && !checkpoint_did_work {
            return;
        }
        drove_runtime = true;
        super::runtime_services::idle_component_runtime(&js_state.rt, &js_state.ctx).await;
    }
}

/// Schedule a component-owned timer without making its clock wait keep QuickJS idle pending.
pub(crate) fn spawn_component_timer(task: impl Future<Output = ()> + 'static) {
    spawn_local(task);
}

/// Resolves the internal `process._awaitRuntimeIdle()` promise from a component-executor task,
/// outside rquickjs's scheduler. This allows the ordinary export liveness boundary to drain every
/// other referenced task without the waiter keeping that boundary alive itself.
pub(crate) fn spawn_runtime_idle_waiter(
    resolve: Persistent<Function<'static>>,
    reject: Persistent<Function<'static>>,
) {
    spawn_local(async move {
        let js_state = get_js_state();
        drain_and_idle(js_state).await;
        super::runtime_services::with_component_context(&js_state.ctx, async |ctx| {
            let resolve = resolve
                .restore(&ctx)
                .expect("failed to restore runtime-idle resolve function");
            let reject = reject
                .restore(&ctx)
                .expect("failed to restore runtime-idle reject function");
            drop(reject);
            resolve
                .call::<_, ()>(((),))
                .expect("failed to resolve runtime-idle promise");
            run_process_turn_checkpoint(&ctx)
                .expect("failed to run process checkpoint after runtime-idle wait");
        })
        .await;
    });
}

async fn run_turn_checkpoint(js_state: &JsState) -> bool {
    super::runtime_services::with_component_context(&js_state.ctx, async |ctx| {
        run_process_turn_checkpoint(&ctx)
            .unwrap_or_else(|error| panic!("failed to run process turn checkpoint: {error}"))
    })
    .await
}

/// Drains the current invocation's work while detecting JavaScript producers that the invocation,
/// or with `any` any invocation, starts meanwhile. The second activation poll handles the case
/// where the final idle poll both creates a writer and completes; `select` polls its left-hand
/// idle future first and would otherwise report a false quiescence.
async fn drain_without_writer_activation(js_state: &'static JsState, any: bool) -> bool {
    let lease = &js_state.writer_lease;
    let Some(activation) = lease.wait_for_activation_if_inactive(any) else {
        return false;
    };
    let idle = Box::pin(drain_and_idle(js_state));
    match futures::future::select(idle, Box::pin(activation)).await {
        futures::future::Either::Left(((), activation)) => {
            matches!(
                futures::future::select(activation, futures::future::ready(())).await,
                futures::future::Either::Right(_)
            )
        }
        futures::future::Either::Right(((), _idle)) => false,
    }
}

/// Releases an invocation's scheduler driver only after the invocation's JavaScript producers have
/// finished and its work has reached quiescence.
async fn cleanup_retained_driver(js_state: &'static JsState, drive_guard: DriveGuard) {
    let lease = &js_state.writer_lease;

    loop {
        if let Some(inactivity) = lease.wait_for_inactivity_if_active() {
            inactivity.await;
        }
        if drain_without_writer_activation(js_state, false).await {
            break;
        }
    }
    drop(drive_guard);
}

/// Drains the work of the current invocation on its async exported call's task, before or after
/// the call returns its result (see `invocation::invocation`): its QuickJS jobs, scheduler
/// futures, `process.nextTick` callbacks, referenced timers, and the JavaScript producers that
/// feed component futures/streams it handed out.
///
/// The activation waiter closes the check-before-idle race: `drain_and_idle` can itself execute a
/// pending QuickJS job that creates a producer. If that happens, the idle attempt is dropped and
/// the scheduler driver is kept until the producers finish. If the producer also finishes before
/// the activation is observed, normal draining is retried.
pub(crate) async fn drain_invocation() {
    let js_state = ensure_initialized().await;
    let drive_guard = spawn_drive_guard(&js_state.rt, &js_state.ctx).await;
    loop {
        if js_state.writer_lease.has_active_writers() {
            cleanup_retained_driver(js_state, drive_guard).await;
            return;
        }
        if drain_without_writer_activation(js_state, false).await {
            return;
        }
    }
}

/// Retains a dormant task for reachable promise reactions and framework scheduling handles.
/// These do not count as ordinary event-loop work, so this wait runs only after the result.
/// Collection releases unreachable cycles before deciding whether to keep the task.
pub(crate) async fn drain_retained_work(owner: u64) {
    let js_state = ensure_initialized().await;
    let _drive_guard = spawn_drive_guard(&js_state.rt, &js_state.ctx).await;
    loop {
        let previous = super::invocation::work_change(owner);
        drain_invocation().await;
        js_state.rt.run_gc().await;
        // GC can enqueue finalizers. Drain their jobs and effects before deciding to retire.
        if run_turn_checkpoint(js_state).await {
            continue;
        }
        if !super::invocation::has_retained_work(owner) {
            return;
        }
        super::invocation::await_work_change(owner, previous).await;
    }
}

/// Drains the work of the current invocation before its async exported call returns, like
/// [`drain_invocation`], but returns `false` instead of waiting while any invocation has an active
/// JavaScript producer: it may feed a component future/stream that the host consumes only after
/// this or another call returns, and the host may wait for that before it lets this invocation's
/// work finish. It stops waiting as soon as any invocation starts one. The rest of the work then
/// drains after the return.
pub(crate) async fn drain_invocation_before_return() -> bool {
    let js_state = ensure_initialized().await;
    let _drive_guard = spawn_drive_guard(&js_state.rt, &js_state.ctx).await;
    loop {
        if js_state.writer_lease.has_any_active_writers() {
            return false;
        }
        if drain_without_writer_activation(js_state, true).await {
            return true;
        }
    }
}

/// Keeps the adopting invocation's scheduler running while its adopted work drains. Before the
/// return, stops waiting when any JavaScript producer activates: the host may only consume its
/// future/stream after the return. Returns whether the adopted work completed.
pub(crate) async fn await_adopted_work(
    future: impl Future<Output = ()>,
    before_return: bool,
) -> bool {
    let js_state = ensure_initialized().await;
    let _drive_guard = spawn_drive_guard(&js_state.rt, &js_state.ctx).await;
    if !before_return {
        future.await;
        return true;
    }
    let Some(activation) = js_state.writer_lease.wait_for_activation_if_inactive(true) else {
        return false;
    };
    matches!(
        futures::future::select(Box::pin(future), activation).await,
        futures::future::Either::Left(_)
    )
}

pub async fn call_js_export<A, R>(
    wit_package: &'static str,
    function_path: &'static [&'static str],
    args: A,
) -> R
where
    A: for<'js> IntoArgs<'js>,
    R: for<'js> FromJs<'js> + 'static,
{
    call_js_export_internal(wit_package, function_path, args, |a| a, |_, _| None, true).await
}

pub async fn call_js_export_returning_result<A, R, E>(
    wit_package: &'static str,
    function_path: &'static [&'static str],
    args: A,
) -> crate::wrappers::JsResult<R, E>
where
    A: for<'js> IntoArgs<'js>,
    R: for<'js> FromJs<'js> + 'static,
    E: for<'js> FromJs<'js> + 'static,
{
    call_js_export_internal(
        wit_package,
        function_path,
        args,
        |a| crate::wrappers::JsResult(Ok(a)),
        |ctx, value| {
            FromJs::from_js(ctx, value.clone())
                .ok()
                .map(|e| crate::wrappers::JsResult(Err(e)))
        },
        true,
    )
    .await
}

/// Synchronous variant of [`call_js_export`], used for a *synchronous* exported function or
/// resource static method. It is driven to completion by [`run_sync`] (`block_on`) from a
/// synchronous Guest trait method. If the JavaScript function returns a `Promise`, it is awaited
/// inside that `block_on`, which runs QuickJS jobs and scheduler tasks. A synchronous
/// component-model task cannot block on the host, so a promise that waits on timers or host I/O
/// traps ("cannot block a synchronous task before returning"); declare such functions as
/// `async func` in WIT.
pub async fn call_js_export_sync<A, R>(
    wit_package: &'static str,
    function_path: &'static [&'static str],
    args: A,
) -> R
where
    A: for<'js> IntoArgs<'js>,
    R: for<'js> FromJs<'js> + 'static,
{
    call_js_export_internal(wit_package, function_path, args, |a| a, |_, _| None, false).await
}

/// Synchronous, `result`-returning variant of [`call_js_export_returning_result`] for a
/// synchronous exported resource static method. See [`call_js_export_sync`] for the promise rule.
pub async fn call_js_export_sync_returning_result<A, R, E>(
    wit_package: &'static str,
    function_path: &'static [&'static str],
    args: A,
) -> crate::wrappers::JsResult<R, E>
where
    A: for<'js> IntoArgs<'js>,
    R: for<'js> FromJs<'js> + 'static,
    E: for<'js> FromJs<'js> + 'static,
{
    call_js_export_internal(
        wit_package,
        function_path,
        args,
        |a| crate::wrappers::JsResult(Ok(a)),
        |ctx, value| {
            FromJs::from_js(ctx, value.clone())
                .ok()
                .map(|e| crate::wrappers::JsResult(Err(e)))
        },
        false,
    )
    .await
}

async fn call_js_export_internal<A, R, FR, TME>(
    wit_package: &'static str,
    function_path: &'static [&'static str],
    args: A,
    map_result: impl Fn(R) -> FR,
    try_map_exception: TME,
    allow_async: bool,
) -> FR
where
    A: for<'js> IntoArgs<'js>,
    R: for<'js> FromJs<'js> + 'static,
    FR: 'static,
    TME: for<'js> Fn(&Ctx<'js>, &Value<'js>) -> Option<FR>,
{
    let js_state = ensure_initialized().await;
    // Keep the rquickjs scheduler driven for the whole call so `future<T>` / `stream<T>` bridges
    // (which live as scheduler tasks) make progress even while this call is parked awaiting the JS
    // result promise. Dropped (aborted) when this call returns.
    //
    // The synchronous path (`allow_async == false`, used for synchronous exports driven by
    // `block_on`) must NOT create a `DriveGuard`: a never-completing `rt.drive()` task spawned
    // inside a `block_on` would prevent it from returning. A returned promise is awaited inside
    // `with_component_context`, whose `async_with!` future drives the scheduler and pending jobs
    // itself.
    let drive_guard = if allow_async {
        Some(spawn_drive_guard(&js_state.rt, &js_state.ctx).await)
    } else {
        None
    };

    let result = super::runtime_services::with_component_context(&js_state.ctx, async |ctx| {
        super::custom_invocation_context::begin_root();
        drain_pending_resource_drops(&ctx);

        let (user_function, parent) =
            get_cached_js_export(js_state, &ctx, wit_package, function_path, args.num_args());

        let writer_generation = js_state.writer_lease.writer_generation();
        let result: Result<Value, Error> = call_with_this(ctx.clone(), user_function, parent, args);

        let result = match result {
            Err(Error::Exception) => {
                let exception = ctx.catch();
                if let Some(result) = try_map_exception(&ctx, &exception) {
                    result
                } else {
                    panic!("Exception during call of {fun}:\n{exception}", fun = function_path.join("."), exception = format_js_exception(&exception));
                }
            }
            Err(e) => {
                panic!("Error during call of {fun}:\n{e:?}", fun = function_path.join("."));
            }
            Ok(value) => {
                if value.is_promise() {
                    let promise: Promise = value.into_promise().unwrap();
                    let promise_future = promise.into_future::<Value>();

                    match promise_future.await {
                        Ok(value) => {
                            let result = R::from_js(&ctx, value);
                            map_result(result.unwrap_or_else(|err| panic!("Unexpected result value for exported function {path}: {err}", path = function_path.join("."))))
                        }
                        Err(e) => match e {
                            Error::Exception => {
                                let exception = ctx.catch();
                                if let Some(result) = try_map_exception(&ctx, &exception) {
                                    result
                                } else {
                                    panic!("Exception during awaiting call result for {function_path}:\n{exception}", function_path = function_path.join("."), exception = format_js_exception(&exception))
                                }
                            }
                            _ => panic!("Error during awaiting call result for {function_path}:\n{e:?}", function_path = function_path.join(".")),
                        },
                    }
                } else {
                    let result = R::from_js(&ctx, value);
                    map_result(result.unwrap_or_else(|err| panic!("Unexpected result value for exported function {path}: {err}", path = function_path.join("."))))
                }
            }
        };
        run_process_turn_checkpoint(&ctx)
            .unwrap_or_else(|error| panic!("failed to run process turn checkpoint: {error}"));
        super::custom_invocation_context::restore_root();
        let created_writer =
            !allow_async && js_state.writer_lease.writer_generation() != writer_generation;
        (result, created_writer)
    })
    .await;
    let (result, created_writer) = result;

    // An async call drains its invocation's work in `invocation::invocation`.
    drop(drive_guard);
    if created_writer {
        panic!(
            "A synchronous exported function created a component future/stream writer that is \
             still active. Declare the exported function as `async func` in WIT."
        );
    }
    result
}

// ---------------------------------------------------------------------------
// Exported WIT resources.
//
// In the component model a resource constructor and its *synchronous* methods/statics are lowered
// as synchronous core-wasm exports (they are NOT wrapped in `start_task`), so the generated Guest
// trait methods for them are ordinary `fn`s. They still need to enter the shared async QuickJS
// runtime, which is only reachable through `async_with!` (an `async` operation). The generated sync
// methods therefore drive the corresponding `async fn` helper below to completion with
// [`run_sync`] (`wit_bindgen`'s self-contained `block_on`). The synchronous helpers never spawn a
// persistent scheduler driver, which would keep `block_on` from returning. A sync-declared op
// whose JavaScript returns a `Promise` awaits it within that `block_on` (see
// [`call_js_export_sync`]).
//
// `async` WIT resource methods/statics are generated as `async fn`s that `.await` the async
// helpers directly (with a `DriveGuard`), exactly like freestanding async exports.
// ---------------------------------------------------------------------------

/// Drives `future` to completion synchronously using `wit-bindgen`'s self-contained `block_on`
/// (its own `FutureState`, no component-model context-local storage). Used by generated
/// synchronous exported-resource Guest methods (constructor, sync method, sync static), which
/// cannot be `async fn` but must call into the async QuickJS runtime.
pub fn run_sync<T: 'static>(future: impl Future<Output = T>) -> T {
    struct SyncEntry(bool);
    impl Drop for SyncEntry {
        fn drop(&mut self) {
            SYNC_ENTRY.set(self.0);
        }
    }
    let _sync = SyncEntry(SYNC_ENTRY.replace(true));
    wit_bindgen_p3::rt::async_support::block_on(future)
}

/// Initializes the runtime and the built-ins without reading any application source, and leaves
/// them quiescent. The resulting state depends only on the template.
#[allow(static_mut_refs)]
pub async fn wizer_initialize_base() {
    super::preinit::begin();
    let initializing = Initializing::begin();
    let state = JsState::new_base().await;
    unsafe {
        STATE = Some(state);
    }
    let state = unsafe { STATE.as_ref().unwrap() };
    state.init_engine().await;
    settle_for_snapshot(state).await;
    super::preinit::complete();
    initializing.complete(InitState::WizerBaseInitialized);
}

/// Evaluates the application on the initialized base, which it creates first unless the optimizer
/// restored one, and leaves the runtime quiescent for Wizer to snapshot.
#[allow(static_mut_refs)]
pub async fn wizer_initialize() {
    if !matches!(unsafe { INIT }, InitState::WizerBaseInitialized) {
        wizer_initialize_base().await;
    }
    super::preinit::begin();
    let initializing = Initializing::begin();
    let state = unsafe { STATE.as_ref().unwrap() };
    state.init_user_module().await;
    settle_for_snapshot(state).await;
    super::preinit::complete();
    initializing.complete(InitState::WizerPreInitialized);
}

async fn settle_for_snapshot(state: &JsState) {
    drain_and_idle(state).await;
    super::runtime_services::with_component_context(&state.ctx, async |ctx| {
        ctx.run_gc();
        ctx.run_gc();
    })
    .await;
    drain_and_idle(state).await;

    let timers_empty = super::runtime_services::with_component_context(&state.ctx, async |ctx| {
        ctx.userdata::<RuntimeServices>()
            .expect("runtime services not initialized")
            .timers
            .is_empty()
    })
    .await;
    assert!(timers_empty, "pending timers/tasks at snapshot time");
}

pub fn acquire_js_resource<'js>(ctx: &Ctx<'js>, resource: Object<'js>) -> rquickjs::Result<usize> {
    super::runtime_services::acquire_exported_resource(
        ctx,
        resource,
        RESOURCE_TABLE_NAME,
        RESOURCE_ID_MAP_NAME,
    )
}

/// Records that an exported resource instance's host handle has been dropped. Called from the
/// generated resource's synchronous `Drop`, which cannot `.await`; the JS-side removal happens
/// later in [`drain_pending_resource_drops`] at the next JS entry point.
pub fn enqueue_drop_js_resource(resource_id: usize) {
    get_js_state()
        .pending_resource_drops
        .borrow_mut()
        .push(resource_id);
}

/// Removes any exported resource instances whose host handle has been dropped from the JS resource
/// table, allowing them to be garbage-collected. Called at the start of every JS entry point while
/// the QuickJS context is held. The pending list is swapped out under a short borrow so no
/// `RefCell` borrow is held across the (synchronous) JS table mutations, and removing an id that is
/// no longer present is treated as a harmless no-op.
fn drain_pending_resource_drops(ctx: &Ctx<'_>) {
    let ids = {
        let mut pending = get_js_state().pending_resource_drops.borrow_mut();
        if pending.is_empty() {
            return;
        }
        std::mem::take(&mut *pending)
    };

    for id in ids {
        super::runtime_services::release_exported_resource(
            ctx,
            id,
            RESOURCE_TABLE_NAME,
            RESOURCE_ID_MAP_NAME,
        )
        .unwrap_or_else(|e| panic!("Failed to release resource {id}: {e:?}"));
    }
}

/// Constructs an exported resource instance by invoking its JavaScript class constructor, stores
/// the instance in the resource table keyed by a fresh id, and returns that id. Constructors are
/// always synchronous in the component model, so this never awaits a promise and never spawns a
/// scheduler driver; it is driven by [`run_sync`] from the generated synchronous constructor.
pub async fn call_js_resource_constructor<A>(
    wit_package: &'static str,
    resource_path: &'static [&'static str],
    args: A,
) -> usize
where
    A: for<'js> IntoArgs<'js>,
{
    let js_state = ensure_initialized().await;

    let (resource_id, created_writer) = super::runtime_services::with_component_context(&js_state.ctx, async |ctx| {
        super::custom_invocation_context::begin_root();
        drain_pending_resource_drops(&ctx);

        let module: Object = ctx.globals().get("userModule").expect("Failed to get userModule");
        let (constructor_obj, _parent): (Constructor, Object) = get_path(&module, resource_path)
            .unwrap_or_else(|| panic!("{}", dump_cannot_find_export("exported JS resource class", resource_path, &module, wit_package)));
        let constructor = constructor_obj
            .as_constructor()
            .unwrap_or_else(|| panic!("Expected export {path} to be a class with a constructor", path = resource_path.join(".")))
            .clone();

        let parameter_count = constructor_obj
            .get::<&str, usize>("length")
            .unwrap_or_else(|_| panic!("Failed to get parameter count of exported constructor {}", resource_path.join(".")));
        if parameter_count != args.num_args() {
            panic!(
                "The WIT specification defines {} parameters,\nbut the exported JavaScript constructor got {} parameters (exported constructor {} in WIT package {})",
                args.num_args(),
                parameter_count,
                resource_path.join("."),
                wit_package
            );
        }

        let writer_generation = js_state.writer_lease.writer_generation();
        let result: Result<Object, Error> = constructor.construct(args);
        let (resource_id, created_writer) = match result {
            Err(Error::Exception) => {
                let exception = ctx.catch();
                panic!("Exception during call of constructor {path}:\n{exception}", path = resource_path.join("."), exception = format_js_exception(&exception));
            }
            Err(e) => {
                panic!("Error during call of constructor {path}: {e:?}", path = resource_path.join("."));
            }
            Ok(resource) => {
                if js_state.writer_lease.writer_generation() != writer_generation {
                    (0, true)
                } else {
                    let resource_id = acquire_js_resource(&ctx, resource)
                        .expect("Failed to register resource instance");
                    let created_writer =
                        js_state.writer_lease.writer_generation() != writer_generation;
                    (resource_id, created_writer)
                }
            }
        };
        run_process_turn_checkpoint(&ctx)
            .unwrap_or_else(|error| panic!("failed to run process turn checkpoint: {error}"));
        super::custom_invocation_context::restore_root();
        let created_writer =
            created_writer || js_state.writer_lease.writer_generation() != writer_generation;
        if created_writer && resource_id != 0 {
            super::runtime_services::release_exported_resource(
                &ctx,
                resource_id,
                RESOURCE_TABLE_NAME,
                RESOURCE_ID_MAP_NAME,
            )
            .expect("Failed to release invalid synchronous constructor resource");
        }
        (resource_id, created_writer)
    })
    .await;

    if created_writer {
        panic!(
            "A synchronous exported resource constructor created a component future/stream \
             writer. Constructors cannot be asynchronous; move this work to an async static or \
             resource method."
        );
    }
    resource_id
}

/// Invokes an `async` method on an exported resource instance and awaits its result. Used by
/// generated `async fn` resource methods.
pub async fn call_js_resource_method<A, R>(
    wit_package: &'static str,
    resource_path: &'static [&'static str],
    resource_id: usize,
    name: &'static str,
    args: A,
) -> R
where
    A: for<'js> IntoArgs<'js>,
    R: for<'js> FromJs<'js> + 'static,
{
    call_js_resource_method_internal(
        wit_package,
        resource_path,
        resource_id,
        name,
        args,
        |a| a,
        |_, _| None,
        true,
    )
    .await
}

/// `result`-returning variant of [`call_js_resource_method`] for `async` resource methods.
pub async fn call_js_resource_method_returning_result<A, R, E>(
    wit_package: &'static str,
    resource_path: &'static [&'static str],
    resource_id: usize,
    name: &'static str,
    args: A,
) -> crate::wrappers::JsResult<R, E>
where
    A: for<'js> IntoArgs<'js>,
    R: for<'js> FromJs<'js> + 'static,
    E: for<'js> FromJs<'js> + 'static,
{
    call_js_resource_method_internal(
        wit_package,
        resource_path,
        resource_id,
        name,
        args,
        |a| crate::wrappers::JsResult(Ok(a)),
        |ctx, value| {
            FromJs::from_js(ctx, value.clone())
                .ok()
                .map(|e| crate::wrappers::JsResult(Err(e)))
        },
        true,
    )
    .await
}

/// Synchronous variant of [`call_js_resource_method`], used for a *synchronous* exported resource
/// method and driven by [`run_sync`]. A returned promise is awaited as described on
/// [`call_js_export_sync`].
pub async fn call_js_resource_method_sync<A, R>(
    wit_package: &'static str,
    resource_path: &'static [&'static str],
    resource_id: usize,
    name: &'static str,
    args: A,
) -> R
where
    A: for<'js> IntoArgs<'js>,
    R: for<'js> FromJs<'js> + 'static,
{
    call_js_resource_method_internal(
        wit_package,
        resource_path,
        resource_id,
        name,
        args,
        |a| a,
        |_, _| None,
        false,
    )
    .await
}

/// Synchronous, `result`-returning variant of [`call_js_resource_method_returning_result`] for a
/// synchronous exported resource method. See [`call_js_resource_method_sync`] for the promise rule.
pub async fn call_js_resource_method_sync_returning_result<A, R, E>(
    wit_package: &'static str,
    resource_path: &'static [&'static str],
    resource_id: usize,
    name: &'static str,
    args: A,
) -> crate::wrappers::JsResult<R, E>
where
    A: for<'js> IntoArgs<'js>,
    R: for<'js> FromJs<'js> + 'static,
    E: for<'js> FromJs<'js> + 'static,
{
    call_js_resource_method_internal(
        wit_package,
        resource_path,
        resource_id,
        name,
        args,
        |a| crate::wrappers::JsResult(Ok(a)),
        |ctx, value| {
            FromJs::from_js(ctx, value.clone())
                .ok()
                .map(|e| crate::wrappers::JsResult(Err(e)))
        },
        false,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn call_js_resource_method_internal<A, R, FR, TME>(
    wit_package: &'static str,
    resource_path: &'static [&'static str],
    resource_id: usize,
    name: &'static str,
    args: A,
    map_result: impl Fn(R) -> FR,
    try_map_exception: TME,
    allow_async: bool,
) -> FR
where
    A: for<'js> IntoArgs<'js>,
    R: for<'js> FromJs<'js> + 'static,
    FR: 'static,
    TME: for<'js> Fn(&Ctx<'js>, &Value<'js>) -> Option<FR>,
{
    let js_state = ensure_initialized().await;
    // See `call_js_export_internal`: the async path drives the scheduler for the whole call; the
    // synchronous path (driven by `block_on`) must not, so it never returns a `DriveGuard`.
    let drive_guard = if allow_async {
        Some(spawn_drive_guard(&js_state.rt, &js_state.ctx).await)
    } else {
        None
    };

    let result = super::runtime_services::with_component_context(&js_state.ctx, async |ctx| {
        super::custom_invocation_context::begin_root();
        drain_pending_resource_drops(&ctx);

        let resource_table: Object = ctx.globals().get(RESOURCE_TABLE_NAME)
            .expect("Failed to get the resource table");
        let resource_instance: Object = resource_table.get(resource_id.to_string())
            .unwrap_or_else(|_| panic!("Failed to get resource instance with id #{resource_id} of class {}", resource_path.join(".")));

        let method_obj: Object = resource_instance.get(name)
            .unwrap_or_else(|_| panic!("{}", dump_cannot_find_method(name, resource_path, &resource_instance, wit_package)));

        let method = method_obj.as_function()
            .unwrap_or_else(|| panic!("Expected method {name} to be a function in class {}", resource_path.join(".")))
            .clone();

        let parameter_count = method.get::<&str, usize>("length")
            .unwrap_or_else(|_| panic!("Failed to get parameter count of exported method {name} in class {}", resource_path.join(".")));
        if parameter_count != args.num_args() {
            panic!(
                "The WIT specification defines {} parameters,\nbut the exported JavaScript method got {} parameters (exported method {} of class {} representing a resource defined in WIT package {})",
                args.num_args(),
                parameter_count,
                name,
                resource_path.join("."),
                wit_package
            );
        }

        let writer_generation = js_state.writer_lease.writer_generation();
        let result: Result<Value, Error> = call_with_this(ctx.clone(), method, resource_instance, args);
        let result = match result {
            Err(Error::Exception) => {
                let exception = ctx.catch();
                if let Some(result) = try_map_exception(&ctx, &exception) {
                    result
                } else {
                    panic!("Exception during call of method {name} in {path}:\n{exception}", path = resource_path.join("."), exception = format_js_exception(&exception));
                }
            }
            Err(e) => {
                panic!("Error during call of method {name} in {path}:\n{e:?}", path = resource_path.join("."));
            }
            Ok(value) => {
                if value.is_promise() {
                    let promise: Promise = value.into_promise().unwrap();
                    match promise.into_future::<Value>().await {
                        Ok(value) => {
                            let result = R::from_js(&ctx, value);
                            map_result(result.unwrap_or_else(|err| panic!("Unexpected result value for method {name} in exported class {path}: {err}", path = resource_path.join("."))))
                        }
                        Err(Error::Exception) => {
                            let exception = ctx.catch();
                            if let Some(result) = try_map_exception(&ctx, &exception) {
                                result
                            } else {
                                panic!("Exception during awaiting call result of method {name} in {path}:\n{exception}", path = resource_path.join("."), exception = format_js_exception(&exception));
                            }
                        }
                        Err(e) => {
                            panic!("Error during awaiting call result of method {name} in {path}:\n{e:?}", path = resource_path.join("."));
                        }
                    }
                } else {
                    let result = R::from_js(&ctx, value);
                    map_result(result.unwrap_or_else(|err| panic!("Unexpected result value for method {name} in exported class {path}: {err}", path = resource_path.join("."))))
                }
            }
        };
        run_process_turn_checkpoint(&ctx)
            .unwrap_or_else(|error| panic!("failed to run process turn checkpoint: {error}"));
        super::custom_invocation_context::restore_root();
        let created_writer =
            !allow_async && js_state.writer_lease.writer_generation() != writer_generation;
        (result, created_writer)
    })
    .await;
    let (result, created_writer) = result;

    // An async call drains its invocation's work in `invocation::invocation`.
    drop(drive_guard);
    if created_writer {
        panic!(
            "A synchronous exported resource method created a component future/stream writer \
             that is still active. Declare the exported method as `async func` in WIT."
        );
    }
    result
}

fn dump_cannot_find_method(
    name: &str,
    resource_path: &[&str],
    class_instance: &Object,
    wit_package: &str,
) -> String {
    let mut panic_message = String::new();
    panic_message.push_str(&format!(
        "Cannot find method {name} in an instance of class {path} of WIT package {wit_package}",
        path = resource_path.join(".")
    ));
    if let Some(prototype) = class_instance.get_prototype() {
        panic_message.push_str("\nKeys in the instance's prototype:\n");
        let mut keys: Vec<String> = vec![];
        for key in prototype
            .own_keys(Filter::new().symbol().string().private())
            .flatten()
        {
            keys.push(key);
        }
        keys.sort();
        panic_message.push_str(&format!("  {}\n", keys.join(", ")));
    }
    panic_message.push_str(&format!(
        "\nTry adding a method `{name}() {{ ... }}` to class {path}\n",
        path = resource_path.join(".")
    ));
    panic_message
}

fn get_cached_js_export<'js>(
    js_state: &JsState,
    ctx: &Ctx<'js>,
    wit_package: &'static str,
    function_path: &'static [&'static str],
    expected_parameter_count: usize,
) -> (Function<'js>, Object<'js>) {
    if let Some((function, parent, parameter_count)) = js_state
        .exported_function_cache
        .borrow()
        .get(function_path)
        .map(|cached| {
            (
                cached.function.clone(),
                cached.parent.clone(),
                cached.parameter_count,
            )
        })
    {
        if parameter_count != expected_parameter_count {
            panic!(
                "The WIT specification defines {} parameters,\nbut the exported JavaScript function got {} parameters (exported function {} in WIT package {})",
                expected_parameter_count,
                parameter_count,
                function_path.join("."),
                wit_package
            );
        }

        let function = function
            .restore(ctx)
            .expect("Failed to restore cached exported JS function");
        let parent = parent
            .restore(ctx)
            .expect("Failed to restore cached exported JS function parent");
        return (function, parent);
    }

    let module: Object = ctx
        .globals()
        .get("userModule")
        .expect("Failed to get userModule");
    let (user_function_obj, parent): (Object, Object) = get_path(&module, function_path)
        .unwrap_or_else(|| {
            panic!(
                "{}",
                dump_cannot_find_export(
                    "exported JS function",
                    function_path,
                    &module,
                    wit_package
                )
            )
        });
    let user_function = user_function_obj
        .as_function()
        .unwrap_or_else(|| {
            panic!(
                "Expected export {} to be a function",
                function_path.join(".")
            )
        })
        .clone();

    let parameter_count = user_function_obj
        .get::<&str, usize>("length")
        .unwrap_or_else(|_| {
            panic!(
                "Failed to get parameter count of exported function {}",
                function_path.join(".")
            )
        });
    if parameter_count != expected_parameter_count {
        panic!(
            "The WIT specification defines {} parameters,\nbut the exported JavaScript function got {} parameters (exported function {} in WIT package {})",
            expected_parameter_count,
            parameter_count,
            function_path.join("."),
            wit_package
        );
    }

    js_state.exported_function_cache.borrow_mut().insert(
        function_path,
        CachedExportedFunction {
            function: Persistent::save(ctx, user_function.clone()),
            parent: Persistent::save(ctx, parent.clone()),
            parameter_count,
        },
    );

    (user_function, parent)
}

fn call_with_this<'js, A, R>(
    ctx: Ctx<'js>,
    function: Function<'js>,
    this: Object<'js>,
    args: A,
) -> rquickjs::Result<R>
where
    A: IntoArgs<'js>,
    R: FromJs<'js>,
{
    let num = args.num_args();
    let mut accum_args = Args::new(ctx.clone(), num + 1);
    accum_args.this(this)?;
    args.into_args(&mut accum_args)?;
    function.call_arg(accum_args)
}

fn get_path<'js, V: FromJs<'js>>(root: &Object<'js>, path: &[&str]) -> Option<(V, Object<'js>)> {
    let (head, tail) = path.split_first()?;
    if tail.is_empty() {
        root.get(*head).ok().map(|v| (v, root.clone()))
    } else {
        let next: Object<'js> = root.get(*head).ok()?;
        get_path(&next, tail)
    }
}

fn dump_cannot_find_export(
    what: &str,
    path: &[&str],
    module: &Object,
    wit_package: &str,
) -> String {
    let mut panic_message = String::new();
    panic_message.push_str(&format!(
        "Cannot find {what} {} of WIT package {wit_package}",
        path.join(".")
    ));
    panic_message.push_str("\nProvided exports:\n");
    let mut keys: Vec<String> = vec![];
    for key in module.keys().flatten() {
        keys.push(key);
    }
    keys.sort();
    panic_message.push_str(&format!("  {}\n", keys.join(", ")));

    if let [name] = path {
        panic_message.push_str(&format!(
            "\nTry adding an export `export const {name} = ...`\n"
        ));
    } else {
        let mut current_object = module.clone();
        for (i, segment) in path.iter().enumerate() {
            match current_object.get::<&str, Object>(*segment) {
                Ok(child) => current_object = child,
                Err(_) => {
                    if i == 0 {
                        panic_message.push_str(&format!(
                            "\nTry adding an export `export const {segment} = {{ ... }}`\n"
                        ));
                    } else {
                        let parent = path[..i].join(".");
                        panic_message.push_str(&format!("\nKeys in {parent}:\n"));
                        let mut keys: Vec<String> = current_object.keys().flatten().collect();
                        keys.sort();
                        panic_message.push_str(&format!("  {}\n", keys.join(", ")));
                        panic_message
                            .push_str(&format!("\nTry adding a field `{segment}` to {parent}\n"));
                    }
                    break;
                }
            }
        }
    }
    panic_message
}

// ---------------------------------------------------------------------------
// WASI Preview 3 `future<T>` / `stream<T>` bridge helpers.
//
// These support the generated code that maps component-model async values to and from
// JavaScript. A component `future<T>` is exposed to JS as a `Promise<T>` and a `stream<T>`
// as an async-iterable; conversely a JS `Promise`/async-iterable coming from JS is turned
// into a component future/stream. Values that must outlive the current exported/imported
// call (writers driven from JS) use `spawn_local` + `rquickjs::Persistent` so the background
// task keeps running on the component-model async executor after the initiating call returns.
// ---------------------------------------------------------------------------

fn normalize_js_promise<'js>(ctx: &Ctx<'js>, value: Value<'js>) -> rquickjs::Result<Value<'js>> {
    if value.is_promise() {
        return Ok(value);
    }
    match value.as_object() {
        Some(object) if object.get::<_, Value>("then")?.is_function() => {
            let resolve: Function = ctx.eval("(value) => Promise.resolve(value)")?;
            resolve.call((value,))
        }
        _ => Ok(value),
    }
}

/// Awaits a JavaScript value, transparently resolving it if it is a promise, and converts the
/// result to `R` without trapping so callers can perform required cleanup first.
async fn try_resolve_js_value<'js, R>(ctx: &Ctx<'js>, value: Value<'js>) -> Result<R, String>
where
    R: FromJs<'js>,
{
    let value = normalize_js_promise(ctx, value)
        .map_err(|error| format!("Failed to resolve a JavaScript async value: {error:?}"))?;
    if value.is_promise() {
        let promise: Promise = value
            .into_promise()
            .expect("value.is_promise() returned true but conversion to Promise failed");
        match promise.into_future::<R>().await {
            Ok(v) => Ok(v),
            Err(Error::Exception) => {
                let exception = ctx.catch();
                Err(format!(
                    "A JavaScript promise backing a component future/stream payload rejected:\n{}",
                    format_js_exception(&exception)
                ))
            }
            Err(e) => Err(format!(
                "Error awaiting a JavaScript promise for a component future/stream payload: {e:?}"
            )),
        }
    } else {
        R::from_js(ctx, value).map_err(|e| {
            format!(
                "Failed to convert a JavaScript value to a component future/stream payload: {e:?}"
            )
        })
    }
}

/// Awaits a JavaScript value, transparently resolving it if it is a promise, and converts the
/// result to `R`. Panics (traps) if the promise rejects or the value cannot be converted, since
/// `future<T>` has no error channel.
async fn resolve_js_value<'js, R>(ctx: &Ctx<'js>, value: Value<'js>) -> R
where
    R: FromJs<'js>,
{
    try_resolve_js_value(ctx, value)
        .await
        .unwrap_or_else(|error| panic!("{error}"))
}

/// Calls an exported JS function and returns its raw return value (a promise or a plain value)
/// as a `Persistent` handle, without awaiting it. Used by exported functions whose WIT return
/// type is `future<T>`/`stream<T>`: the returned value is resolved later by a background writer
/// task so the component can hand the async value back to the host immediately.
pub async fn call_js_export_raw<A>(
    wit_package: &'static str,
    function_path: &'static [&'static str],
    args: A,
) -> Persistent<Value<'static>>
where
    A: for<'js> IntoArgs<'js>,
{
    let js_state = ensure_initialized().await;
    // See `call_js_export_internal`: keep the rquickjs scheduler driven for the whole call. The
    // returned raw value's writer task (spawned by the caller) self-drives via its own `async_with!`
    // after this returns, so the guard only needs to cover the JS call itself.
    let _drive_guard = spawn_drive_guard(&js_state.rt, &js_state.ctx).await;

    let result = super::runtime_services::with_component_context(&js_state.ctx, async |ctx| {
        super::custom_invocation_context::begin_root();
        drain_pending_resource_drops(&ctx);

        let (user_function, parent) =
            get_cached_js_export(js_state, &ctx, wit_package, function_path, args.num_args());

        let result: Result<Value, Error> = call_with_this(ctx.clone(), user_function, parent, args);
        super::custom_invocation_context::restore_root();

        match result {
            Ok(value) => Persistent::save(&ctx, value),
            Err(Error::Exception) => {
                let exception = ctx.catch();
                panic!(
                    "Exception during call of {fun}:\n{exception}",
                    fun = function_path.join("."),
                    exception = format_js_exception(&exception)
                );
            }
            Err(e) => {
                panic!(
                    "Error during call of {fun}:\n{e:?}",
                    fun = function_path.join(".")
                );
            }
        }
    })
    .await;
    run_turn_checkpoint(js_state).await;
    result
}

/// The future produced by [`spawn_future_writer`], factored out so it can also be composed with
/// an import call in a single wit-bindgen task (see [`drive_import_with_writers`]) instead of
/// always being spawned as an independent task.
///
/// Resolves a persisted JavaScript value (awaiting it if it is a promise), converts it to the
/// component payload type, and writes it into the component future.
pub async fn future_writer_task<T, R, F>(
    js_value: Persistent<Value<'static>>,
    writer: FutureWriter<T>,
    convert: F,
) where
    T: 'static,
    R: for<'js> FromJs<'js> + 'static,
    F: FnOnce(R) -> T + 'static,
{
    let payload: T =
        super::runtime_services::with_component_context(&get_js_state().ctx, async |ctx| {
            let value = js_value
                .restore(&ctx)
                .expect("Failed to restore a persisted future payload value");
            let r: R = resolve_js_value::<R>(&ctx, value).await;
            convert(r)
        })
        .await;
    let _ = writer.write(payload).await;
}

/// Spawns a background task that resolves a persisted JavaScript value (awaiting it if it is a
/// promise), converts it to the component payload type, and writes it into the component future.
pub fn spawn_future_writer<T, R, F>(
    js_value: Persistent<Value<'static>>,
    writer: FutureWriter<T>,
    convert: F,
) where
    T: 'static,
    R: for<'js> FromJs<'js> + 'static,
    F: FnOnce(R) -> T + 'static,
{
    let writer_guard = get_js_state().writer_lease.register_writer();
    spawn_local(super::custom_invocation_context::scoped(async move {
        let _writer_guard = writer_guard;
        future_writer_task(js_value, writer, convert).await;
    }));
}

async fn try_close_js_stream_iterator(iterator: Persistent<Object<'static>>) -> Result<(), String> {
    super::runtime_services::with_component_context(&get_js_state().ctx, async |ctx| {
        let iterator = iterator.restore(&ctx).map_err(|error| {
            format!("Failed to restore a persisted stream iterator during cleanup: {error:?}")
        })?;
        let close: Function = ctx
            .globals()
            .get("__wasm_rquickjs_close_async_iterator")
            .map_err(|error| {
                format!(
                    "async-value helper __wasm_rquickjs_close_async_iterator is missing: {error:?}"
                )
            })?;
        let result: Value = close.call((iterator,)).map_err(|error| {
            format!("Failed to close a component stream<T> iterator: {error:?}")
        })?;
        let _: Value = try_resolve_js_value(&ctx, result).await?;
        Ok(())
    })
    .await
}

async fn close_js_stream_iterator(iterator: Persistent<Object<'static>>) {
    try_close_js_stream_iterator(iterator)
        .await
        .unwrap_or_else(|error| panic!("{error}"));
}

enum StreamWriterItem<T> {
    Done,
    Item(T),
    PayloadError(String),
}

/// The future produced by [`spawn_stream_writer`], factored out so it can also be composed with
/// an import call in a single wit-bindgen task (see [`drive_import_with_writers`]) instead of
/// always being spawned as an independent task.
///
/// Drains a persisted JavaScript (async-)iterable one item at a time and writes each item into
/// the component stream. Stops early if the reader hangs up.
pub async fn stream_writer_task<T, R, F>(
    js_value: Persistent<Value<'static>>,
    mut writer: StreamWriter<T>,
    convert: F,
) where
    T: 'static,
    R: for<'js> FromJs<'js> + 'static,
    F: Fn(R) -> T + 'static,
{
    // Obtain a normalized async iterator from the JS value once. The persisted value may be a
    // promise (an `async function` returning the iterable resolves to it), so resolve it first
    // before normalizing it into an async iterator.
    let iterator: Persistent<Object<'static>> =
        super::runtime_services::with_component_context(&get_js_state().ctx, async |ctx| {
            let value = js_value
                .restore(&ctx)
                .expect("Failed to restore a persisted stream value");
            let value: Value = resolve_js_value::<Value>(&ctx, value).await;
            let get_iter: Function = ctx
                .globals()
                .get("__wasm_rquickjs_get_async_iterator")
                .expect("async-value helper __wasm_rquickjs_get_async_iterator is missing");
            let iterator: Object = get_iter.call((value,)).unwrap_or_else(|e| {
                panic!("Failed to obtain an async iterator for a component stream<T>: {e:?}")
            });
            Persistent::save(&ctx, iterator)
        })
        .await;

    // Borrow the converter so the per-iteration `async_with!` closure copies a `&F` (which is
    // `Copy`) instead of moving the non-`Copy` `convert` out of the enclosing task.
    let convert = &convert;
    loop {
        // Clone the persisted iterator handle per iteration so the `async_with!` closure moves
        // a fresh clone each time rather than the shared handle (which the loop reuses).
        let iterator_for_next = iterator.clone();
        let item: StreamWriterItem<T> =
            super::runtime_services::with_component_context(&get_js_state().ctx, async |ctx| {
                let iterator = iterator_for_next
                    .restore(&ctx)
                    .expect("Failed to restore a persisted stream iterator");
                let next_fn: Function = iterator
                    .get("next")
                    .expect("stream async iterator has no next() method");
                let next_value: Value =
                    next_fn.call((This(iterator.clone()),)).unwrap_or_else(|e| {
                        panic!("Failed to call next() on a component stream<T> iterator: {e:?}")
                    });
                let resolved: Value = resolve_js_value::<Value>(&ctx, next_value).await;
                let result_obj: Object = resolved.into_object().unwrap_or_else(|| {
                    panic!("stream iterator next() did not resolve to an object")
                });
                let done: bool = result_obj.get("done").unwrap_or(false);
                if done {
                    StreamWriterItem::Done
                } else {
                    let value: Value = result_obj.get("value").unwrap_or_else(|e| {
                        panic!("Failed to read `value` from a stream iterator result: {e:?}")
                    });
                    // A sync iterable normalized into an async iterator can still yield
                    // promise-valued items; JS `for await` awaits each value (AsyncFromSyncIterator
                    // semantics), so resolve promises before converting to the payload type.
                    match try_resolve_js_value::<R>(&ctx, value).await {
                        Ok(r) => StreamWriterItem::Item(convert(r)),
                        Err(error) => StreamWriterItem::PayloadError(error),
                    }
                }
            })
            .await;

        match item {
            StreamWriterItem::Item(item) => {
                if writer.write_one(item).await.is_some() {
                    // The reader hung up; stop producing further items and await source cleanup.
                    close_js_stream_iterator(iterator.clone()).await;
                    break;
                }
            }
            StreamWriterItem::Done => {
                break;
            }
            StreamWriterItem::PayloadError(error) => {
                // `next()` succeeded and yielded an item, so close the iterator before surfacing
                // the payload failure. Cleanup is best-effort here: the primary conversion or
                // promise-rejection diagnostic must not be replaced by a secondary close error.
                let _ = try_close_js_stream_iterator(iterator.clone()).await;
                panic!("{error}");
            }
        }
    }
}

/// Spawns a background task that drains a persisted JavaScript (async-)iterable one item at a
/// time and writes each item into the component stream. Stops early if the reader hangs up.
pub fn spawn_stream_writer<T, R, F>(
    js_value: Persistent<Value<'static>>,
    writer: StreamWriter<T>,
    convert: F,
) where
    T: 'static,
    R: for<'js> FromJs<'js> + 'static,
    F: Fn(R) -> T + 'static,
{
    let writer_guard = get_js_state().writer_lease.register_writer();
    spawn_local(super::custom_invocation_context::scoped(async move {
        let _writer_guard = writer_guard;
        stream_writer_task(js_value, writer, convert).await;
    }));
}

/// Whether a settled deferred promise should be fulfilled or rejected, and with what JS value.
///
/// Used by [`settle_import_promise`] to bridge a WIT import result (which may be a `result<_, _>`
/// or an ordinary value) into a JS promise settlement.
pub enum PromiseOutcome<'js> {
    Resolve(Value<'js>),
    Reject(Value<'js>),
}

// ---------------------------------------------------------------------------
// Import-side `future<T>` / `stream<T>` parameter lowering (JS -> component).
//
// A `future<T>` / `stream<T>` parameter is an owned component value that the host may consume
// *during* the import call or store and consume *after* the import returns. The generated bridge
// for an async import that takes such parameters is a synchronous function that returns a deferred
// JS promise and spawns one wit-bindgen task that awaits the import and then settles the promise.
//
// The subtle constraint is the rquickjs runtime's single scheduler waker: while the root exported
// call is parked awaiting its result promise inside `async_with!`, it is the sole registered
// runtime driver. If a background writer task also drives the runtime via `async_with!` (to
// resolve/convert the JS payload) it clobbers that driver waker, and a subsequent async import
// that depends on the writer's output never gets re-polled -> deadlock.
//
// So these lowering helpers strictly separate the two kinds of work:
//   * JS-value resolution + payload conversion runs in JS promise `.then` callbacks / a JS async
//     pump. Those run as ordinary QuickJS jobs, driven by the existing runtime driver (the export
//     call), and never register a competing driver.
//   * The actual component-model write runs in a *pure* wit-bindgen task that only awaits
//     component futures/channels and never touches the QuickJS `Ctx`.
// The converted payloads are handed from the JS side to the pure write task over plain Rust
// channels. This works whether the host consumes the reader during or after the import call.
// ---------------------------------------------------------------------------

/// Lowers a JS value (`value`, a `Promise<T>` or a plain `T`) into a component `future<T>` fed by
/// `writer`. The JS→Rust conversion happens in a promise `.then` callback (or immediately, for a
/// non-promise value); the resolved payload is sent to a pure component-model task that performs
/// `writer.write`. Neither the callback nor the write task ever drives the rquickjs runtime, so
/// this is safe to call while an exported call is parked (e.g. for a stored `future<T>` consumed
/// by a later import).
pub fn future_writer_from_js<'js, T, R, F>(
    ctx: &Ctx<'js>,
    value: Value<'js>,
    writer: FutureWriter<T>,
    convert: F,
) -> rquickjs::Result<()>
where
    T: 'static,
    R: for<'a> FromJs<'a> + 'static,
    F: FnOnce(R) -> T + 'static,
{
    future_writer_from_js_internal(ctx, value, writer, convert)
}

type FutureWriterSlot<T, F> = Rc<RefCell<Option<(futures::channel::oneshot::Sender<T>, F)>>>;

fn future_writer_from_js_internal<'js, T, R, F>(
    ctx: &Ctx<'js>,
    value: Value<'js>,
    writer: FutureWriter<T>,
    convert: F,
) -> rquickjs::Result<()>
where
    T: 'static,
    R: for<'a> FromJs<'a> + 'static,
    F: FnOnce(R) -> T + 'static,
{
    let (tx, rx) = futures::channel::oneshot::channel::<T>();
    let writer_guard = get_js_state().writer_lease.register_writer();

    // Pure write task: no `async_with!`, only component-model awaits.
    spawn_local(async move {
        let _writer_guard = writer_guard;
        match rx.await {
            Ok(payload) => {
                // If the host dropped the reader the write fails harmlessly.
                let _ = writer.write(payload).await;
            }
            Err(_) => {
                // The JS promise rejected (or was dropped) without producing a payload. A bare
                // `future<T>` has no error channel, so dropping the writer traps via
                // `async_value_default`, matching the "payload never resolved" contract.
                drop(writer);
            }
        }
    });

    let value = normalize_js_promise(ctx, value)?;
    if value.is_promise() {
        let promise = value
            .into_promise()
            .expect("value.is_promise() returned true but conversion to Promise failed");
        // `convert`/`tx` are single-use; a QuickJS callback must be `Fn`, so guard them behind a
        // shared cell that the fulfilled/rejected reactions take from (only one ever fires).
        let slot: FutureWriterSlot<T, F> = Rc::new(RefCell::new(Some((tx, convert))));
        let slot_ok = slot.clone();
        let on_fulfilled = Function::new(ctx.clone(), move |resolved: Value<'_>| {
            if let Some((tx, convert)) = slot_ok.borrow_mut().take() {
                // Derive the `Ctx` from the value so both share the same `'js` lifetime.
                let cb_ctx = resolved.ctx().clone();
                let wrapped = R::from_js(&cb_ctx, resolved).unwrap_or_else(|e| {
                    panic!(
                        "Failed to convert a JavaScript value to a component future payload: {e:?}"
                    )
                });
                let _ = tx.send(convert(wrapped));
            }
        })?;
        let on_rejected = Function::new(ctx.clone(), move |_reason: Value<'_>| {
            // Drop the sender so the pure write task observes a cancelled payload and traps.
            drop(slot.borrow_mut().take());
        })?;
        let then: Function = promise.get("then")?;
        then.call::<_, ()>((This(promise.clone()), on_fulfilled, on_rejected))?;
    } else {
        let wrapped = R::from_js(ctx, value)?;
        let _ = tx.send(convert(wrapped));
    }
    Ok(())
}

/// Lowers a JS value (`value`, an async/sync iterable or a `Promise` of one) into a component
/// `stream<T>` fed by `writer`. A JS async pump (`__wasm_rquickjs_drive_stream_param`) iterates the
/// source and, for each item, invokes a native `writeOne` callback that converts the item and hands
/// it to a pure component-model task; the callback returns a promise the pump awaits before pulling
/// the next item, preserving backpressure. As with [`future_writer_from_js`], no callback or task
/// drives the rquickjs runtime, so a stored stream consumed after the import returns works too.
pub fn stream_writer_from_js<'js, T, R, F>(
    ctx: &Ctx<'js>,
    value: Value<'js>,
    writer: StreamWriter<T>,
    convert: F,
) -> rquickjs::Result<()>
where
    T: 'static,
    R: for<'a> FromJs<'a> + 'static,
    F: Fn(R) -> T + 'static,
{
    stream_writer_from_js_internal(ctx, value, writer, convert)
}

fn stream_writer_from_js_internal<'js, T, R, F>(
    ctx: &Ctx<'js>,
    value: Value<'js>,
    writer: StreamWriter<T>,
    convert: F,
) -> rquickjs::Result<()>
where
    T: 'static,
    R: for<'a> FromJs<'a> + 'static,
    F: Fn(R) -> T + 'static,
{
    // Commands from the JS `writeOne` callback to the pure write task. Each item carries a
    // oneshot the task uses to acknowledge whether the stream should keep producing.
    let (cmd_tx, mut cmd_rx) =
        futures::channel::mpsc::unbounded::<(T, futures::channel::oneshot::Sender<bool>)>();

    // Pure write task: no `async_with!`, only component-model awaits.
    spawn_local(async move {
        use futures::StreamExt as _;
        let mut writer = writer;
        while let Some((payload, ack)) = cmd_rx.next().await {
            match writer.write_one(payload).await {
                // Item accepted; ask the pump to continue.
                None => {
                    let _ = ack.send(true);
                }
                // The reader hung up; tell the pump to stop and end the stream.
                Some(_returned) => {
                    let _ = ack.send(false);
                    break;
                }
            }
        }
        // Dropping `writer` closes the component stream once the pump has finished (or the reader
        // hung up).
        drop(writer);
    });

    let cmd_tx = Rc::new(RefCell::new(Some(cmd_tx)));
    let writer_guard = Rc::new(RefCell::new(Some(
        get_js_state().writer_lease.register_writer(),
    )));
    let cmd_tx_for_item = cmd_tx.clone();
    // Returns a `Promised` (converted to a JS promise by rquickjs) that resolves to whether the
    // pump should keep producing. Returning `Promised` directly (rather than `into_js`-ing it here)
    // avoids tying an explicit `Value<'js>` return to the argument's invariant lifetime.
    let write_one = Function::new(ctx.clone(), move |item: Value<'_>| {
        // Derive the `Ctx` from the item so `from_js` uses the matching `'js` lifetime.
        let cb_ctx = item.ctx().clone();
        let wrapped = R::from_js(&cb_ctx, item).map_err(|error| {
            Exception::throw_message(
                &cb_ctx,
                &format!(
                    "Failed to convert a JavaScript value to a component stream payload: {error:?}"
                ),
            )
        })?;
        let payload = convert(wrapped);
        let (ack_tx, ack_rx) = futures::channel::oneshot::channel::<bool>();
        // If the pure task already exited (reader hung up) the send fails; report "stop".
        let accepted = cmd_tx_for_item
            .borrow()
            .as_ref()
            .is_some_and(|cmd_tx| cmd_tx.unbounded_send((payload, ack_tx)).is_ok());
        Ok::<_, rquickjs::Error>(Promised(async move {
            if accepted {
                ack_rx.await.unwrap_or(false)
            } else {
                false
            }
        }))
    })?;

    let drive: Function = ctx
        .globals()
        .get("__wasm_rquickjs_drive_stream_param")
        .expect("async-value helper __wasm_rquickjs_drive_stream_param is missing");
    // Keep nested export ownership until the pump has awaited iterator cleanup. Releasing it when
    // the pure writer first observes peer drop can stop the QuickJS scheduler before `return()`
    // settles.
    let pump: Value = drive.call((value, write_one))?;
    if let Some(pump) = pump.as_promise() {
        let cmd_tx_ok = cmd_tx.clone();
        let writer_guard_ok = writer_guard.clone();
        let on_fulfilled = Function::new(ctx.clone(), move |_value: Value<'_>| -> () {
            cmd_tx_ok.borrow_mut().take();
            writer_guard_ok.borrow_mut().take();
        })?;
        let on_rejected = Function::new(ctx.clone(), move |reason: Value<'_>| -> () {
            cmd_tx.borrow_mut().take();
            writer_guard.borrow_mut().take();
            panic!(
                "A JavaScript iterable backing a component stream failed:\n{}",
                format_js_exception(&reason)
            );
        })?;
        let then: Function = pump.get("then")?;
        then.call::<_, ()>((This(pump.clone()), on_fulfilled, on_rejected))?;
    }
    Ok(())
}

/// Settles a deferred JS promise (created for an async import that lowers JS `future<T>` /
/// `stream<T>` parameters) with the outcome produced by `produce`, then drives the QuickJS job
/// queue so the awaiting JS continuation — and the root export's promise-resolution callback —
/// actually run. Merely calling `resolve`/`reject` and returning is not sufficient: promise
/// reaction jobs are only executed while the QuickJS job queue is pumped.
pub fn settle_import_promise<'js, P>(
    ctx: &Ctx<'js>,
    resolve: Function<'js>,
    reject: Function<'js>,
    produce: P,
) where
    P: FnOnce(&Ctx<'js>) -> rquickjs::Result<PromiseOutcome<'js>>,
{
    match produce(ctx) {
        Ok(PromiseOutcome::Resolve(value)) => {
            resolve
                .call::<_, ()>((value,))
                .unwrap_or_else(|e| panic!("Failed to resolve an async import promise: {e:?}"));
        }
        Ok(PromiseOutcome::Reject(error)) => {
            reject
                .call::<_, ()>((error,))
                .unwrap_or_else(|e| panic!("Failed to reject an async import promise: {e:?}"));
        }
        Err(e) => panic!("Failed to convert an async import result to JavaScript: {e:?}"),
    }
    // Run the promise reaction jobs enqueued by resolve/reject (and any transitive
    // continuations), including Node's end-of-turn rejection checkpoint.
    run_process_turn_checkpoint(ctx).unwrap_or_else(|error| {
        panic!("failed to run process turn checkpoint after async import: {error}")
    });
}

/// A single async-iterator result (`{ value, done }`) produced from an `Option`.
struct IterResult<V>(Option<V>);

impl<'js, V> IntoJs<'js> for IterResult<V>
where
    V: IntoJs<'js>,
{
    fn into_js(self, ctx: &Ctx<'js>) -> rquickjs::Result<Value<'js>> {
        let obj = Object::new(ctx.clone())?;
        match self.0 {
            Some(v) => {
                obj.set("done", false)?;
                obj.set("value", v)?;
            }
            None => {
                obj.set("done", true)?;
                obj.set("value", rquickjs::Undefined)?;
            }
        }
        Ok(obj.into_value())
    }
}

/// Default value constructor handed to `wit_future::new`/`wit_stream::new` in generated code.
/// The generated writer tasks always write an explicit value before the writer is dropped, so
/// this default is only reached on an abnormal path (the writer was dropped before a value was
/// resolved and written, e.g. the resolving task was cancelled). There is no error channel on a
/// bare `future<T>`/`stream<T>`, so trap with an explicit diagnostic instead of fabricating a
/// value. `fn() -> T` is required by the wit-bindgen helpers; this generic fn satisfies it for
/// any payload type without requiring `T: Default`.
pub fn async_value_default<T>() -> T {
    panic!(
        "a component future/stream writer was dropped before its JavaScript value was resolved \
         and written; this indicates the producing task was cancelled"
    )
}

/// Builds a JavaScript async-iterable that yields items pulled one at a time from a component
/// stream reader, applying `wrap` to convert each payload to its JS representation. Returning or
/// throwing into its iterator drops the component readable end.
///
/// Concurrent `next()` calls are serialized through an async mutex so a second pull started
/// before the first resolves waits its turn instead of observing a premature end-of-stream.
pub fn stream_reader_to_js<'js, T, R, F>(
    ctx: &Ctx<'js>,
    reader: StreamReader<T>,
    wrap: F,
) -> rquickjs::Result<Value<'js>>
where
    T: 'static,
    R: for<'a> IntoJs<'a> + 'static,
    F: Fn(T) -> R + Clone + 'static,
{
    let state = Rc::new(futures::lock::Mutex::new(Some(reader)));
    let close_requested = Rc::new(Cell::new(false));
    let active_pull = Rc::new(RefCell::new(None::<AbortHandle>));
    let pull_state = state.clone();
    let pull_close_requested = close_requested.clone();
    let pull_active = active_pull.clone();
    let pull = Function::new(ctx.clone(), move || {
        let state = pull_state.clone();
        let close_requested = pull_close_requested.clone();
        let active_pull = pull_active.clone();
        let wrap = wrap.clone();
        Promised(async move {
            let item: Option<T> = {
                let mut state = state.lock().await;
                if close_requested.get() {
                    state.take();
                    return IterResult(None);
                }

                let (handle, registration) = AbortHandle::new_pair();
                let previous = active_pull.borrow_mut().replace(handle);
                debug_assert!(previous.is_none());
                let item = match state.as_mut() {
                    Some(reader) => Abortable::new(reader.next(), registration)
                        .await
                        .ok()
                        .flatten(),
                    None => None,
                };
                active_pull.borrow_mut().take();
                if item.is_none() {
                    state.take();
                }
                item
            };
            IterResult(item.map(&wrap))
        })
    })?;

    let close = Function::new(ctx.clone(), move || {
        close_requested.set(true);
        if let Some(active_pull) = active_pull.borrow_mut().take() {
            active_pull.abort();
        }
        let state = state.clone();
        Promised(async move {
            state.lock().await.take();
        })
    })?;

    let make: Function = ctx.globals().get("__wasm_rquickjs_make_async_iterable")?;
    let iterable: Value = make.call((pull, close))?;
    Ok(iterable)
}

/// Converts a component future reader to a promise-compatible thenable. Reading starts only
/// when the guest observes the future, so an unused future cannot keep the export alive.
pub fn future_reader_to_js<'js, T, R, F>(
    ctx: &Ctx<'js>,
    reader: FutureReader<T>,
    wrap: F,
) -> rquickjs::Result<Value<'js>>
where
    T: 'static,
    R: for<'a> IntoJs<'a> + 'static,
    F: FnOnce(T) -> R + 'static,
{
    let pending = Rc::new(RefCell::new(Some((reader, wrap))));
    let weak = Rc::new(Cell::new(false));
    let provenance = super::invocation::weak_read_owner(ctx);
    let mark_weak = Function::new(ctx.clone(), {
        let pending = pending.clone();
        let weak = weak.clone();
        move |ctx: Ctx<'js>| -> rquickjs::Result<()> {
            if pending.borrow().is_none() {
                return Err(Exception::throw_type(&ctx, "future read already started"));
            }
            let state = super::invocation::weak_reads(&ctx, provenance)?;
            if !weak.replace(true) {
                let pending = pending.clone();
                state.unobserved.borrow_mut().push(Box::pin(
                    super::custom_invocation_context::scoped(async move {
                        pending.borrow_mut().take();
                    }),
                ));
            }
            Ok(())
        }
    })?;
    let check_owner = Function::new(ctx.clone(), {
        let weak = weak.clone();
        move |ctx: Ctx<'js>| -> rquickjs::Result<()> {
            if weak.get() {
                super::invocation::weak_reads(&ctx, provenance)?;
            }
            Ok(())
        }
    })?;
    let start = Function::new(ctx.clone(), move |ctx: Ctx<'js>, release: Function<'js>| {
        let state = if weak.get() {
            Some(super::invocation::weak_reads(&ctx, provenance)?)
        } else {
            None
        };
        let (reader, wrap) = pending.borrow_mut().take().expect("future already started");
        let Some(state) = state else {
            return Promised(async move {
                let payload: T = reader.await;
                wrap(payload)
            })
            .into_js(&ctx);
        };

        state
            .release_caches
            .borrow_mut()
            .push(Persistent::save(&ctx, release));
        let (promise, resolve, reject) = Promise::new(&ctx)?;
        let resolve = Persistent::save(&ctx, resolve);
        let reject = Persistent::save(&ctx, reject);
        let completion_state = state.clone();
        let (abort, registration) = AbortHandle::new_pair();
        let read = super::custom_invocation_context::scoped(async move {
            let _ = Abortable::new(
                async move {
                    let payload = reader.await;
                    let js_state = get_js_state();
                    super::runtime_services::with_component_context(
                        &js_state.ctx,
                        async move |ctx| {
                            if completion_state.closed.get() {
                                drop(payload);
                                return;
                            }
                            let resolve = resolve.restore(&ctx).expect("weak future resolve lost");
                            let reject = reject.restore(&ctx).expect("weak future reject lost");
                            match wrap(payload).into_js(&ctx) {
                                Ok(value) => resolve.call::<_, ()>((value,)),
                                Err(error) => {
                                    let value = if matches!(error, Error::Exception) {
                                        ctx.catch()
                                    } else {
                                        Exception::from_message(ctx.clone(), &error.to_string())
                                            .expect("failed to create weak future error")
                                            .into_value()
                                    };
                                    reject.call::<_, ()>((value,))
                                }
                            }
                            .expect("failed to settle weak future");
                            ctx.userdata::<RuntimeServices>()
                                .expect("runtime services not initialized")
                                .timers
                                .wake_hub
                                .wake_by_ref();
                        },
                    )
                    .await;
                },
                registration,
            )
            .await;
        });
        state.register(abort, spawn_local(read));
        promise.into_js(&ctx)
    })?;
    let make: Function = ctx.eval(
        r#"(start, markWeak, checkOwner) => {
            let promise;
            const releaseCache = () => { promise = undefined; };
            const observe = () => { checkOwner(); return promise ??= start(releaseCache); };
            return {
                weak() { markWeak(); return this; },
                then(resolve, reject) { return observe().then(resolve, reject); },
                catch(reject) { return observe().catch(reject); },
                finally(callback) { return observe().finally(callback); },
                [Symbol.toStringTag]: 'Promise',
            };
        }"#,
    )?;
    make.call((start, mark_weak, check_owner))
}

/// An `IntoJs` wrapper that creates a promise-compatible thenable inside the QuickJS context,
/// e.g. when passed as an exported function argument or returned from an imported-function
/// bridge. The backing read starts when JavaScript observes the thenable.
pub struct FutureReaderIntoJs<T: 'static, F> {
    reader: FutureReader<T>,
    wrap: F,
}

impl<T: 'static, F> FutureReaderIntoJs<T, F> {
    pub fn new(reader: FutureReader<T>, wrap: F) -> Self {
        Self { reader, wrap }
    }
}

impl<'js, T, R, F> IntoJs<'js> for FutureReaderIntoJs<T, F>
where
    T: 'static,
    R: for<'a> IntoJs<'a> + 'static,
    F: FnOnce(T) -> R + 'static,
{
    fn into_js(self, ctx: &Ctx<'js>) -> rquickjs::Result<Value<'js>> {
        future_reader_to_js(ctx, self.reader, self.wrap)
    }
}

/// An `IntoJs` wrapper around a component stream reader, so that the async-iterable is built
/// lazily inside the QuickJS context (where a `Ctx` is available), e.g. when it is passed as an
/// exported function argument.
pub struct StreamReaderIntoJs<T: 'static, F> {
    reader: StreamReader<T>,
    wrap: F,
}

impl<T: 'static, F> StreamReaderIntoJs<T, F> {
    pub fn new(reader: StreamReader<T>, wrap: F) -> Self {
        Self { reader, wrap }
    }
}

impl<'js, T, R, F> IntoJs<'js> for StreamReaderIntoJs<T, F>
where
    T: 'static,
    R: for<'a> IntoJs<'a> + 'static,
    F: Fn(T) -> R + Clone + 'static,
{
    fn into_js(self, ctx: &Ctx<'js>) -> rquickjs::Result<Value<'js>> {
        stream_reader_to_js(ctx, self.reader, self.wrap)
    }
}

pub trait FuturePayloadBridge: 'static {
    type Component: 'static;
    type Js: for<'js> FromJs<'js> + for<'js> IntoJs<'js> + 'static;

    fn wrap(value: Self::Component) -> Self::Js;
    fn unwrap(value: Self::Js) -> Self::Component;
    fn channel() -> (FutureWriter<Self::Component>, FutureReader<Self::Component>);
}

pub struct FutureReaderWrapper<B: FuturePayloadBridge> {
    reader: FutureReader<B::Component>,
}

impl<B: FuturePayloadBridge> FutureReaderWrapper<B> {
    pub fn new(reader: FutureReader<B::Component>) -> Self {
        Self { reader }
    }

    pub fn into_inner(self) -> FutureReader<B::Component> {
        self.reader
    }
}

impl<'js, B: FuturePayloadBridge> IntoJs<'js> for FutureReaderWrapper<B> {
    fn into_js(self, ctx: &Ctx<'js>) -> rquickjs::Result<Value<'js>> {
        FutureReaderIntoJs::new(self.reader, B::wrap).into_js(ctx)
    }
}

impl<'js, B: FuturePayloadBridge> FromJs<'js> for FutureReaderWrapper<B> {
    fn from_js(ctx: &Ctx<'js>, value: Value<'js>) -> rquickjs::Result<Self> {
        let (writer, reader) = B::channel();
        future_writer_from_js(ctx, value, writer, B::unwrap)?;
        Ok(Self { reader })
    }
}

pub trait StreamPayloadBridge: 'static {
    type Component: 'static;
    type Js: for<'js> FromJs<'js> + for<'js> IntoJs<'js> + 'static;

    fn wrap(value: Self::Component) -> Self::Js;
    fn unwrap(value: Self::Js) -> Self::Component;
    fn channel() -> (StreamWriter<Self::Component>, StreamReader<Self::Component>);
}

pub struct StreamReaderWrapper<B: StreamPayloadBridge> {
    reader: StreamReader<B::Component>,
}

impl<B: StreamPayloadBridge> StreamReaderWrapper<B> {
    pub fn new(reader: StreamReader<B::Component>) -> Self {
        Self { reader }
    }

    pub fn into_inner(self) -> StreamReader<B::Component> {
        self.reader
    }
}

impl<'js, B: StreamPayloadBridge> IntoJs<'js> for StreamReaderWrapper<B> {
    fn into_js(self, ctx: &Ctx<'js>) -> rquickjs::Result<Value<'js>> {
        StreamReaderIntoJs::new(self.reader, B::wrap).into_js(ctx)
    }
}

impl<'js, B: StreamPayloadBridge> FromJs<'js> for StreamReaderWrapper<B> {
    fn from_js(ctx: &Ctx<'js>, value: Value<'js>) -> rquickjs::Result<Self> {
        let (writer, reader) = B::channel();
        stream_writer_from_js(ctx, value, writer, B::unwrap)?;
        Ok(Self { reader })
    }
}
