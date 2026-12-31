use camino::Utf8Path;
use camino_tempfile::Utf8TempDir;
use wasm_rquickjs::{OptimizeOptions, optimize_component, optimize_component_with_options};

#[path = "optimize/diagnostics.rs"]
mod diagnostics_tests;
#[path = "optimize/import_guard.rs"]
mod import_guard_tests;
mod p3_build;
#[path = "optimize/preinit.rs"]
mod preinit_tests;
#[path = "optimize/source_input.rs"]
mod source_input_tests;

// Initialization mutates the last byte, so verifying the optimized component
// checks that snapshot extraction retained memory, not just that Wizer returned.
fn write_component(path: &Utf8Path, pages: u32) -> anyhow::Result<()> {
    let last_byte = pages * 65536 - 1;
    let wasm = wat::parse_str(format!(
        r#"(component
            (core module $m
                (memory (export "memory") {pages})
                (func (export "init")
                    i32.const {last_byte} i32.const 77 i32.store8)
                (func (export "read") (result i32)
                    i32.const {last_byte} i32.load8_u))
            (core instance $i (instantiate $m))
            (func (export "wizer-initialize") (canon lift (core func $i "init")))
            (func (export "read") (result u32) (canon lift (core func $i "read"))))"#
    ))?;
    std::fs::write(path, wasm)?;
    Ok(())
}

async fn assert_snapshot(path: &Utf8Path) -> anyhow::Result<()> {
    let mut config = wasmtime::Config::new();
    config.wasm_component_model(true);
    let engine = wasmtime::Engine::new(&config)?;
    let component = wasmtime::component::Component::from_file(&engine, path)?;
    let mut store = wasmtime::Store::new(&engine, ());
    let linker = wasmtime::component::Linker::new(&engine);
    let instance = linker.instantiate_async(&mut store, &component).await?;
    let read = instance.get_typed_func::<(), (u32,)>(&mut store, "read")?;
    assert_eq!(read.call_async(&mut store, ()).await?.0, 77);
    Ok(())
}

#[tokio::test]
async fn optimizer_default_options_preserve_existing_behavior() -> anyhow::Result<()> {
    assert_eq!(OptimizeOptions::default().hostcall_fuel, None);
    let temp = Utf8TempDir::new()?;
    let input = temp.path().join("input.wasm");
    let legacy = temp.path().join("legacy.wasm");
    let explicit = temp.path().join("explicit.wasm");
    write_component(&input, 3)?;
    optimize_component(&input, &legacy, "wizer-initialize").await?;
    optimize_component_with_options(
        &input,
        &explicit,
        "wizer-initialize",
        &OptimizeOptions::default(),
    )
    .await?;
    assert_eq!(std::fs::read(&legacy)?, std::fs::read(&explicit)?);
    assert_snapshot(&legacy).await?;
    Ok(())
}

#[tokio::test]
async fn optimizer_determinism_requires_matching_restore_capability() -> anyhow::Result<()> {
    let temp = Utf8TempDir::new()?;
    let input = temp.path().join("input.wasm");
    let output = temp.path().join("output.wasm");
    for (marker, init_func, deterministic) in [
        ("", "wizer-initialize", false),
        (
            r#"(func (export "wasm-rquickjs-wizer-restore-v1") (canon lift (core func $i "marker")))"#,
            "wizer-initialize",
            true,
        ),
        // Same spelling, wrong signature: not a restore capability.
        (
            r#"(func (export "wasm-rquickjs-wizer-restore-v1") (result u64) (canon lift (core func $i "read")))"#,
            "wizer-initialize",
            false,
        ),
        (
            r#"(func (export "wasm-rquickjs-wizer-restore-v1") (canon lift (core func $i "marker")))"#,
            "other-initialize",
            false,
        ),
    ] {
        std::fs::write(
            &input,
            wat::parse_str(format!(
                r#"(component
            (import "wasi:random/random@0.2.0" (instance $random
                (export "get-random-u64" (func (result u64)))))
            (alias export $random "get-random-u64" (func $random-u64))
            (core func $random-u64 (canon lower (func $random-u64)))
            (core instance $host (export "random" (func $random-u64)))
            (core module $m
                (import "host" "random" (func $random (result i64)))
                (memory (export "memory") 1)
                (func (export "marker"))
                (func (export "init") i32.const 0 call $random i64.store)
                (func (export "read") (result i64) i32.const 0 i64.load))
            (core instance $i (instantiate $m (with "host" (instance $host))))
            (func (export "wizer-initialize") (canon lift (core func $i "init")))
            (func (export "other-initialize") (canon lift (core func $i "init")))
            (func (export "read") (result u64) (canon lift (core func $i "read")))
            {marker})"#
            ))?,
        )?;
        let mut snapshots = Vec::new();
        for _ in 0..2 {
            optimize_component(&input, &output, init_func).await?;
            snapshots.push(std::fs::read(&output)?);
        }
        assert_eq!(
            snapshots[0] == snapshots[1],
            deterministic,
            "only a supported capability paired with its initializer enables deterministic entropy"
        );
    }
    Ok(())
}

#[derive(Debug)]
struct ProbeOutput {
    json: String,
    stdout: String,
    stderr: String,
}

async fn run_probe(path: &Utf8Path, deny_entropy: bool) -> anyhow::Result<Option<String>> {
    Ok(run_probe_inner(path, deny_entropy, None, None)
        .await?
        .map(|output| output.json))
}

