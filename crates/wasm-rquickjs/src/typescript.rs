use crate::GeneratorContext;
use crate::javascript::escape_js_ident;
use crate::types::get_function_name;
use anyhow::anyhow;
use camino::{Utf8Path, Utf8PathBuf};
use heck::{ToLowerCamelCase, ToUpperCamelCase};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fmt::Write;
use wit_parser::{
    Docs, Function, FunctionKind, InterfaceId, Type, TypeDef, TypeDefKind, TypeId, TypeOwner,
    WorldItem, WorldKey,
};

pub fn generate_export_module(context: &GeneratorContext) -> anyhow::Result<Vec<Utf8PathBuf>> {
    let mut result = DtsWriter::new();

    let world = &context.resolve.worlds[context.world];
    result.begin_declare_module(&world.name);

    let mut global_exports = Vec::new();
    let mut global_types = Vec::new();
    let mut interface_exports = Vec::new();

    // Enumerating all exports and separating them into global exports and interface exports.
    for (name, export) in &world.exports {
        let name = match name {
            WorldKey::Name(name) => name.clone(),
            WorldKey::Interface(id) => {
                let interface = &context.resolve.interfaces[*id];
                interface
                    .name
                    .clone()
                    .ok_or_else(|| anyhow!("Interface export does not have a name"))?
            }
        };
        match export {
            WorldItem::Interface { id, .. } => {
                let interface = &context.resolve.interfaces[*id];
                interface_exports.push((name, interface, *id));
            }
            WorldItem::Function(function) => {
                global_exports.push((name, function));
            }
            WorldItem::Type { id, .. } => {
                global_types.push(*id);
            }
        }
    }

    // Declarations mirror the WIT function kind: plain functions stay synchronous and
    // `async func`s return Promises.
    declare_functions_and_resources(
        &mut result,
        context,
        &global_exports,
        &global_types,
        true,
        &VecDeque::new(),
    )?;

    // Declaring each exported interface as a module
    for (name, interface, interface_id) in interface_exports {
        let interface_exports: Vec<_> = interface
            .functions
            .iter()
            .map(|(name, function)| (name.clone(), function))
            .collect();
        let interface_types: Vec<_> = interface
            .types
            .iter()
            .map(|(_, type_id)| *type_id)
            .collect();
        let interface_stack: VecDeque<_> = vec![interface_id].into_iter().collect();

        result.write_docs(&interface.docs);
        let js_name = context.exported_interface_js_name(interface_id, &name)?;
        result.begin_export_namespace(&js_name);
        declare_functions_and_resources(
            &mut result,
            context,
            &interface_exports,
            &interface_types,
            true,
            &interface_stack,
        )?;

        export_types(
            &mut result,
            context,
            &interface_types,
            &interface_exports
                .into_iter()
                .map(|(_, f)| f)
                .collect::<Vec<_>>(),
            &interface_stack,
        )?;

        result.end_export_module();
    }

    export_types(
        &mut result,
        context,
        &global_types,
        &global_exports
            .into_iter()
            .map(|(_, f)| f)
            .collect::<Vec<_>>(),
        &VecDeque::new(),
    )?;

    result.end_declare_module();
    let target = context.output.join("exports.d.ts");
    result.finish(&target)?;
    Ok(vec![target])
}

const CUSTOM_INVOCATION_CONTEXT_DTS: &str = include_str!("custom_invocation_context.d.ts");
const IMPORT_ABORT_DTS: &str = include_str!("import_abort.d.ts");
const TASK_CONTEXT_DTS: &str = include_str!("task_context.d.ts");

