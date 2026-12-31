mod base;
mod preinit;

pub use base::RuntimeBaseStats;

use anyhow::anyhow;
use camino::Utf8Path;
use std::time::Duration;
use tracing::instrument::WithSubscriber;
use wasmtime::component::types::ComponentItem;
use wasmtime::component::{Component, Linker, LinkerInstance, ResourceType};
use wasmtime::{Cache, CacheConfig, Config, Engine, Store, StoreContextMut};
use wasmtime_wasi::p2::bindings;
use wasmtime_wizer::Wizer;

const INITIALIZATION_TIMEOUT: Duration = Duration::from_secs(30);

// These providers belong only to the optimizer store, never a deployment host.
// A fixed clock also makes QuickJS's context-local random seed reproducible.
struct PreinitClock;

impl wasmtime_wasi::clocks::HostWallClock for PreinitClock {
    fn resolution(&self) -> Duration {
        Duration::from_nanos(1)
    }

    fn now(&self) -> Duration {
        Duration::ZERO
    }
}

impl wasmtime_wasi::clocks::HostMonotonicClock for PreinitClock {
    fn resolution(&self) -> u64 {
        1
    }

    fn now(&self) -> u64 {
        0
    }
}

/// Mock logging level for wasi:logging/logging
#[derive(wasmtime::component::ComponentType, wasmtime::component::Lift)]
#[component(enum)]
#[repr(u8)]
#[allow(dead_code)]
enum LogLevel {
    #[component(name = "trace")]
    Trace,
    #[component(name = "debug")]
    Debug,
    #[component(name = "info")]
    Info,
    #[component(name = "warn")]
    Warn,
    #[component(name = "error")]
    Error,
    #[component(name = "critical")]
    Critical,
}

impl std::fmt::Display for LogLevel {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            LogLevel::Trace => write!(f, "TRACE"),
            LogLevel::Debug => write!(f, "DEBUG"),
            LogLevel::Info => write!(f, "INFO"),
            LogLevel::Warn => write!(f, "WARN"),
            LogLevel::Error => write!(f, "ERROR"),
            LogLevel::Critical => write!(f, "CRITICAL"),
        }
    }
}

struct WizerHost {
    table: wasmtime::component::ResourceTable,
    wasi: wasmtime_wasi::WasiCtx,
    wasi_http: wasmtime_wasi_http::WasiHttpCtx,
    #[cfg(feature = "use-golem-wasmtime")]
    io_ctx: wasmtime_wasi::IoCtx,
}

impl wasmtime_wasi::WasiView for WizerHost {
    fn ctx(&mut self) -> wasmtime_wasi::WasiCtxView<'_> {
        wasmtime_wasi::WasiCtxView {
            ctx: &mut self.wasi,
            table: &mut self.table,
            #[cfg(feature = "use-golem-wasmtime")]
            io_ctx: &mut self.io_ctx,
        }
    }
}

impl wasmtime_wasi_http::WasiHttpView for WizerHost {
    fn http(&mut self) -> wasmtime_wasi_http::WasiHttpCtxView<'_> {
        wasmtime_wasi_http::WasiHttpCtxView {
            ctx: &mut self.wasi_http,
            table: &mut self.table,
            hooks: wasmtime_wasi_http::default_hooks(),
        }
    }
}

