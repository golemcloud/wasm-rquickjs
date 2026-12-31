use futures::future::AbortHandle;
use rquickjs::{AsyncContext, AsyncRuntime, CatchResultExt, Function, JsLifetime, Module, Value};
use std::cell::{Cell, RefCell};
#[cfg(feature = "typescript-compiler-profiling")]
use std::collections::BTreeMap;
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::io::Write;
use std::num::NonZeroUsize;
use std::path::{Component, Path, PathBuf};
use std::rc::Rc;
use std::sync::atomic::AtomicUsize;
use std::sync::{Arc, Mutex, Weak};
use std::task::{Context, Wake, Waker};
#[cfg(feature = "typescript-compiler-profiling")]
use std::time::{Duration, Instant};

#[derive(Default, JsLifetime)]
struct VariantCaseTagCache<'js> {
    tags: RefCell<HashMap<String, rquickjs::String<'js>>>,
}

pub fn variant_case_tag<'js>(
    ctx: &rquickjs::Ctx<'js>,
    name: &'static str,
) -> rquickjs::Result<rquickjs::String<'js>> {
    let cache = ctx
        .userdata::<VariantCaseTagCache<'js>>()
        .expect("variant tag cache not initialized");
    if let Some(tag) = cache.tags.borrow().get(name) {
        return Ok(tag.clone());
    }

    let tag = rquickjs::String::from_str(ctx.clone(), name)?;
    cache.tags.borrow_mut().insert(name.to_owned(), tag.clone());
    Ok(tag)
}

#[cfg(feature = "typescript-compiler-profiling")]
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExecutionProfileSnapshot {
    pub(crate) version: u32,
    pub(crate) phases_ms: BTreeMap<String, f64>,
    pub(crate) total_ms: f64,
    pub(crate) counters: BTreeMap<String, u64>,
}

#[cfg(feature = "typescript-compiler-profiling")]
pub(crate) struct ExecutionProfile {
    started: Instant,
    last_phase: Cell<Instant>,
    phases: RefCell<BTreeMap<String, Duration>>,
    counters: RefCell<BTreeMap<String, u64>>,
}

#[cfg(feature = "typescript-compiler-profiling")]
impl ExecutionProfile {
    pub(crate) fn new(started: Instant) -> Self {
        Self {
            started,
            last_phase: Cell::new(Instant::now()),
            phases: RefCell::default(),
            counters: RefCell::default(),
        }
    }

    pub(crate) fn set_duration(&self, name: &str, duration: Duration) {
        self.phases.borrow_mut().insert(name.to_string(), duration);
    }

    pub(crate) fn mark(&self, name: &str) {
        let now = Instant::now();
        self.set_duration(
            name,
            now.saturating_duration_since(self.last_phase.replace(now)),
        );
    }

    pub(crate) fn increment(&self, name: &str) {
        self.add(name, 1);
    }

    pub(crate) fn add(&self, name: &str, value: u64) {
        let mut counters = self.counters.borrow_mut();
        let counter = counters.entry(name.to_string()).or_default();
        *counter = counter.saturating_add(value);
    }

    pub(crate) fn snapshot(&self) -> ExecutionProfileSnapshot {
        let phases = self.phases.borrow();
        let queue_delay = phases.get("queueDelay").copied().unwrap_or_default();
        ExecutionProfileSnapshot {
            version: 1,
            phases_ms: phases
                .iter()
                .map(|(name, duration)| (name.clone(), duration.as_secs_f64() * 1000.0))
                .collect(),
            total_ms: (queue_delay + self.started.elapsed()).as_secs_f64() * 1000.0,
            counters: self.counters.borrow().clone(),
        }
    }
}

/// Mutable services owned by one QuickJS runtime.
///
/// These live in rquickjs runtime userdata rather than the component-global
/// `JsState`, so additional runtimes can use built-ins without reaching into
/// the main component runtime.
pub(crate) struct RuntimeServices {
    pub(crate) timers: Rc<TimerServices>,
    pub(crate) node_package_deprecation_warnings: RefCell<HashSet<String>>,
    pub(crate) package_json_cache: super::module_loading::PackageJsonCache,
    pub(crate) cjs_module_probe_session: super::module_loading::CjsModuleProbeSession,
    pub(crate) cjs_loader_realpath_cache: RefCell<HashMap<String, String>>,
    pub(crate) esm_loader_realpath_cache: RefCell<HashMap<String, String>>,
    pub(crate) registered_file_urls: RefCell<super::module_loading::RegisteredFileUrlRegistry>,
    #[cfg(feature = "test-observability")]
    loader_realpath_cache_hit_count: Cell<u64>,
    #[cfg(feature = "test-observability")]
    loader_realpath_system_call_count: Cell<u64>,
    #[cfg(feature = "test-observability")]
    loader_realpath_segment_call_count: Cell<u64>,
    #[cfg(feature = "test-observability")]
    loader_realpath_prefix_cache_hit_count: Cell<u64>,
    #[cfg(feature = "test-observability")]
    loader_realpath_segment_system_call_count: Cell<u64>,
    pub(crate) process: ProcessServices,
    pub(crate) fs: RefCell<FsServices>,
    output: RefCell<Rc<dyn RuntimeOutputSink>>,
    pub(crate) execution_jobs: RefCell<HashMap<usize, Rc<crate::builtin::execution::ExecutionJob>>>,
    pub(crate) next_execution_job_id: Cell<usize>,
    pub(crate) execution_enabled: Cell<bool>,
    pub(crate) node_child: RefCell<Option<Rc<crate::builtin::child_process::p3::ChildState>>>,
    pub(crate) exported_resources: ExportedResourceLedger,
    #[cfg(feature = "typescript-compiler-profiling")]
    pub(crate) execution_profile: Option<Rc<ExecutionProfile>>,
}