async fn run_filesystem_probe(path: &Utf8Path, filesystem: &Utf8Path) -> anyhow::Result<String> {
    let output = run_probe_inner(path, false, Some(filesystem), Some("/app"))
        .await?
        .unwrap();
    assert!(
        output.stdout.contains("runtime-stdio-out"),
        "stdout was not restored: {output:?}"
    );
    assert!(
        output.stderr.contains("runtime-stdio-err"),
        "stderr was not restored: {output:?}"
    );
    Ok(output.json)
}

async fn run_probe_inner(
    path: &Utf8Path,
    deny_entropy: bool,
    filesystem: Option<&Utf8Path>,
    cwd: Option<&str>,
) -> anyhow::Result<Option<ProbeOutput>> {
    use wasmtime::component::{Component, Linker, ResourceTable};
    use wasmtime::{Config, Engine, Store, StoreContextMut};

    struct Host {
        table: ResourceTable,
        wasi: wasmtime_wasi::WasiCtx,
        http: wasmtime_wasi_http::WasiHttpCtx,
        entropy_requested: bool,
        #[cfg(feature = "use-golem-wasmtime")]
        io_ctx: wasmtime_wasi::IoCtx,
    }
    impl wasmtime_wasi::WasiView for Host {
        fn ctx(&mut self) -> wasmtime_wasi::WasiCtxView<'_> {
            wasmtime_wasi::WasiCtxView {
                ctx: &mut self.wasi,
                table: &mut self.table,
                #[cfg(feature = "use-golem-wasmtime")]
                io_ctx: &mut self.io_ctx,
            }
        }
    }
    impl wasmtime_wasi_http::WasiHttpView for Host {
        fn http(&mut self) -> wasmtime_wasi_http::WasiHttpCtxView<'_> {
            wasmtime_wasi_http::WasiHttpCtxView {
                ctx: &mut self.http,
                table: &mut self.table,
                hooks: wasmtime_wasi_http::default_hooks(),
            }
        }
    }
    let mut config = Config::new();
    config
        .wasm_component_model(true)
        .wasm_component_model_async(true);
    if std::env::var("WASM_RQUICKJS_TEST_WASMTIME_CACHE").is_ok_and(|value| value == "1") {
        config.cache(Some(wasmtime::Cache::new(wasmtime::CacheConfig::new())?));
    }
    let engine = Engine::new(&config)?;
    let component = Component::from_file(&engine, path)?;
    let stdout = wasmtime_wasi::p2::pipe::MemoryOutputPipe::new(64 * 1024);
    let stderr = wasmtime_wasi::p2::pipe::MemoryOutputPipe::new(64 * 1024);
    let mut builder = wasmtime_wasi::WasiCtxBuilder::new();
    builder.stdout(stdout.clone()).stderr(stderr.clone());
    builder.env("GOL787_RUNTIME", "live").arg(path.as_str());
    if let Some(filesystem) = filesystem {
        builder.preopened_dir(filesystem, "/", wasmtime_wasi::FsPerms::ReadWrite)?;
    }
    if let Some(cwd) = cwd {
        builder.initial_cwd(cwd);
    }
    #[cfg(not(feature = "use-golem-wasmtime"))]
    let wasi = builder.build();
    #[cfg(feature = "use-golem-wasmtime")]
    let (wasi, io_ctx) = builder.build();
    let mut store = Store::new(
        &engine,
        Host {
            table: ResourceTable::new(),
            wasi,
            http: wasmtime_wasi_http::WasiHttpCtx::new(),
            entropy_requested: false,
            #[cfg(feature = "use-golem-wasmtime")]
            io_ctx,
        },
    );
    let mut linker = Linker::new(&engine);
    // Populate trapping HTTP/logging definitions before installing live WASI;
    // define_unknown_imports_as_traps replaces entire instance definitions.
    linker.define_unknown_imports_as_traps(&component)?;
    linker.allow_shadowing(true);
    wasmtime_wasi::p2::add_to_linker_async(&mut linker)?;
    wasmtime_wasi_http::p2::add_only_http_to_linker_async(&mut linker)?;
    wasmtime_wasi::p3::add_to_linker(&mut linker)?;
    // Unknown-import stubs are synchronous; P3 HTTP imports require the real
    // async signatures even though this probe never performs HTTP requests.
    wasmtime_wasi_http::p3::add_to_linker(&mut linker)?;
    // Imported only by the guest of the import guard tests.
    linker
        .instance("golem:settings/host@2.0.0")?
        .func_wrap("get", |_, (key,): (String,)| {
            Ok((format!("host value of {key}"),))
        })?;
    // The probe does not provide a WebSocket service: every call must trap.
    // Register its complete imported ABI so a pure import also links on P3,
    // whose receive methods are async (the generic trap helper is sync-only).
    for (interface, item) in component.component_type().imports(&engine) {
        if !interface.starts_with("golem:websocket/client@") {
            continue;
        }
        let wasmtime::component::types::ComponentItem::ComponentInstance(instance) = item.ty else {
            continue;
        };
        let mut provider = linker.instance(interface)?;
        for (name, export) in instance.exports(&engine) {
            match export.ty {
                wasmtime::component::types::ComponentItem::Resource(_) => {
                    assert_eq!(
                        name, "websocket-connection",
                        "unexpected WebSocket resource"
                    );
                    provider.resource(
                        name,
                        wasmtime::component::ResourceType::host::<()>(),
                        |_, _| Ok(()),
                    )?;
                }
                wasmtime::component::types::ComponentItem::ComponentFunc(function) => {
                    let message = format!(
                        "WebSocket service unavailable in this filesystem probe: {interface}#{name}"
                    );
                    if function.async_() {
                        provider.func_new_concurrent(name, move |_, _, _, _| {
                            let message = message.clone();
                            Box::pin(async move { Err(wasmtime::Error::msg(message)) })
                        })?;
                    } else {
                        provider.func_new(name, move |_, _, _, _| {
                            Err(wasmtime::Error::msg(message.clone()))
                        })?;
                    }
                }
                _ => {}
            }
        }
    }
    for (name, _) in component.component_type().imports(&engine) {
        if name.starts_with("wasi:logging/logging") {
            linker.instance(name)?.func_new("log", |_, _, args, _| {
                if let Some(wasmtime::component::Val::String(message)) = args.last() {
                    eprintln!("[guest log] {message}");
                }
                Ok(())
            })?;
        }
    }
    for (name, _) in component.component_type().imports(&engine) {
        if deny_entropy && name.starts_with("wasi:random/random@") {
            let mut random = linker.instance(name)?;
            random.func_wrap(
                "get-random-u64",
                |mut ctx: StoreContextMut<'_, Host>, (): ()| {
                    ctx.data_mut().entropy_requested = true;
                    Err::<(u64,), _>(wasmtime::Error::msg("runtime entropy denied"))
                },
            )?;
            random.func_wrap(
                "get-random-bytes",
                |mut ctx: StoreContextMut<'_, Host>, (_len,): (u64,)| {
                    ctx.data_mut().entropy_requested = true;
                    Err::<(Vec<u8>,), _>(wasmtime::Error::msg("runtime entropy denied"))
                },
            )?;
        }
    }
    let instance = linker.instantiate_async(&mut store, &component).await?;
    if !deny_entropy {
        let run = instance.get_typed_func::<(), (String,)>(&mut store, "run")?;
        let (json,) = store
            .run_concurrent(async move |accessor| run.call_concurrent(accessor, ()).await)
            .await
            .map_err(|error| {
                error.context(format!(
                    "guest stderr: {}",
                    String::from_utf8_lossy(&stderr.contents())
                ))
            })?
            .map_err(|error| {
                error.context(format!(
                    "guest stderr: {}",
                    String::from_utf8_lossy(&stderr.contents())
                ))
            })?;
        return Ok(Some(ProbeOutput {
            json,
            stdout: String::from_utf8(stdout.contents().to_vec())?,
            stderr: String::from_utf8(stderr.contents().to_vec())?,
        }));
    }
    let ready = instance.get_typed_func::<(), (String,)>(&mut store, "ready")?;
    let result = ready.call_async(&mut store, ()).await;
    assert!(result.is_err(), "restore ignored unavailable entropy");
    assert!(
        store.data().entropy_requested,
        "failure was not an entropy request: {result:?}"
    );
    assert!(
        ready.call_async(&mut store, ()).await.is_err(),
        "retry after a failed restore exposed application JS"
    );
    Ok(None)
}