/// Configuration for Wizer pre-initialization.
#[derive(Debug, Clone, Copy, Default)]
pub struct OptimizeOptions<'a> {
    /// Guest-to-host copy budget in bytes per hostcall, including Wizer snapshot
    /// memory extraction. This is not WebAssembly instruction fuel or a limit
    /// on the total snapshot size.
    ///
    /// `None` preserves Wasmtime's default copy budget.
    /// `Some(0)` permits no copying; values are passed through unchanged.
    /// An explicit budget requires `use-golem-wasmtime` and Golem's compatible
    /// Wasmtime fork via Cargo patches. Stock Wasmtime does not expose this
    /// setting, so requesting it without the feature returns an error.
    pub hostcall_fuel: Option<usize>,
    /// Sources for binary slots, in the same order as binary injection. With
    /// `Some`, `init_func` must be `wizer-initialize`. The optimizer calls the
    /// template's typed source initializer without changing its Wasm bytes.
    pub sources: Option<&'a [String]>,
    /// Use the caller's shared compilation configuration. It must support
    /// asynchronous components. The optimizer supplies the epoch deadline for
    /// its standard initializer. Instruction fuel remains unrestricted.
    pub engine_config: Option<&'a Config>,
    /// Native compilation cache configuration. Each optimization creates its own
    /// cache handle so its result counts only that operation's hits and misses,
    /// even when parallel builds share the same directory. Wasmtime owns keys,
    /// artifact validation, atomic writes and eviction.
    pub cache_config: Option<&'a CacheConfig>,
    /// Directory that keeps the initialized runtime base of each template. Without it, every
    /// optimization with `sources` initializes the base again; the output is the same.
    ///
    /// A file is about as large as the initialized memory of the template (17 MB for a
    /// full-featured one). Its name depends on the template bytes and the optimizer version.
    /// Damaged files are replaced and writes are atomic, so concurrent builds can share the
    /// directory. The caller owns eviction.
    pub base_cache_dir: Option<&'a std::path::Path>,
    /// Remove core WebAssembly `name` sections after taking the snapshot.
    /// Component names and all other metadata are retained.
    pub strip_core_names: bool,
}

/// Native compilation cache activity for one optimization, not elapsed-time inference.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CompilationCacheStats {
    pub hits: usize,
    pub misses: usize,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct OptimizeResult {
    /// `None` when no `OptimizeOptions::cache_config` was supplied.
    pub compilation_cache: Option<CompilationCacheStats>,
    /// How the snapshot differs from the runtime base of the template. `None` when the
    /// application was not initialized on a separate base: without `OptimizeOptions::sources`,
    /// or with a template that does not export `wizer-initialize-base`.
    pub runtime_base: Option<RuntimeBaseStats>,
}

/// Pre-initialize a WebAssembly component using Wizer with default options.
///
/// Reads the component from `input`, runs the specified `init_func` to capture
/// the initialized state, and writes the pre-initialized component to `output`.
///
/// Filesystem preopens and raw network acquisition trap during initialization.
/// Outgoing Preview 3 HTTP is available only with the standard initializer
/// (including supplied sources) and the Wizer restore marker.
/// Other known WASI services and logging retain their real implementations.
/// Remaining unknown imports are automatically stubbed with trapping functions — if the init code calls them, pre-initialization
/// will fail with an error identifying the unexpected import call.
///
/// Updated wasm-rquickjs templates advertise `wasm-rquickjs-wizer-restore-v1`.
/// For their `wizer-initialize` export only, entropy and clocks are deterministic
/// during pre-initialization. The guest refreshes runtime-owned RNG state and
/// time origins on restoration. Application values computed during initialization
/// remain frozen: do not generate secrets or per-instance IDs at module top level.
/// The standard initializer must finish within 30 seconds, including its async
/// work and drain. The limit excludes compilation, instantiation and snapshot
/// extraction.
/// Call it inside a Tokio runtime. The deadline itself needs no timer driver, but
/// the initializer's host work runs on the runtime's drivers: guest timers need
/// the timer driver, and outgoing HTTP needs the I/O and timer drivers. Without
/// them, the host call panics.
/// Unmarked components retain legacy host services with a warning; rebuild old
/// templates to enable deterministic pre-initialization safely.
pub async fn optimize_component(
    input: &Utf8Path,
    output: &Utf8Path,
    init_func: &str,
) -> anyhow::Result<()> {
    optimize_component_with_options(input, output, init_func, &OptimizeOptions::default())
        .await
        .map(|_| ())
}