impl Default for RuntimeServices {
    fn default() -> Self {
        Self {
            timers: Rc::default(),
            node_package_deprecation_warnings: RefCell::default(),
            package_json_cache: Default::default(),
            cjs_module_probe_session: Default::default(),
            cjs_loader_realpath_cache: RefCell::default(),
            esm_loader_realpath_cache: RefCell::default(),
            registered_file_urls: RefCell::default(),
            #[cfg(feature = "test-observability")]
            loader_realpath_cache_hit_count: Cell::new(0),
            #[cfg(feature = "test-observability")]
            loader_realpath_system_call_count: Cell::new(0),
            #[cfg(feature = "test-observability")]
            loader_realpath_segment_call_count: Cell::new(0),
            #[cfg(feature = "test-observability")]
            loader_realpath_prefix_cache_hit_count: Cell::new(0),
            #[cfg(feature = "test-observability")]
            loader_realpath_segment_system_call_count: Cell::new(0),
            process: ProcessServices::default(),
            fs: RefCell::new(FsServices::default()),
            output: RefCell::new(Rc::new(ComponentOutputSink)),
            execution_jobs: RefCell::default(),
            next_execution_job_id: Cell::new(1),
            execution_enabled: Cell::new(true),
            node_child: RefCell::default(),
            exported_resources: ExportedResourceLedger::default(),
            #[cfg(feature = "typescript-compiler-profiling")]
            execution_profile: None,
        }
    }
}

/// Native ownership state for JavaScript objects exposed as component-model resources.
///
/// Every live host `own<T>` handle contributes one owner. The JavaScript resource table keeps
/// the object reachable while at least one owner remains; borrowed handles do not affect this
/// ledger. The ledger is runtime userdata.
pub(crate) struct ExportedResourceLedger {
    next_id: Cell<usize>,
    owners: RefCell<HashMap<usize, NonZeroUsize>>,
}

impl Default for ExportedResourceLedger {
    fn default() -> Self {
        Self {
            next_id: Cell::new(1),
            owners: RefCell::default(),
        }
    }
}

impl ExportedResourceLedger {
    fn acquire_new(&self) -> usize {
        let id = self.next_id.get();
        self.next_id
            .set(id.checked_add(1).expect("exported resource id overflow"));
        let previous = self
            .owners
            .borrow_mut()
            .insert(id, NonZeroUsize::new(1).unwrap());
        debug_assert!(previous.is_none());
        id
    }

    fn retain(&self, id: usize) -> bool {
        let mut owners = self.owners.borrow_mut();
        let Some(count) = owners.get_mut(&id) else {
            return false;
        };
        *count = NonZeroUsize::new(
            count
                .get()
                .checked_add(1)
                .expect("exported resource owner count overflow"),
        )
        .unwrap();
        true
    }

    fn release(&self, id: usize) -> Option<bool> {
        let mut owners = self.owners.borrow_mut();
        let count = owners.get_mut(&id)?;
        if count.get() == 1 {
            owners.remove(&id);
            Some(true)
        } else {
            *count = NonZeroUsize::new(count.get() - 1).unwrap();
            Some(false)
        }
    }

    fn discard(&self, id: usize) {
        self.owners.borrow_mut().remove(&id);
    }

    fn contains(&self, id: usize) -> bool {
        self.owners.borrow().contains_key(&id)
    }

    fn owner_count(&self, id: usize) -> Option<usize> {
        self.owners.borrow().get(&id).map(|count| count.get())
    }
}

fn exported_resource_id<'js>(
    resource_ids: &rquickjs::Object<'js>,
    resource: &rquickjs::Object<'js>,
) -> rquickjs::Result<Option<usize>> {
    let get: rquickjs::Function = resource_ids.get("get")?;
    get.call((
        rquickjs::function::This(resource_ids.clone()),
        resource.clone(),
    ))
}

fn set_exported_resource_id<'js>(
    resource_ids: &rquickjs::Object<'js>,
    resource: &rquickjs::Object<'js>,
    id: usize,
) -> rquickjs::Result<()> {
    let set: rquickjs::Function = resource_ids.get("set")?;
    let _: rquickjs::Value = set.call((
        rquickjs::function::This(resource_ids.clone()),
        resource.clone(),
        id,
    ))?;
    Ok(())
}

fn delete_exported_resource_id<'js>(
    resource_ids: &rquickjs::Object<'js>,
    resource: &rquickjs::Object<'js>,
) -> rquickjs::Result<()> {
    let delete: rquickjs::Function = resource_ids.get("delete")?;
    let _: bool = delete.call((
        rquickjs::function::This(resource_ids.clone()),
        resource.clone(),
    ))?;
    Ok(())
}

