//! Detached core Wasm function names for components whose `name` sections were stripped.
//!
//! A name table is extracted from the named output of a build path and decoded against the
//! exact stripped artifact that trapped. Its identity covers the ordered component structure
//! and, per core module, the function index space and code; it excludes custom sections and
//! the core memory, global, data count and data sections, which Wizer writes from each
//! snapshot. One table therefore serves every application built from the same template and
//! optimizer.

use anyhow::{Context, bail, ensure};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use wasm_encoder::Encode;
use wasmparser_encoder::{
    BinaryReader, Encoding, KnownCustom, Name, Parser, Payload, TypeRef, Validator, WasmFeatures,
};

#[derive(Serialize, Deserialize)]
struct NameTable {
    version: u32,
    structure: String,
    modules: Vec<ModuleNames>,
}

#[derive(Default, Serialize, Deserialize)]
struct ModuleNames {
    index_space: String,
    code: Option<String>,
    function_count: u32,
    functions: BTreeMap<u32, String>,
}

impl NameTable {
    fn read(wasm: &[u8]) -> anyhow::Result<Self> {
        ensure!(Parser::is_component(wasm), "expected a Wasm component");
        let features =
            WasmFeatures::default() | WasmFeatures::CM_ASYNC | WasmFeatures::CM_ERROR_CONTEXT;
        Validator::new_with_features(features).validate_all(wasm)?;
        let mut modules = Vec::new();
        let mut core = None;
        let mut structure = blake3::Hasher::new();
        for payload in Parser::new(0).parse_all(wasm) {
            let payload = payload?;
            // Hash the ordered structure, including nesting and module boundaries.
            // Wizer rewrites the core memory, global, data count and data sections
            // from the snapshot, so they vary with the application source; they do not
            // define functions. Custom sections are metadata, including names.
            match &payload {
                Payload::Version { num, encoding, .. } => {
                    structure.update(&[match encoding {
                        Encoding::Module => 1,
                        Encoding::Component => 2,
                    }]);
                    structure.update(&num.to_le_bytes());
                }
                Payload::End(_) => {
                    structure.update(&[3]);
                }
                // Nested modules and components are hashed through their own payloads, and
                // the code section once through its `CodeSectionStart` range.
                Payload::ModuleSection { .. }
                | Payload::ComponentSection { .. }
                | Payload::CodeSectionEntry(_)
                | Payload::CustomSection(_) => {}
                _ => {
                    let Some((id, range)) = payload.as_section() else {
                        bail!("unexpected Wasm payload without a section");
                    };
                    if !(core.is_some() && matches!(id, 5 | 6 | 11 | 12)) {
                        structure.update(&[4, id]);
                        structure.update(blake3::hash(&wasm[range]).as_bytes());
                    }
                }
            }
            match payload {
                Payload::Version {
                    encoding: Encoding::Module,
                    ..
                } => {
                    core = Some((ModuleNames::default(), blake3::Hasher::new()));
                }
                Payload::End(_) => {
                    if let Some((mut module, index_space)) = core.take() {
                        module.index_space = index_space.finalize().to_hex().to_string();
                        module.check_function_names()?;
                        modules.push(module);
                    }
                }
                payload => {
                    let Some((module, index_space)) = &mut core else {
                        continue;
                    };
                    match &payload {
                        Payload::ImportSection(imports) => {
                            for import in imports.clone().into_imports() {
                                if matches!(import?.ty, TypeRef::Func(_) | TypeRef::FuncExact(_)) {
                                    module.function_count += 1;
                                }
                            }
                        }
                        Payload::FunctionSection(functions) => {
                            module.function_count += functions.count();
                        }
                        _ => {}
                    }
                    match payload {
                        Payload::CustomSection(section) => {
                            if let KnownCustom::Name(names) = section.as_known() {
                                for name in names {
                                    if let Name::Function(functions) = name? {
                                        for function in functions {
                                            let function = function?;
                                            if let Some(old) = module
                                                .functions
                                                .insert(function.index, function.name.into())
                                            {
                                                ensure!(
                                                    old == function.name,
                                                    "conflicting names for function {}",
                                                    function.index
                                                );
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        _ => {
                            if let Some((id, range)) = payload.as_section() {
                                if matches!(id, 1..=3) {
                                    index_space.update(&[id]);
                                    index_space.update(blake3::hash(&wasm[range]).as_bytes());
                                } else if id == 10 {
                                    module.code =
                                        Some(blake3::hash(&wasm[range]).to_hex().to_string());
                                }
                            }
                        }
                    }
                }
            }
        }
        Ok(Self {
            version: 1,
            structure: structure.finalize().to_hex().to_string(),
            modules,
        })
    }
}

impl ModuleNames {
    fn check_function_names(&self) -> anyhow::Result<()> {
        if let Some((&last, _)) = self.functions.last_key_value() {
            ensure!(
                last < self.function_count,
                "function name index {last} is out of range"
            );
        }
        Ok(())
    }
}

/// A name table extracted from a named component.
pub struct ExtractedNames {
    /// The serialized table to publish.
    pub table: Vec<u8>,
    /// BLAKE3 of `table`, to record in trusted release metadata.
    pub digest: blake3::Hash,
}

/// Extracts the core function names of a named component.
pub fn extract(named: &[u8]) -> anyhow::Result<ExtractedNames> {
    let table = NameTable::read(named)?;
    ensure!(
        table.modules.iter().any(|m| !m.functions.is_empty()),
        "component has no function names"
    );
    let table = serde_json::to_vec(&table)?;
    Ok(ExtractedNames {
        digest: blake3::hash(&table),
        table,
    })
}

/// Resolves frames in `module-index:function-index` form. `wasm` must be the exact artifact
/// that trapped and `digest` the table digest from trusted release metadata; any mismatch of
/// the digest, structure, code or function index space is an error. Unknown frames are
/// returned unchanged.
pub fn decode(
    wasm: &[u8],
    table: &[u8],
    digest: &str,
    frames: &[String],
) -> anyhow::Result<Vec<String>> {
    resolve(wasm, table, digest.parse()?, frames)
}

fn resolve(
    wasm: &[u8],
    table: &[u8],
    digest: blake3::Hash,
    frames: &[String],
) -> anyhow::Result<Vec<String>> {
    ensure!(blake3::hash(table) == digest, "name table digest mismatch");
    let table = serde_json::from_slice::<NameTable>(table)?;
    ensure!(
        table.version == 1,
        "unsupported name table version {}",
        table.version
    );
    let target = NameTable::read(wasm)?;
    ensure!(
        target.modules.len() == table.modules.len(),
        "core module count mismatch"
    );
    for (index, (target, names)) in target.modules.iter().zip(&table.modules).enumerate() {
        names.check_function_names()?;
        ensure!(
            target.code == names.code,
            "code-section hash mismatch for module {index}"
        );
        ensure!(
            target.index_space == names.index_space
                && target.function_count == names.function_count,
            "function index space mismatch for module {index}"
        );
        ensure!(
            target.functions.is_empty() || target.functions == names.functions,
            "function names mismatch for module {index}"
        );
    }
    ensure!(
        target.structure == table.structure,
        "component structure mismatch"
    );
    frames
        .iter()
        .map(|frame| {
            let (module, index) = frame
                .split_once(':')
                .context("expected module-index:function-index")?;
            let module: usize = module.parse()?;
            let index: u32 = index.parse()?;
            Ok(
                match table
                    .modules
                    .get(module)
                    .and_then(|module| module.functions.get(&index))
                {
                    Some(name) => format!("{frame} {name}"),
                    None => frame.clone(),
                },
            )
        })
        .collect()
}

/// Removes the core `name` sections of a component or core module, recursively. Every
/// other section keeps its bytes and order; only the sizes of the enclosing sections change.
pub fn strip_core_names(wasm: &[u8]) -> anyhow::Result<Vec<u8>> {
    let mut output = Vec::with_capacity(wasm.len());
    copy_without_core_names(wasm, &mut output)?;
    Ok(output)
}

fn copy_without_core_names(wasm: &[u8], output: &mut Vec<u8>) -> anyhow::Result<()> {
    let component = Parser::is_component(wasm);
    ensure!(
        component || Parser::is_core_wasm(wasm),
        "invalid Wasm header"
    );
    output.extend_from_slice(&wasm[..8]);
    let mut reader = BinaryReader::new(&wasm[8..], 8);
    while !reader.eof() {
        let start = reader.original_position();
        let id = reader.read_u8()?;
        let size = reader.read_var_u32()?;
        let payload_start = reader.original_position();
        let payload = reader.read_bytes(size as usize)?;
        if !component
            && id == 0
            && BinaryReader::new(payload, payload_start).read_string()? == "name"
        {
            continue;
        }
        if component && matches!(id, 1 | 4) {
            let mut child = Vec::new();
            copy_without_core_names(payload, &mut child)?;
            if child.len() != payload.len() {
                output.push(id);
                u32::try_from(child.len())?.encode(output);
                output.extend_from_slice(&child);
                continue;
            }
        }
        output.extend_from_slice(&wasm[start..reader.original_position()]);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::borrow::Cow;
    use wasm_encoder::{
        Component, CustomSection, Module, ModuleSection, NestedComponentSection, RawSection,
    };

    #[test]
    fn finds_names_and_refuses_a_different_code_or_table() -> anyhow::Result<()> {
        let named = wat::parse_str(
            "(component (core module (func $three nop) (func $seven unreachable)))",
        )?;
        let stripped = wat::parse_str("(component (core module (func nop) (func unreachable)))")?;
        let different = wat::parse_str("(component (core module (func) (func unreachable)))")?;
        let shifted = wat::parse_str(
            "(component (core module (import \"m\" \"f\" (func)) (func nop) (func unreachable)))",
        )?;
        let renamed = wat::parse_str(
            "(component (core module (func $wrong nop) (func $seven unreachable)))",
        )?;
        let table = serde_json::to_vec(&NameTable::read(&named)?)?;
        let digest = blake3::hash(&table);
        let frames = ["0:1".into(), "0:0".into(), "0:7".into(), "1:0".into()];
        assert_eq!(
            resolve(&stripped, &table, digest, &frames)?,
            ["0:1 seven", "0:0 three", "0:7", "1:0"]
        );
        assert!(
            resolve(&different, &table, digest, &frames)
                .unwrap_err()
                .to_string()
                .contains("code-section hash mismatch")
        );
        assert!(
            resolve(&shifted, &table, digest, &frames)
                .unwrap_err()
                .to_string()
                .contains("function index space mismatch")
        );
        assert!(
            resolve(&renamed, &table, digest, &frames)
                .unwrap_err()
                .to_string()
                .contains("function names mismatch")
        );
        assert!(
            resolve(&stripped, &table, blake3::hash(b"wrong"), &frames)
                .unwrap_err()
                .to_string()
                .contains("name table digest mismatch")
        );
        Ok(())
    }

    #[test]
    fn rejects_reordered_lookalikes_and_changed_nesting() -> anyhow::Result<()> {
        let named = wat::parse_str(
            r#"(component (core module (func $alpha (export "a"))) (core module (func $beta (export "b"))))"#,
        )?;
        let reordered = wat::parse_str(
            r#"(component (core module (func (export "b"))) (core module (func (export "a"))))"#,
        )?;
        let nested = wat::parse_str(
            r#"(component (core module (func (export "a"))) (component (core module (func (export "b")))))"#,
        )?;
        let table = serde_json::to_vec(&NameTable::read(&named)?)?;
        let digest = blake3::hash(&table);
        for wrong in [reordered, nested] {
            assert!(
                resolve(&wrong, &table, digest, &["0:0".into()])
                    .unwrap_err()
                    .to_string()
                    .contains("component structure mismatch")
            );
        }
        Ok(())
    }

    #[test]
    fn matches_another_snapshot_of_the_same_code() -> anyhow::Result<()> {
        // Wizer writes the memory size, global values and data segments of each snapshot.
        let named = wat::parse_str(
            r#"(component (core module (memory 1) (global (mut i32) (i32.const 8))
            (func $seven unreachable) (data (i32.const 0) "one")))"#,
        )?;
        let other_snapshot = wat::parse_str(
            r#"(component (core module (memory 3) (global (mut i32) (i32.const 64))
            (func unreachable) (data (i32.const 0) "three") (data (i32.const 9) "x")))"#,
        )?;
        let other_code = wat::parse_str(
            r#"(component (core module (memory 3) (global (mut i32) (i32.const 64))
            (func nop) (data (i32.const 0) "three") (data (i32.const 9) "x")))"#,
        )?;
        let extracted = extract(&named)?;
        let (table, digest) = (extracted.table, extracted.digest);
        assert_eq!(
            resolve(&other_snapshot, &table, digest, &["0:0".into()])?,
            ["0:0 seven"]
        );
        assert!(
            resolve(&other_code, &table, digest, &["0:0".into()])
                .unwrap_err()
                .to_string()
                .contains("code-section hash mismatch")
        );
        Ok(())
    }

    #[test]
    fn rejects_names_outside_the_imported_and_defined_functions() -> anyhow::Result<()> {
        let named = wat::parse_str(
            r#"(component (core module (import "m" "f" (func $imported))
            (func $defined)))"#,
        )?;
        let mut table = NameTable::read(&named)?;
        assert_eq!(table.modules[0].functions[&1], "defined");
        table.modules[0].functions.insert(2, "stray".into());
        let bytes = serde_json::to_vec(&table)?;
        assert!(
            resolve(&named, &bytes, blake3::hash(&bytes), &["0:2".into()])
                .unwrap_err()
                .to_string()
                .contains("out of range")
        );