/// Pre-initialize a WebAssembly component using Wizer with explicit options.
///
/// Behaves like [`optimize_component`], with optional source input, caller-supplied
/// engine configuration and native compilation caching.
///
/// With source input, templates that export `wizer-initialize-base` are initialized in two
/// stages. The base stage initializes the runtime and the built-ins without the sources. The
/// application stage evaluates the sources in a fresh instance with the restored base, so all
/// applications of a template share the memory layout of the base. Each stage has its own
/// deadline and starts with the same deterministic clocks and entropy.
///
/// The guest-to-host copy
/// budget on Golem's Wasmtime fork applies to initialization and snapshot extraction.
pub async fn optimize_component_with_options(
    input: &Utf8Path,
    output: &Utf8Path,
    init_func: &str,
    options: &OptimizeOptions<'_>,
) -> anyhow::Result<OptimizeResult> {
    anyhow::ensure!(
        options.sources.is_none() || init_func == "wizer-initialize",
        "Initializer sources require init_func=wizer-initialize"
    );
    #[cfg(not(feature = "use-golem-wasmtime"))]
    if options.hostcall_fuel.is_some() {
        anyhow::bail!(
            "Configuring optimizer hostcall fuel requires use-golem-wasmtime and Golem's compatible Wasmtime fork"
        );
    }

    eprintln!("Reading component from {input}...");
    let wasm_bytes = std::fs::read(input.as_std_path())
        .map_err(|e| anyhow!("Failed to read input component: {e}"))?;
    let input_size = wasm_bytes.len();
    let wasm_bytes = if options.sources.is_some() {
        tokio::task::spawn_blocking(move || -> anyhow::Result<Vec<u8>> {
            use wasm_encoder::reencode::{ReencodeComponent, RoundtripReencoder};
            // Slot injection already canonicalizes padded instruction encodings.
            // Do the same for an unchanged template, without adding source data.
            let mut component = wasm_encoder::Component::new();
            RoundtripReencoder
                .parse_component(
                    &mut component,
                    wasmparser_encoder::Parser::new(0),
                    &wasm_bytes,
                )
                .map_err(|error| anyhow!("Failed to reencode input component: {error}"))?;
            Ok(component.finish())
        })
        .await??
    } else {
        wasm_bytes
    };

    let mut config = if let Some(config) = options.engine_config {
        config.clone()
    } else {
        let mut config = Config::new();
        config.wasm_component_model(true);
        config.wasm_component_model_async(true);
        config
    };
    let standard_initializer = init_func == "wizer-initialize";
    if standard_initializer {
        config.epoch_interruption(true);
    }
    let cache = options.cache_config.cloned().map(Cache::new).transpose()?;
    if let Some(cache) = &cache {
        config.cache(Some(cache.clone()));
    }
    let engine = Engine::new(&config)?;

    let stderr = preinit::Stderr::default();
    let new_store = || -> wasmtime::Result<Store<WizerHost>> {
        let mut wasi_builder = wasmtime_wasi::WasiCtxBuilder::new();
        // Forward guest stdout/stderr so Wizer failures preserve the original JS/Rust
        // diagnostics instead of collapsing into a bare trap.
        wasi_builder.inherit_stdout().stderr(stderr.clone());

        #[cfg(feature = "use-golem-wasmtime")]
        let (wasi, io_ctx) = wasi_builder.build();
        #[cfg(not(feature = "use-golem-wasmtime"))]
        let wasi = wasi_builder.build();

        let mut store = Store::new(
            &engine,
            WizerHost {
                table: wasmtime::component::ResourceTable::new(),
                wasi,
                wasi_http: wasmtime_wasi_http::WasiHttpCtx::new(),
                #[cfg(feature = "use-golem-wasmtime")]
                io_ctx,
            },
        );

        if store.get_fuel().is_ok() {
            store.set_fuel(u64::MAX)?;
        }
        store.set_epoch_deadline(u64::MAX);

        #[cfg(feature = "use-golem-wasmtime")]
        if let Some(fuel) = options.hostcall_fuel {
            store.set_hostcall_fuel(fuel);
        }
        Ok(store)
    };
    let mut store = new_store()?;
    let mut runtime_base = None;

    let init_func_name = if options.sources.is_some() {
        crate::wit::WIZER_SOURCE_INITIALIZER
    } else {
        init_func
    };

    eprintln!("Pre-initializing component (init_func={init_func_name})...");

    let mut wizer = Wizer::new();
    wizer.init_func(init_func_name);
    // Must keep init func in output to avoid a wasmtime-wizer bug where
    // removing the export corrupts CoreInstance section references.
    wizer.keep_init_func(true);

    let instantiate = async |store: &mut Store<WizerHost>, component: &Component| {
        // Inspect Wizer's compiled component before instantiation, so
        // capability negotiation does not compile the input twice.
        let deterministic = init_func == "wizer-initialize"
            && component
                .component_type()
                .exports(store.engine())
                .any(|(name, item)| {
                    name == crate::wit::WIZER_RESTORE_CAPABILITY
                        && matches!(item.ty, ComponentItem::ComponentFunc(ref f)
                                if !f.async_() && f.params().len() == 0 && f.results().len() == 0)
                });
        if deterministic {
            use rand_10::{SeedableRng, rngs::StdRng};
            let mut builder = wasmtime_wasi::WasiCtxBuilder::new();
            builder
                .inherit_stdout()
                .stderr(stderr.clone())
                .secure_random(StdRng::from_seed([0; 32]))
                .insecure_random(StdRng::from_seed([1; 32]))
                .insecure_random_seed(0)
                .wall_clock(PreinitClock)
                .monotonic_clock(PreinitClock);
            #[cfg(not(feature = "use-golem-wasmtime"))]
            {
                store.data_mut().wasi = builder.build();
            }
            #[cfg(feature = "use-golem-wasmtime")]
            {
                let (wasi, io_ctx) = builder.build();
                store.data_mut().wasi = wasi;
                store.data_mut().io_ctx = io_ctx;
            }
        } else {
            eprintln!(
                "Warning: no supported Wizer restore capability for initializer `{init_func}`; \
                         preserving legacy entropy/clocks. Output is not guaranteed reproducible and \
                         snapshotted RNG state may be reused. Rebuild the guest template to enable \
                         deterministic pre-initialization."
            );
        }
        let mut linker: Linker<WizerHost> = Linker::new(store.engine());

        // Add real Preview 2 and Preview 3 WASI and HTTP implementations. Preview 3
        // wrappers still have a small residual Preview 2 import surface from std.
        wasmtime_wasi::p2::add_to_linker_with_options_async(
            &mut linker,
            &bindings::LinkOptions::default(),
        )?;
        wasmtime_wasi_http::p2::add_only_http_to_linker_async(&mut linker)?;
        // Keep P3 socket resource ownership in the deny-only provider.
        wasmtime_wasi::p3::cli::add_to_linker(&mut linker)?;
        wasmtime_wasi::p3::clocks::add_to_linker(&mut linker)?;
        wasmtime_wasi::p3::filesystem::add_to_linker(&mut linker)?;
        wasmtime_wasi::p3::random::add_to_linker(&mut linker)?;
        wasmtime_wasi_http::p3::add_to_linker(&mut linker)?;

        // Implement wasi:logging/logging with actual log output
        {
            let mut logging = linker.instance("wasi:logging/logging")?;
            logging.func_wrap(
                "log",
                |_ctx: StoreContextMut<'_, WizerHost>,
                 (level, context, message): (LogLevel, String, String)|
                 -> Result<(), wasmtime::Error> {
                    if context.is_empty() {
                        eprintln!("[wizer] [{level}] {message}");
                    } else {
                        eprintln!("[wizer] [{level}] [{context}] {message}");
                    }
                    Ok(())
                },
            )?;
        }

        // Stub any remaining unknown imports (e.g. golem:api/host,
        // user-defined WIT interfaces) with trapping functions.
        // We skip wasi: prefixed imports to preserve wasmtime's
        // semver version aliasing for WASI interfaces.
        preinit::deny_external_io(&mut linker, component, deterministic)?;
        stub_unknown_imports(&mut linker, component)?;

        linker.instantiate_async(store, component).await
    };

    let optimized = async {
        if standard_initializer {
            let (context, mut instrumented) = wizer.instrument_component(&wasm_bytes)?;
            let layout = match options.sources {
                Some(_) => base::StateLayout::instrument(&mut instrumented)
                    .map_err(wasmtime::Error::from_anyhow)?,
                None => None,
            };
            let compile_engine = engine.clone();
            let component =
                tokio::task::spawn_blocking(move || Component::new(&compile_engine, &instrumented))
                    .await??;
            let base = match &layout {
                Some(layout) => {
                    let file = options
                        .base_cache_dir
                        .map(|directory| base::BaseFile::new(directory, &wasm_bytes));
                    let cached = file.as_ref().and_then(|file| file.load(layout));
                    let is_cached = cached.is_some();
                    let base = match cached {
                        Some(base) => base,
                        None => {
                            base::ensure_restorable(&wasm_bytes)
                                .map_err(wasmtime::Error::from_anyhow)?;
                            let mut store = new_store()?;
                            let instance = instantiate(&mut store, &component)
                                .with_subscriber(tracing::Dispatch::none())
                                .await?;
                            let initializer = instance.get_typed_func::<(), ()>(
                                &mut store,
                                crate::wit::WIZER_BASE_INITIALIZER,
                            )?;
                            initialize_with_deadline(&mut store, (), initializer).await?;
                            ensure_no_live_resources(&mut store)?;
                            let base =
                                base::RuntimeBase::capture(layout, &mut store, instance).await;
                            if let Some(file) = &file
                                && let Err(error) = file.store(&base)
                            {
                                eprintln!("Warning: cannot cache the runtime base: {error}");
                            }
                            base
                        }
                    };
                    Some((base, is_cached))
                }
                None => None,
            };
            // Instantiation can execute core start functions that call HTTP imports.
            let instance = instantiate(&mut store, &component)
                .with_subscriber(tracing::Dispatch::none())
                .await?;
            if let Some((base, _)) = &base {
                base.restore(&mut store, instance).await?;
            }
            if let Some(sources) = options.sources {
                let initializer =
                    instance.get_typed_func::<(&[String],), ()>(&mut store, init_func_name)?;
                initialize_with_deadline(&mut store, (sources,), initializer).await?;
            } else {
                let initializer = instance.get_typed_func::<(), ()>(&mut store, init_func_name)?;
                initialize_with_deadline(&mut store, (), initializer).await?;
            }
            ensure_no_live_resources(&mut store)?;
            let mut state = base::MeasuredInstance::new(
                &mut store,
                instance,
                base.as_ref().map(|(base, _)| base),
            );
            let optimized = wizer.snapshot_component(&context, &mut state).await?;
            runtime_base = base.as_ref().map(|(_, cached)| RuntimeBaseStats {
                cached: *cached,
                ..state.stats
            });
            Ok(optimized)
        } else {
            wizer
                .run_component(&mut store, &wasm_bytes, instantiate)
                .with_subscriber(tracing::Dispatch::none())
                .await
                .map(|(optimized, _)| optimized)
        }
    }
    .await
    .map_err(|error| match stderr.diagnostic() {
        Some(diagnostic) => error.context(diagnostic),
        None => error,
    })?;

    let optimized = if options.strip_core_names {
        crate::names::strip_core_names(&optimized)?
    } else {
        optimized
    };

    eprintln!("Writing pre-initialized component to {output}...");
    std::fs::write(output.as_std_path(), &optimized)
        .map_err(|e| anyhow!("Failed to write output component: {e}"))?;

    let output_size = optimized.len();
    eprintln!(
        "Done! Input: {:.1} KB, Output: {:.1} KB",
        input_size as f64 / 1024.0,
        output_size as f64 / 1024.0,
    );

    Ok(OptimizeResult {
        compilation_cache: cache.map(|cache| CompilationCacheStats {
            hits: cache.cache_hits(),
            misses: cache.cache_misses(),
        }),
        runtime_base,
    })
}