pub(crate) fn acquire_exported_resource<'js>(
    ctx: &rquickjs::Ctx<'js>,
    resource: rquickjs::Object<'js>,
    table_name: &str,
    id_map_name: &str,
) -> rquickjs::Result<usize> {
    let services = ctx
        .userdata::<RuntimeServices>()
        .expect("runtime services not initialized");
    let ledger = &services.exported_resources;
    let resource_table: rquickjs::Object = ctx.globals().get(table_name)?;
    let resource_ids: rquickjs::Object = ctx.globals().get(id_map_name)?;

    if let Some(id) = exported_resource_id(&resource_ids, &resource)? {
        let registered = resource_table.get::<_, rquickjs::Object>(id.to_string());
        if ledger.contains(id)
            && registered
                .as_ref()
                .is_ok_and(|registered| registered == &resource)
        {
            assert!(ledger.retain(id));
            return Ok(id);
        }

        // Recover defensively from partially initialized state without mutating the resource
        // object itself. A WeakMap remains writable even when the resource is frozen or sealed.
        delete_exported_resource_id(&resource_ids, &resource)?;
        if registered
            .as_ref()
            .is_ok_and(|registered| registered == &resource)
        {
            resource_table.remove(id.to_string())?;
        }
    }

    let id = ledger.acquire_new();
    if let Err(error) = resource_table.set(id.to_string(), resource.clone()) {
        ledger.discard(id);
        return Err(error);
    }
    if let Err(error) = set_exported_resource_id(&resource_ids, &resource, id) {
        let _ = resource_table.remove(id.to_string());
        ledger.discard(id);
        return Err(error);
    }
    Ok(id)
}

pub(crate) fn release_exported_resource(
    ctx: &rquickjs::Ctx<'_>,
    id: usize,
    table_name: &str,
    id_map_name: &str,
) -> rquickjs::Result<()> {
    let services = ctx
        .userdata::<RuntimeServices>()
        .expect("runtime services not initialized");
    let owner_count = services.exported_resources.owner_count(id).ok_or_else(|| {
        rquickjs::Error::new_from_js_message(
            "live exported resource",
            "released exported resource",
            format!("resource id {id} has no owner"),
        )
    })?;
    if owner_count > 1 {
        assert_eq!(services.exported_resources.release(id), Some(false));
        return Ok(());
    }

    let resource_table: rquickjs::Object = ctx.globals().get(table_name)?;
    let resource_ids: rquickjs::Object = ctx.globals().get(id_map_name)?;
    if let Ok(resource) = resource_table.get::<_, rquickjs::Object>(id.to_string()) {
        delete_exported_resource_id(&resource_ids, &resource)?;
    }
    resource_table.remove(id.to_string())?;
    assert_eq!(services.exported_resources.release(id), Some(true));
    Ok(())
}

pub(crate) struct FsServices {
    pub(crate) files: HashMap<i32, std::fs::File>,
    pub(crate) next_fd: i32,
    pub(crate) path_mode_overrides: HashMap<String, u32>,
    pub(crate) fd_mode_overrides: HashMap<i32, u32>,
    pub(crate) fd_paths: HashMap<i32, String>,
}

impl Default for FsServices {
    fn default() -> Self {
        Self {
            files: HashMap::new(),
            next_fd: 10,
            path_mode_overrides: HashMap::new(),
            fd_mode_overrides: HashMap::new(),
            fd_paths: HashMap::new(),
        }
    }
}

impl FsServices {
    pub(crate) fn insert_file(&mut self, file: std::fs::File) -> i32 {
        let fd = self.next_fd;
        self.next_fd += 1;
        self.files.insert(fd, file);
        fd
    }
}

#[derive(Default)]
pub(crate) struct ProcessServices {
    isolated: RefCell<Option<IsolatedProcessState>>,
}

struct IsolatedProcessState {
    argv: Vec<String>,
    env: HashMap<String, String>,
    cwd: PathBuf,
}

impl ProcessServices {
    pub(crate) fn configure(
        &self,
        argv: Vec<String>,
        env: HashMap<String, String>,
        cwd: PathBuf,
    ) -> std::io::Result<()> {
        let cwd = normalize_absolute_path(&cwd)?;
        super::preinit::check("execution cwd validation", cwd.display());
        if !cwd.is_dir() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                "process cwd is not a directory",
            ));
        }
        *self.isolated.borrow_mut() = Some(IsolatedProcessState { argv, env, cwd });
        Ok(())
    }

    pub(crate) fn args(&self) -> Vec<String> {
        self.isolated
            .borrow()
            .as_ref()
            .map(|state| state.argv.clone())
            .unwrap_or_else(|| std::env::args().collect())
    }

    pub(crate) fn env(&self) -> HashMap<String, String> {
        self.isolated
            .borrow()
            .as_ref()
            .map(|state| state.env.clone())
            .unwrap_or_else(|| std::env::vars().collect())
    }

    pub(crate) fn cwd(&self) -> PathBuf {
        if super::preinit::is_active() {
            return PathBuf::from("/");
        }
        self.isolated
            .borrow()
            .as_ref()
            .map(|state| state.cwd.clone())
            .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/")))
    }

    /// Resolve a guest path without mutating the component-wide process cwd.
    ///
    /// Owned runtimes can execute concurrently, so relative filesystem paths
    /// must be anchored in this runtime's process state rather than delegated
    /// to `std::fs` (which would use shared ambient state).
    pub(crate) fn resolve_path(&self, path: &Path) -> std::io::Result<PathBuf> {
        let anchored = if path.is_absolute() {
            path.to_path_buf()
        } else {
            self.cwd().join(path)
        };
        normalize_absolute_path(&anchored)
    }

    pub(crate) fn chdir(&self, path: &Path) -> std::io::Result<()> {
        super::preinit::check("process.chdir", path.display());
        let mut isolated = self.isolated.borrow_mut();
        let Some(state) = isolated.as_mut() else {
            return std::env::set_current_dir(path);
        };
        let resolved = if path.is_absolute() {
            normalize_absolute_path(path)?
        } else {
            normalize_absolute_path(&state.cwd.join(path))?
        };
        if !resolved.is_dir() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                "cwd is not a directory",
            ));
        }
        state.cwd = resolved;
        Ok(())
    }
}