fn build_preinit_template(
    root: &Utf8Path,
    target: wasm_rquickjs::GenerationTarget,
    tier: &str,
) -> anyhow::Result<camino::Utf8PathBuf> {
    build_preinit_template_with_modules(
        root,
        target,
        tier,
        "preinit-probe",
        "",
        &[wasm_rquickjs::JsModuleSpec {
            name: "module".into(),
            mode: wasm_rquickjs::EmbeddingMode::BinarySlot,
        }],
    )
}

fn build_preinit_template_with_modules(
    root: &Utf8Path,
    target: wasm_rquickjs::GenerationTarget,
    tier: &str,
    world: &str,
    imports: &str,
    modules: &[wasm_rquickjs::JsModuleSpec],
) -> anyhow::Result<camino::Utf8PathBuf> {
    use std::process::Command;
    use wasm_rquickjs::GenerationTarget;
    std::fs::create_dir_all(root.join("wit"))?;
    let async_keyword = if target == GenerationTarget::WasiP3 {
        "async "
    } else {
        ""
    };
    std::fs::write(
        root.join("wit/world.wit"),
        format!(
            "package test:preinit; world {world} {{ {imports} export run: {async_keyword}func() -> string; export ready: {async_keyword}func() -> string; }}"
        ),
    )?;
    wasm_rquickjs::generate_wrapper_crate_with_target(
        &root.join("wit"),
        modules,
        &root.join("out"),
        None,
        target,
    )?;
    let cache = p3_build::BuildCache::new()?;
    let mut build = Command::new("cargo");
    cache.configure(&mut build);
    // This matrix repeatedly compiles the same guest for different JS slots.
    // Keep full templates compact so Wasmtime compilation does not dominate
    // every negative case; all stores and component instances remain fresh.
    if tier.contains("full") {
        build
            .env("CARGO_PROFILE_DEV_DEBUG", "0")
            .env("CARGO_PROFILE_DEV_OPT_LEVEL", "1");
    }
    let result = build
        .args([
            "build",
            "--target",
            "wasm32-wasip2",
            "--no-default-features",
            "--features",
            tier,
            "--manifest-path",
        ])
        .arg(root.join("out/Cargo.toml"))
        .output()?;
    assert!(
        result.status.success(),
        "{tier}: {}",
        String::from_utf8_lossy(&result.stderr)
    );
    let mut metadata = Command::new("cargo");
    cache.configure(&mut metadata);
    let result = metadata
        .args([
            "metadata",
            "--no-deps",
            "--format-version",
            "1",
            "--manifest-path",
        ])
        .arg(root.join("out/Cargo.toml"))
        .output()?;
    assert!(result.status.success());
    let metadata: serde_json::Value = serde_json::from_slice(&result.stdout)?;
    let wasm = Utf8Path::new(metadata["target_directory"].as_str().unwrap()).join(format!(
        "wasm32-wasip2/debug/{}.wasm",
        world.replace('-', "_")
    ));
    let template = cache.finish(wasm.as_std_path(), root.as_std_path())?;
    let template = camino::Utf8PathBuf::from_path_buf(template).unwrap();
    Ok(template)
}