fn ensure_no_live_resources(store: &mut Store<WizerHost>) -> wasmtime::Result<()> {
    wasmtime::ensure!(
        store.data().table.is_empty() && store.concurrent_state_table_size() == 0,
        "Cannot snapshot live host resources or async handles; finish requests and consume or cancel response bodies during module initialization"
    );
    Ok(())
}

async fn initialize_with_deadline<
    P: wasmtime::component::ComponentNamedList + wasmtime::component::Lower + Send,
>(
    store: &mut Store<WizerHost>,
    params: P,
    initializer: wasmtime::component::TypedFunc<P, ()>,
) -> wasmtime::Result<()> {
    struct Watchdog(
        Option<std::sync::mpsc::Sender<()>>,
        Option<std::thread::JoinHandle<()>>,
    );

    impl Drop for Watchdog {
        fn drop(&mut self) {
            drop(self.0.take());
            if let Some(thread) = self.1.take() {
                let _ = thread.join();
            }
        }
    }

    let engine = store.engine().clone();
    let deadline = std::time::Instant::now() + INITIALIZATION_TIMEOUT;
    let (stop, stopped) = std::sync::mpsc::channel();
    let (expire, mut expired) = tokio::sync::oneshot::channel::<()>();
    // A thread rather than a Tokio timer: the epoch interrupts a guest that never yields, the
    // channel ends a wait for host work, and the caller's runtime needs no timer driver.
    let thread = std::thread::Builder::new()
        .name("wizer-deadline".into())
        .spawn(move || {
            if stopped.recv_timeout(deadline.saturating_duration_since(std::time::Instant::now()))
                == Err(std::sync::mpsc::RecvTimeoutError::Timeout)
            {
                engine.increment_epoch();
                let _ = expire.send(());
            }
        })
        .map_err(|error| wasmtime::Error::msg(error.to_string()))?;
    let watchdog = Watchdog(Some(stop), Some(thread));
    store.set_epoch_deadline(1);
    // WASI HTTP's generated bindings trace arguments, including URL queries.
    // Scope the dispatcher to polling this initializer; keep guest stderr and
    // leave the calling application's subscriber alone.
    let result = {
        let initialize = initializer
            .call_async(&mut *store, params)
            .with_subscriber(tracing::Dispatch::none());
        let mut initialize = std::pin::pin!(initialize);
        std::future::poll_fn(|cx| {
            if let std::task::Poll::Ready(result) = initialize.as_mut().poll(cx) {
                return std::task::Poll::Ready(Some(result));
            }
            std::pin::Pin::new(&mut expired).poll(cx).map(|_| None)
        })
        .await
    };
    drop(watchdog);
    store.set_epoch_deadline(u64::MAX);

    match result {
        Some(Ok(())) => Ok(()),
        Some(Err(error))
            if error.downcast_ref::<wasmtime::Trap>() == Some(&wasmtime::Trap::AsyncDeadlock) =>
        {
            Err(wasmtime::Error::msg(
                "Wizer module initialization cannot make progress; check for an unresolved top-level await",
            ))
        }
        Some(Err(error))
            if error.downcast_ref::<wasmtime::Trap>() != Some(&wasmtime::Trap::Interrupt) =>
        {
            Err(error)
        }
        _ => Err(wasmtime::Error::msg(format!(
            "Wizer module initialization did not finish within {} seconds",
            INITIALIZATION_TIMEOUT.as_secs()
        ))),
    }
}