pub(crate) fn normalize_absolute_path(path: &Path) -> std::io::Result<PathBuf> {
    if !path.is_absolute() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "path must be absolute",
        ));
    }
    let mut normalized = PathBuf::from("/");
    for component in path.components() {
        match component {
            Component::RootDir | Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            Component::Normal(part) => normalized.push(part),
            Component::Prefix(_) => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "unsupported path prefix",
                ));
            }
        }
    }
    Ok(normalized)
}

pub(crate) trait RuntimeOutputSink {
    fn write_stdout(&self, data: &str);
    fn write_stderr(&self, data: &str);

    fn is_component_output(&self) -> bool {
        false
    }
}

struct ComponentOutputSink;

fn write_preinit_stdio(stream: wasip2::io::streams::OutputStream, data: &str) {
    // Own and drop this stream within the call. libc caches its stdio handles
    // in linear memory; those optimizer-store resources cannot survive Wizer.
    // These are the residual P2 bindings, like Rust's own P2 stdio.
    let mut start = 0;
    while start < data.len() {
        // WASI blocking-write-and-flush accepts at most 4096 bytes. Preserve
        // UTF-8 boundaries for hosts that consume each flushed write as text.
        let mut end = (start + 4096).min(data.len());
        while !data.is_char_boundary(end) {
            end -= 1;
        }
        if stream
            .blocking_write_and_flush(&data.as_bytes()[start..end])
            .is_err()
        {
            break;
        }
        start = end;
    }
}

impl RuntimeOutputSink for ComponentOutputSink {
    fn write_stdout(&self, data: &str) {
        if super::preinit::is_active() {
            write_preinit_stdio(wasip2::cli::stdout::get_stdout(), data);
            return;
        }
        let _ = std::io::stdout().write_all(data.as_bytes());
        let _ = std::io::stdout().flush();
    }

    fn write_stderr(&self, data: &str) {
        if super::preinit::is_active() {
            write_preinit_stdio(wasip2::cli::stderr::get_stderr(), data);
            return;
        }
        let _ = std::io::stderr().write_all(data.as_bytes());
        let _ = std::io::stderr().flush();
    }

    fn is_component_output(&self) -> bool {
        true
    }
}

impl RuntimeServices {
    #[cfg(feature = "test-observability")]
    pub(crate) fn record_loader_realpath_cache_hit(&self) {
        self.loader_realpath_cache_hit_count
            .set(self.loader_realpath_cache_hit_count.get().saturating_add(1));
    }

    #[cfg(feature = "test-observability")]
    pub(crate) fn loader_realpath_cache_hit_count(&self) -> u64 {
        self.loader_realpath_cache_hit_count.get()
    }

    #[cfg(feature = "test-observability")]
    pub(crate) fn reset_loader_realpath_cache_hit_count(&self) {
        self.loader_realpath_cache_hit_count.set(0);
    }

    #[cfg(feature = "test-observability")]
    pub(crate) fn record_loader_realpath_system_call(&self) {
        self.loader_realpath_system_call_count.set(
            self.loader_realpath_system_call_count
                .get()
                .saturating_add(1),
        );
    }

    #[cfg(feature = "test-observability")]
    pub(crate) fn loader_realpath_system_call_count(&self) -> u64 {
        self.loader_realpath_system_call_count.get()
    }

    #[cfg(feature = "test-observability")]
    pub(crate) fn reset_loader_realpath_system_call_count(&self) {
        self.loader_realpath_system_call_count.set(0);
    }

    #[cfg(feature = "test-observability")]
    pub(crate) fn record_loader_realpath_segment(&self, prefix_cache_hit: bool) {
        self.loader_realpath_segment_call_count.set(
            self.loader_realpath_segment_call_count
                .get()
                .saturating_add(1),
        );
        let counter = if prefix_cache_hit {
            &self.loader_realpath_prefix_cache_hit_count
        } else {
            &self.loader_realpath_segment_system_call_count
        };
        counter.set(counter.get().saturating_add(1));
    }

    #[cfg(feature = "test-observability")]
    pub(crate) fn loader_realpath_segment_counts(&self) -> (u64, u64, u64) {
        (
            self.loader_realpath_segment_call_count.get(),
            self.loader_realpath_prefix_cache_hit_count.get(),
            self.loader_realpath_segment_system_call_count.get(),
        )
    }

    #[cfg(feature = "test-observability")]
    pub(crate) fn reset_loader_realpath_segment_counts(&self) {
        self.loader_realpath_segment_call_count.set(0);
        self.loader_realpath_prefix_cache_hit_count.set(0);
        self.loader_realpath_segment_system_call_count.set(0);
    }