        // Function name subsection: one entry naming index 2 as "stray".
        let stray = wat::parse_str(
            r#"(component (core module (import "m" "f" (func)) (func)
            (@custom "name" "\01\08\01\02\05stray")))"#,
        )?;
        assert!(
            NameTable::read(&stray)
                .err()
                .unwrap()
                .to_string()
                .contains("out of range")
        );
        Ok(())
    }

    #[test]
    fn refuses_a_change_of_each_hashed_section_and_accepts_snapshot_only_changes()
    -> anyhow::Result<()> {
        let module = |body: &str| format!("(component (core module {body}))");
        let base = |name: &str, extra: &str| {
            format!(
                r#"(type (func)) (type (func (result i32))) (import "m" "f" (func)) (table 1 funcref) (memory 1)
                (global (mut i32) (i32.const 0)) (func {name} (export "a") nop) (func data.drop 0)
                (elem (i32.const 0) func 1) (data (i32.const 0) "x") {extra}"#
            )
        };
        let named = wat::parse_str(module(&base("$a", "")))?;
        let table = serde_json::to_vec(&NameTable::read(&named)?)?;
        let digest = blake3::hash(&table);
        let frames = ["0:1".into()];
        assert_eq!(
            resolve(
                &wat::parse_str(module(&base("", "")))?,
                &table,
                digest,
                &frames
            )?,
            ["0:1 a"]
        );

        let replace = |from: &str, to: &str| module(&base("", "").replacen(from, to, 1));
        for (changed, error) in [
            (
                replace("(result i32)", "(result i64)"),
                "function index space mismatch",
            ),
            (
                replace(r#"(import "m" "f""#, r#"(import "m" "g""#),
                "function index space mismatch",
            ),
            (
                replace("(table 1 funcref)", "(table 2 funcref)"),
                "component structure mismatch",
            ),
            (
                replace(r#"(export "a")"#, r#"(export "b")"#),
                "component structure mismatch",
            ),
            (
                replace(
                    "(elem (i32.const 0)",
                    "(elem (i32.const 0) func 1) (elem (i32.const 0)",
                ),
                "component structure mismatch",
            ),
            (
                replace("nop)", "unreachable)"),
                "code-section hash mismatch",
            ),
        ] {
            let message = resolve(&wat::parse_str(&changed)?, &table, digest, &frames)
                .unwrap_err()
                .to_string();
            assert!(message.contains(error), "{changed}: {message}");
        }

        // Wizer writes these sections from each snapshot; custom sections are metadata.
        for changed in [
            replace("(memory 1)", "(memory 4)"),
            replace("(i32.const 0))", "(i32.const 9))"),
            replace(r#""x")"#, r#""yz") (data (i32.const 8) "w")"#),
            replace(r#""x")"#, r#""x") (@custom "other" "z")"#),
        ] {
            assert_eq!(
                resolve(&wat::parse_str(&changed)?, &table, digest, &frames)?,
                ["0:1 a"],
                "{changed}"
            );
        }
        Ok(())
    }

    #[test]
    fn strips_nested_names_across_section_length_encoding_boundaries() -> anyhow::Result<()> {
        // Function names of 200 and 20,000 bytes make the length of the module section and of
        // both enclosing component sections two and three LEB128 bytes; stripped, they take one.
        for length in [200, 20_000] {
            let component = |name: &str| {
                format!(
                    r#"(component (core module (func (export "e") unreachable))
                    (component (core module (func {name} unreachable))
                    (component (core module (func {name} nop)))) (@custom "tail" "t"))"#
                )
            };
            let named = wat::parse_str(component(&format!("${}", "n".repeat(length))))?;
            let expected = wat::parse_str(component(""))?;
            let stripped = strip_core_names(&named)?;
            assert!(named.len() > expected.len() + 2 * length);
            assert_eq!(stripped, expected, "name length {length}");
            wasmparser_encoder::Validator::new_with_features(
                WasmFeatures::default() | WasmFeatures::CM_ASYNC,
            )
            .validate_all(&stripped)?;
        }
        Ok(())
    }

    fn fixture(with_names: bool) -> Vec<u8> {
        let custom = |name| CustomSection {
            name: Cow::Borrowed(name),
            data: Cow::Borrowed(&[23, 7]),
        };
        let mut core = Module::new();
        core.section(&custom("producers"));
        if with_names {
            core.section(&CustomSection {
                name: Cow::Borrowed("name"),
                data: Cow::Borrowed(&[]),
            });
        }
        core.section(&custom("component-type"));
        core.section(&custom("other"));

        let mut outer = Component::new();
        outer.section(&custom("name"));
        outer.section(&custom("component-name"));
        outer.section(&ModuleSection(&core));
        let mut inner = Component::new();
        inner.section(&ModuleSection(&core));
        // An untouched module with a padded section length must survive byte for byte.
        inner.section(&RawSection {
            id: 1,
            data: b"\0asm\x01\0\0\0\0\x82\0\x01x",
        });
        outer.section(&NestedComponentSection(&inner));
        outer.finish()
    }

    #[test]
    fn preserves_every_section_except_core_names() -> anyhow::Result<()> {
        let expected = fixture(false);
        let stripped = strip_core_names(&fixture(true))?;
        assert_eq!(stripped, expected);
        wasmparser_encoder::Validator::new().validate_all(&stripped)?;
        assert_eq!(strip_core_names(&expected)?, expected);
        Ok(())
    }
}