#[tokio::test]
async fn optimizer_snapshots_outbound_p3_http() -> anyhow::Result<()> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let temp = Utf8TempDir::new()?;
    let root = temp.path();
    let template =
        build_preinit_template(root, wasm_rquickjs::GenerationTarget::WasiP3, "p3,encoding")?;
    // Cover both standard entry paths: supplied sources and already injected JavaScript.
    for injected in [false, true] {
        let peer = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let url = format!("http://{}/settings", peer.local_addr()?);
        // The last request starts without a top-level await; draining finishes it.
        let source = format!(
            r#"
            import http from 'node:http';
            const fetched = await (await fetch({url:?})).text();
            const node = await new Promise((resolve, reject) => {{
                http.get({url:?}, response => {{
                    let body = '';
                    response.on('data', chunk => {{ body += chunk.toString(); }});
                    response.on('end', () => resolve(body));
                    response.on('error', reject);
                }}).on('error', reject);
            }});
            let background;
            fetch({url:?}).then(response => response.text()).then(text => {{ background = text; }});
            export function run() {{ return JSON.stringify([fetched, node, background]); }}
        "#
        );
        let server = tokio::spawn(async move {
            for body in ["fetch-marker", "node-marker", "background-marker"] {
                let (mut socket, _) = peer.accept().await?;
                let mut request = Vec::new();
                while !request.ends_with(b"\r\n\r\n") {
                    request.push(socket.read_u8().await?);
                }
                assert!(request.starts_with(b"GET /settings HTTP/1.1\r\n"));
                socket
                    .write_all(
                        format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        )
                        .as_bytes(),
                    )
                    .await?;
            }
            Ok::<_, std::io::Error>(())
        });
        let output = root.join("optimized.wasm");
        let sources = [source];
        if injected {
            let input = root.join("injected.wasm");
            wasm_rquickjs::inject_js_into_component(&template, &input, &[sources[0].as_str()])?;
            optimize_component(&input, &output, "wizer-initialize").await?;
        } else {
            let options = OptimizeOptions {
                sources: Some(&sources),
                ..Default::default()
            };
            optimize_component_with_options(&template, &output, "wizer-initialize", &options)
                .await?;
        }
        // All responses completed during initialization; the server task then
        // closes its listener, so the restored instance below cannot fetch again.
        tokio::time::timeout(std::time::Duration::from_secs(10), server).await???;
        assert_eq!(
            run_probe(&output, false).await?.as_deref(),
            Some(r#"["fetch-marker","node-marker","background-marker"]"#)
        );
    }
    Ok(())
}

#[tokio::test]
async fn optimizer_rejects_live_http_bodies_but_accepts_cancellation() -> anyhow::Result<()> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let temp = Utf8TempDir::new()?;
    let root = temp.path();
    let template =
        build_preinit_template(root, wasm_rquickjs::GenerationTarget::WasiP3, "p3,encoding")?;
    let mut cache = wasmtime::CacheConfig::new();
    cache.with_directory(root.join("cache"));
    let fetch = "const response = await fetch(URL);";
    // Node keeps the response after `end`; the body reached EOF, so it may snapshot.
    let node = "import http from 'node:http';
        const response = await new Promise((resolve, reject) => http.get(URL, r => {
            r.on('data', () => {}); r.on('end', () => resolve(r)); r.on('error', reject);
        }).on('error', reject));
        export const live = response;";
    for (case, source, full_body, succeeds) in [
        (
            "unread",
            format!("{fetch} export const live = response;"),
            false,
            false,
        ),
        (
            "partial",
            format!("{fetch} export const live = response.body.getReader(); await live.read();"),
            false,
            false,
        ),
        (
            "cancelled",
            format!("{fetch} export const retained = response; await response.body.cancel();"),
            false,
            true,
        ),
        (
            "consumed",
            format!(
                "{fetch} export const live = response.body.getReader(); while (!(await live.read()).done) {{}}"
            ),
            true,
            true,
        ),
        ("node-consumed", node.to_string(), true, true),
        (
            // A retained opaque redirect from the streamed-body loop holds no live body.
            "opaque",
            "const response = await fetch(URL, { method: 'POST', duplex: 'half', redirect: 'manual',
                body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1])); c.close(); } }) });
            export const live = response;"
                .to_string(),
            false,
            true,
        ),
    ] {
        let peer = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let url = format!("http://{}/body", peer.local_addr()?);
        let sources = [format!(
            "{}\nexport function run() {{ return String(response.status ?? response.statusCode); }}",
            source.replace("URL", &format!("{url:?}"))
        )];
        let server = async {
            let (mut socket, _) = peer.accept().await?;
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                request.push(socket.read_u8().await?);
            }
            let method = if case == "opaque" { "POST" } else { "GET" };
            assert!(request.starts_with(format!("{method} /body HTTP/1.1\r\n").as_bytes()));
            let body: &[u8] = if full_body {
                b"complete-body"
            } else {
                b"partial"
            };
            let status = if case == "opaque" {
                "302 Found\r\nLocation: /elsewhere"
            } else {
                "200 OK"
            };
            socket
                .write_all(
                    format!("HTTP/1.1 {status}\r\nContent-Length: 13\r\nConnection: close\r\n\r\n")
                        .as_bytes(),
                )
                .await?;
            socket.write_all(body).await?;
            // Keep the connection open: only the declared length can end a body.
            std::future::pending::<std::io::Result<()>>().await
        };
        let output = root.join(format!("{case}.wasm"));
        let options = OptimizeOptions {
            sources: Some(&sources),
            cache_config: Some(&cache),
            ..Default::default()
        };
        let result = tokio::select! {
            result = optimize_component_with_options(&template, &output, "wizer-initialize", &options) => result,
            result = server => panic!("loopback server stopped: {result:?}"),
        };
        if succeeds {
            result?;
            let status = if case == "opaque" { "0" } else { "200" };
            assert_eq!(run_probe(&output, false).await?.as_deref(), Some(status));
        } else {
            let text = format!(
                "{:#}",
                result.expect_err("live HTTP body crossed snapshot boundary")
            );
            assert!(text.contains("Cannot snapshot live HTTP"), "{case}: {text}");
            assert!(!output.exists());
        }
    }
    Ok(())
}