    pub(crate) fn output_sink(&self) -> Rc<dyn RuntimeOutputSink> {
        self.output.borrow().clone()
    }

    pub(crate) fn set_output_sink(&self, output: Rc<dyn RuntimeOutputSink>) {
        *self.output.borrow_mut() = output;
    }

    #[cfg(feature = "typescript-compiler-profiling")]
    pub(crate) fn execution_profile(&self) -> Option<Rc<ExecutionProfile>> {
        self.execution_profile.clone()
    }
}

/// A standalone QuickJS runtime with all context-local native services installed.
///
/// It deliberately does not initialize component resource bridges, builtin JS
/// wiring, or the generated component user module. Those are explicit policies
/// layered on top by the main component runtime and by future execution jobs.
pub(crate) struct OwnedJsRuntime {
    pub(crate) rt: AsyncRuntime,
    pub(crate) ctx: AsyncContext,
}

fn drain_process_turn_queues(ctx: &rquickjs::Ctx<'_>) -> rquickjs::Result<bool> {
    let mut drained_any = false;
    loop {
        let drained_next_ticks = match ctx
            .globals()
            .get::<_, Function>("__wasm_rquickjs_drainNextTick")
        {
            Ok(drain) => drain.call::<_, usize>(())?,
            Err(_) => 0,
        };
        let mut executed_jobs = 0usize;
        while ctx.execute_pending_job() {
            executed_jobs += 1;
        }
        if drained_next_ticks == 0 && executed_jobs == 0 {
            return Ok(drained_any);
        }
        drained_any = true;
    }
}

/// Runs the private Node-compatible end-of-turn promise rejection checkpoint.
///
/// QuickJS jobs are drained only after `process.nextTick`, and the rejection
/// event is emitted only after both queues stabilize. Work scheduled by the
/// event handlers is then drained before the next host callback is allowed to
/// run. Rejection events and the work they create are processed to a fixpoint,
/// matching Node's `processTicksAndRejections` loop.
pub(crate) fn run_process_turn_checkpoint(ctx: &rquickjs::Ctx<'_>) -> rquickjs::Result<bool> {
    let checkpoint = ctx
        .globals()
        .get::<_, Function>("__wasm_rquickjs_unhandled_rejection_checkpoint")
        .ok();
    let mut did_work = false;
    loop {
        did_work |= drain_process_turn_queues(ctx)?;
        let emitted = match &checkpoint {
            Some(checkpoint) => checkpoint.call::<_, usize>(())?,
            None => 0,
        };
        if emitted == 0 {
            return Ok(did_work);
        }
        did_work = true;
    }
}

impl OwnedJsRuntime {
    pub(crate) async fn new() -> Self {
        Self::try_new()
            .await
            .expect("Failed to create JavaScript runtime")
    }

    /// Returns errors from QuickJS runtime/context creation and diagnostic capture.
    pub(crate) async fn try_new() -> rquickjs::Result<Self> {
        Self::new_inner(
            #[cfg(feature = "typescript-compiler-profiling")]
            None,
        )
        .await
    }

    #[cfg(feature = "typescript-compiler-profiling")]
    pub(crate) async fn new_profiled(profile: Rc<ExecutionProfile>) -> Self {
        Self::new_inner(Some(profile))
            .await
            .expect("Failed to create JavaScript runtime")
    }

    async fn new_inner(
        #[cfg(feature = "typescript-compiler-profiling")] profile: Option<Rc<ExecutionProfile>>,
    ) -> rquickjs::Result<Self> {
        // Allocate through the global allocator, which zeroes large blocks before it frees them.
        let rt = AsyncRuntime::new_with_alloc(super::zero_on_free::QuickJsAllocator)?;
        // QuickJS defines zero as unlimited. The component's shared wasm32
        // linear memory remains the outer bound, so do not impose a smaller
        // per-runtime ceiling on execution jobs.
        rt.set_memory_limit(0).await;
        // Bound bootstrap garbage before the first automatic collection. The
        // engine subsequently adapts this threshold to the retained live heap.
        rt.set_gc_threshold(32 * 1024 * 1024).await;
        let ctx = AsyncContext::full(&rt).await?;

        #[cfg(feature = "typescript-compiler-profiling")]
        let stored_profile = profile.clone();
        rquickjs::AsyncContext::async_with(&ctx, async |ctx| {
            let services = RuntimeServices::default();
            #[cfg(feature = "typescript-compiler-profiling")]
            let services = {
                let mut services = services;
                services.execution_profile = stored_profile;
                services
            };
            ctx.store_userdata(services)
                .expect("Failed to initialize runtime services");
            // Child bootstrap must return diagnostic allocation failures to its
            // caller rather than trapping the entire component.
            super::error_formatting::initialize(&ctx)?;
            super::promise_hook::initialize(&ctx);
            super::custom_invocation_context::initialize(&ctx)?;
            super::import_abort::initialize(&ctx)?;
            // The invocation whose work runs now, for queues kept in JavaScript such as
            // `process.nextTick`.
            ctx.globals().set(
                "__wasm_rquickjs_job_owner",
                Function::new(ctx.clone(), |ctx: rquickjs::Ctx<'_>| {
                    super::invocation::job_owner_of(&ctx) as f64
                })?,
            )?;
            ctx.store_userdata(VariantCaseTagCache::default())
                .expect("Failed to initialize variant tag cache");
            #[cfg(feature = "test-observability")]
            crate::builtin::install_gc_observability(&ctx)
                .expect("Failed to initialize GC observability");
            #[cfg(feature = "test-observability")]
            super::promise_hook::test_context_store::install(&ctx)
                .expect("Failed to initialize the test context store");
            Ok::<(), rquickjs::Error>(())
        })
        .await?;