pub fn generate_import_modules(context: &GeneratorContext) -> anyhow::Result<Vec<Utf8PathBuf>> {
    let mut results = Vec::new();
    let (global, interfaces) = crate::imports::collect_imported_interfaces(context)?;

    if crate::imports::custom_invocation_context_interface(&interfaces).is_some() {
        let target = context
            .output
            .join("wasm-rquickjs-custom-invocation-context.d.ts");
        std::fs::write(&target, CUSTOM_INVOCATION_CONTEXT_DTS)
            .map_err(|e| anyhow!("Failed to write TypeScript definitions: {e}"))?;
        results.push(target);
    }

    let is_async = |function: &&wit_parser::Function| {
        matches!(
            function.kind,
            wit_parser::FunctionKind::AsyncFreestanding
                | wit_parser::FunctionKind::AsyncMethod(_)
                | wit_parser::FunctionKind::AsyncStatic(_)
        )
    };
    let has_async_imports = global
        .functions
        .iter()
        .any(|(_, function)| is_async(function))
        || interfaces.iter().any(|interface| {
            interface
                .name_and_interface()
                .is_some_and(|(_, iface)| iface.functions.values().any(|f| is_async(&f)))
        });
    if has_async_imports {
        let target = context.output.join("wasm-rquickjs-task-context.d.ts");
        std::fs::write(&target, TASK_CONTEXT_DTS)
            .map_err(|e| anyhow!("Failed to write TypeScript definitions: {e}"))?;
        results.push(target);
        let target = context.output.join("wasm-rquickjs-import-abort.d.ts");
        std::fs::write(&target, IMPORT_ABORT_DTS)
            .map_err(|e| anyhow!("Failed to write TypeScript definitions: {e}"))?;
        results.push(target);
    }

    for interface in &interfaces {
        let module_name = interface.module_name()?;
        let file_name = format!("{module_name}.d.ts");

        let mut result = DtsWriter::new();

        if let Some(docs) = &interface.interface.as_ref().map(|i| &i.docs) {
            result.write_docs(docs);
        }
        result.begin_declare_module(&interface.fully_qualified_interface_name());
        if let Some((_iface_name, iface)) = interface.name_and_interface() {
            let interface_imports = iface
                .functions
                .iter()
                .map(|(name, function)| (name.clone(), function))
                .collect::<Vec<_>>();
            let interface_types = iface
                .types
                .iter()
                .map(|(_, type_id)| *type_id)
                .collect::<Vec<_>>();
            let interface_stack = interface.interface_stack();

            declare_functions_and_resources(
                &mut result,
                context,
                &interface_imports,
                &interface_types,
                false,
                &interface_stack,
            )?;

            export_types(
                &mut result,
                context,
                &interface_types,
                &interface_imports
                    .into_iter()
                    .map(|(_, f)| f)
                    .collect::<Vec<_>>(),
                &interface_stack,
            )?;
        }
        result.end_declare_module();

        let target = context.output.join(file_name);
        result.finish(&target)?;
        results.push(target);
    }

    Ok(results)
}

fn declare_functions_and_resources(
    result: &mut DtsWriter,
    context: &GeneratorContext,
    functions: &[(String, &Function)],
    types: &[TypeId],
    is_export: bool,
    interface_stack: &VecDeque<InterfaceId>,
) -> anyhow::Result<()> {
    let mut resource_functions = BTreeMap::new();

    // Preinitialize resource_functions from types to have entries for resources with no methods
    for type_id in types {
        let typ = context
            .resolve
            .types
            .get(*type_id)
            .ok_or_else(|| anyhow!("Unknown type id {type_id:?}"))?;
        if typ.kind == TypeDefKind::Resource {
            resource_functions.insert(type_id, Vec::new());
        }
    }

    for (name, function) in functions {
        match &function.kind {
            FunctionKind::Freestanding | FunctionKind::AsyncFreestanding => {
                // A WIT `async func` (`AsyncFreestanding`) presents to JS as a Promise-returning
                // function: an async export returns a `Promise`, and an imported `async func` is
                // bridged to a JS function that returns a `Promise`. A plain `func` is
                // synchronous.
                let is_async = matches!(function.kind, FunctionKind::AsyncFreestanding);
                let docs =
                    add_throws_to_doc(context, interface_stack, &function.result, &function.docs)?;
                result.write_docs(&docs);
                let js_name = escape_js_ident(name.to_lower_camel_case());
                let mut exported_function = if is_async {
                    result.begin_export_async_function(&js_name)
                } else {
                    result.begin_export_function(&js_name)
                };
                for param in &function.params {
                    let js_param_name = escape_js_ident(param.name.to_lower_camel_case());
                    exported_function.param(
                        &js_param_name,
                        &ts_boundary_type_reference(context, &param.ty, interface_stack)?,
                    );
                }
                define_return_type(
                    context,
                    interface_stack,
                    function,
                    &mut exported_function,
                    is_export,
                )?;
            }
            FunctionKind::Method(resource_id)
            | FunctionKind::Static(resource_id)
            | FunctionKind::Constructor(resource_id)
            | FunctionKind::AsyncMethod(resource_id)
            | FunctionKind::AsyncStatic(resource_id) => {
                resource_functions
                    .entry(resource_id)
                    .or_insert_with(Vec::new)
                    .push((name, function));
            }
        }
    }

    for (resource_type_id, resource_funcs) in resource_functions {
        let typ = context
            .resolve
            .types
            .get(*resource_type_id)
            .ok_or_else(|| anyhow!("Unknown resource type id"))?;

        let resource_name = typ
            .name
            .as_ref()
            .ok_or_else(|| anyhow!("Resource type has no name"))?;

        let js_resource_name = resource_name.to_upper_camel_case();

        result.begin_export_class(&js_resource_name);

        for (name, function) in resource_funcs {
            let docs =
                add_throws_to_doc(context, interface_stack, &function.result, &function.docs)?;
            result.write_docs(&docs);
            let js_name = escape_js_ident(get_function_name(name, function)?.to_lower_camel_case());
            let mut fun = match &function.kind {
                FunctionKind::AsyncMethod(_) => result.begin_async_method(&js_name),
                FunctionKind::Method(_) => result.begin_method(&js_name),
                FunctionKind::AsyncStatic(_) => result.begin_static_async_method(&js_name),
                FunctionKind::Static(_) => result.begin_static_method(&js_name),
                FunctionKind::Constructor(_) => result.begin_constructor(),
                _ => unreachable!(),
            };
            let params = if matches!(
                &function.kind,
                FunctionKind::Method(_) | FunctionKind::AsyncMethod(_)
            ) {
                // Skipping `self`
                &function.params[1..]
            } else {
                &function.params
            };
            for param in params {
                let js_param_name = escape_js_ident(param.name.to_lower_camel_case());
                fun.param(
                    &js_param_name,
                    &ts_boundary_type_reference(context, &param.ty, interface_stack)?,
                );
            }
            if !matches!(&function.kind, FunctionKind::Constructor(_)) {
                define_return_type(context, interface_stack, function, &mut fun, is_export)?;
            }
        }

        if let Some(interface_id) = interface_stack.iter().next() {
            let interface = context
                .resolve
                .interfaces
                .get(*interface_id)
                .ok_or_else(|| anyhow!("Unknown interface id"))?;

            if let Some(package_id) = &interface.package {
                let package = context
                    .resolve
                    .packages
                    .get(*package_id)
                    .ok_or_else(|| anyhow!("Unknown package id"))?;

                if resource_name == "pollable"
                    && interface.name.as_deref() == Some("poll")
                    && &package.name.namespace == "wasi"
                    && &package.name.name == "io"
                {
                    let _fun = result.begin_async_method("promise");
                    drop(_fun);
                    let mut fun = result.begin_async_method("abortablePromise");
                    fun.param("signal", "AbortSignal");
                }
            }
        }

        result.end_export_class();
    }

    Ok(())
}

