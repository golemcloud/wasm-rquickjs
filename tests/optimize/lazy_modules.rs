use super::*;
use wasm_rquickjs::{EmbeddingMode, GenerationTarget, JsModuleSpec, LazyModule};

/// Lazy modules evaluate once, on their first import, while eager ones evaluate during
/// initialization, with and without a Wizer snapshot.
#[tokio::test]
async fn lazy_modules_evaluate_on_first_import() -> anyhow::Result<()> {
    let temp = Utf8TempDir::new()?;
    let root = temp.path();
    let record = |name: &str| {
        format!("(globalThis.evaluated ??= []).push('{name}'); export const name = '{name}';")
    };
    let embedded = |name: &str, lazy: bool, source: String| -> anyhow::Result<JsModuleSpec> {
        let path = root.join(format!("{name}.js"));
        std::fs::write(&path, source)?;
        Ok(JsModuleSpec {
            name: name.into(),
            mode: EmbeddingMode::EmbedFile(path),
            lazy,
        })
    };
    let slot = |name: &str, lazy: bool| JsModuleSpec {
        name: name.into(),
        mode: EmbeddingMode::BinarySlot,
        lazy,
    };
    let template = build_preinit_template_with_modules(
        root,
        GenerationTarget::WasiP3,
        "p3,encoding",
        "lazy-modules-probe",
        &[
            slot("module", false),
            embedded("eager", false, record("eager"))?,
            embedded(
                "lazy",
                true,
                format!("import 'lazy-dependency'; {}", record("lazy")),
            )?,
            embedded("lazy-dependency", true, record("lazy-dependency"))?,
            embedded(
                "lazy-throws",
                true,
                "globalThis.evaluated.push('lazy-throws'); throw new Error('optional');".into(),
            )?,
            slot("lazy-slot", true),
        ],
    )?;
    let sources = vec![
        r#"
            export const shared = 'main';
            export function ready() { return 'ready'; }
            export async function run() {
                const initial = [...globalThis.evaluated];
                const first = await import('lazy');
                const second = await import('lazy');
                const slot = await import('lazy-slot');
                const caught = await import('lazy-throws').catch(error => error.message);
                const beforeChunk = globalThis.evaluated.length;
                const chunks = await Promise.all([import('chunk:a.js'), import('chunk:a.js')]);
                const nested = await chunks[0].nested();
                const missing = await import('chunk:missing.js').then(() => 'loaded', () => 'rejected');
                return JSON.stringify({initial, evaluated: globalThis.evaluated,
                    same: first === second && chunks[0] === chunks[1], names: [first.name, slot.name],
                    caught, beforeChunk, nested: nested.name, main: nested.main, missing});
            }
        "#
        .to_owned(),
        record("lazy-slot"),
    ];
    // Added to the compiled template, so their number is not fixed at generation. They import each
    // other and the slot module.
    let chunk = |name: &str, source: String| LazyModule {
        name: name.into(),
        source,
    };
    let chunks = [
        chunk(
            "chunk:a.js",
            format!(
                "import 'chunk:shared.js'; {} export const nested = () => import('chunk:b.js');",
                record("a")
            ),
        ),
        chunk(
            "chunk:b.js",
            format!(
                "import 'chunk:shared.js'; import {{shared}} from 'module'; {} export const main = shared;",
                record("b")
            ),
        ),
        chunk("chunk:shared.js", record("shared")),
    ];
    let expected = serde_json::json!({
        "initial": ["eager"],
        "evaluated": ["eager", "lazy-dependency", "lazy", "lazy-slot", "lazy-throws", "shared", "a", "b"],
        "beforeChunk": 5,
        "nested": "b",
        "main": "main",
        "missing": "rejected",
        "same": true,
        "names": ["lazy", "lazy-slot"],
        "caught": "optional",
    });

    let injected = root.join("injected.wasm");
    let refs: Vec<_> = sources.iter().map(String::as_str).collect();
    wasm_rquickjs::inject_js_with_lazy_modules(&template, &injected, &refs, &chunks)?;
    let optimized = root.join("optimized.wasm");
    optimize_component_with_options(
        &template,
        &optimized,
        "wizer-initialize",
        &OptimizeOptions {
            sources: Some(&sources),
            lazy_modules: &chunks,
            ..Default::default()
        },
    )
    .await?;
    for component in [&injected, &optimized] {
        // Each run is a fresh instance, so it must see its own first evaluation.
        for _ in 0..2 {
            let value: serde_json::Value =
                serde_json::from_str(&run_probe(component, false).await?.unwrap())?;
            assert_eq!(value, expected, "{component}");
        }
    }
    Ok(())
}
