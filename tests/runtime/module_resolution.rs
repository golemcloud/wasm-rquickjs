use crate::common::{CompiledTest, FeatureCombination, invoke_and_capture_output};
use anyhow::Context;
use camino::Utf8Path;
use test_r::{test, test_dep};
use wasm_rquickjs::{EmbeddingMode, JsModuleSpec};
use wasmtime::component::Val;

#[test_dep(tagged_as = "module_resolution", scope = Cloneable)]
async fn compiled_module_resolution() -> CompiledTest {
    let path = Utf8Path::new("examples/runtime/module-resolution");
    CompiledTest::new_with_features(path, true, FeatureCombination::InternalTestExecution)
        .await
        .expect("Failed to compile module_resolution")
}

#[test_dep(tagged_as = "module_name_collisions", scope = Cloneable)]
async fn compiled_module_name_collisions() -> CompiledTest {
    let path = Utf8Path::new("examples/runtime/module-name-collisions");
    let additional_modules = [JsModuleSpec {
        name: "crypto".to_string(),
        mode: EmbeddingMode::EmbedFile(path.join("src/application-crypto.js")),
        lazy: false,
    }];
    CompiledTest::new_with_features_and_additional_modules(
        path,
        true,
        FeatureCombination::InternalTestExecution,
        &additional_modules,
    )
    .await
    .expect("Failed to compile module name collisions")
}