fn add_throws_to_doc(
    context: &GeneratorContext,
    interface_stack: &VecDeque<InterfaceId>,
    return_type: &Option<Type>,
    original_docs: &Docs,
) -> anyhow::Result<Docs> {
    let mut docs = original_docs.clone();

    if let Some(result_type) = return_type
        && let Type::Id(type_id) = result_type
    {
        let typ = context
            .resolve
            .types
            .get(*type_id)
            .ok_or_else(|| anyhow!("Unknown type id {type_id:?}"))?;
        if let TypeDefKind::Result(result) = &typ.kind
            && let Some(err) = result.err
        {
            let error_type = ts_type_reference(context, &err, false, interface_stack)?;
            let throws_line = format!("@throws {error_type}");
            if docs.is_empty() {
                docs.contents = Some(throws_line);
            } else {
                docs.contents
                    .as_mut()
                    .unwrap()
                    .push_str(&format!("\n{}", throws_line));
            }
        }
    };

    Ok(docs)
}

fn define_return_type(
    context: &GeneratorContext,
    interface_stack: &VecDeque<InterfaceId>,
    function: &Function,
    exported_function: &mut DtsFunctionWriter,
    is_export: bool,
) -> anyhow::Result<()> {
    if let Some(result_type) = &function.result {
        if is_export
            && !matches!(
                function.kind,
                FunctionKind::AsyncFreestanding
                    | FunctionKind::AsyncMethod(_)
                    | FunctionKind::AsyncStatic(_)
            )
            && crate::async_values::contains(context, result_type)?
        {
            return Err(anyhow!(
                "future<T> and stream<T> in exported function results require an `async func` on the WASI Preview 3 generation path"
            ));
        }
        if is_export && crate::async_values::top_level_result_error_contains(context, result_type)?
        {
            return Err(anyhow!(
                "future<T> and stream<T> in the error arm of an exported function result are not supported"
            ));
        }

        let special_case_for_result = if let Type::Id(type_id) = result_type {
            let typ = context
                .resolve
                .types
                .get(*type_id)
                .ok_or_else(|| anyhow!("Unknown type id {type_id:?}"))?;
            if let TypeDefKind::Result(result) = &typ.kind {
                if let Some(ok) = result.ok {
                    exported_function.result(&ts_type_reference(
                        context,
                        &ok,
                        false,
                        interface_stack,
                    )?);
                    true
                } else {
                    true
                }
            } else {
                false
            }
        } else {
            false
        };

        if !special_case_for_result {
            // At an export return boundary, a `future<T>` returned by an async (Promise-returning)
            // function collapses with the function's own promise: the JS function returns the
            // payload `T` (or a `Promise<T>`), so the declared return type must be `Promise<T>`.
            // Emit just the payload here and let the writer add the outer `Promise<…>`, otherwise
            // we would produce `Promise<Promise<T>>`. `stream<T>` does not collapse this way (an
            // async function returning an async-iterable is genuinely `Promise<AsyncIterable<T>>`).
            let future_payload = if exported_function.returns_promise() {
                match crate::async_values::detect(context, result_type)? {
                    Some(async_value)
                        if async_value.kind == crate::async_values::AsyncValueKind::Future =>
                    {
                        Some(match async_value.payload {
                            Some(inner) => {
                                ts_type_reference(context, &inner, false, interface_stack)?
                            }
                            None => "void".to_string(),
                        })
                    }
                    _ => None,
                }
            } else {
                None
            };

            if let Some(payload) = future_payload {
                exported_function.result(&payload);
            } else {
                exported_function.result(&ts_boundary_type_reference(
                    context,
                    result_type,
                    interface_stack,
                )?);
            }
        }
    }
    Ok(())
}

