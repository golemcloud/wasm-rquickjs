use super::*;
use std::collections::BTreeSet;
use wasm_rquickjs::{GenerationTarget, OptimizeResult, RuntimeBaseStats};
use wasmparser_encoder::{Parser, Payload};

struct Shape {
    core_modules: usize,
    data_segments: u32,
    exports: BTreeSet<String>,
}

fn shape(component: &Utf8Path) -> anyhow::Result<Shape> {
    let bytes = std::fs::read(component)?;
    let mut shape = Shape {
        core_modules: 0,
        data_segments: 0,
        exports: BTreeSet::new(),
    };
    for payload in Parser::new(0).parse_all(&bytes) {
        match payload? {
            Payload::ModuleSection { .. } => shape.core_modules += 1,
            Payload::DataSection(section) => shape.data_segments += section.count(),
            Payload::ComponentExportSection(section) => {
                for export in section {
                    shape.exports.insert(export?.name.name.to_string());
                }
            }
            _ => {}
        }
    }
    Ok(shape)
}

async fn optimize(
    template: &Utf8Path,
    output: &Utf8Path,
    source: &str,
    base_cache_dir: &Utf8Path,
    native_cache: &wasmtime::CacheConfig,
) -> anyhow::Result<OptimizeResult> {
    optimize_component_with_options(
        template,
        output,
        "wizer-initialize",
        &OptimizeOptions {
            sources: Some(&[source.to_string()]),
            base_cache_dir: Some(base_cache_dir.as_std_path()),
            cache_config: Some(native_cache),
            ..Default::default()
        },
    )
    .await
}

