//! The initialized runtime base of a template: the guest state after the runtime and the built-ins
//! are initialized and before any application source is known.
//!
//! The optimizer restores a base into a fresh instance of the same instrumented template. The
//! application snapshot is then an ordinary Wizer snapshot of the template, not a snapshot of
//! another snapshot, and the template needs one native compilation for both stages.

use super::WizerHost;
use anyhow::{Context, anyhow, bail, ensure};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use wasm_encoder::reencode::{Reencode, RoundtripReencoder};
use wasmparser_encoder as wp;
use wasmtime::Store;
use wasmtime::component::Instance;
use wasmtime_wizer::{ComponentInstanceState, WasmtimeWizerComponent};

/// Component instance through which Wizer exports the state of the core instances.
const WIZER_ACCESS: &str = "wasmtime:wizer/access";
/// Granularity at which hosts share the pages of memory images.
const HOST_PAGE_SIZE: usize = 4096;
/// Change it whenever the file layout or the environment of the base stage changes.
const FILE_MAGIC: &[u8; 16] = b"WRQJS_BASE\0\0\0\0\0\x01";

/// How an application snapshot differs from the runtime base of its template, in 4 KiB pages.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RuntimeBaseStats {
    /// The base came from `OptimizeOptions::base_cache_dir`.
    pub cached: bool,
    /// Pages of the base.
    pub base_pages: usize,
    /// Base pages that the application stage changed.
    pub dirty_pages: usize,
    /// Bytes that differ inside the dirty pages.
    pub changed_bytes: usize,
    /// Nonzero pages that the application stage added after the end of the base.
    pub new_pages: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StateKind {
    I32,
    I64,
    F32,
    F64,
    Memory,
}

#[derive(Debug, PartialEq)]
enum State {
    I32(i32),
    I64(i64),
    F32(u32),
    F64(u64),
    Memory(Vec<u8>),
}

/// Every mutable global and memory of an instrumented template, in the order of Wizer's accessors.
pub(super) struct StateLayout(Vec<StateKind>);

/// The state of every mutable global and memory of a template.
#[derive(Debug, PartialEq)]
pub(super) struct RuntimeBase(Vec<State>);

/// Checks that instantiation alone reproduces all state that a base does not contain.
///
/// A base holds memories and numeric globals. Tables, reference globals and dropped segments must
/// therefore still be as instantiation leaves them.
pub(super) fn ensure_restorable(template: &[u8]) -> anyhow::Result<()> {
    use wp::Operator as Op;
    for payload in wp::Parser::new(0).parse_all(template) {
        match payload? {
            wp::Payload::GlobalSection(globals) => {
                for global in globals {
                    let ty = global?.ty;
                    ensure!(
                        !(ty.mutable && matches!(ty.content_type, wp::ValType::Ref(_))),
                        "Cannot restore a runtime base: the template has a mutable reference global"
                    );
                }
            }
            wp::Payload::CodeSectionEntry(body) => {
                let mut operators = body.get_operators_reader()?;
                while !operators.eof() {
                    if let operator @ (Op::TableCopy { .. }
                    | Op::TableInit { .. }
                    | Op::TableSet { .. }
                    | Op::TableGrow { .. }
                    | Op::TableFill { .. }
                    | Op::ElemDrop { .. }
                    | Op::DataDrop { .. }
                    | Op::StructSet { .. }
                    | Op::ArraySet { .. }
                    | Op::ArrayFill { .. }
                    | Op::ArrayCopy { .. }
                    | Op::ArrayInitData { .. }
                    | Op::ArrayInitElem { .. }) = operators.read()?
                    {
                        bail!("Cannot restore a runtime base: the template uses {operator:?}");
                    }
                }
            }
            _ => {}
        }
    }
    Ok(())
}

/// Index spaces of the top-level component, as far as appended sections refer to them.
#[derive(Default)]
struct IndexSpaces {
    modules: u32,
    core_instances: u32,
    core_funcs: u32,
    core_memories: u32,
    types: u32,
    funcs: u32,
}