fn export_types(
    result: &mut DtsWriter,
    context: &GeneratorContext,
    types: &[TypeId],
    functions: &[&Function],
    interface_stack: &VecDeque<InterfaceId>,
) -> anyhow::Result<()> {
    let mut visit_result = VisitResult::default();
    for type_id in types {
        visit_subtree(
            context,
            &Type::Id(*type_id),
            interface_stack,
            &mut visit_result,
        )?;
    }
    for function in functions {
        for param in &function.params {
            visit_subtree(context, &param.ty, interface_stack, &mut visit_result)?;
        }
        if let Some(result_type) = &function.result {
            visit_subtree(context, result_type, interface_stack, &mut visit_result)?;
        }
    }

    // Emit `import * as …` lines for every interface whose types are referenced only through a
    // qualified `module.Name` reference (e.g. a `future<other.rec>` / `stream<other.rec>` payload
    // whose payload type is defined in another interface). Regular `use`d types register their
    // import through the alias definition in `export_type_definition`, but async-value payloads are
    // rendered inline and would otherwise reference an unbound namespace.
    for interface_id in &visit_result.imported_interfaces {
        let imported_interface = context.get_imported_interface(interface_id)?;
        let imported_module_name =
            escape_js_ident(imported_interface.module_name()?.to_lower_camel_case());
        result.import_module(
            &imported_module_name,
            &imported_interface.fully_qualified_interface_name(),
        );
    }

    let mut visited_types = BTreeSet::new();
    for type_id in &visit_result.visited_types {
        export_type_definition(
            result,
            context,
            *type_id,
            &mut visited_types,
            interface_stack,
        )?;
    }

    if visit_result.has_result {
        result.export_type(
            "Result<T, E>",
            "{ tag: 'ok', val: T } | { tag: 'err', val: E }",
        );
    }

    Ok(())
}

fn export_type_definition(
    result: &mut DtsWriter,
    context: &GeneratorContext<'_>,
    type_id: TypeId,
    visited_types: &mut BTreeSet<TypeId>,
    interface_stack: &VecDeque<InterfaceId>,
) -> anyhow::Result<()> {
    if !visited_types.insert(type_id) {
        // Already processed this type, skip it
        return Ok(());
    }

    // `future<T>` / `stream<T>` (including WIT aliases that resolve to them) are inlined at their
    // function boundaries as `Promise<T>` / `AsyncIterable<T>` by `ts_boundary_type_reference`;
    // they never get a standalone TypeScript type definition. Skip them here so that a *direct*
    // boundary alias is not misreported as a forbidden nested use. Genuine nested uses are still
    // rejected by `ts_type_reference`.
    if crate::async_values::detect(context, &Type::Id(type_id))?.is_some() {
        return Ok(());
    }

    let typ = context.typ(type_id)?;

    match &typ.name {
        Some(name) => {
            let js_name = name.to_upper_camel_case();

            if let TypeDefKind::Type(Type::Id(type_id)) = &typ.kind
                && !visited_types.contains(type_id)
            {
                let aliased_type = context
                    .resolve
                    .types
                    .get(*type_id)
                    .ok_or_else(|| anyhow!("Unknown aliased type id: {type_id:?}"))?;
                if let TypeOwner::Interface(interface_id) = &aliased_type.owner
                    && !interface_stack.contains(interface_id)
                {
                    // The type is defined in a different module, need to be imported
                    let imported_interface = context.get_imported_interface(interface_id)?;
                    let imported_module_name =
                        escape_js_ident(imported_interface.module_name()?.to_lower_camel_case());

                    result.import_module(
                        &imported_module_name,
                        &imported_interface.fully_qualified_interface_name(),
                    );
                }
            };

            let type_def = ts_type_definition(context, typ, false, interface_stack)?;
            result.write_docs(&typ.docs);
            result.export_type(&js_name, &type_def);
            Ok(())
        }
        None => Ok(()),
    }
}