/// Prefixes for imports that are handled by real implementations
/// and should not be stubbed with traps. Only list the specific WASI
/// namespaces that wasmtime-wasi, wasmtime-wasi-http, and the logging
/// stub actually register — not all `wasi:*` (e.g. `wasi:blobstore`
/// and `wasi:keyvalue` are NOT provided and must be stubbed).
const KNOWN_IMPORT_PREFIXES: &[&str] = &[
    "wasi:io/",
    "wasi:clocks/",
    "wasi:filesystem/",
    "wasi:random/",
    "wasi:cli/",
    "wasi:sockets/",
    "wasi:http/",
    "wasi:logging/",
];

/// Collect resource types that appear in WASI imports.
///
/// Non-WASI interfaces (like `golem:agent/host`) can re-export WASI resource
/// types (e.g. `pollable`). When stubbing those interfaces we must skip
/// resources already registered by wasmtime-wasi, otherwise the linker will
/// reject the type identity mismatch.
///
/// The component type system uses the same `ResourceType` value for the same
/// underlying WIT resource definition regardless of which interface references
/// it, so we can compare them with `==`.
fn collect_wasi_resource_types(component: &Component, engine: &Engine) -> Vec<ResourceType> {
    let mut known = Vec::new();
    let component_type = component.component_type();

    for (import_name, item) in component_type.imports(engine) {
        if KNOWN_IMPORT_PREFIXES
            .iter()
            .any(|prefix| import_name.starts_with(prefix))
        {
            collect_resource_types_from_item(&item.ty, engine, &mut known);
        }
    }

    known
}