#[tokio::test]
async fn optimizer_rejects_live_component_handles_without_js() -> anyhow::Result<()> {
    let temp = Utf8TempDir::new()?;
    let input = temp.path().join("component.wasm");
    let output = temp.path().join("snapshot.wasm");
    for (imports, call, result) in [
        (
            r#"
            (import "wasi:http/types@0.3.0" (instance $http
                (export "fields" (type $fields (sub resource)))
                (export "[constructor]fields" (func (result (own $fields))))))
            (alias export $http "[constructor]fields" (func $new))
            (core func $open (canon lower (func $new)))
        "#,
            "call $open drop",
            "i32",
        ),
        (
            r#"
            (type $body (stream u8))
            (core func $open (canon stream.new $body))
        "#,
            "call $open drop",
            "i64",
        ),
    ] {
        std::fs::write(
            &input,
            wat::parse_str(format!(
                r#"(component
            {imports}
            (core module $m
                (import "host" "open" (func $open (result {result})))
                (func (export "init") {call})
                (func (export "marker")))
            (core instance $host (export "open" (func $open)))
            (core instance $i (instantiate $m (with "host" (instance $host))))
            (func (export "wizer-initialize") (canon lift (core func $i "init")))
            (func (export "wasm-rquickjs-wizer-restore-v1") (canon lift (core func $i "marker"))))"#
            ))?,
        )?;
        let error = optimize_component(&input, &output, "wizer-initialize")
            .await
            .expect_err("live component handle crossed snapshot boundary");
        let text = format!("{error:#}");
        assert!(
            text.contains("Cannot snapshot live host resources or async handles"),
            "{text}"
        );
        assert!(!output.exists());
    }
    Ok(())
}

#[tokio::test]
async fn optimizer_hides_http_arguments_from_host_traces() -> anyhow::Result<()> {
    use tracing_subscriber::util::SubscriberInitExt;
    use wasmtime::component::{Component, Linker, ResourceTable};

    struct Host {
        table: ResourceTable,
        http: wasmtime_wasi_http::WasiHttpCtx,
    }
    impl wasmtime_wasi_http::WasiHttpView for Host {
        fn http(&mut self) -> wasmtime_wasi_http::WasiHttpCtxView<'_> {
            wasmtime_wasi_http::WasiHttpCtxView {
                ctx: &mut self.http,
                table: &mut self.table,
                hooks: wasmtime_wasi_http::default_hooks(),
            }
        }
    }
    let record = |path: &Utf8Path| -> anyhow::Result<_> {
        Ok(tracing_subscriber::fmt()
            .with_env_filter("wasmtime_wasi_http=trace")
            .with_writer(std::fs::File::create(path)?)
            .finish()
            .set_default())
    };

    let temp = Utf8TempDir::new()?;
    let input = temp.path().join("component.wasm");
    let output = temp.path().join("snapshot.wasm");
    // The core start function passes one sentinel during instantiation and
    // the initializer passes another; bindings trace string arguments in full.
    let write_tracing_component = |init_func: &str| -> anyhow::Result<()> {
        std::fs::write(
            &input,
            wat::parse_str(format!(
                r#"(component
            (import "wasi:http/types@0.3.0" (instance $http
                (export "fields" (type $fields (sub resource)))
                (export "[constructor]fields" (func (result (own $fields))))
                (export "[method]fields.has"
                    (func (param "self" (borrow $fields)) (param "name" string) (result bool)))))
            (alias export $http "fields" (type $fields))
            (alias export $http "[constructor]fields" (func $new))
            (alias export $http "[method]fields.has" (func $has))
            (core module $memory (memory (export "memory") 1))
            (core instance $memory (instantiate $memory))
            (alias core export $memory "memory" (core memory $mem))
            (core func $new (canon lower (func $new)))
            (core func $has (canon lower (func $has) (memory $mem)))
            (core func $drop (canon resource.drop $fields))
            (core module $m
                (import "host" "memory" (memory 1))
                (import "host" "new" (func $new (result i32)))
                (import "host" "has" (func $has (param i32 i32 i32) (result i32)))
                (import "host" "drop" (func $drop (param i32)))
                (global $fields (mut i32) (i32.const 0))
                (data (i32.const 0) "redact-me-start")
                (data (i32.const 32) "redact-me-init")
                (func $start
                    (global.set $fields (call $new))
                    (drop (call $has (global.get $fields) (i32.const 0) (i32.const 15))))
                (start $start)
                (func (export "init")
                    (drop (call $has (global.get $fields) (i32.const 32) (i32.const 14)))
                    (call $drop (global.get $fields)))
                (func (export "marker")))
            (core instance $host
                (export "memory" (memory $mem))
                (export "new" (func $new))
                (export "has" (func $has))
                (export "drop" (func $drop)))
            (core instance $i (instantiate $m (with "host" (instance $host))))
            (func (export "{init_func}") (canon lift (core func $i "init")))
            (func (export "wasm-rquickjs-wizer-restore-v1") (canon lift (core func $i "marker"))))"#
            ))?,
        )?;
        Ok(())
    };

    write_tracing_component("wizer-initialize")?;
    let control_path = temp.path().join("control.trace");
    let control = record(&control_path)?;
    let mut config = wasmtime::Config::new();
    config
        .wasm_component_model(true)
        .wasm_component_model_async(true);
    let engine = wasmtime::Engine::new(&config)?;
    let mut linker = Linker::new(&engine);
    wasmtime_wasi_http::p3::add_to_linker(&mut linker)?;
    let mut store = wasmtime::Store::new(
        &engine,
        Host {
            table: ResourceTable::new(),
            http: wasmtime_wasi_http::WasiHttpCtx::new(),
        },
    );
    let component = Component::from_file(&engine, &input)?;
    let instance = linker.instantiate_async(&mut store, &component).await?;
    instance
        .get_typed_func::<(), ()>(&mut store, "wizer-initialize")?
        .call_async(&mut store, ())
        .await?;
    drop(control);
    let control = std::fs::read_to_string(&control_path)?;
    assert!(
        control.contains("redact-me-start") && control.contains("redact-me-init"),
        "the recorder did not see unsuppressed HTTP arguments: {control}"
    );

    for init_func in ["wizer-initialize", "custom-initialize"] {
        let trace_path = temp.path().join(format!("{init_func}.trace"));
        write_tracing_component(init_func)?;
        let capture = record(&trace_path)?;
        optimize_component(&input, &output, init_func).await?;
        drop(capture);
        let trace = std::fs::read_to_string(&trace_path)?;
        assert!(!trace.contains("redact-me"), "{init_func}: {trace}");
        assert!(output.exists());
        std::fs::remove_file(&output)?;
    }
    Ok(())
}

