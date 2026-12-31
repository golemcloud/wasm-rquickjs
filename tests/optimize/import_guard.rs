//! Calls from module-level JavaScript to imports that the optimizer does not provide.

use super::*;
use wasm_rquickjs::{EmbeddingMode, GenerationTarget, JsModuleSpec};

const EXPORTS: &str = "\nexport function ready() { return get('ready'); }\nexport function run() { return get('run'); }\n";

fn build_template(root: &Utf8Path) -> anyhow::Result<camino::Utf8PathBuf> {
    std::fs::create_dir_all(root.join("wit/deps/settings"))?;
    std::fs::write(
        root.join("wit/deps/settings/host.wit"),
        "package golem:settings@2.0.0;
        interface host {
            get: func(key: string) -> string;
            find: func(key: string) -> result<string, string>;
            load: async func(key: string) -> string;
            send: async func(body: stream<u8>) -> string;
            resource session {
                constructor(key: string);
                open: static func(key: string) -> session;
            }
        }",
    )?;
    build_preinit_template_with_modules(
        root,
        GenerationTarget::WasiP3,
        "p3,encoding",
        "import-guard-probe",
        "import golem:settings/host@2.0.0;",
        &[JsModuleSpec {
            name: "module".into(),
            mode: EmbeddingMode::BinarySlot,
        }],
    )
}

/// Asserts that a stack frame of the module points into `expression`, which is unique in `source`.
fn assert_points_into(frame: &str, source: &str, expression: &str) {
    let position = frame.rsplit_once("module:").expect("no module position").1;
    let mut position = position.trim_end_matches(')').split(':');
    let mut next = || position.next().unwrap().parse::<usize>().unwrap();
    let (line, column) = (next(), next());
    let start = source.find(expression).expect("missing expression");
    let line_start = source[..start].rfind('\n').map_or(0, |newline| newline + 1);
    let columns = start - line_start + 1..start - line_start + 1 + expression.len();
    assert_eq!(line, source[..start].matches('\n').count() + 1, "{frame}");
    assert!(
        columns.contains(&column),
        "{frame}: expected {columns:?} of {expression}"
    );
}

#[test]
fn guarded_imports_report_the_caller_and_trap_through_catch() -> anyhow::Result<()> {
    let temp = Utf8TempDir::new()?;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let template = build_template(temp.path())?;
    let input = temp.path().join("input.wasm");
    let output = temp.path().join("output.wasm");
    for (call, function) in [
        ("get('k')", "get"),
        ("find('k')", "find"),
        ("load('k')", "load"),
        ("send((async function* () {})())", "send"),
        ("new Session('k')", "[constructor]session"),
        ("Session.open('k')", "[static]session.open"),
    ] {
        // The loader prepends a line to the module and rewrites `import()` and `import.meta.main`,
        // so all positions after them on the same line move in the declared source.
        let source = format!(
            "import {{ get, find, load, send, Session }} from 'golem:settings/host@2.0.0';\n\
             function readSettings() {{ if (import.meta.main) return; const lazy = () => import('node:path'); return [lazy, {call}]; }}\n\
             try {{ readSettings(); }} catch {{}} finally {{ console.error('survived'); }}{EXPORTS}"
        );
        wasm_rquickjs::inject_js_into_component(&template, &input, &[&source])?;
        let error = runtime
            .block_on(optimize_component(&input, &output, "wizer-initialize"))
            .expect_err(call);
        // The guest traps itself; the host stub would report its own error instead.
        assert_eq!(
            error.root_cause().downcast_ref::<wasmtime::Trap>(),
            Some(&wasmtime::Trap::UnreachableCodeReached),
            "{call}: {error:?}"
        );
        let failure = format!("{error:#}");
        assert!(
            failure.contains(&format!("`golem:settings/host@2.0.0#{function}`")),
            "{call}: {failure}"
        );
        assert!(!failure.contains("survived"), "{call}: {failure}");
        let frames: Vec<_> = failure
            .lines()
            .filter(|line| line.trim_start().starts_with("at "))
            .collect();
        assert!(frames[0].contains("at readSettings ("), "{call}: {failure}");
        assert_points_into(frames[0], &source, call);
        assert_points_into(frames[1], &source, "readSettings();");
        assert!(!output.exists());
    }
    Ok(())
}

#[test]
fn guarded_imports_call_the_host_outside_preinitialization() -> anyhow::Result<()> {
    let temp = Utf8TempDir::new()?;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let template = build_template(temp.path())?;
    let input = temp.path().join("input.wasm");
    let output = temp.path().join("output.wasm");
    let source = format!("import {{ get }} from 'golem:settings/host@2.0.0';{EXPORTS}");
    wasm_rquickjs::inject_js_into_component(&template, &input, &[&source])?;
    runtime.block_on(optimize_component(&input, &output, "wizer-initialize"))?;
    for component in [&input, &output] {
        assert_eq!(
            runtime.block_on(run_probe(component, false))?.as_deref(),
            Some("host value of run"),
            "{component}"
        );
    }
    Ok(())
}