/// Maps a **direct** function-boundary type (parameter or return) to its TypeScript type.
///
/// A `future<T>` at a direct parameter/return position maps to `Promise<T>` and a `stream<T>` to
/// `AsyncIterable<T>` (following type aliases via [`crate::async_values::detect`]). Any other type
/// is delegated to [`ts_type_reference`], which recursively maps nested future/stream values.
fn ts_boundary_type_reference(
    context: &GeneratorContext,
    typ: &Type,
    interface_stack: &VecDeque<InterfaceId>,
) -> anyhow::Result<String> {
    if let Some(async_value) = crate::async_values::detect(context, typ)? {
        return ts_async_value_reference(context, &async_value, interface_stack);
    }
    ts_type_reference(context, typ, false, interface_stack)
}

fn ts_async_value_reference(
    context: &GeneratorContext,
    async_value: &crate::async_values::AsyncValue,
    interface_stack: &VecDeque<InterfaceId>,
) -> anyhow::Result<String> {
    let inner_ts_type = match async_value.payload {
        Some(inner) => ts_type_reference(context, &inner, false, interface_stack)?,
        None => "void".to_string(),
    };
    Ok(match async_value.kind {
        crate::async_values::AsyncValueKind::Future => format!("Promise<{inner_ts_type}>"),
        crate::async_values::AsyncValueKind::Stream => {
            format!("AsyncIterable<{inner_ts_type}>")
        }
    })
}

fn ts_type_reference(
    context: &GeneratorContext,
    typ: &Type,
    is_field: bool,
    interface_stack: &VecDeque<InterfaceId>,
) -> anyhow::Result<String> {
    match typ {
        Type::Bool => Ok("boolean".to_string()),
        Type::U8
        | Type::U16
        | Type::U32
        | Type::S8
        | Type::S16
        | Type::S32
        | Type::F32
        | Type::F64 => Ok("number".to_string()),
        Type::U64 | Type::S64 => Ok("bigint".to_string()),
        Type::Char => Ok("string".to_string()),
        Type::String => Ok("string".to_string()),
        Type::ErrorContext => Ok("ErrorContext".to_string()),
        Type::Id(type_id) => {
            if let Some(async_value) = crate::async_values::detect(context, typ)? {
                return ts_async_value_reference(context, &async_value, interface_stack);
            }

            let typ = context.typ(*type_id)?;

            match &typ.name {
                None => ts_type_definition(context, typ, is_field, interface_stack),
                Some(name) => {
                    match &typ.owner {
                        TypeOwner::Interface(interface_id) => {
                            if !interface_stack.contains(interface_id) {
                                // The type is defined in a different module, need to be imported
                                let imported_interface =
                                    context.get_imported_interface(interface_id)?;
                                let imported_module_name = escape_js_ident(
                                    imported_interface.module_name()?.to_lower_camel_case(),
                                );

                                Ok(format!(
                                    "{}.{}",
                                    imported_module_name,
                                    name.to_upper_camel_case()
                                ))
                            } else {
                                Ok(name.to_upper_camel_case())
                            }
                        }
                        _ => Ok(name.to_upper_camel_case()),
                    }
                }
            }
        }
    }
}

#[derive(Default)]
struct VisitResult {
    visited_types: BTreeSet<TypeId>,
    imported_interfaces: BTreeSet<InterfaceId>,
    has_result: bool,
}

fn visit_subtree<'a>(
    context: &'a GeneratorContext<'a>,
    typ: &Type,
    interface_stack: &VecDeque<InterfaceId>,
    result: &mut VisitResult,
) -> anyhow::Result<()> {
    let Type::Id(type_id) = typ else {
        return Ok(());
    };

    // A direct `future<T>` / `stream<T>` boundary (including WIT aliases that resolve to one) is
    // rendered inline as `Promise<T>` / `AsyncIterable<T>` and has no standalone declaration of its
    // own. Its payload `T` is still part of the public surface, so collect the payload's
    // dependencies (named types, the `Result<T, E>` helper, cross-interface imports) and stop.
    if let Some(async_value) = crate::async_values::detect(context, typ)? {
        if let Some(payload) = async_value.payload {
            visit_subtree(context, &payload, interface_stack, result)?;
        }
        return Ok(());
    }

    let typedef = context.typ(*type_id)?;

    // A named type owned by another interface is referenced as `module.Name`; do not emit a local
    // definition for it, only record the interface so its `import * as module` line is emitted.
    if let TypeOwner::Interface(interface_id) = typedef.owner
        && !interface_stack.contains(&interface_id)
    {
        result.imported_interfaces.insert(interface_id);
        return Ok(());
    }

    // Resource types are handled specially; we don't want them in the set of type IDs.
    if matches!(typedef.kind, TypeDefKind::Resource) {
        return Ok(());
    }

    if !result.visited_types.insert(*type_id) {
        // Already processed this type.
        return Ok(());
    }

    match &typedef.kind {
        TypeDefKind::Record(record) => {
            for field in &record.fields {
                visit_subtree(context, &field.ty, interface_stack, result)?;
            }
        }
        TypeDefKind::Tuple(tuple) => {
            for field_type in &tuple.types {
                visit_subtree(context, field_type, interface_stack, result)?;
            }
        }
        TypeDefKind::Variant(variant) => {
            for case in &variant.cases {
                if let Some(ty) = &case.ty {
                    visit_subtree(context, ty, interface_stack, result)?;
                }
            }
        }
        TypeDefKind::Option(inner) => {
            visit_subtree(context, inner, interface_stack, result)?;
        }
        TypeDefKind::Result(result_) => {
            result.has_result = true;
            if let Some(ok_type) = &result_.ok {
                visit_subtree(context, ok_type, interface_stack, result)?;
            }
            if let Some(err_type) = &result_.err {
                visit_subtree(context, err_type, interface_stack, result)?;
            }
        }
        TypeDefKind::List(elem_type) => {
            visit_subtree(context, elem_type, interface_stack, result)?;
        }
        TypeDefKind::FixedLengthList(elem_type, _) => {
            visit_subtree(context, elem_type, interface_stack, result)?;
        }
        TypeDefKind::Type(inner) => {
            // A same-module alias: follow it so its target's dependencies are collected. A target
            // owned by another interface is handled by the external-interface check above when the
            // recursion reaches it.
            visit_subtree(context, inner, interface_stack, result)?;
        }
        _ => {}
    }

    Ok(())
}