impl IndexSpaces {
    fn add(&mut self, kind: wp::ComponentExternalKind) {
        match kind {
            wp::ComponentExternalKind::Module => self.modules += 1,
            wp::ComponentExternalKind::Func => self.funcs += 1,
            wp::ComponentExternalKind::Type => self.types += 1,
            _ => {}
        }
    }
}

impl StateLayout {
    /// Adds a component function for each Wizer accessor that writes the state which the accessor
    /// reads. Returns `None` when the template has no separate base initializer.
    pub(super) fn instrument(instrumented: &mut Vec<u8>) -> anyhow::Result<Option<Self>> {
        let mut indices = IndexSpaces::default();
        let mut has_base_initializer = false;
        // Wizer's accessor module imports exactly the state that a snapshot contains.
        let mut accessor = None;
        let mut accessor_args = Vec::new();

        let mut parser = wp::Parser::new(0);
        let mut offset = 0;
        while offset < instrumented.len() {
            let wp::Chunk::Parsed { consumed, payload } =
                parser.parse(&instrumented[offset..], true)?
            else {
                bail!("Truncated instrumented component");
            };
            offset += consumed;
            match payload {
                wp::Payload::ModuleSection {
                    unchecked_range, ..
                } => {
                    let length = unchecked_range.end - unchecked_range.start;
                    if let Some(imports) = state_imports(&instrumented[offset..offset + length])? {
                        ensure!(
                            accessor.replace((indices.modules, imports)).is_none(),
                            "The instrumented component has several Wizer accessor modules"
                        );
                    }
                    indices.modules += 1;
                    offset += length;
                }
                wp::Payload::ComponentSection {
                    unchecked_range, ..
                } => offset += unchecked_range.end - unchecked_range.start,
                wp::Payload::InstanceSection(instances) => {
                    for instance in instances {
                        if let wp::Instance::Instantiate { module_index, args } = instance?
                            && accessor
                                .as_ref()
                                .is_some_and(|(module, _)| *module == module_index)
                        {
                            accessor_args = args
                                .iter()
                                .map(|arg| (arg.name.to_string(), arg.index))
                                .collect();
                        }
                        indices.core_instances += 1;
                    }
                }
                wp::Payload::ComponentTypeSection(types) => indices.types += types.count(),
                wp::Payload::ComponentImportSection(imports) => {
                    for import in imports {
                        indices.add(import?.ty.kind());
                    }
                }
                wp::Payload::ComponentExportSection(exports) => {
                    for export in exports {
                        let export = export?;
                        has_base_initializer |=
                            export.name.name == crate::wit::WIZER_BASE_INITIALIZER;
                        indices.add(export.kind);
                    }
                }
                wp::Payload::ComponentAliasSection(aliases) => {
                    for alias in aliases {
                        match alias? {
                            wp::ComponentAlias::InstanceExport { kind, .. } => indices.add(kind),
                            wp::ComponentAlias::CoreInstanceExport { kind, .. } => match kind {
                                wp::ExternalKind::Func | wp::ExternalKind::FuncExact => {
                                    indices.core_funcs += 1
                                }
                                wp::ExternalKind::Memory => indices.core_memories += 1,
                                _ => {}
                            },
                            wp::ComponentAlias::Outer { kind, .. } => match kind {
                                wp::ComponentOuterAliasKind::CoreModule => indices.modules += 1,
                                wp::ComponentOuterAliasKind::Type => indices.types += 1,
                                _ => {}
                            },
                        }
                    }
                }
                wp::Payload::ComponentCanonicalSection(functions) => {
                    for function in functions {
                        if matches!(function?, wp::CanonicalFunction::Lift { .. }) {
                            indices.funcs += 1;
                        } else {
                            indices.core_funcs += 1;
                        }
                    }
                }
                wp::Payload::End(_) => break,
                _ => {}
            }
        }
        if !has_base_initializer {
            return Ok(None);
        }
        let (_, imports) =
            accessor.context("The instrumented component has no Wizer accessor module")?;

        let (sections, kinds) = restore_functions(&indices, &imports, &accessor_args)?;
        instrumented.extend(sections);
        Ok(Some(Self(kinds)))
    }
}