        #[cfg(feature = "typescript-compiler-profiling")]
        if let Some(profile) = &profile {
            profile.mark("runtimeCreation");
        }

        super::module_loading::initialize_module_loading(&rt, &ctx).await;

        #[cfg(feature = "typescript-compiler-profiling")]
        if let Some(profile) = &profile {
            profile.mark("loaderInitialization");
        }

        rt.set_host_promise_rejection_tracker(Some(Box::new(
            |ctx, promise, reason, is_handled| {
                if let Ok(handler) = ctx
                    .globals()
                    .get::<_, Function>("__wasm_rquickjs_rejection_tracker")
                {
                    let _ = handler.call::<_, Value>((promise, reason, is_handled));
                }
            },
        )))
        .await;

        Ok(Self { rt, ctx })
    }

    /// Install the ordinary Node-compatible global environment without loading
    /// the generated component entry module or any generated WIT bridge state.
    pub(crate) async fn initialize_node_builtins(&self) -> Result<(), String> {
        initialize_dispose_symbols(&self.ctx).await?;
        self.rt.idle().await;
        super::p3::JsState::initialize_async_value_helpers(&self.ctx).await;
        initialize_builtin_wiring(&self.ctx).await?;
        self.rt.idle().await;
        Ok(())
    }

    pub(crate) async fn configure_process(
        &self,
        argv: Vec<String>,
        env: HashMap<String, String>,
        cwd: PathBuf,
    ) -> Result<(), String> {
        rquickjs::AsyncContext::async_with(&self.ctx, async |ctx| {
            ctx.userdata::<RuntimeServices>()
                .expect("runtime services not initialized")
                .process
                .configure(argv, env, cwd)
                .map_err(|error| error.to_string())
        })
        .await
    }

    pub(crate) async fn set_output_sink(&self, output: Rc<dyn RuntimeOutputSink>) {
        rquickjs::AsyncContext::async_with(&self.ctx, async |ctx| {
            ctx.userdata::<RuntimeServices>()
                .expect("runtime services not initialized")
                .set_output_sink(output);
        })
        .await;
    }

    pub(crate) async fn disable_execution(&self) {
        rquickjs::AsyncContext::async_with(&self.ctx, async |ctx| {
            ctx.userdata::<RuntimeServices>()
                .expect("runtime services not initialized")
                .execution_enabled
                .set(false);
        })
        .await;
    }
}

pub(crate) async fn initialize_dispose_symbols(ctx: &AsyncContext) -> Result<(), String> {
    rquickjs::AsyncContext::async_with(ctx, async |ctx| {
        Module::evaluate(
            ctx.clone(),
            "dispose",
            r#"
            // QuickJS provides the well-known disposal symbols. Generated WIT
            // resources and JavaScript must use the same engine-owned symbol.
            globalThis.__wasm_rquickjs_symbol_dispose = Symbol.dispose;
            "#,
        )
        .catch(&ctx)
        .map_err(|error| {
            format!(
                "Failed to evaluate dispose module initialization:\n{}",
                super::format_caught_error(error)
            )
        })?
        .finish::<()>()
        .catch(&ctx)
        .map_err(|error| {
            format!(
                "Failed to finish dispose module initialization:\n{}",
                super::format_caught_error(error)
            )
        })?;
        Ok::<(), String>(())
    })
    .await
}