fn ts_type_definition(
    context: &GeneratorContext,
    typ: &TypeDef,
    is_field: bool,
    interface_stack: &VecDeque<InterfaceId>,
) -> anyhow::Result<String> {
    match &typ.kind {
        TypeDefKind::Record(record) => {
            let mut record_def = String::new();
            record_def.push_str("{\n");
            for field in &record.fields {
                let js_name = escape_js_ident(field.name.to_lower_camel_case());
                let field_type = ts_type_reference(context, &field.ty, true, interface_stack)?;
                let doc_prefix = docs_to_string(&field.docs);
                let optional = {
                    match &field.ty {
                        Type::Id(type_id) => match &context.typ(*type_id)?.kind {
                            TypeDefKind::Option(_) => "?",
                            _ => "",
                        },
                        _ => "",
                    }
                };
                let field_str = format!("{doc_prefix}{js_name}{optional}: {field_type};\n");
                let indented = indent(&field_str, 2);
                record_def.push_str(&indented);
            }
            record_def.push('}');
            Ok(record_def)
        }
        TypeDefKind::Handle(handle) => {
            let resource_type_id = match handle {
                wit_parser::Handle::Borrow(id) => *id,
                wit_parser::Handle::Own(id) => *id,
            };
            let resource_type = context.typ(resource_type_id)?;

            ts_resource_reference(context, resource_type, interface_stack)
        }
        TypeDefKind::Flags(flags) => {
            let mut flags_def = String::new();
            flags_def.push_str("{\n");
            for flag in &flags.flags {
                let flag_name = escape_js_ident(flag.name.to_lower_camel_case());
                flags_def.push_str(&format!("  {flag_name}: boolean;\n"));
            }
            flags_def.push('}');
            Ok(flags_def)
        }
        TypeDefKind::Tuple(tuple) => {
            let types: Vec<String> = tuple
                .types
                .iter()
                .map(|t| ts_type_reference(context, t, false, interface_stack))
                .collect::<Result<_, _>>()?;
            Ok(format!("[{}]", types.join(", ")))
        }
        TypeDefKind::Variant(variant) => {
            let mut case_defs = Vec::new();
            for case in &variant.cases {
                let case_name = &case.name;
                let doc_prefix = docs_to_string(&case.docs);
                match &case.ty {
                    Some(ty) => {
                        let case_type = ts_type_reference(context, ty, false, interface_stack)?;
                        case_defs.push(format!(
                            "{doc_prefix}{{\n  tag: '{case_name}'\n  val: {case_type}\n}}"
                        ));
                    }
                    None => {
                        // No type means it's a unit variant
                        case_defs.push(format!("{doc_prefix}{{\n  tag: '{case_name}'\n}}"));
                    }
                }
            }
            let cases = format!("\n{}", case_defs.join(" |\n"));
            Ok(cases)
        }
        TypeDefKind::Enum(r#enum) => {
            let cases = r#enum
                .cases
                .iter()
                .map(|case| format!("\"{}\"", case.name))
                .collect::<Vec<_>>();
            Ok(cases.join(" | "))
        }
        TypeDefKind::Option(inner_type) => {
            let inner_ts_type = ts_type_reference(context, inner_type, false, interface_stack)?;
            if is_field {
                Ok(inner_ts_type)
            } else {
                Ok(format!("{} | undefined", inner_ts_type))
            }
        }
        TypeDefKind::Result(result) => {
            let ok_type = result
                .ok
                .map(|t| ts_type_reference(context, &t, false, interface_stack))
                .transpose()?
                .unwrap_or("void".to_string());
            let err_type = result
                .err
                .map(|t| ts_type_reference(context, &t, false, interface_stack))
                .transpose()?
                .unwrap_or("Error".to_string());
            Ok(format!("Result<{ok_type}, {err_type}>"))
        }
        TypeDefKind::List(Type::U8) => Ok("Uint8Array".to_string()),
        TypeDefKind::List(elem_type) | TypeDefKind::FixedLengthList(elem_type, _) => Ok(format!(
            "{}[]",
            ts_type_reference(context, elem_type, false, interface_stack)?
        )),
        TypeDefKind::Type(aliased) => ts_type_reference(context, aliased, false, interface_stack),
        TypeDefKind::Future(payload) | TypeDefKind::Stream(payload) => {
            let kind = if matches!(&typ.kind, TypeDefKind::Future(_)) {
                crate::async_values::AsyncValueKind::Future
            } else {
                crate::async_values::AsyncValueKind::Stream
            };
            ts_async_value_reference(
                context,
                &crate::async_values::AsyncValue {
                    kind,
                    payload: *payload,
                },
                interface_stack,
            )
        }
        TypeDefKind::Resource => ts_resource_reference(context, typ, interface_stack),
        TypeDefKind::Map(..) => Err(anyhow!("Map types are not supported yet")),
        TypeDefKind::Unknown => Err(anyhow!("Unknown type definition kind")),
    }
}

