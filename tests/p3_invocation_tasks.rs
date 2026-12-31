//! End-to-end tests that each exported call's JavaScript work runs on that call's own
//! component-model task.
//!
//! The component under test is generated from `examples/p3/invocation-tasks`. The host attributes
//! every host call the way Golem does: by the task group of the calling task, using the Golem
//! Wasmtime fork's `TaskGroupHook`. A task group is created for each host-to-guest call and holds
//! that call's task and its subtasks; it finishes when all of them have exited. The tests run
//! overlapping calls on one instance and check which call each host effect is attributed to, when
//! each call returns, and when each call's task group finishes.
#![cfg(feature = "use-golem-wasmtime")]

use camino::{Utf8Path, Utf8PathBuf};
use camino_tempfile::Utf8TempDir;
use futures::StreamExt;
use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};
use wasm_rquickjs::{
    EmbeddingMode, GenerationTarget, JsModuleSpec, WrapperCrateOptions,
    generate_wrapper_crate_with_options,
};
use wasmtime::component::{
    Accessor, Component, Func, HasSelf, Linker, Source, StreamConsumer, StreamReader, StreamResult,
    TaskGroupHook, TaskGroupId, Val, bindgen,
};
use wasmtime::{Config, Engine, Result, Store, StoreContextMut};
use wasmtime_wasi::p2::pipe::MemoryOutputPipe;
use wasmtime_wasi::{ResourceTable, WasiCtxBuilder, WasiCtxView};
use wasmtime_wasi_http::{WasiHttpCtx, WasiHttpCtxView, WasiHttpView};

mod p3_build;

bindgen!({
    world: "invocation-tasks",
    path: "examples/p3/invocation-tasks/wit",
});

use test::invocation_tasks::effects as host_effects;

#[derive(Debug, Clone)]
struct Event {
    /// `record:<label>`, `result:<call>` or `finish:<call>`.
    what: String,
    /// The call whose task group made the host call, for records.
    call: String,
    at: Instant,
}

#[derive(Default)]
struct Groups {
    /// Call names for the next task groups, in the order the calls are prepared.
    armed: VecDeque<String>,
    names: HashMap<TaskGroupId, String>,
    current: Option<TaskGroupId>,
    events: Vec<Event>,
}

impl Groups {
    fn current_call(&self) -> String {
        match self.current {
            Some(group) => self
                .names
                .get(&group)
                .cloned()
                .unwrap_or_else(|| "unarmed".to_string()),
            None => "none".to_string(),
        }
    }

    fn push(&mut self, what: String, call: String) {
        self.events.push(Event {
            what,
            call,
            at: Instant::now(),
        });
    }
}

#[derive(Clone, Default)]
struct Attribution(Arc<Mutex<Groups>>);

impl Attribution {
    fn arm(&self, call: &str) {
        self.0.lock().unwrap().armed.push_back(call.to_string());
    }

    fn record(&self, label: &str) {
        let mut groups = self.0.lock().unwrap();
        let call = groups.current_call();
        groups.push(format!("record:{label}"), call);
    }

    fn result(&self, call: &str) {
        self.0
            .lock()
            .unwrap()
            .push(format!("result:{call}"), call.to_string());
    }

    fn finished(&self, call: &str) -> bool {
        let what = format!("finish:{call}");
        self.0.lock().unwrap().events.iter().any(|e| e.what == what)
    }

    fn events(&self) -> Vec<Event> {
        self.0.lock().unwrap().events.clone()
    }
}

impl TaskGroupHook for Attribution {
    fn handle_start(&mut self, id: TaskGroupId) -> Result<()> {
        let mut groups = self.0.lock().unwrap();
        let name = groups
            .armed
            .pop_front()
            .unwrap_or_else(|| "unarmed".to_string());
        groups.names.insert(id, name);
        Ok(())
    }

    fn handle_enter(&mut self, id: TaskGroupId) -> Result<()> {
        self.0.lock().unwrap().current = Some(id);
        Ok(())
    }

    fn handle_exit(&mut self, _id: TaskGroupId) -> Result<()> {
        self.0.lock().unwrap().current = None;
        Ok(())
    }

    fn handle_finish(&mut self, id: TaskGroupId) -> Result<()> {
        let mut groups = self.0.lock().unwrap();
        if let Some(name) = groups.names.remove(&id) {
            groups.push(format!("finish:{name}"), name);
        }
        Ok(())
    }
}

struct Host {
    wasi: wasmtime_wasi::WasiCtx,
    http: WasiHttpCtx,
    table: ResourceTable,
    io_ctx: wasmtime_wasi::IoCtx,
    attribution: Attribution,
    /// The stream of the last `hand-over` call, which the test reads when it chooses.
    handed_over: Option<StreamReader<u8>>,
}

impl wasmtime_wasi::WasiView for Host {
    fn ctx(&mut self) -> WasiCtxView<'_> {
        WasiCtxView {
            ctx: &mut self.wasi,
            table: &mut self.table,
            io_ctx: &mut self.io_ctx,
        }
    }
}