fn collect_resource_types_from_item(
    item: &ComponentItem,
    engine: &Engine,
    known: &mut Vec<ResourceType>,
) {
    match item {
        ComponentItem::ComponentInstance(inst) => {
            for (_name, export_item) in inst.exports(engine) {
                collect_resource_types_from_item(&export_item.ty, engine, known);
            }
        }
        ComponentItem::Resource(res_ty) if !known.contains(res_ty) => {
            known.push(*res_ty);
        }
        _ => {}
    }
}

/// Stub unknown component imports with trapping functions.
///
/// Iterates over the component's imports using the public `component_type()` API
/// and registers trap stubs for any imports not matching known prefixes.
/// This preserves wasmtime's semver version aliasing for WASI interfaces
/// while ensuring unknown imports (e.g. `golem:api/host`) don't cause
/// instantiation failures.
///
/// Resource types that were already registered by wasmtime-wasi are skipped
/// to avoid "mismatched resource types" errors when non-WASI interfaces
/// re-export WASI resources (e.g. `pollable`).
fn stub_unknown_imports(
    linker: &mut Linker<WizerHost>,
    component: &Component,
) -> wasmtime::Result<()> {
    let engine = linker.engine().clone();
    let component_type = component.component_type();

    let wasi_resources = collect_wasi_resource_types(component, &engine);

    for (import_name, item) in component_type.imports(&engine) {
        if KNOWN_IMPORT_PREFIXES
            .iter()
            .any(|prefix| import_name.starts_with(prefix))
        {
            continue;
        }

        stub_component_item(
            &mut linker.root(),
            import_name,
            import_name,
            &item.ty,
            &engine,
            &wasi_resources,
        )?;
    }

    Ok(())
}