fn ts_resource_reference(
    context: &GeneratorContext,
    resource_type: &TypeDef,
    interface_stack: &VecDeque<InterfaceId>,
) -> anyhow::Result<String> {
    let resource_name = resource_type
        .name
        .as_ref()
        .ok_or_else(|| anyhow!("Resource type has no name: {resource_type:?}"))?;
    let js_resource_name = resource_name.to_upper_camel_case();

    match &resource_type.owner {
        TypeOwner::Interface(interface_id) => {
            if !interface_stack.contains(interface_id) {
                // The type is defined in a different module, need to be imported
                let imported_interface = context.get_imported_interface(interface_id)?;
                let imported_module_name =
                    escape_js_ident(imported_interface.module_name()?.to_lower_camel_case());

                Ok(format!("{imported_module_name}.{js_resource_name}"))
            } else {
                Ok(js_resource_name)
            }
        }
        _ => Ok(js_resource_name),
    }
}

struct DtsModuleState {
    imports: BTreeSet<String>,
    content: String,
}

struct DtsWriter {
    content: String,
    current_indent: usize,
    module_stack: Vec<DtsModuleState>,
}

impl DtsWriter {
    pub fn new() -> Self {
        DtsWriter {
            content: String::new(),
            current_indent: 0,
            module_stack: Vec::new(),
        }
    }

    pub fn finish(self, target: &Utf8Path) -> anyhow::Result<()> {
        std::fs::write(target, self.content)
            .map_err(|e| anyhow!("Failed to write TypeScript definitions: {e}"))
    }

    pub fn begin_declare_module(&mut self, name: &str) {
        self.indented_write_line(format!("declare module '{name}' {{"));
        self.current_indent += 1;
        self.module_stack.push(DtsModuleState {
            imports: BTreeSet::new(),
            content: String::new(),
        })
    }

    pub fn begin_export_namespace(&mut self, name: &str) {
        self.indented_write_line(format!("export namespace {name} {{"));
        self.current_indent += 1;
    }

    pub fn end_declare_module(&mut self) {
        let module = self.module_stack.pop().expect("No module state to end");
        // Write all imports collected in this module
        for import in module.imports {
            self.indented_write_line(import);
        }
        // Write all lines collected in this module
        self.write(module.content);

        self.current_indent -= 1;
        self.indented_write_line("}");
    }

    pub fn end_export_module(&mut self) {
        self.current_indent -= 1;
        self.indented_write_line("}");
    }