/// The imports of a core module that imports only Wizer's state exports.
fn state_imports(module: &[u8]) -> anyhow::Result<Option<Vec<wp::Import<'_>>>> {
    for payload in wp::Parser::new(0).parse_all(module) {
        match payload? {
            wp::Payload::ImportSection(section) => {
                let imports = section
                    .into_imports()
                    .collect::<Result<Vec<_>, wp::BinaryReaderError>>()?;
                return Ok((!imports.is_empty()
                    && imports
                        .iter()
                        .all(|import| import.name.starts_with("__wizer_")))
                .then_some(imports));
            }
            wp::Payload::FunctionSection(_) => break,
            _ => {}
        }
    }
    Ok(None)
}

/// Component sections with a core module that has one restore function per imported state item,
/// lifted and exported as `wizer-restore{index}`.
///
/// A memory is restored as a `list<u8>` parameter whose allocator grows the memory to the size of
/// the image and places the list at address 0. The host's copy of the parameter is the restore.
fn restore_functions(
    indices: &IndexSpaces,
    imports: &[wp::Import<'_>],
    instances: &[(String, u32)],
) -> anyhow::Result<(Vec<u8>, Vec<StateKind>)> {
    use wasm_encoder as e;

    let mut kinds = Vec::new();
    let mut core_types = e::TypeSection::new();
    let mut core_imports = e::ImportSection::new();
    let mut core_functions = e::FunctionSection::new();
    let mut core_exports = e::ExportSection::new();
    let mut core_code = e::CodeSection::new();
    let mut aliases = e::ComponentAliasSection::new();
    let mut types = e::ComponentTypeSection::new();
    let mut lifts = e::CanonicalFunctionSection::new();
    let mut exports = e::ComponentExportSection::new();
    let (mut globals, mut memories, mut functions) = (0, 0, 0);

    let restore_instance = indices.core_instances;
    let mut define = |name: &str, params: &[e::ValType], results: &[e::ValType], body| {
        core_types
            .ty()
            .function(params.iter().copied(), results.iter().copied());
        core_functions.function(functions);
        core_exports.export(name, e::ExportKind::Func, functions);
        core_code.function(&body);
        aliases.alias(e::Alias::CoreInstanceExport {
            instance: restore_instance,
            kind: e::ExportKind::Func,
            name,
        });
        functions += 1;
        indices.core_funcs + functions - 1
    };

    for (index, import) in imports.iter().enumerate() {
        core_imports.import(
            import.module,
            import.name,
            RoundtripReencoder
                .entity_type(import.ty)
                .map_err(|error| anyhow!("Unsupported Wizer accessor import: {error}"))?,
        );
        let name = format!("restore{index}");
        let list_type = indices.types + types.len();
        let mut options = Vec::new();
        let (kind, function, param) = match import.ty {
            wp::TypeRef::Global(ty) => {
                let (kind, core, param) = match ty.content_type {
                    wp::ValType::I32 => (StateKind::I32, e::ValType::I32, e::PrimitiveValType::S32),
                    wp::ValType::I64 => (StateKind::I64, e::ValType::I64, e::PrimitiveValType::S64),
                    wp::ValType::F32 => (StateKind::F32, e::ValType::F32, e::PrimitiveValType::F32),
                    wp::ValType::F64 => (StateKind::F64, e::ValType::F64, e::PrimitiveValType::F64),
                    other => bail!("Cannot restore a global of type {other}"),
                };
                let mut body = e::Function::new([]);
                body.instructions().local_get(0).global_set(globals).end();
                globals += 1;
                let function = define(&name, &[core], &[], body);
                (kind, function, e::ComponentValType::Primitive(param))
            }
            wp::TypeRef::Memory(ty) => {
                ensure!(
                    !ty.memory64 && !ty.shared && ty.page_size_log2.is_none(),
                    "Can only restore 32-bit unshared memories with 64 KiB pages"
                );
                let mut body = e::Function::new([]);
                body.instructions().end();
                let function = define(&name, &[e::ValType::I32; 2], &[], body);

                // realloc(old pointer, old size, alignment, new size) -> pointer
                let mut body = e::Function::new([]);
                body.instructions()
                    .local_get(3)
                    .i32_const(16)
                    .i32_shr_u()
                    .memory_size(memories)
                    .i32_sub()
                    .memory_grow(memories)
                    .i32_const(-1)
                    .i32_eq()
                    .if_(e::BlockType::Empty)
                    .unreachable()
                    .end()
                    .i32_const(0)
                    .end();
                let realloc = define(
                    &format!("realloc{index}"),
                    &[e::ValType::I32; 4],
                    &[e::ValType::I32],
                    body,
                );
                options = vec![
                    e::CanonicalOption::Memory(indices.core_memories + memories),
                    e::CanonicalOption::Realloc(realloc),
                ];
                memories += 1;
                types
                    .defined_type()
                    .list(e::ComponentValType::Primitive(e::PrimitiveValType::U8));
                (
                    StateKind::Memory,
                    function,
                    e::ComponentValType::Type(list_type),
                )
            }
            other => bail!("Unexpected Wizer accessor import: {other:?}"),
        };
        kinds.push(kind);
        let function_type = indices.types + types.len();
        types.function().params([("state", param)]).result(None);
        lifts.lift(function, function_type, options);
        exports.export(
            format!("wizer-restore{index}"),
            e::ComponentExportKind::Func,
            indices.funcs + index as u32,
            None,
        );
    }

    // Memory aliases are a separate index space, so they can follow the function aliases.
    for import in imports {
        if matches!(import.ty, wp::TypeRef::Memory(_)) {
            let (_, instance) = instances
                .iter()
                .find(|(name, _)| name == import.module)
                .context("A Wizer accessor import has no instance")?;
            aliases.alias(e::Alias::CoreInstanceExport {
                instance: *instance,
                kind: e::ExportKind::Memory,
                name: import.name,
            });
        }
    }

    let mut module = e::Module::new();
    module
        .section(&core_types)
        .section(&core_imports)
        .section(&core_functions)
        .section(&core_exports)
        .section(&core_code);
    let mut instance = e::InstanceSection::new();
    instance.instantiate(
        indices.modules,
        instances
            .iter()
            .map(|(name, index)| (name.as_str(), e::ModuleArg::Instance(*index))),
    );

    use e::ComponentSection;
    let mut sections = Vec::new();
    e::ModuleSection(&module).append_to_component(&mut sections);
    instance.append_to_component(&mut sections);
    aliases.append_to_component(&mut sections);
    types.append_to_component(&mut sections);
    lifts.append_to_component(&mut sections);
    exports.append_to_component(&mut sections);
    Ok((sections, kinds))
}

impl RuntimeBase {
    /// Reads the state of an instance whose base stage is complete. Wizer's accessors grow the
    /// memories, so the instance is of no further use.
    pub(super) async fn capture(
        layout: &StateLayout,
        store: &mut Store<WizerHost>,
        instance: Instance,
    ) -> Self {
        let mut wizer = WasmtimeWizerComponent { store, instance };
        let mut states = Vec::new();
        for (index, kind) in layout.0.iter().enumerate() {
            let global = format!("global{index}");
            states.push(match kind {
                StateKind::I32 => State::I32(wizer.call_func_ret_s32(WIZER_ACCESS, &global).await),
                StateKind::I64 => State::I64(wizer.call_func_ret_s64(WIZER_ACCESS, &global).await),
                StateKind::F32 => State::F32(wizer.call_func_ret_f32(WIZER_ACCESS, &global).await),
                StateKind::F64 => State::F64(wizer.call_func_ret_f64(WIZER_ACCESS, &global).await),
                StateKind::Memory => {
                    let mut image = Vec::new();
                    wizer
                        .call_func_ret_list_u8(WIZER_ACCESS, &format!("memory{index}"), |bytes| {
                            image = bytes.to_vec()
                        })
                        .await;
                    State::Memory(image)
                }
            });
        }
        Self(states)
    }

    /// Writes the base into a fresh instance of the template it was captured from.
    pub(super) async fn restore(
        &self,
        store: &mut Store<WizerHost>,
        instance: Instance,
    ) -> wasmtime::Result<()> {
        async fn write<T: wasmtime::component::Lower + Send + Sync>(
            store: &mut Store<WizerHost>,
            instance: Instance,
            name: &str,
            value: T,
        ) -> wasmtime::Result<()>
        where
            (T,): wasmtime::component::ComponentNamedList,
        {
            instance
                .get_typed_func::<(T,), ()>(&mut *store, name)?
                .call_async(store, (value,))
                .await
        }
        for (index, state) in self.0.iter().enumerate() {
            let name = format!("wizer-restore{index}");
            match state {
                State::I32(value) => write(store, instance, &name, *value).await?,
                State::I64(value) => write(store, instance, &name, *value).await?,
                State::F32(bits) => write(store, instance, &name, f32::from_bits(*bits)).await?,
                State::F64(bits) => write(store, instance, &name, f64::from_bits(*bits)).await?,
                State::Memory(image) => {
                    write(store, instance, &name, image.as_slice()).await?;
                }
            }
        }
        Ok(())
    }

    fn encode(&self) -> Vec<u8> {
        let mut bytes = Vec::new();
        for state in &self.0 {
            match state {
                State::I32(value) => bytes.extend(value.to_le_bytes()),
                State::I64(value) => bytes.extend(value.to_le_bytes()),
                State::F32(bits) => bytes.extend(bits.to_le_bytes()),
                State::F64(bits) => bytes.extend(bits.to_le_bytes()),
                State::Memory(image) => {
                    bytes.extend((image.len() as u64).to_le_bytes());
                    bytes.extend(image);
                }
            }
        }
        bytes
    }

    /// Returns `None` when the bytes do not hold exactly the state that the template has.
    fn decode(kinds: &[StateKind], mut bytes: &[u8]) -> Option<Self> {
        fn take<const N: usize>(bytes: &mut &[u8]) -> Option<[u8; N]> {
            let (value, rest) = bytes.split_first_chunk::<N>()?;
            *bytes = rest;
            Some(*value)
        }
        let mut states = Vec::new();
        for kind in kinds {
            states.push(match kind {
                StateKind::I32 => State::I32(i32::from_le_bytes(take(&mut bytes)?)),
                StateKind::I64 => State::I64(i64::from_le_bytes(take(&mut bytes)?)),
                StateKind::F32 => State::F32(u32::from_le_bytes(take(&mut bytes)?)),
                StateKind::F64 => State::F64(u64::from_le_bytes(take(&mut bytes)?)),
                StateKind::Memory => {
                    let length = usize::try_from(u64::from_le_bytes(take(&mut bytes)?)).ok()?;
                    let (image, rest) = bytes.split_at_checked(length)?;
                    bytes = rest;
                    State::Memory(image.to_vec())
                }
            });
        }
        bytes.is_empty().then_some(Self(states))
    }
}

/// The cache file of one template's runtime base.
pub(super) struct BaseFile {
    path: PathBuf,
    key: [u8; 32],
}

impl BaseFile {
    pub(super) fn new(directory: &Path, template: &[u8]) -> Self {
        let mut hasher = blake3::Hasher::new();
        hasher.update(FILE_MAGIC);
        hasher.update(env!("CARGO_PKG_VERSION").as_bytes());
        hasher.update(b"\0");
        hasher.update(template);
        let key = hasher.finalize();
        Self {
            path: directory.join(format!("{}.base", key.to_hex())),
            key: *key.as_bytes(),
        }
    }

    /// Loads the base, or returns `None` when the file is missing or damaged.
    pub(super) fn load(&self, layout: &StateLayout) -> Option<RuntimeBase> {
        let bytes = std::fs::read(&self.path).ok()?;
        let rest = bytes
            .strip_prefix(FILE_MAGIC)?
            .strip_prefix(self.key.as_slice())?;
        let (digest, content) = rest.split_first_chunk::<32>()?;
        if blake3::hash(content).as_bytes() != digest {
            return None;
        }
        RuntimeBase::decode(&layout.0, content)
    }

    /// Publishes the base atomically, so that a concurrent build reads a complete file or none.
    pub(super) fn store(&self, base: &RuntimeBase) -> std::io::Result<()> {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let content = base.encode();
        let digest = blake3::hash(&content);
        let pending = self.path.with_extension(format!(
            "wip-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        if let Some(directory) = self.path.parent() {
            std::fs::create_dir_all(directory)?;
        }
        let bytes = [
            FILE_MAGIC.as_slice(),
            self.key.as_slice(),
            digest.as_bytes(),
            content.as_slice(),
        ]
        .concat();
        let result =
            std::fs::write(&pending, bytes).and_then(|()| std::fs::rename(&pending, &self.path));
        if result.is_err() {
            let _ = std::fs::remove_file(&pending);
        }
        result
    }
}

/// Forwards Wizer's reads of the final state and compares each memory with the base.
pub(super) struct MeasuredInstance<'a> {
    wizer: WasmtimeWizerComponent<'a, WizerHost>,
    /// Accessors of the memories that are not compared yet. Wizer reads each memory twice.
    unmeasured: Vec<(String, &'a [u8])>,
    pub(super) stats: RuntimeBaseStats,
}

impl<'a> MeasuredInstance<'a> {
    pub(super) fn new(
        store: &'a mut Store<WizerHost>,
        instance: Instance,
        base: Option<&'a RuntimeBase>,
    ) -> Self {
        let unmeasured = base
            .into_iter()
            .flat_map(|base| base.0.iter().enumerate())
            .filter_map(|(index, state)| match state {
                State::Memory(image) => Some((format!("memory{index}"), image.as_slice())),
                _ => None,
            })
            .collect();
        Self {
            wizer: WasmtimeWizerComponent { store, instance },
            unmeasured,
            stats: RuntimeBaseStats::default(),
        }
    }
}

impl RuntimeBaseStats {
    fn compare(&mut self, base: &[u8], memory: &[u8]) {
        let (kept, added) = memory.split_at(base.len());
        self.base_pages += base.len() / HOST_PAGE_SIZE;
        for (before, after) in base
            .chunks(HOST_PAGE_SIZE)
            .zip(kept.chunks(HOST_PAGE_SIZE))
            .filter(|(before, after)| before != after)
        {
            self.dirty_pages += 1;
            self.changed_bytes += before.iter().zip(after).filter(|(a, b)| a != b).count();
        }
        self.new_pages += added
            .chunks(HOST_PAGE_SIZE)
            .filter(|page| page.iter().any(|byte| *byte != 0))
            .count();
    }
}

impl ComponentInstanceState for MeasuredInstance<'_> {
    #[cfg(feature = "use-golem-wasmtime")]
    async fn gc_read(
        &mut self,
        module: u32,
        op: u32,
        target: u32,
        index: u64,
        part: u32,
    ) -> wasmtime::Result<u64> {
        self.wizer.gc_read(module, op, target, index, part).await
    }

    async fn call_func_ret_list_u8(
        &mut self,
        instance: &str,
        func: &str,
        contents: impl FnOnce(&[u8]) + Send,
    ) {
        let base = self
            .unmeasured
            .iter()
            .position(|(name, _)| name == func)
            .map(|index| self.unmeasured.swap_remove(index).1);
        let stats = &mut self.stats;
        self.wizer
            .call_func_ret_list_u8(instance, func, |memory| {
                if let Some(base) = base {
                    stats.compare(base, memory);
                }
                contents(memory);
            })
            .await
    }

    async fn call_func_ret_s32(&mut self, instance: &str, func: &str) -> i32 {
        self.wizer.call_func_ret_s32(instance, func).await
    }

    async fn call_func_ret_s64(&mut self, instance: &str, func: &str) -> i64 {
        self.wizer.call_func_ret_s64(instance, func).await
    }

    async fn call_func_ret_f32(&mut self, instance: &str, func: &str) -> u32 {
        self.wizer.call_func_ret_f32(instance, func).await
    }

    async fn call_func_ret_f64(&mut self, instance: &str, func: &str) -> u64 {
        self.wizer.call_func_ret_f64(instance, func).await
    }
}