#[tokio::test]
async fn optimizer_bounds_and_reports_http_failures() -> anyhow::Result<()> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tracing_subscriber::util::SubscriberInitExt;

    let temp = Utf8TempDir::new()?;
    let root = temp.path();
    let template =
        build_preinit_template(root, wasm_rquickjs::GenerationTarget::WasiP3, "p3,encoding")?;
    let trace_path = root.join("host.trace");
    let capture = tracing_subscriber::fmt()
        .with_env_filter("wasmtime_wasi_http=trace")
        .with_writer(std::fs::File::create(&trace_path)?)
        .finish()
        .set_default();
    let mut cache = wasmtime::CacheConfig::new();
    cache.with_directory(root.join("cache"));
    let closed = tokio::net::TcpSocket::new_v4()?;
    closed.bind("127.0.0.1:0".parse()?)?;
    let authority = closed.local_addr()?;
    let fetch = format!("await fetch('http://{authority}/settings?key=redact-me')");
    let node = format!(
        "await new Promise((resolve, reject) => http.get('http://user:secret-me@{authority}/settings?key=redact-me', resolve).on('error', reject))"
    );
    for (client, request, catch) in [
        ("fetch", &fetch, false),
        ("fetch", &fetch, true),
        ("node", &node, false),
        ("node", &node, true),
    ] {
        let import = if client == "node" {
            "import http from 'node:http';"
        } else {
            ""
        };
        let sources = [if catch {
            format!(
                "{import} let error; try {{ {request}; }} catch (e) {{ error = e.message; }} export function run() {{ return error; }}"
            )
        } else {
            format!("{import} {request};")
        }];
        let output = root.join(format!("refused-{client}-{catch}.wasm"));
        let result = optimize_component_with_options(
            &template,
            &output,
            "wizer-initialize",
            &OptimizeOptions {
                sources: Some(&sources),
                cache_config: Some(&cache),
                ..Default::default()
            },
        )
        .await;
        let diagnostic = if catch {
            result?;
            run_probe(&output, false).await?.unwrap()
        } else {
            assert!(!output.exists());
            format!(
                "{:#}",
                result.expect_err("uncaught fetch error must fail the build")
            )
        };
        assert!(
            diagnostic.contains(&format!("GET http://{authority}")),
            "{diagnostic}"
        );
        assert!(
            !diagnostic.contains("redact-me") && !diagnostic.contains("secret-me"),
            "{diagnostic}"
        );
    }
    for send_headers in [false, true] {
        let peer = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let sources = [format!(
            "await (await fetch('http://{}/stalled')).text();",
            peer.local_addr()?
        )];
        let server = async {
            let (mut socket, _) = peer.accept().await?;
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                request.push(socket.read_u8().await?);
            }
            assert!(request.starts_with(b"GET /stalled HTTP/1.1\r\n"));
            if send_headers {
                socket
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\na")
                    .await?;
            }
            std::future::pending::<std::io::Result<()>>().await
        };
        let output = root.join(format!("stalled-{send_headers}.wasm"));
        let options = OptimizeOptions {
            sources: Some(&sources),
            cache_config: Some(&cache),
            ..Default::default()
        };
        let result = tokio::select! {
            result = optimize_component_with_options(&template, &output, "wizer-initialize", &options) => result,
            result = server => panic!("loopback server stopped: {result:?}"),
        };
        let diagnostic = format!("{:#}", result.expect_err("stalled fetch must fail build"));
        assert!(
            diagnostic.contains("initialization did not finish within 30 seconds"),
            "{diagnostic}"
        );
        assert!(!output.exists());
    }
    drop(capture);
    let trace = std::fs::read_to_string(trace_path)?;
    assert!(
        !trace.contains("redact-me") && !trace.contains("secret-me"),
        "HTTP query or credentials leaked into host traces"
    );
    Ok(())
}