impl WasiHttpView for Host {
    fn http(&mut self) -> WasiHttpCtxView<'_> {
        WasiHttpCtxView {
            ctx: &mut self.http,
            table: &mut self.table,
            hooks: wasmtime_wasi_http::default_hooks(),
        }
    }
}

impl host_effects::Host for Host {
    fn note(&mut self, label: String) {
        self.attribution.record(&label);
    }
}

impl<T> host_effects::HostWithStore<T> for HasSelf<Host> {
    async fn effect(accessor: &Accessor<T, Self>, label: String, delay_ms: u32) {
        accessor.with(|mut access| access.get().attribution.record(&label));
        tokio::time::sleep(Duration::from_millis(delay_ms.into())).await;
    }

    async fn hand_over(accessor: &Accessor<T, Self>, label: String, s: StreamReader<u8>) {
        accessor.with(|mut access| {
            let host = access.get();
            host.attribution.record(&label);
            host.handed_over = Some(s);
        });
    }
}

/// Sends the items of a component `stream<u8>` to a channel, which closes when the stream ends.
struct CollectConsumer(futures::channel::mpsc::UnboundedSender<u8>);

impl<D> StreamConsumer<D> for CollectConsumer {
    type Item = u8;

    fn poll_consume(
        self: Pin<&mut Self>,
        _: &mut Context<'_>,
        store: StoreContextMut<D>,
        mut source: Source<Self::Item>,
        _: bool,
    ) -> Poll<Result<StreamResult>> {
        let item = &mut None;
        source.read(store, item)?;
        if let Some(item) = item.take() {
            let _ = self.0.unbounded_send(item);
        }
        Poll::Ready(Ok(StreamResult::Completed))
    }
}

struct Instance {
    store: Store<Host>,
    bindings: InvocationTasks,
    /// The synchronous `sync-timer` export, called untyped so that it can overlap other calls.
    sync_timer: Func,
    /// The synchronous `sync-hand-over` export, called untyped like `sync_timer`.
    sync_hand_over: Func,
    resume_framework: Func,
    attribution: Attribution,
    stderr: MemoryOutputPipe,
}

async fn instantiate(component_path: &Utf8Path) -> Result<Instance> {
    let mut config = Config::new();
    config.wasm_component_model(true);
    config.wasm_component_model_async(true);
    let engine = Engine::new(&config)?;
    let component = Component::from_file(&engine, component_path)?;
    let mut linker = Linker::<Host>::new(&engine);
    wasmtime_wasi::p2::add_to_linker_async(&mut linker)?;
    wasmtime_wasi::p3::add_to_linker(&mut linker)?;
    wasmtime_wasi_http::p3::add_to_linker(&mut linker)?;
    host_effects::add_to_linker::<Host, HasSelf<Host>>(&mut linker, |host| host)?;

    let stderr = MemoryOutputPipe::new(1024 * 1024);
    let mut builder = WasiCtxBuilder::new();
    builder.inherit_stdout().stderr(stderr.clone());
    let (wasi, io_ctx) = builder.build();
    let attribution = Attribution::default();
    let mut store = Store::new(
        &engine,
        Host {
            wasi,
            http: WasiHttpCtx::new(),
            table: ResourceTable::new(),
            io_ctx,
            attribution: attribution.clone(),
            handed_over: None,
        },
    );
    store.task_group_hook(attribution.clone());
    let instance = linker.instantiate_async(&mut store, &component).await?;
    let bindings = InvocationTasks::new(&mut store, &instance)?;
    let sync_timer = instance
        .get_func(&mut store, "sync-timer")
        .expect("sync-timer is exported");
    let sync_hand_over = instance
        .get_func(&mut store, "sync-hand-over")
        .expect("sync-hand-over is exported");
    let resume_framework = instance
        .get_func(&mut store, "resume-framework")
        .expect("resume-framework is exported");
    Ok(Instance {
        store,
        bindings,
        sync_timer,
        sync_hand_over,
        resume_framework,
        attribution,
        stderr,
    })
}