    pub fn begin_export_function<'a>(&'a mut self, name: &str) -> DtsFunctionWriter<'a> {
        self.indented_write(format!("export function {name}("));
        DtsFunctionWriter {
            writer: self,
            param_count: 0,
            return_type: Some("void".to_string()),
            returns_promise: false,
        }
    }

    pub fn begin_export_async_function<'a>(&'a mut self, name: &str) -> DtsFunctionWriter<'a> {
        self.indented_write(format!("export function {name}("));
        DtsFunctionWriter {
            writer: self,
            param_count: 0,
            return_type: Some("void".to_string()),
            returns_promise: true,
        }
    }

    pub fn begin_method<'a>(&'a mut self, name: &str) -> DtsFunctionWriter<'a> {
        self.indented_write(format!("{name}("));
        DtsFunctionWriter {
            writer: self,
            param_count: 0,
            return_type: Some("void".to_string()),
            returns_promise: false,
        }
    }

    pub fn begin_async_method<'a>(&'a mut self, name: &str) -> DtsFunctionWriter<'a> {
        self.indented_write(format!("{name}("));
        DtsFunctionWriter {
            writer: self,
            param_count: 0,
            return_type: Some("void".to_string()),
            returns_promise: true,
        }
    }

    pub fn begin_static_method<'a>(&'a mut self, name: &str) -> DtsFunctionWriter<'a> {
        self.indented_write(format!("static {name}("));
        DtsFunctionWriter {
            writer: self,
            param_count: 0,
            return_type: Some("void".to_string()),
            returns_promise: false,
        }
    }

    pub fn begin_static_async_method<'a>(&'a mut self, name: &str) -> DtsFunctionWriter<'a> {
        self.indented_write(format!("static {name}("));
        DtsFunctionWriter {
            writer: self,
            param_count: 0,
            return_type: Some("void".to_string()),
            returns_promise: true,
        }
    }

    pub fn begin_constructor<'a>(&'a mut self) -> DtsFunctionWriter<'a> {
        self.indented_write("constructor(");
        DtsFunctionWriter {
            writer: self,
            param_count: 0,
            return_type: None,
            returns_promise: false,
        }
    }

    pub fn begin_export_class(&mut self, name: &str) {
        self.indented_write(format!("export class {name} {{\n"));
        self.current_indent += 1;
    }

    pub fn end_export_class(&mut self) {
        self.current_indent -= 1;
        self.indented_write_line("}");
    }

    pub fn export_type(&mut self, name: &str, definition: &str) {
        let separator = if definition.starts_with('\n') {
            ""
        } else {
            " "
        };
        self.indented_write_line(format!("export type {name} ={separator}{definition};"));
    }

    pub fn import_module(&mut self, name: &str, from: &str) {
        let import_line = format!("import * as {name} from '{from}';");
        if let Some(module) = self.module_stack.last_mut() {
            module.imports.insert(import_line);
        } else {
            self.indented_write_line(import_line);
        }
    }

    pub fn write_docs(&mut self, docs: &Docs) {
        if let Some(contents) = &docs.contents {
            self.indented_write_line("/**");
            for line in contents.lines() {
                if !line.trim().is_empty() {
                    self.indented_write_line(format!(" * {line}"));
                }
            }
            self.indented_write_line(" */");
        }
    }

    fn indented_write_line(&mut self, line: impl AsRef<str>) {
        for line in line.as_ref().lines() {
            self.indented_write(line);
            self.write("\n");
        }
    }

    fn indented_write(&mut self, line: impl AsRef<str>) {
        let indent = "  ".repeat(self.current_indent);
        self.write(format!("{}{}", indent, line.as_ref()));
    }

    fn write(&mut self, content: impl AsRef<str>) {
        if let Some(module) = self.module_stack.last_mut() {
            module.content.push_str(content.as_ref());
        } else {
            self.content.push_str(content.as_ref());
        }
    }
}

struct DtsFunctionWriter<'a> {
    writer: &'a mut DtsWriter,
    param_count: usize,
    return_type: Option<String>,
    returns_promise: bool,
}

impl<'a> DtsFunctionWriter<'a> {
    pub fn param(&mut self, name: &str, typ: &str) {
        if self.param_count > 0 {
            self.writer.write(", ");
        }
        self.writer.write(format!("{name}: {typ}"));
        self.param_count += 1;
    }

    pub fn result(&mut self, typ: &str) {
        self.return_type = Some(typ.to_string());
    }

    /// Whether this function's declared return type is implicitly wrapped in `Promise<…>` (i.e. it
    /// is an async function or method). Callers use this to avoid double-wrapping a `future<T>`
    /// export return, whose payload is already delivered through the function's own promise.
    pub fn returns_promise(&self) -> bool {
        self.returns_promise
    }
}

impl<'a> Drop for DtsFunctionWriter<'a> {
    fn drop(&mut self) {
        self.writer.write(")");
        if let Some(return_type) = &self.return_type {
            self.writer.write(": ");

            if self.returns_promise {
                self.writer.write("Promise<");
            }
            self.writer.write(return_type);
            if self.returns_promise {
                self.writer.write(">");
            }
        }
        self.writer.write(";\n");
    }
}

fn docs_to_string(docs: &Docs) -> String {
    let mut result = String::new();
    if let Some(contents) = &docs.contents {
        let line_count = contents.lines().count();
        if line_count == 1 {
            let _ = writeln!(result, "/** {} */", contents.trim());
        } else {
            let _ = writeln!(result, "/**");
            for line in contents.lines() {
                if !line.trim().is_empty() {
                    let _ = writeln!(result, " * {line}");
                }
            }
            let _ = writeln!(result, " */");
        }
    }
    result
}

fn indent(s: &str, spaces: usize) -> String {
    let indent = " ".repeat(spaces);
    s.lines()
        .map(|line| format!("{indent}{line}\n"))
        .collect::<String>()
}