#[tokio::test]
async fn module_startup_awaits_timers_before_snapshot() -> anyhow::Result<()> {
    let temp = Utf8TempDir::new()?;
    let root = temp.path();
    let template =
        build_preinit_template(root, wasm_rquickjs::GenerationTarget::WasiP3, "p3,encoding")?;
    let source = r#"
        const value = await new Promise(resolve => setTimeout(() => resolve('settled'), 12).unref());
        const frozen = [Date.now(), performance.now()];
        setInterval(() => { throw new Error('unrelated timer fired'); }, 120000).unref();
        export function run() { return JSON.stringify([value, ...frozen]); }
        export default new Promise(() => {});
    "#;
    let input = root.join("injected.wasm");
    let output = root.join("output.wasm");
    wasm_rquickjs::inject_js_into_component(&template, &input, &[source])?;
    let sources = [source.to_string()];
    assert_eq!(
        run_probe(&input, false)
            .await?
            .as_deref()
            .map(|text| serde_json::from_str::<serde_json::Value>(text).unwrap()[0].clone()),
        Some(serde_json::json!("settled"))
    );
    for (input, sources) in [(&template, Some(sources.as_slice())), (&input, None)] {
        optimize_component_with_options(
            input,
            &output,
            "wizer-initialize",
            &OptimizeOptions {
                sources,
                ..Default::default()
            },
        )
        .await?;
        assert_eq!(
            run_probe(&output, false).await?.as_deref(),
            Some(r#"["settled",0,0]"#)
        );
    }

    let output = root.join("deadlocked.wasm");
    let sources = ["await new Promise(() => {});".to_string()];
    let error = optimize_component_with_options(
        &template,
        &output,
        "wizer-initialize",
        &OptimizeOptions {
            sources: Some(&sources),
            ..Default::default()
        },
    )
    .await
    .expect_err("a never-settling initializer must fail");
    let text = format!("{error:#}");
    assert!(
        text.contains("unresolved top-level await")
            || text.contains("initialization did not finish"),
        "{text}"
    );
    assert!(!output.exists());
    Ok(())
}

#[tokio::test]
async fn optimizer_interrupts_nonyielding_initializer_without_writing_output() -> anyhow::Result<()>
{
    let temp = Utf8TempDir::new()?;
    let input = temp.path().join("spin.wasm");
    let output = temp.path().join("snapshot.wasm");
    std::fs::write(
        &input,
        wat::parse_str(
            r#"(component
            (core module $m
                (func (export "init") (loop $forever (br $forever))))
            (core instance $i (instantiate $m))
            (func (export "wizer-initialize") (canon lift (core func $i "init"))))"#,
        )?,
    )?;
    let error = optimize_component(&input, &output, "wizer-initialize")
        .await
        .expect_err("the optimizer must interrupt Wasm even when it never yields");
    assert!(format!("{error:#}").contains("initialization did not finish"));
    assert!(!output.exists());
    Ok(())
}

/// The initializer deadline must not need the caller's Tokio timer driver.
#[test]
fn optimizer_runs_on_a_tokio_runtime_without_timers() -> anyhow::Result<()> {
    let temp = Utf8TempDir::new()?;
    let input = temp.path().join("set-global.wasm");
    let output = temp.path().join("snapshot.wasm");
    std::fs::write(
        &input,
        wat::parse_str(
            r#"(component
            (core module $m
                (memory (export "memory") 1)
                (global $value (mut i32) (i32.const 0))
                (func (export "init") (global.set $value (i32.const 7))))
            (core instance $i (instantiate $m))
            (func (export "wizer-initialize") (canon lift (core func $i "init"))))"#,
        )?,
    )?;
    let runtime = tokio::runtime::Builder::new_current_thread().build()?;
    runtime.block_on(optimize_component(&input, &output, "wizer-initialize"))?;
    assert!(output.exists());
    Ok(())
}