/// `fqn` is the import path of `name`, in the same `interface#function` form
/// as the pre-initialization I/O diagnostics, so a trap names the versioned
/// interface and not only the bare function.
fn stub_component_item(
    linker_instance: &mut LinkerInstance<'_, WizerHost>,
    name: &str,
    fqn: &str,
    item: &ComponentItem,
    engine: &Engine,
    wasi_resources: &[ResourceType],
) -> wasmtime::Result<()> {
    match item {
        ComponentItem::ComponentInstance(inst) => {
            let mut nested = linker_instance.instance(name)?;
            for (export_name, export_item) in inst.exports(engine) {
                stub_component_item(
                    &mut nested,
                    export_name,
                    &format!("{fqn}#{export_name}"),
                    &export_item.ty,
                    engine,
                    wasi_resources,
                )?;
            }
        }
        ComponentItem::ComponentFunc(func_ty) if func_ty.async_() => {
            let fqn = fqn.to_string();
            linker_instance.func_new_concurrent(name, move |_accessor, _ty, _args, _results| {
                let fqn = fqn.clone();
                Box::pin(async move {
                    Err(wasmtime::Error::msg(format!(
                        "wizer pre-initialization called unknown import `{fqn}` — \
                             this import is not available during pre-initialization"
                    )))
                })
            })?;
        }
        ComponentItem::ComponentFunc(_) => {
            let fqn = fqn.to_string();
            linker_instance.func_new(name, move |_ctx, _ty, _args, _results| {
                Err(wasmtime::Error::msg(format!(
                    "wizer pre-initialization called unknown import `{fqn}` — \
                     this import is not available during pre-initialization"
                )))
            })?;
        }
        ComponentItem::Resource(res_ty) => {
            if wasi_resources.contains(res_ty) {
                // This resource type is already registered by wasmtime-wasi
                // (e.g. pollable). Skip it to avoid type identity mismatches.
            } else {
                let ty = ResourceType::host::<()>();
                linker_instance.resource(name, ty, |_, _| Ok(()))?;
            }
        }
        _ => {}
    }
    Ok(())
}