#[test]
async fn generated_module_name_collisions_preserve_node_namespace(
    #[tagged_as("module_name_collisions")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-module-name-collisions",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{output}");
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn esm_package_map_edge_cases(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-esm-package-map-edge-cases",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn esm_encoded_relative_paths(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-esm-encoded-relative-paths",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn esm_invalid_package_specifiers(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-esm-invalid-package-specifiers",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn esm_data_url_import_attributes(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-esm-data-url-import-attributes",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn esm_import_named_class_methods(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-esm-import-named-class-methods",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn esm_injected_helpers_ignore_lexical_global_this(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-esm-injected-helpers-ignore-lexical-global-this",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn esm_json_url_cache_keys(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-esm-json-url-cache-keys",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn esm_json_import_ignores_global_this_property(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-esm-json-import-ignores-global-this-property",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn static_loader_absolute_entry_specifier(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-static-loader-absolute-entry-specifier",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn registered_loader_resolved_module_cache(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-registered-loader-resolved-module-cache",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn registered_loader_uppercase_file_url(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-registered-loader-uppercase-file-url",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn registered_loader_module_cache_replacement(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-registered-loader-module-cache-replacement",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn registered_loader_module_realm_isolation(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-registered-loader-module-realm-isolation",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn registered_loader_resolve_result_not_mutated(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-registered-loader-resolve-result-not-mutated",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn esm_forbidden_cjs_globals(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-esm-forbidden-cjs-globals",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn import_meta_resolve(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-import-meta-resolve",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn rust_bridge_globals_non_replaceable(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-rust-bridge-globals-non-replaceable",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn module_bridge_globals_non_replaceable(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-module-bridge-globals-non-replaceable",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn cjs_dynamic_import_attribute_scanner(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-cjs-dynamic-import-attribute-scanner",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn loader_commonjs_source_named_exports(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-loader-commonjs-source-named-exports",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn loader_commonjs_json_cache(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-loader-commonjs-json-cache",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn loader_commonjs_require_apis(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-loader-commonjs-require-apis",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn unknown_node_specifier_cannot_be_shadowed(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-unknown-node-specifier-cannot-be-shadowed",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn loader_module_source_validation(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-loader-module-source-validation",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn package_custom_conditions(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-package-custom-conditions",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn cjs_package_json_parse_cache(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-cjs-package-json-parse-cache",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn cjs_loader_realpath_cache(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-cjs-loader-realpath-cache",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn sync_builtin_esm_exports(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-sync-builtin-esm-exports",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn every_syncable_builtin_can_be_imported_first(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    const SPECIFIERS: &[&str] = &[
        "node:_http_agent",
        "node:_http_common",
        "node:_stream_readable",
        "node:_stream_writable",
        "node:_stream_duplex",
        "node:_stream_transform",
        "node:_stream_passthrough",
        "node:assert",
        "node:assert/strict",
        "node:async_hooks",
        "node:buffer",
        "node:child_process",
        "node:cluster",
        "node:console",
        "node:constants",
        "node:crypto",
        "node:dgram",
        "node:diagnostics_channel",
        "node:dns",
        "node:dns/promises",
        "node:domain",
        "node:events",
        "node:fs",
        "node:fs/promises",
        "node:http",
        "node:http2",
        "node:https",
        "node:inspector",
        "node:module",
        "node:net",
        "node:os",
        "node:path",
        "node:path/posix",
        "node:path/win32",
        "node:perf_hooks",
        "node:process",
        "node:punycode",
        "node:querystring",
        "node:readline",
        "node:readline/promises",
        "node:repl",
        "node:sqlite",
        "node:stream",
        "node:stream/consumers",
        "node:stream/promises",
        "node:stream/web",
        "node:string_decoder",
        "node:sys",
        "node:test",
        "node:timers",
        "node:timers/promises",
        "node:tls",
        "node:trace_events",
        "node:tty",
        "node:url",
        "node:util",
        "node:util/types",
        "node:v8",
        "node:vm",
        "node:worker_threads",
        "node:zlib",
    ];

    for specifier in SPECIFIERS {
        for entrypoint in ["test-builtin-first-import", "test-builtin-require-first"] {
            let (result, output) = invoke_and_capture_output(
                compiled_test.wasm_path(),
                None,
                entrypoint,
                &[Val::String((*specifier).to_string())],
            )
            .await;
            let result = result.with_context(|| format!("{entrypoint} failed for {specifier}"))?;
            assert_eq!(
                result,
                Some(Val::Bool(true)),
                "unexpected {entrypoint} result for {specifier}; output:\n{output}"
            );
        }
    }
    Ok(())
}

#[test]
async fn first_builtin_import_snapshots_commonjs_mutations(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-builtin-first-import",
        &[Val::String("node:console".to_string())],
    )
    .await;
    let r = r?;
    println!("Output:\n{output}");
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn process_builtin_discovery_contract(
    #[tagged_as("module_resolution")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    builtin_discovery(compiled, 0).await
}

#[test]
async fn process_builtin_discovery_loader_bypass(
    #[tagged_as("module_resolution")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    builtin_discovery(compiled, 1).await
}

#[test]
async fn process_builtin_discovery_console_identity(
    #[tagged_as("module_resolution")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    builtin_discovery(compiled, 2).await
}

#[test]
async fn process_builtin_discovery_mutation_and_vm(
    #[tagged_as("module_resolution")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    builtin_discovery(compiled, 3).await
}

#[test]
async fn process_builtin_discovery_execution_isolation(
    #[tagged_as("module_resolution")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    builtin_discovery(compiled, 4).await
}

#[test]
async fn process_builtin_discovery_sys_alias(
    #[tagged_as("module_resolution")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    builtin_discovery(compiled, 5).await
}

#[test]
async fn process_builtin_discovery_stream_aliases(
    #[tagged_as("module_resolution")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    builtin_discovery(compiled, 6).await
}

#[test]
async fn process_builtin_discovery_alias_snapshots(
    #[tagged_as("module_resolution")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    builtin_discovery(compiled, 7).await
}

#[test]
async fn process_builtin_discovery_cjs_getter_boundary(
    #[tagged_as("module_resolution")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    builtin_discovery(compiled, 8).await
}

#[test]
async fn process_builtin_discovery_esm_getter_boundary(
    #[tagged_as("module_resolution")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    builtin_discovery(compiled, 9).await
}

#[test]
async fn process_builtin_discovery_throwing_static_getter(
    #[tagged_as("module_resolution")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    builtin_discovery(compiled, 10).await
}

#[test]
async fn process_builtin_discovery_loader_error(
    #[tagged_as("module_resolution")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    builtin_discovery(compiled, 11).await
}

#[test]
async fn process_builtin_discovery_sys_own_properties(
    #[tagged_as("module_resolution")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    builtin_discovery(compiled, 12).await
}

#[test]
async fn process_builtin_discovery_esm_first_throw(
    #[tagged_as("module_resolution")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    builtin_discovery(compiled, 13).await
}

#[test]
async fn process_builtin_discovery_console_own_properties(
    #[tagged_as("module_resolution")] compiled: &CompiledTest,
) -> anyhow::Result<()> {
    builtin_discovery(compiled, 14).await
}

async fn builtin_discovery(compiled: &CompiledTest, test_case: u8) -> anyhow::Result<()> {
    let (result, output) = invoke_and_capture_output(
        compiled.wasm_path(),
        None,
        "test-builtin-discovery",
        &[Val::U8(test_case)],
    )
    .await;
    assert_eq!(result?, Some(Val::Bool(true)), "case {test_case}: {output}");
    Ok(())
}

#[test]
async fn esm_resolution_error_urls(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-esm-resolution-error-urls",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn cjs_direct_named_exports(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-cjs-direct-named-exports",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn esm_imports_side_effect_commonjs(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-esm-imports-side-effect-common-js",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn cjs_define_property_named_exports(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-cjs-define-property-named-exports",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn cjs_reexport_named_exports(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-cjs-reexport-named-exports",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn cjs_analyzer_false_positive_guards(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-cjs-analyzer-false-positive-guards",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn cjs_shared_loader_identity(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-cjs-shared-loader-identity",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn module_syntax_detection_and_diagnostics(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-module-syntax-detection-and-diagnostics",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn cjs_package_reexport_named_exports(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-cjs-package-reexport-named-exports",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn find_package_json(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-find-package-json",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn vm_main_context_default_loader(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-vm-main-context-default-loader",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn vm_source_text_module_link_semantics(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-vm-source-text-module-link-semantics",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn require_esm_error_handling(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-require-esm-error-handling",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn require_esm_tla_retry(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-require-esm-tla-retry",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn require_esm_rejection_tracking(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-require-esm-rejection-tracking",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn unhandled_rejection_turn_ordering(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-unhandled-rejection-turn-ordering",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn require_esm_cycle_guards(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-require-esm-cycle-guards",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn cjs_esm_default_snapshot_timing(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-cjs-esm-default-snapshot-timing",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn cjs_symlink_circular_cache(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-cjs-symlink-circular-cache",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn esm_symlink_module_identity(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-esm-symlink-module-identity",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn cjs_node_module_loading_compat(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-cjs-node-module-loading-compat",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn cjs_nested_dependency_cache_shape(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-cjs-nested-dependency-cache-shape",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn cjs_module_children_graph(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-cjs-module-children-graph",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}

#[test]
async fn esm_template_top_level_await_detection(
    #[tagged_as("module_resolution")] compiled_test: &CompiledTest,
) -> anyhow::Result<()> {
    let (r, output) = invoke_and_capture_output(
        compiled_test.wasm_path(),
        None,
        "test-esm-template-top-level-await-detection",
        &[],
    )
    .await;
    let r = r?;
    println!("Output:\n{}", output);
    assert_eq!(r, Some(Val::Bool(true)));
    Ok(())
}