#[test]
fn optimizer_restores_live_services_after_deterministic_preinit() -> anyhow::Result<()> {
    use std::process::Command;
    use wasm_rquickjs::GenerationTarget;

    let temp = Utf8TempDir::new()?;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    for (target, tier) in [
        (GenerationTarget::WasiP3, "p3,encoding"),
        (GenerationTarget::WasiP3, "p3,crypto,encoding"),
    ] {
        let root = temp.path().join(tier.replace(',', "-"));
        let template = build_preinit_template(&root, target, tier)?;
        let js = root.join("main.js");
        std::fs::write(
            &js,
            r#"
            import { performance } from 'node:perf_hooks';
            import { runInNewContext } from 'node:vm';
            const random = Math.random;
            const vmRandom = runInNewContext('Math.random');
            const now = performance.now.bind(performance);
            const uuid = crypto.randomUUID.bind(crypto);
            const frozen = { time: Date.now(), random: random(),
                bytes: [...crypto.getRandomValues(new Uint8Array(32))],
                origin: performance.timeOrigin, uptime: process.uptime() };
            export function ready() { return 'ready'; }
            export function run() {
                const monotonic = process.hrtime.bigint();
                const perfStart = now();
                const start = Date.now();
                while (Date.now() - start < 20) {}
                return JSON.stringify({ frozen, time: Date.now(),
                    origin: performance.timeOrigin, jsonOrigin: performance.toJSON().timeOrigin,
                    elapsed: now() - perfStart, uptime: process.uptime(),
                    monotonicElapsed: Number(process.hrtime.bigint() - monotonic),
                    random: [random(), random()], vmRandom: [vmRandom(), vmRandom()],
                    bytes: [...crypto.getRandomValues(new Uint8Array(32))], uuid: uuid(),
                    env: process.env.GOL787_RUNTIME, argv: process.argv });
            }
        "#,
        )?;
        let input = root.join("input.wasm");
        let source = std::fs::read_to_string(&js)?;
        wasm_rquickjs::inject_js_into_component(&template, &input, &[&source])?;
        let mut previous = None;
        let optimized = root.join("optimized.wasm");
        for _ in 0..3 {
            // Independent optimizer processes: no host RNG/clock state is reused.
            let result = Command::new(env!("CARGO_BIN_EXE_wasm-rquickjs"))
                .args(["optimize", "--input"])
                .arg(&input)
                .arg("--output")
                .arg(&optimized)
                .output()?;
            assert!(
                result.status.success(),
                "{tier}: {}",
                String::from_utf8_lossy(&result.stderr)
            );
            assert!(!String::from_utf8_lossy(&result.stderr).contains("preserving legacy"));
            let bytes = std::fs::read(&optimized)?;
            if let Some(previous) = &previous {
                assert!(previous == &bytes, "{tier}: independent builds differ");
            }
            previous = Some(bytes);
        }
        eprintln!(
            "{tier}: 3 independent optimizations byte-identical; BLAKE3={}",
            blake3::hash(previous.as_ref().unwrap())
        );
        let mut previous: Option<serde_json::Value> = None;
        for component in [&optimized, &optimized, &input] {
            let before = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)?
                .as_millis() as u64;
            let json = runtime.block_on(run_probe(component, false))?.unwrap();
            let value: serde_json::Value = serde_json::from_str(&json)?;
            let after = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)?
                .as_millis() as u64;
            assert!((before..=after).contains(&value["time"].as_u64().unwrap()));
            assert!((before..=after).contains(&value["origin"].as_u64().unwrap()));
            assert_eq!(value["origin"], value["jsonOrigin"]);
            assert!(value["elapsed"].as_f64().unwrap() >= 15.0);
            assert!(value["monotonicElapsed"].as_u64().unwrap() >= 15_000_000);
            assert!((0.015..10.0).contains(&value["uptime"].as_f64().unwrap()));
            assert_eq!(value["env"], "live");
            assert!(value["argv"].as_array().unwrap().iter().any(|arg| {
                arg.as_str()
                    .is_some_and(|s| s.ends_with(component.file_name().unwrap()))
            }));
            for key in ["random", "vmRandom"] {
                let numbers = value[key].as_array().unwrap();
                assert_ne!(numbers[0], numbers[1]);
                assert!(
                    numbers
                        .iter()
                        .all(|n| (0.0..1.0).contains(&n.as_f64().unwrap()))
                );
            }
            if component == &optimized {
                assert_eq!(value["frozen"]["time"], 0);
                assert_eq!(value["frozen"]["origin"], 0);
                if let Some(previous) = &previous {
                    assert_eq!(
                        value["frozen"], previous["frozen"],
                        "application top-level values remain snapshotted"
                    );
                    for key in ["bytes", "random", "vmRandom", "uuid"] {
                        assert_ne!(
                            value[key], previous[key],
                            "{tier}: restored instances reused {key}"
                        );
                    }
                }
                assert_ne!(value["bytes"], value["frozen"]["bytes"]);
                previous = Some(value.clone());
            } else {
                assert!((before..=after).contains(&value["frozen"]["time"].as_u64().unwrap()));
            }
            eprintln!("{tier} {}: {json}", component.file_name().unwrap());
        }
        // This export makes no random calls. Without restore-time reseeding it
        // would succeed, silently leaving the build-time stream available.
        runtime.block_on(run_probe(&optimized, true))?;
        eprintln!("{tier}: entropy-denied restoration trapped before ready()");
    }
    Ok(())
}

#[cfg(feature = "use-golem-wasmtime")]
#[tokio::test]
async fn optimizer_copy_budget_controls_snapshot_extraction() -> anyhow::Result<()> {
    use futures::FutureExt;
    use std::panic::AssertUnwindSafe;

    let temp = Utf8TempDir::new()?;
    let input = temp.path().join("input.wasm");
    let output = temp.path().join("output.wasm");
    // Initialization itself performs no hostcalls; exhaustion is in extraction.
    // Zero must fail even for a snapshot that succeeds with the engine default.
    // 129 MiB exceeds the fork's default 128 MiB copy budget.
    for (pages, fuel) in [
        (3, Some(0)),
        (129 * 16, None),
        (129 * 16, Some(128 * 1024 * 1024)),
    ] {
        write_component(&input, pages)?;
        let failure = AssertUnwindSafe(optimize_component_with_options(
            &input,
            &output,
            "wizer-initialize",
            &OptimizeOptions {
                hostcall_fuel: fuel,
                ..Default::default()
            },
        ))
        .catch_unwind()
        .await
        .expect_err("Wizer currently panics when snapshot extraction exhausts fuel");
        let message = failure.downcast_ref::<String>().expect("panic message");
        assert!(message.contains("fuel allocated for hostcalls has been exhausted"));
        assert!(!output.exists());
    }
    optimize_component_with_options(
        &input,
        &output,
        "wizer-initialize",
        &OptimizeOptions {
            hostcall_fuel: Some(512 * 1024 * 1024),
            ..Default::default()
        },
    )
    .await?;
    assert_snapshot(&output).await?;
    Ok(())
}

#[cfg(not(feature = "use-golem-wasmtime"))]
#[tokio::test]
async fn optimizer_rejects_unsupported_copy_budget_before_io() {
    for fuel in [0, 512 * 1024 * 1024] {
        let error = optimize_component_with_options(
            Utf8Path::new("nonexistent-input.wasm"),
            Utf8Path::new("nonexistent-output.wasm"),
            "wizer-initialize",
            &OptimizeOptions {
                hostcall_fuel: Some(fuel),
                ..Default::default()
            },
        )
        .await
        .unwrap_err();
        assert!(error.to_string().contains("requires use-golem-wasmtime"));
    }
}