pub(crate) async fn initialize_builtin_wiring(ctx: &AsyncContext) -> Result<(), String> {
    let mut source = crate::builtin::wire_builtins();
    // Shared by all crypto tiers, before user modules can capture a
    // reference. QuickJS's context-local PRNG seed remains in the snapshot but
    // is never used by these functions after restoration.
    source.push_str(r#"
        import { random_bytes as __wasm_rquickjs_random_bytes } from '__wasm_rquickjs_builtin/web_crypto_native';
        Math.random = function random() {
            const bytes = __wasm_rquickjs_random_bytes(8);
            let value = 0;
            for (let i = 0; i < 6; i++) {
                value = value * 256 + bytes[i];
            }
            return (value >>> 0) / 281474976710656 + Math.floor(value / 4294967296) / 65536;
        };
    "#);
    source.push_str(r#"
        export { readHostErrorStack as __hostStackReader } from '__wasm_rquickjs_builtin/internal/errors';
    "#);
    rquickjs::AsyncContext::async_with(ctx, async |ctx| {
        let module = Module::declare(ctx.clone(), "__wasm_rquickjs_init_wiring", source)
            .catch(&ctx)
            .map_err(|error| {
                format!(
                    "Failed to evaluate built-in wiring:\n{}",
                    super::format_caught_error(error)
                )
            })?;
        let (module, promise) = module.eval().catch(&ctx).map_err(|error| {
            format!(
                "Failed to start built-in wiring:\n{}",
                super::format_caught_error(error)
            )
        })?;
        promise.finish::<()>().catch(&ctx).map_err(|error| {
            format!(
                "Failed to finish built-in wiring:\n{}",
                super::format_caught_error(error)
            )
        })?;
        let reader = module
            .get("__hostStackReader")
            .map_err(|error| format!("Failed to capture host stack reader: {error}"))?;
        super::error_formatting::install_host_stack_reader(&ctx, reader);
        Ok::<(), String>(())
    })
    .await?;
    // An embedding can supply this ordinary additional JS module to configure
    // runtime-local adapters. Import after builtins but before entry code, also
    // in fresh execution jobs. Registration must be lazy: Wizer evaluates it.
    if crate::JS_ADDITIONAL_MODULES
        .iter()
        .any(|(name, ..)| *name == "wasm-rquickjs-runtime-init")
    {
        rquickjs::AsyncContext::async_with(ctx, async |ctx| {
            Module::import(&ctx, "wasm-rquickjs-runtime-init")
                .catch(&ctx)
                .map_err(super::format_caught_error)?
                .finish::<()>()
                .catch(&ctx)
                .map_err(super::format_caught_error)
        })
        .await?;
    }
    Ok(())
}

pub(crate) async fn initialize_exported_resource_id_map(
    ctx: &AsyncContext,
    map_name: &str,
) -> Result<(), String> {
    rquickjs::AsyncContext::async_with(ctx, async |ctx| {
        Module::evaluate(
            ctx.clone(),
            "__wasm_rquickjs_init_resource_ids",
            format!(
                r#"
                import {{ createPrivateWeakMap }} from "__wasm_rquickjs_builtin/internal/weak_collections";
                globalThis[{map_name:?}] = createPrivateWeakMap();
                "#,
            ),
        )
        .catch(&ctx)
        .map_err(|error| {
            format!(
                "Failed to evaluate exported resource identity initialization:\n{}",
                super::format_caught_error(error)
            )
        })?
        .finish::<()>()
        .catch(&ctx)
        .map_err(|error| {
            format!(
                "Failed to finish exported resource identity initialization:\n{}",
                super::format_caught_error(error)
            )
        })?;
        Ok::<(), String>(())
    })
    .await
}

// RuntimeServices contains no JavaScript-lifetime-bound values.
unsafe impl<'js> JsLifetime<'js> for RuntimeServices {
    type Changed<'to> = RuntimeServices;
}

#[derive(Default)]
pub(crate) struct TimerServices {
    pub(crate) child_owner:
        RefCell<Option<std::rc::Weak<crate::builtin::child_timers::ChildTimers>>>,
    pub(crate) wake_hub: Arc<ComponentWakeHub>,
    pub(crate) component_owned: Cell<bool>,
    pub(crate) abort_handles: RefCell<HashMap<usize, AbortHandle>>,
    pub(crate) last_abort_id: AtomicUsize,
    pub(crate) unrefed_timers: RefCell<HashSet<usize>>,
    pub(crate) active_tasks: RefCell<HashSet<usize>>,
    /// The invocation that registered each component-owned timer; absent means the runtime.
    pub(crate) owners: RefCell<HashMap<usize, u64>>,
    change_waiters: RefCell<Vec<futures::channel::oneshot::Sender<()>>>,
}

/// QuickJS's scheduler keeps one waker. All component drivers use this hub so a short-lived
/// context poll cannot replace the wake target of another driver or idle observer.
#[derive(Default)]
pub(crate) struct ComponentWakeHub {
    listeners: Mutex<Vec<Weak<Mutex<Option<Waker>>>>>,
    polling: AtomicUsize,
}

struct ComponentPollGuard<'a>(&'a AtomicUsize);

impl Drop for ComponentPollGuard<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, std::sync::atomic::Ordering::Relaxed);
    }
}

impl Wake for ComponentWakeHub {
    fn wake(self: Arc<Self>) {
        self.wake_by_ref();
    }

    fn wake_by_ref(self: &Arc<Self>) {
        let mut listeners = self.listeners.lock().expect("component wake hub poisoned");
        let mut wakes = Vec::new();
        listeners.retain(|listener| {
            let Some(listener) = listener.upgrade() else {
                return false;
            };
            if let Some(waker) = listener
                .lock()
                .expect("component wake listener poisoned")
                .as_ref()
            {
                wakes.push(waker.clone());
            }
            true
        });
        drop(listeners);
        for waker in wakes {
            waker.wake();
        }
    }
}

pub(crate) async fn with_component_wake<F: Future>(
    future: F,
    hub: Arc<ComponentWakeHub>,
) -> F::Output {
    let mut future = std::pin::pin!(future);
    let hub_waker = Waker::from(hub.clone());
    let listener = Arc::new(Mutex::new(None));
    let mut registered = false;
    futures::future::poll_fn(|cx| {
        // A QuickJS task has its own ready-queue waker. Preserve it when a nested driver
        // is polled by this runtime, rather than subscribing that queue back to its hub.
        if hub.polling.load(std::sync::atomic::Ordering::Relaxed) != 0 {
            *listener.lock().expect("component wake listener poisoned") = None;
            return future.as_mut().poll(cx);
        }
        if !cx.waker().will_wake(&hub_waker) {
            *listener.lock().expect("component wake listener poisoned") = Some(cx.waker().clone());
            if !registered {
                let mut listeners = hub.listeners.lock().expect("component wake hub poisoned");
                listeners.retain(|listener| listener.strong_count() != 0);
                listeners.push(Arc::downgrade(&listener));
                registered = true;
            }
        } else {
            // A nested driver is already running through this hub; never subscribe the hub
            // to itself, which would turn one wake into recursive notification.
            *listener.lock().expect("component wake listener poisoned") = None;
        }
        hub.polling
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let _guard = ComponentPollGuard(&hub.polling);
        future.as_mut().poll(&mut Context::from_waker(&hub_waker))
    })
    .await
}