#[test]
fn applications_share_the_runtime_base_of_their_template() -> anyhow::Result<()> {
    let temp = Utf8TempDir::new()?;
    let root = temp.path();
    let template = build_preinit_template(root, GenerationTarget::WasiP3, "full-p3")?;
    let cache = root.join("bases");
    let mut native = wasmtime::CacheConfig::new();
    native.with_directory(root.join("native"));
    let stateful = r#"
        import fs from 'node:fs';
        import { Buffer } from 'node:buffer';
        globalThis.initializations = (globalThis.initializations ?? 0) + 1;
        const frozen = {
            now: Date.now(),
            random: Math.random(),
            text: Buffer.from('frozen').toString('hex'),
            exists: fs.existsSync('/app'),
            globals: Object.getOwnPropertyNames(globalThis).length,
        };
        const later = await new Promise(resolve => setTimeout(() => resolve('later'), 1));
        let calls = 0;
        export function ready() { return 'ready'; }
        export async function run() {
            const url = new URL('https://example.com/a?b=c');
            return JSON.stringify({ frozen, later, calls: ++calls,
                initializations: globalThis.initializations, query: url.searchParams.get('b') });
        }
    "#;
    // Its source and its heap are much larger than those of the other application.
    let large = format!(
        "const table = Array.from({{ length: 20000 }}, (_, i) => ({{ i, name: 'entry-' + i }}));
         // {}
         export function ready() {{ return 'ready'; }}
         export function run() {{ return String(table.length) + table[19999].name; }}",
        "x".repeat(300_000)
    );
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    runtime.block_on(async {
        let first = root.join("first.wasm");
        let result = optimize(&template, &first, stateful, &cache, &native).await?;
        let first_stats = result.runtime_base.expect("two-stage template");
        assert!(!first_stats.cached);
        let expected = std::fs::read(&first)?;

        // One stage: the source is part of the component before any initialization.
        let injected = root.join("injected.wasm");
        let one_stage = root.join("one-stage.wasm");
        wasm_rquickjs::inject_js_into_component(&template, &injected, &[stateful])?;
        let result = optimize_component_with_options(
            &injected,
            &one_stage,
            "wizer-initialize",
            &OptimizeOptions::default(),
        )
        .await?;
        assert_eq!(result.runtime_base, None);
        let reference = run_probe(&one_stage, false).await?.unwrap();
        for _ in 0..2 {
            assert_eq!(run_probe(&first, false).await?.unwrap(), reference);
        }
        let value: serde_json::Value = serde_json::from_str(&reference)?;
        assert_eq!(value["calls"], 1);
        assert_eq!(value["initializations"], 1);
        assert_eq!(value["frozen"]["now"], 0);
        assert_eq!(value["later"], "later");

        // The output is one ordinary snapshot, without traces of the base stage.
        let (two, one) = (shape(&first)?, shape(&one_stage)?);
        assert_eq!(two.core_modules, one.core_modules);
        assert_eq!(two.exports, one.exports);
        assert!(two.data_segments <= one.data_segments);

        // A cached base, another process without a cache, and a damaged cache file give the
        // same bytes.
        let output = root.join("output.wasm");
        let result = optimize(&template, &output, stateful, &cache, &native).await?;
        assert_eq!(
            result.runtime_base,
            Some(RuntimeBaseStats {
                cached: true,
                ..first_stats
            })
        );
        assert!(std::fs::read(&output)? == expected);
        let source = root.join("stateful.js");
        std::fs::write(&source, stateful)?;
        std::fs::remove_file(&output)?;
        let status = std::process::Command::new(env!("CARGO_BIN_EXE_wasm-rquickjs"))
            .args(["optimize", "--input", template.as_str()])
            .args(["--output", output.as_str(), "--js", source.as_str()])
            .status()?;
        assert!(status.success());
        assert!(std::fs::read(&output)? == expected);
        let files = std::fs::read_dir(&cache)?.collect::<Result<Vec<_>, _>>()?;
        assert_eq!(files.len(), 1);
        let mut damaged = std::fs::read(files[0].path())?;
        let middle = damaged.len() / 2;
        damaged[middle] ^= 1;
        std::fs::write(files[0].path(), damaged)?;
        for cached in [false, true] {
            let result = optimize(&template, &output, stateful, &cache, &native).await?;
            assert_eq!(result.runtime_base.unwrap().cached, cached);
            assert!(std::fs::read(&output)? == expected);
        }

        // Applications of different size leave most of the same base in place.
        let result = optimize(&template, &output, &large, &cache, &native).await?;
        assert_eq!(
            run_probe(&output, false).await?.unwrap(),
            "20000entry-19999"
        );
        let large_stats = result.runtime_base.unwrap();
        eprintln!("runtime base: {first_stats:?}, {large_stats:?}");
        assert!(large_stats.cached);
        assert_eq!(large_stats.base_pages, first_stats.base_pages);
        for stats in [first_stats, large_stats] {
            assert!(stats.dirty_pages > 0);
            assert!(
                stats.dirty_pages * 4 < stats.base_pages,
                "the application stage moved the base: {stats:?}"
            );
        }

        // The I/O policy also holds for an application on a cached base.
        std::fs::remove_file(&output)?;
        for (operation, diagnostic) in [
            (
                "import { DatabaseSync } from 'node:sqlite'; \
                 try { new DatabaseSync(':memory:'); } catch {}",
                "WRQJS_PREINITIALIZATION_IO: cannot perform SQLite database open",
            ),
            (
                "import net from 'node:net'; try { net.connect(1, '127.0.0.1'); } catch {}",
                "WRQJS_PREINITIALIZATION_IO",
            ),
            (
                "import fs from 'node:fs'; fs.readFileSync('/app/config.json');",
                "ENOENT",
            ),
        ] {
            let source = format!(
                "{operation} export function ready() {{ return ''; }} \
                 export function run() {{ return ''; }}"
            );
            let error = optimize(&template, &output, &source, &cache, &native)
                .await
                .unwrap_err();
            assert!(format!("{error:#}").contains(diagnostic), "{error:#}");
            assert!(!output.exists());
        }
        Ok(())
    })
}