/// Waits inside `run_concurrent`, so that the guest's remaining tasks keep running, until the
/// task groups of `calls` have finished.
async fn wait_for_finish(attribution: &Attribution, calls: &[&str]) {
    let deadline = Instant::now() + Duration::from_secs(30);
    while !calls.iter().all(|call| attribution.finished(call)) {
        assert!(
            Instant::now() < deadline,
            "task groups of {calls:?} did not finish: {:#?}",
            attribution.events()
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

/// Calls a synchronous `func(name: string, delay-ms: u32)` export untyped.
async fn call_sync_timer(
    accessor: &Accessor<Host>,
    sync_timer: Func,
    name: &str,
    delay_ms: u32,
) -> Result<()> {
    sync_timer
        .call_concurrent(
            accessor,
            &[Val::String(name.into()), Val::U32(delay_ms)],
            &mut [],
        )
        .await
}

fn build_component(
    temp: &Utf8TempDir,
    features: &str,
    drain_before_return: &[&str],
) -> anyhow::Result<Utf8PathBuf> {
    let example_dir = Utf8PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("examples")
        .join("p3")
        .join("invocation-tasks");
    let out = temp.path().join("out");
    generate_wrapper_crate_with_options(
        &example_dir.join("wit"),
        &[JsModuleSpec {
            name: "module".to_string(),
            mode: EmbeddingMode::EmbedFile(example_dir.join("src").join("invocation-tasks.js")),
            lazy: false,
        }],
        &out,
        None,
        GenerationTarget::WasiP3,
        &WrapperCrateOptions {
            drain_before_return: drain_before_return
                .iter()
                .map(|name| name.to_string())
                .collect(),
            ..Default::default()
        },
    )?;

    let cache = p3_build::BuildCache::new()?;
    let mut build_cmd = Command::new("cargo");
    cache.configure(&mut build_cmd);
    let build = build_cmd
        .arg("build")
        .arg("--manifest-path")
        .arg(out.join("Cargo.toml"))
        .arg("--no-default-features")
        .arg("--features")
        .arg(format!(
            "p3,crypto,zlib,encoding,test-observability {features}"
        ))
        .arg("--target")
        .arg("wasm32-wasip2")
        .output()?;
    assert!(
        build.status.success(),
        "generated P3 crate should build; stderr:\n{}",
        String::from_utf8_lossy(&build.stderr)
    );

    let mut metadata_cmd = Command::new("cargo");
    cache.configure(&mut metadata_cmd);
    let metadata = metadata_cmd
        .args([
            "metadata",
            "--no-deps",
            "--format-version",
            "1",
            "--manifest-path",
        ])
        .arg(out.join("Cargo.toml"))
        .output()?;
    let metadata: serde_json::Value = serde_json::from_slice(&metadata.stdout)?;
    let wasm = Utf8PathBuf::from(metadata["target_directory"].as_str().unwrap())
        .join("wasm32-wasip2")
        .join("debug")
        .join("invocation_tasks.wasm");
    Ok(
        Utf8PathBuf::from_path_buf(cache.finish(wasm.as_std_path(), out.as_std_path())?)
            .expect("generated paths are UTF-8"),
    )
}

fn block_on_with_timeout<T>(fut: impl Future<Output = Result<T>>) -> T {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("failed to build tokio runtime");
    rt.block_on(async {
        tokio::time::timeout(Duration::from_secs(180), fut)
            .await
            .expect("guest calls did not complete within 180s")
            .expect("guest call failed")
    })
}

/// The component built for a host that keeps driving each call's task until it exits, as Golem
/// does, so calls return before they drain their remaining work.
fn component() -> (Utf8TempDir, Utf8PathBuf) {
    component_with_features("post-return-drain")
}

fn component_with_features(features: &str) -> (Utf8TempDir, Utf8PathBuf) {
    component_with(features, &[])
}

fn component_with(features: &str, drain_before_return: &[&str]) -> (Utf8TempDir, Utf8PathBuf) {
    let temp = Utf8TempDir::new().expect("temp dir");
    let wasm = build_component(&temp, features, drain_before_return).expect("generate + build");
    (temp, wasm)
}

/// The call each record with `prefix` is attributed to, keyed by label.
fn attributions(events: &[Event], prefix: &str) -> Vec<(String, String)> {
    events
        .iter()
        .filter_map(|event| {
            event
                .what
                .strip_prefix("record:")
                .map(|label| (label, event))
        })
        .filter(|(label, _)| label.starts_with(prefix))
        .map(|(label, event)| (label.to_string(), event.call.clone()))
        .collect()
}

fn at(events: &[Event], what: &str) -> Instant {
    events
        .iter()
        .find(|event| event.what == what)
        .unwrap_or_else(|| panic!("missing event {what} in {events:#?}"))
        .at
}

/// The records of the `background` export.
fn background_labels() -> Vec<String> {
    let mut labels: Vec<String> = ["sync", "job", "microtask", "tick", "timer", "timer-job"]
        .into_iter()
        .map(String::from)
        .collect();
    for round in 0..5 {
        labels.push(format!("effect-{round}"));
        labels.push(format!("after-await-{round}"));
    }
    labels
}

fn assert_attributed(events: &[Event], call: &str, labels: &[impl AsRef<str>]) {
    let attributed = attributions(events, &format!("{call}:"));
    for label in labels {
        let label = format!("{call}:{}", label.as_ref());
        let calls: Vec<&String> = attributed
            .iter()
            .filter(|(candidate, _)| *candidate == label)
            .map(|(_, call)| call)
            .collect();
        assert_eq!(
            calls,
            vec![call],
            "{label} must be recorded once, by {call}'s task: {events:#?}"
        );
    }
}

#[test]
fn a_parked_reaction_retains_its_task_after_the_result() {
    parked_reaction("post-return-drain");
}

#[test]
fn a_throwing_framework_callback_does_not_stall_the_next_callback() {
    for features in ["", "post-return-drain"] {
        let (_temp, wasm) = component_with_features(features);
        block_on_with_timeout(async {
            let Instance {
                mut store,
                bindings,
                attribution,
                resume_framework,
                ..
            } = instantiate(&wasm).await?;
            store
                .run_concurrent(async |accessor| -> Result<()> {
                    attribution.arm("throwing-scheduler");
                    assert_eq!(
                        bindings
                            .call_park(accessor, "throwing-scheduler".into())
                            .await?,
                        "throwing-scheduler"
                    );
                    attribution.arm("framework");
                    resume_framework
                        .call_concurrent(accessor, &[], &mut [])
                        .await?;
                    wait_for_finish(&attribution, &["throwing-scheduler"]).await;
                    Ok(())
                })
                .await??;
            let events = attribution.events();
            assert_attributed(
                &events,
                "throwing-scheduler",
                &["first", "error:scheduler callback failure", "second"],
            );
            assert!(
                at(&events, "record:throwing-scheduler:first")
                    < at(&events, "record:throwing-scheduler:second")
            );
            Ok(())
        });
    }
}

#[test]
fn gc_finalizers_run_before_the_invocations_task_finishes() {
    let (_temp, wasm) = component();
    block_on_with_timeout(async {
        let Instance {
            mut store,
            bindings,
            attribution,
            ..
        } = instantiate(&wasm).await?;
        store
            .run_concurrent(async |accessor| -> Result<()> {
                attribution.arm("finalizer");
                assert_eq!(
                    bindings
                        .call_discard_reaction(accessor, "finalizer".into())
                        .await?,
                    "finalizer"
                );
                wait_for_finish(&attribution, &["finalizer"]).await;
                attribution.arm("inspect-gc");
                bindings.call_quick(accessor, "inspect-gc".into()).await?;
                wait_for_finish(&attribution, &["inspect-gc"]).await;
                Ok(())
            })
            .await??;
        let events = attribution.events();
        assert_attributed(&events, "finalizer", &["ran"]);
        assert!(at(&events, "record:finalizer:ran") < at(&events, "finish:finalizer"));
        assert_attributed(&events, "inspect-gc", &["collected:true:drops:2"]);
        Ok(())
    });
}

#[test]
fn a_parked_reaction_does_not_block_a_draining_export_result() {
    parked_reaction("");
}

fn parked_reaction(features: &str) {
    let (_temp, wasm) = component_with_features(features);
    let events = block_on_with_timeout(async {
        let Instance {
            mut store,
            bindings,
            attribution,
            resume_framework,
            ..
        } = instantiate(&wasm).await?;
        store
            .run_concurrent(async |accessor| -> Result<()> {
                attribution.arm("a");
                assert_eq!(bindings.call_park(accessor, "a".into()).await?, "a");
                attribution.result("a");
                attribution.arm("discarded");
                assert_eq!(
                    bindings
                        .call_discard_reaction(accessor, "discarded".into())
                        .await?,
                    "discarded"
                );
                wait_for_finish(&attribution, &["discarded"]).await;
                assert!(!attribution.finished("a"), "{:#?}", attribution.events());
                attribution.arm("framework");
                resume_framework
                    .call_concurrent(accessor, &[], &mut [])
                    .await?;
                let deadline = Instant::now() + Duration::from_secs(30);
                while !attribution
                    .events()
                    .iter()
                    .any(|e| e.what == "record:a:framework-done")
                {
                    assert!(
                        Instant::now() < deadline,
                        "framework callback did not resume: {:#?}",
                        attribution.events()
                    );
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
                assert!(
                    !attribution.finished("a"),
                    "the promise reaction still retains a"
                );
                attribution.arm("b");
                assert_eq!(
                    bindings.call_send_signal(accessor, "b".into(), 0).await?,
                    "b"
                );
                wait_for_finish(&attribution, &["a", "b"]).await;
                Ok(())
            })
            .await??;
        Ok(attribution.events())
    });
    assert_attributed(
        &events,
        "a",
        &[
            "continued-from-b",
            "late-effect",
            "continued-job",
            "framework-current",
            "framework-effect",
            "framework-done",
        ],
    );
    assert_attributed(&events, "b", &["effect", "send", "sent"]);
    assert!(at(&events, "result:a") < at(&events, "record:a:continued-from-b"));
    assert!(at(&events, "record:a:continued-job") < at(&events, "finish:a"));
    assert!(at(&events, "record:a:framework-done") < at(&events, "finish:a"));
}

#[test]
fn each_call_runs_its_jobs_and_timers_on_its_own_task() {
    let (_temp, wasm) = component();
    let (events, results) = block_on_with_timeout(async {
        let Instance {
            mut store,
            bindings,
            attribution,
            ..
        } = instantiate(&wasm).await?;
        let results = store
            .run_concurrent(async |accessor| -> Result<Vec<String>> {
                attribution.arm("a");
                attribution.arm("b");
                let (a, b) = futures::join!(
                    async {
                        let result = bindings.call_background(accessor, "a".into(), 7).await;
                        attribution.result("a");
                        result
                    },
                    async {
                        let result = bindings.call_background(accessor, "b".into(), 11).await;
                        attribution.result("b");
                        result
                    },
                );
                wait_for_finish(&attribution, &["a", "b"]).await;
                Ok(vec![a?, b?])
            })
            .await??;
        Ok((attribution.events(), results))
    });

    assert_eq!(results, ["a", "b"]);
    assert_attributed(&events, "a", &background_labels());
    assert_attributed(&events, "b", &background_labels());
}

#[test]
fn explicit_enqueue_wakes_an_active_export() {
    for features in ["post-return-drain", ""] {
        let (_temp, wasm) = component_with_features(features);
        block_on_with_timeout(async {
            let Instance {
                mut store,
                bindings,
                attribution,
                ..
            } = instantiate(&wasm).await?;
            store
                .run_concurrent(async |accessor| -> Result<()> {
                    attribution.arm("active");
                    let calls = async {
                        futures::join!(
                            bindings.call_wait_for_signal(accessor, "active".into()),
                            async {
                                while !attribution
                                    .events()
                                    .iter()
                                    .any(|e| e.what == "record:active:waiting")
                                {
                                    tokio::time::sleep(Duration::from_millis(5)).await;
                                }
                                attribution.arm("enqueue");
                                bindings
                                    .call_send_signal(accessor, "enqueue".into(), 0)
                                    .await
                            }
                        )
                    };
                    let (a, b) = tokio::time::timeout(Duration::from_secs(5), calls)
                        .await
                        .unwrap_or_else(|_| {
                            panic!("stalled {features}: {:?}", attribution.events())
                        });
                    assert_eq!(a?, "active:callback");
                    assert_eq!(b?, "callback");
                    wait_for_finish(&attribution, &["active", "enqueue"]).await;
                    Ok(())
                })
                .await??;
            assert_attributed(
                &attribution.events(),
                "active",
                &["waiting", "ran", "continued-from-callback", "continued-job"],
            );
            assert_attributed(&attribution.events(), "enqueue", &["queued"]);
            Ok(())
        });
    }
}

#[test]
fn await_and_custom_species_retain_only_registered_reactions() {
    let (_temp, wasm) = component();
    for name in ["await", "species", "nested"] {
        block_on_with_timeout(async {
            let Instance {
                mut store,
                bindings,
                attribution,
                ..
            } = instantiate(&wasm).await?;
            store
                .run_concurrent(async |accessor| -> Result<()> {
                    attribution.arm(name);
                    assert_eq!(bindings.call_park(accessor, name.into()).await?, name);
                    attribution.arm("incidental");
                    assert_eq!(
                        bindings
                            .call_discard_reaction(accessor, "incidental".into())
                            .await?,
                        "incidental"
                    );
                    wait_for_finish(&attribution, &["incidental"]).await;
                    attribution.arm("b");
                    bindings.call_send_signal(accessor, "b".into(), 0).await?;
                    wait_for_finish(&attribution, &[name, "b"]).await;
                    Ok(())
                })
                .await??;
            let events = attribution.events();
            assert_attributed(&events, name, &["continued-from-b"]);
            if name == "species" {
                assert_attributed(&events, name, &["resolve", "next-job"]);
                assert!(!events.iter().any(|e| e.what.contains("unexpected-reject")));
            }
            Ok(())
        });
    }
}

#[test]
fn a_continuation_runs_on_the_task_of_the_call_that_awaits() {
    let (_temp, wasm) = component();
    let (events, results) = block_on_with_timeout(async {
        let Instance {
            mut store,
            bindings,
            attribution,
            ..
        } = instantiate(&wasm).await?;
        let results = store
            .run_concurrent(async |accessor| -> Result<Vec<String>> {
                attribution.arm("a");
                attribution.arm("b");
                let (a, b) = futures::join!(
                    bindings.call_wait_for_signal(accessor, "a".into()),
                    bindings.call_send_signal(accessor, "b".into(), 20),
                );
                wait_for_finish(&attribution, &["a", "b"]).await;
                Ok(vec![a?, b?])
            })
            .await??;
        Ok((attribution.events(), results))
    });

    assert_eq!(results, ["a:b", "b"]);
    assert_attributed(
        &events,
        "a",
        &["waiting", "continued-from-b", "continued-job"],
    );
    assert_attributed(&events, "b", &["effect", "send", "sent"]);
}

#[test]
fn a_call_returns_before_its_background_work_and_its_task_exits_after_it() {
    let (_temp, wasm) = component();
    let events = block_on_with_timeout(async {
        let Instance {
            mut store,
            bindings,
            attribution,
            ..
        } = instantiate(&wasm).await?;
        store
            .run_concurrent(async |accessor| -> Result<()> {
                attribution.arm("a");
                let a = bindings.call_start_timer(accessor, "a".into(), 500).await?;
                attribution.result("a");
                assert_eq!(a, "a");
                attribution.arm("b");
                let b = bindings.call_quick(accessor, "b".into()).await?;
                attribution.result("b");
                assert_eq!(b, "b");
                wait_for_finish(&attribution, &["a", "b"]).await;
                Ok(())
            })
            .await??;
        Ok(attribution.events())
    });

    assert_attributed(&events, "a", &["returning", "timer", "timer-job"]);
    assert_attributed(&events, "b", &["quick"]);
    let a_timer = at(&events, "record:a:timer");
    let a_timer_job = at(&events, "record:a:timer-job");
    // A returns its result without waiting for its timer.
    assert!(at(&events, "result:a") < a_timer, "{events:#?}");
    // B runs and returns while A's timer is pending, and its task exits without waiting for it.
    assert!(at(&events, "result:b") < a_timer, "{events:#?}");
    assert!(at(&events, "finish:b") < a_timer, "{events:#?}");
    // A's task exits only after its background work is done.
    assert!(at(&events, "finish:a") > a_timer_job, "{events:#?}");
}

/// A host that stops driving a call at its return, such as for Golem tool exports, loses work
/// that runs after the return. The exports of an interface generated with `--drain-before-return`
/// drain before they return also with `post-return-drain`, while the other exports keep returning
/// first.
#[test]
fn a_drain_before_return_interface_drains_before_it_returns_with_post_return_drain() {
    let (_temp, wasm) = component_with("post-return-drain", &["test:invocation-tasks/drained"]);
    let events = block_on_with_timeout(async {
        let Instance {
            mut store,
            bindings,
            attribution,
            ..
        } = instantiate(&wasm).await?;
        store
            .run_concurrent(async |accessor| -> Result<()> {
                attribution.arm("a");
                attribution.arm("b");
                let (a, b) = futures::join!(
                    async {
                        let a = bindings
                            .test_invocation_tasks_drained()
                            .call_start_timer(accessor, "a".into(), 300)
                            .await;
                        attribution.result("a");
                        a
                    },
                    async {
                        let b = bindings.call_start_timer(accessor, "b".into(), 300).await;
                        attribution.result("b");
                        b
                    },
                );
                assert_eq!(a?, "a");
                assert_eq!(b?, "b");
                wait_for_finish(&attribution, &["a", "b"]).await;
                Ok(())
            })
            .await??;
        Ok(attribution.events())
    });

    assert_attributed(&events, "a", &["returning", "timer", "timer-job"]);
    assert_attributed(&events, "b", &["returning", "timer", "timer-job"]);
    // The drained export returns only after its timer's job.
    assert!(
        at(&events, "result:a") > at(&events, "record:a:timer-job"),
        "{events:#?}"
    );
    // The world export still returns before its timer and drains on its task afterwards.
    assert!(
        at(&events, "result:b") < at(&events, "record:b:timer"),
        "{events:#?}"
    );
    assert!(
        at(&events, "finish:b") > at(&events, "record:b:timer-job"),
        "{events:#?}"
    );
}

#[test]
fn without_post_return_drain_a_call_drains_only_its_own_work_before_it_returns() {
    let (_temp, wasm) = component_with_features("");
    let events = block_on_with_timeout(async {
        let Instance {
            mut store,
            bindings,
            attribution,
            ..
        } = instantiate(&wasm).await?;
        store
            .run_concurrent(async |accessor| -> Result<()> {
                attribution.arm("a");
                attribution.arm("b");
                let (a, b) = futures::join!(
                    async {
                        let a = bindings.call_start_timer(accessor, "a".into(), 500).await;
                        attribution.result("a");
                        a
                    },
                    async {
                        let b = bindings.call_quick(accessor, "b".into()).await;
                        attribution.result("b");
                        b
                    },
                );
                assert_eq!(a?, "a");
                assert_eq!(b?, "b");
                wait_for_finish(&attribution, &["a", "b"]).await;
                Ok(())
            })
            .await??;
        Ok(attribution.events())
    });

    assert_attributed(&events, "a", &["returning", "timer", "timer-job"]);
    assert_attributed(&events, "b", &["quick"]);
    // A drains its timer before it returns.
    assert!(
        at(&events, "result:a") > at(&events, "record:a:timer-job"),
        "{events:#?}"
    );
    // B's drain does not wait for A's timer.
    let a_timer = at(&events, "record:a:timer");
    assert!(at(&events, "result:b") < a_timer, "{events:#?}");
    assert!(at(&events, "finish:b") < a_timer, "{events:#?}");
}

#[test]
fn a_running_call_adopts_the_work_a_synchronous_call_leaves() {
    let (_temp, wasm) = component();
    let (events, a) = block_on_with_timeout(async {
        let Instance {
            mut store,
            bindings,
            sync_timer,
            attribution,
            ..
        } = instantiate(&wasm).await?;
        let a = store
            .run_concurrent(async |accessor| -> Result<String> {
                attribution.arm("a");
                attribution.arm("b");
                let (a, b) =
                    futures::join!(bindings.call_wait_for_signal(accessor, "a".into()), async {
                        tokio::time::sleep(Duration::from_millis(50)).await;
                        call_sync_timer(accessor, sync_timer, "b", 0).await
                    },);
                b?;
                wait_for_finish(&attribution, &["a", "b"]).await;
                a
            })
            .await??;
        Ok((attribution.events(), a))
    });

    // A was parked when B's timer was left behind; A's running task runs it.
    assert_eq!(a, "a:b");
    assert_attributed(&events, "b", &["sync"]);
    assert_eq!(
        attributions(&events, "b:timer"),
        [("b:timer".to_string(), "a".to_string())],
        "{events:#?}"
    );
    assert_attributed(
        &events,
        "a",
        &["waiting", "continued-from-b", "continued-job"],
    );
}

#[test]
fn without_post_return_drain_a_call_drains_the_work_it_adopts_before_it_returns() {
    let (_temp, wasm) = component_with_features("");
    let events = block_on_with_timeout(async {
        let Instance {
            mut store,
            bindings,
            sync_timer,
            attribution,
            ..
        } = instantiate(&wasm).await?;
        store
            .run_concurrent(async |accessor| -> Result<()> {
                attribution.arm("a");
                call_sync_timer(accessor, sync_timer, "a", 300).await?;
                attribution.arm("b");
                let b = bindings.call_quick(accessor, "b".into()).await?;
                attribution.result("b");
                assert_eq!(b, "b");
                wait_for_finish(&attribution, &["a", "b"]).await;
                Ok(())
            })
            .await??;
        Ok(attribution.events())
    });

    assert_eq!(
        attributions(&events, "a:timer"),
        [("a:timer".to_string(), "b".to_string())],
        "{events:#?}"
    );
    assert!(
        at(&events, "result:b") > at(&events, "record:a:timer"),
        "{events:#?}"
    );
}

#[test]
fn with_post_return_drain_a_drain_before_return_call_drains_the_work_it_adopts_before_it_returns() {
    let (_temp, wasm) = component_with("post-return-drain", &["test:invocation-tasks/drained"]);
    let events = block_on_with_timeout(async {
        let Instance {
            mut store,
            bindings,
            sync_timer,
            attribution,
            ..
        } = instantiate(&wasm).await?;
        store
            .run_concurrent(async |accessor| -> Result<()> {
                attribution.arm("a");
                call_sync_timer(accessor, sync_timer, "a", 300).await?;
                attribution.arm("b");
                let b = bindings
                    .test_invocation_tasks_drained()
                    .call_start_timer(accessor, "b".into(), 0)
                    .await?;
                attribution.result("b");
                assert_eq!(b, "b");
                wait_for_finish(&attribution, &["a", "b"]).await;

                attribution.arm("c");
                call_sync_timer(accessor, sync_timer, "c", 300).await?;
                attribution.arm("d");
                let d = bindings.call_quick(accessor, "d".into()).await?;
                attribution.result("d");
                assert_eq!(d, "d");
                wait_for_finish(&attribution, &["c", "d"]).await;
                Ok(())
            })
            .await??;
        Ok(attribution.events())
    });

    assert_eq!(
        attributions(&events, "a:timer"),
        [("a:timer".to_string(), "b".to_string())],
        "{events:#?}"
    );
    // The listed call returns only after the work it adopted.
    assert!(
        at(&events, "result:b") > at(&events, "record:a:timer"),
        "{events:#?}"
    );
    // An unlisted call returns before the work it adopts.
    assert!(
        at(&events, "result:d") < at(&events, "record:c:timer"),
        "{events:#?}"
    );
}

#[test]
fn without_post_return_drain_a_call_returns_while_adopted_work_feeds_a_stream_the_host_reads_later()
{
    let (_temp, wasm) = component_with_features("");
    let (events, bytes) = block_on_with_timeout(async {
        let Instance {
            mut store,
            bindings,
            sync_hand_over,
            attribution,
            ..
        } = instantiate(&wasm).await?;
        let bytes = store
            .run_concurrent(async |accessor| -> Result<Vec<u8>> {
                attribution.arm("a");
                call_sync_timer(accessor, sync_hand_over, "a", 100).await?;
                attribution.arm("b");
                let b = tokio::time::timeout(
                    Duration::from_secs(20),
                    bindings.call_quick(accessor, "b".into()),
                )
                .await
                .unwrap_or_else(|_| {
                    panic!(
                        "b must return while the stream it adopted waits for the host: {:#?}",
                        attribution.events()
                    )
                })?;
                attribution.result("b");
                assert_eq!(b, "b");
                let reader = accessor
                    .with(|mut access| access.get().handed_over.take())
                    .expect("the adopted timer handed a stream over");
                let (tx, rx) = futures::channel::mpsc::unbounded();
                accessor.with(|access| reader.pipe(access, CollectConsumer(tx)))?;
                let bytes = rx.collect::<Vec<u8>>().await;
                wait_for_finish(&attribution, &["a", "b"]).await;
                Ok(bytes)
            })
            .await??;
        Ok((attribution.events(), bytes))
    });

    assert_eq!(bytes, [1, 2, 3], "{events:#?}");
    assert_attributed(&events, "a", &["sync"]);
    assert_eq!(
        attributions(&events, "a:")
            .into_iter()
            .filter(|(label, _)| label != "a:sync")
            .collect::<Vec<_>>(),
        [
            ("a:timer".to_string(), "b".to_string()),
            ("a:stream".to_string(), "b".to_string()),
            ("a:handed-over".to_string(), "b".to_string()),
        ],
        "{events:#?}"
    );
}

#[test]
fn a_throwing_job_affects_only_its_own_call() {
    let (_temp, wasm) = component();
    let (events, results, stderr) = block_on_with_timeout(async {
        let Instance {
            mut store,
            bindings,
            attribution,
            stderr,
            ..
        } = instantiate(&wasm).await?;
        let results = store
            .run_concurrent(async |accessor| -> Result<Vec<String>> {
                attribution.arm("a");
                attribution.arm("b");
                let (a, b) = futures::join!(
                    bindings.call_throwing(accessor, "a".into(), 10),
                    bindings.call_background(accessor, "b".into(), 15),
                );
                wait_for_finish(&attribution, &["a", "b"]).await;
                // The instance still serves calls.
                attribution.arm("c");
                let c = bindings.call_quick(accessor, "c".into()).await?;
                Ok(vec![a?, b?, c])
            })
            .await??;
        let stderr = String::from_utf8_lossy(&stderr.contents()).into_owned();
        Ok((attribution.events(), results, stderr))
    });

    assert_eq!(results, ["a", "b", "c"]);
    assert_attributed(
        &events,
        "a",
        &["after-microtask", "effect", "after-await", "later-timer"],
    );
    assert_attributed(&events, "b", &background_labels());
    assert_attributed(&events, "c", &["quick"]);
    // The timer failure reaches the uncaught-error handler. A failing microtask is dropped by the
    // job loop without a report, as before; it must still not stop any other work.
    assert!(stderr.contains("a timer failure"), "{stderr}");
}

#[test]
fn a_second_promise_hook_consumer_and_job_routing_share_the_hook() {
    let (_temp, wasm) = component();
    let (events, results) = block_on_with_timeout(async {
        let Instance {
            mut store,
            bindings,
            attribution,
            ..
        } = instantiate(&wasm).await?;
        let results = store
            .run_concurrent(async |accessor| -> Result<Vec<String>> {
                attribution.arm("a");
                attribution.arm("b");
                let (a, b) = futures::join!(
                    bindings.call_context_flow(accessor, "a".into(), 1, 20),
                    bindings.call_context_flow(accessor, "b".into(), 2, 15),
                );
                wait_for_finish(&attribution, &["a", "b"]).await;
                Ok(vec![a?, b?])
            })
            .await??;
        Ok((attribution.events(), results))
    });

    assert_eq!(results, ["a:1", "b:2"]);
    assert_attributed(
        &events,
        "a",
        &["effect-1", "after-first:1", "effect-2", "after-second:1"],
    );
    assert_attributed(
        &events,
        "b",
        &["effect-1", "after-first:2", "effect-2", "after-second:2"],
    );
}

#[test]
#[ignore = "manual timing comparison; no machine-dependent latency threshold"]
fn measure_unrelated_work_with_parked_invocations() {
    let (_temp, wasm) = component();
    block_on_with_timeout(async {
        let Instance {
            mut store,
            bindings,
            attribution,
            resume_framework,
            ..
        } = instantiate(&wasm).await?;
        store
            .run_concurrent(async |accessor| -> Result<()> {
                attribution.arm("warm");
                bindings.call_background(accessor, "warm".into(), 0).await?;
                let mut parked = 0;
                for count in [0, 1, 8, 32, 0] {
                    if count == 0 && parked > 0 {
                        attribution.arm("framework");
                        resume_framework
                            .call_concurrent(accessor, &[], &mut [])
                            .await?;
                        attribution.arm("sender");
                        bindings
                            .call_send_signal(accessor, "sender".into(), 0)
                            .await?;
                        futures::future::poll_fn(|cx| accessor.poll_no_interesting_tasks(cx)).await;
                        parked = 0;
                    }
                    while parked < count {
                        let name = format!("p{parked}");
                        attribution.arm(&name);
                        assert_eq!(bindings.call_park(accessor, name.clone()).await?, name);
                        parked += 1;
                    }
                    // Give the runtime the same settling interval at each measurement point.
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    let started = Instant::now();
                    for j in 0..5 {
                        let name = format!("q{count}:{j}");
                        attribution.arm(&name);
                        assert_eq!(
                            bindings.call_background(accessor, name.clone(), 0).await?,
                            name
                        );
                    }
                    eprintln!(
                        "parked={count}: five background calls {:?}",
                        started.elapsed()
                    );
                }
                Ok(())
            })
            .await??;
        Ok(())
    });
}