pub(crate) async fn with_component_context<F, R>(ctx: &AsyncContext, f: F) -> R
where
    F: for<'js> AsyncFnOnce(rquickjs::Ctx<'js>) -> R + rquickjs::markers::ParallelSend,
    R: rquickjs::markers::ParallelSend + 'static,
{
    let hub = ctx
        .with(|ctx| {
            ctx.userdata::<RuntimeServices>()
                .expect("runtime services not initialized")
                .timers
                .wake_hub
                .clone()
        })
        .await;
    with_component_wake(
        AsyncContext::async_with(ctx, async move |ctx| {
            let mut future = std::pin::pin!(f(ctx.clone()));
            futures::future::poll_fn(|cx| {
                // Let the caller attach Promise handlers and capture immediate errors
                // before ending its JS turn. Otherwise WithFuture drains Promise jobs
                // ahead of nextTick and leaves exceptions from failed jobs pending.
                let result = future.as_mut().poll(cx);
                if result.is_pending()
                    && run_process_turn_checkpoint(&ctx).unwrap_or_else(|error| {
                        panic!("failed to run process turn checkpoint: {error}")
                    })
                {
                    cx.waker().wake_by_ref();
                }
                result
            })
            .await
        }),
        hub,
    )
    .await
}

impl TimerServices {
    pub(crate) fn changed(&self) {
        let waiters = std::mem::take(&mut *self.change_waiters.borrow_mut());
        for waiter in waiters {
            let _ = waiter.send(());
        }
        // Callback progress can complete ordinary QuickJS work while another driver owns
        // its scheduler waker. Sleeping clocks do not themselves subscribe to this hub.
        self.wake_hub.wake_by_ref();
    }

    fn wait_for_change(&self) -> futures::channel::oneshot::Receiver<()> {
        let (sender, receiver) = futures::channel::oneshot::channel();
        let mut waiters = self.change_waiters.borrow_mut();
        waiters.retain(|waiter| !waiter.is_canceled());
        waiters.push(sender);
        receiver
    }

    fn owner_of(&self, key: usize) -> u64 {
        self.owners
            .borrow()
            .get(&key)
            .copied()
            .unwrap_or(super::invocation::RUNTIME_OWNER)
    }

    /// Referenced timers registered by `owner`.
    fn referenced_count(&self, owner: u64) -> usize {
        let unrefed = self.unrefed_timers.borrow();
        self.abort_handles
            .borrow()
            .keys()
            .filter(|key| !unrefed.contains(key) && self.owner_of(**key) == owner)
            .count()
    }

    fn has_active_tasks(&self, owner: u64) -> bool {
        self.active_tasks
            .borrow()
            .iter()
            .any(|key| self.owner_of(*key) == owner)
    }

    /// Aborts the unreferenced timers registered by `owner`.
    pub(crate) fn abort_unrefed(&self, owner: u64) {
        let unrefed: Vec<usize> = self
            .unrefed_timers
            .borrow()
            .iter()
            .copied()
            .filter(|key| self.owner_of(*key) == owner)
            .collect();
        let mut abort_handles = self.abort_handles.borrow_mut();
        let mut unrefed_mut = self.unrefed_timers.borrow_mut();
        for id in &unrefed {
            if let Some(handle) = abort_handles.remove(id) {
                handle.abort();
            }
            unrefed_mut.remove(id);
        }
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.abort_handles.borrow().is_empty()
            && self.unrefed_timers.borrow().is_empty()
            && self.active_tasks.borrow().is_empty()
    }
}

/// Timer clock waits live outside the component's QuickJS scheduler. Consequently its idle
/// probe describes ordinary asynchronous work, including referenced TCP accept/read tasks.
/// Drop a pending probe after each poll: rquickjs otherwise holds its runtime lock while idle
/// waits, preventing an external timer callback from entering the context to finish that work.
///
/// Only the current invocation's jobs, scheduler futures and timers are considered.
pub(crate) async fn idle_component_runtime(rt: &AsyncRuntime, ctx: &AsyncContext) {
    let owner = super::invocation::current();
    let timers = AsyncContext::async_with(ctx, async |ctx| {
        ctx.userdata::<RuntimeServices>()
            .expect("runtime services not initialized")
            .timers
            .clone()
    })
    .await;
    loop {
        with_component_wake(
            futures::future::poll_fn(|cx| {
                let mut idle = std::pin::pin!(rt.idle());
                idle.as_mut().poll(cx)
            }),
            timers.wake_hub.clone(),
        )
        .await;

        // No await or JS call may separate this snapshot from the return/registration below.
        // A timer callback cannot interleave while this single-threaded component poll runs.
        if timers.referenced_count(owner) == 0 {
            timers.abort_unrefed(owner);
        }
        if !timers.has_active_tasks(owner) {
            return;
        }
        let changed = timers.wait_for_change();
        let _ = changed.await;
    }
}
