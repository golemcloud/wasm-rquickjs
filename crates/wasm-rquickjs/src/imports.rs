use crate::javascript::escape_js_ident;
use crate::rust_bindgen::RustWitFunction;
use crate::types::{
    get_function_name, get_return_type, ident_in_imported_interface_or_global, process_parameter,
    to_unwrapped_param_refs, to_wrapped_func_arg_list,
};
use crate::{GeneratorContext, ImportedInterface, NativeModuleSpec};
use anyhow::{Context, anyhow};
use heck::{ToLowerCamelCase, ToSnakeCase, ToUpperCamelCase};
use proc_macro2::{Ident, Span, TokenStream};
use quote::quote;
use std::collections::BTreeMap;
use syn::LitStr;
use wit_parser::{Function, FunctionKind, TypeDefKind, WorldItem, WorldKey};

/// Generates the `mod.rs` and one file per imported interface in the `<output>/src/modules`
/// directory.
/// Each Rust module contains a rquicks `NativeModule` exposing the WIT bindings for the
/// imported WIT interfaces as JavaScript modules. `mod.rs` also registers the caller's
/// `native_modules`, which are defined in the crate's dependencies.
///
/// Functions imported directly into the world are exposed as a JavaScript module named after the
/// world, unless a JavaScript or native module already has that name.
pub fn generate_import_modules(
    context: &GeneratorContext<'_>,
    js_module_names: &[&str],
    native_modules: &[NativeModuleSpec],
) -> anyhow::Result<()> {
    let (global, interfaces) = collect_imported_interfaces(context)?;
    let world_module_name = context.world_name.as_str();
    let global_module_name = (!global.functions.is_empty()
        && !js_module_names.contains(&world_module_name)
        && !native_modules
            .iter()
            .any(|module| module.name == world_module_name))
    .then_some(world_module_name);

    for module in native_modules {
        for interface in &interfaces {
            if interface.fully_qualified_interface_name() == module.name {
                anyhow::bail!(
                    "native module name `{}` is also an imported WIT interface",
                    module.name
                );
            }
        }
    }

    for interface in &interfaces {
        let module_name = interface.module_name()?;
        let file_name = format!("{module_name}.rs");

        let module_path = context.output.join("src").join("modules").join(&file_name);
        let module_tokens = generate_import_module(context, interface, &interfaces, &[], None)?;

        let module_ast: syn::File = syn::parse2(module_tokens)
            .context(format!("failed to parse generated {file_name} tokens"))?;

        let module_src = prettier_please::unparse(&module_ast);

        crate::write_if_changed(&module_path, module_src)?;
    }

    let global_module_path = context.output.join("src").join("modules").join("mod.rs");
    let global_module_tokens = generate_import_module(
        context,
        &global,
        &interfaces,
        native_modules,
        global_module_name,
    )?;

    let global_module_ast: syn::File =
        syn::parse2(global_module_tokens).context("failed to parse generated mod.rs tokens")?;
    let global_module_src = prettier_please::unparse(&global_module_ast);
    crate::write_if_changed(&global_module_path, global_module_src)?;

    Ok(())
}

pub fn collect_imported_interfaces<'a>(
    context: &'a GeneratorContext<'a>,
) -> anyhow::Result<(ImportedInterface<'a>, Vec<ImportedInterface<'a>>)> {
    let world = &context.resolve.worlds[context.world];

    let mut global_imports = Vec::new();
    let mut interfaces = Vec::new();

    for (name, import) in &world.imports {
        let name = match name {
            WorldKey::Name(name) => name.as_str(),
            WorldKey::Interface(id) => {
                let interface = &context.resolve.interfaces[*id];
                interface
                    .name
                    .as_ref()
                    .ok_or_else(|| anyhow!("Interface import does not have a name"))?
                    .as_str()
            }
        };
        match import {
            WorldItem::Interface { id, .. } => {
                interfaces.push(context.get_imported_interface(id)?);
            }
            WorldItem::Function(function) => {
                global_imports.push((name, function));
            }
            WorldItem::Type { .. } => {}
        }
    }

    let global = ImportedInterface {
        package_name: None,
        name: context.world_name.to_upper_camel_case(),
        functions: global_imports,
        interface: None,
        interface_id: None,
    };

    Ok((global, interfaces))
}

/// The statement that reports a call to an import that is not available during pre-initialization.
/// It needs the bridge's `ctx`. `None` when the optimizer provides the interface.
fn preinit_guard(import: &ImportedInterface<'_>, function: &Function) -> Option<TokenStream> {
    let name = if import.interface.is_some() {
        format!(
            "{}#{}",
            import.fully_qualified_interface_name(),
            function.name
        )
    } else {
        function.name.clone()
    };
    (!crate::wit::is_provided_import(&name))
        .then(|| quote! { crate::internal::check_import(&ctx, #name); })
}

/// The three token fragments that wire one imported function into the generated rquickjs
/// native module: its `decl.declare(...)`, its `exports.export(...)`, and the bridge function
/// item itself.
struct FreestandingImportBridge {
    declaration: TokenStream,
    export: TokenStream,
    bridge_fn: TokenStream,
}

/// Builds the rquickjs bridge for a freestanding imported WIT function.
///
/// `is_async` selects between a synchronous bridge (used for synchronous imports) and an async
/// bridge (used for async imports). The async variant is a synchronous function that builds the
/// import future during the JavaScript call and returns it as a `Promised` value, so the
/// JavaScript side receives a promise, the host async import is awaited on the component-model
/// async executor, and the import runs in the caller's custom invocation context. For the
/// `result<_, _>` case the bridge throws on the error
/// arm, which `Promised` turns into a rejected promise.
fn build_freestanding_import_bridge(
    context: &GeneratorContext<'_>,
    import: &ImportedInterface<'_>,
    name: &str,
    function: &Function,
    is_async: bool,
) -> anyhow::Result<FreestandingImportBridge> {
    let rust_fn = RustWitFunction::new(context, name, function);

    let rust_function_name = &rust_fn.function_name;
    let rust_function_ident = rust_fn.function_name_ident();

    let js_function_name = escape_js_ident(name.to_lower_camel_case());
    let js_function_lit = LitStr::new(&js_function_name, Span::call_site());
    let js_bridge_name = format!("js_{rust_function_name}");
    let js_bridge_ident = Ident::new(&js_bridge_name, Span::call_site());

    let declaration = quote! { decl.declare(#js_function_lit)? };
    let export = quote! { exports.export(#js_function_lit, #js_bridge_ident)? };

    let bindgen_path = ident_in_imported_interface_or_global(
        context,
        rust_function_ident.clone(),
        import.name_and_interface(),
    );
    let guard = preinit_guard(import, function);

    // A `future<T>` / `stream<T>` return value is special-cased: the wit-bindgen import returns a
    // component reader, which the bridge lifts into a JS `Promise` / async-iterable and returns as
    // a plain JS `Value`.
    let async_return = function
        .result
        .as_ref()
        .map(|typ| crate::async_values::detect(context, typ))
        .transpose()?
        .flatten();

    // Whether any parameter is a `future<T>` / `stream<T>`, which must be lowered from a JS value
    // by a background writer.
    let has_async_value_params = function
        .params
        .iter()
        .map(|param| crate::async_values::detect(context, &param.ty))
        .collect::<anyhow::Result<Vec<_>>>()?
        .into_iter()
        .any(|detected| detected.is_some());

    // An async import that lowers JS `future<T>` / `stream<T>` parameters cannot use the plain
    // `#[rquickjs::function] async fn` (`Promised`/`ctx.spawn`) shape: while the root exported call
    // is parked awaiting its result promise it is the sole rquickjs runtime driver, and a writer
    // that drives the runtime via `async_with!` from another task clobbers that single scheduler
    // driver waker, causing a cross-executor lost-wakeup deadlock. Instead, generate a synchronous
    // bridge that returns a deferred JS promise, lowers each async-value parameter into a component
    // reader whose writer is fed purely from JS callbacks + a component-only write task (see
    // `js_to_reader_pure_expr`), and settles the promise from a single wit-bindgen task.
    if is_async && has_async_value_params {
        let bridge_fn = build_deferred_import_bridge(
            context,
            &rust_fn,
            import,
            name,
            function,
            &rust_function_ident,
            async_return.as_ref(),
        )?;
        return Ok(FreestandingImportBridge {
            declaration,
            export,
            bridge_fn,
        });
    }

    // Build the rquickjs bridge parameter list and the arguments forwarded to the wit-bindgen
    // import. A `future<T>` / `stream<T>` parameter is special-cased: the bridge receives the raw
    // JS value and lowers it into a component future/stream via `js_to_reader_expr` (which spawns
    // a background writer). Such parameters (and future/stream return values) need a `Ctx`, which
    // forces a shared `'js` lifetime on the bridge function.
    let mut param_list: Vec<TokenStream> = Vec::new();
    let mut param_refs: Vec<TokenStream> = Vec::new();
    let mut needs_ctx = guard.is_some();
    for ((param, export_parameter), import_parameter) in function
        .params
        .iter()
        .zip(rust_fn.export_parameters.clone())
        .zip(rust_fn.import_parameters.clone())
    {
        if let Some(async_value) = crate::async_values::detect(context, &param.ty)? {
            needs_ctx = true;
            let ident = Ident::new(&export_parameter.name, Span::call_site());
            param_list.push(quote! { #ident: rquickjs::Value<'js> });
            param_refs.push(crate::async_values::js_to_reader_expr(
                context,
                &async_value,
                quote! { rquickjs::Persistent::save(&ctx, #ident) },
            )?);
        } else {
            let processed = process_parameter(
                context,
                &param.name,
                &param.ty,
                &export_parameter,
                &import_parameter,
            )?;
            let slice = std::slice::from_ref(&processed);
            param_list.extend(to_wrapped_func_arg_list(slice));
            param_refs.extend(to_unwrapped_param_refs(slice));
        }
    }

    // An async bridge is a synchronous JS function that returns a promise. It builds the import
    // future during the JS call, so the import runs in the caller's custom invocation context and
    // takes the current import signal (see `crate::internal::import_abort::abortable_import`).
    let maybe_await = if is_async {
        quote! { .await }
    } else {
        quote! {}
    };
    // An async bridge returns `AbortableImport<'js, T>` for a body that evaluates to
    // `rquickjs::Result<T>`; a synchronous bridge returns the body's own type.
    let returns_result = |ty: TokenStream| {
        if is_async {
            quote! { crate::internal::import_abort::AbortableImport<'js, #ty> }
        } else {
            quote! { rquickjs::Result<#ty> }
        }
    };
    let returns_plain = |ty: TokenStream| {
        if is_async {
            quote! { crate::internal::import_abort::AbortableImport<'js, #ty> }
        } else {
            ty
        }
    };
    let plain_body = |value: TokenStream| {
        if is_async {
            quote! { Ok(#value) }
        } else {
            value
        }
    };
    let body = |body: TokenStream| {
        if is_async {
            quote! {
                #guard
                let __import_ctx = ctx.clone();
                crate::internal::import_abort::abortable_import(&__import_ctx, async move { #body })
            }
        } else {
            quote! { #guard #body }
        }
    };

    let bridge_fn = if let Some(async_value) = async_return {
        let reader_type = crate::async_values::reader_type(context, &async_value)?;
        let reader_to_js =
            crate::async_values::reader_to_js_expr(context, &async_value, quote! { result })?;
        let ret = returns_result(quote! { rquickjs::Value<'js> });
        let body = body(quote! {
            let result: #reader_type = #bindgen_path(#(#param_refs),*) #maybe_await;
            rquickjs::IntoJs::into_js(#reader_to_js, &ctx)
        });
        quote! {
            #[rquickjs::function]
            fn #rust_function_ident<'js>(ctx: rquickjs::Ctx<'js>, #(#param_list),*) -> #ret {
                #body
            }
        }
    } else {
        let return_types = get_return_type(context, function, name, &rust_fn)?;
        let original_result = &return_types.wit_level_ret.original_type_ref;
        let wrapped_result = &return_types.func_ret.wrapped_type_ref;
        let wrap = &return_types.func_ret.wrap;
        let wrap_result = wrap.run(quote! { result });

        if let Some(exception) = &return_types.expected_exception {
            let wrapped_exception = &exception.wrapped_type_ref;
            let wrap_exception = exception.wrap.run(quote! { error });
            let ret = returns_result(quote! { #wrapped_result });
            let body = body(quote! {
                let result: #original_result = #bindgen_path(#(#param_refs),*) #maybe_await;
                match result {
                    Ok(result) => Ok(#wrap_result),
                    Err(error) => {
                        let error: #wrapped_exception = #wrap_exception;
                        let value = rquickjs::IntoJs::into_js(error, &ctx)?;
                        Err(ctx.throw(crate::wrappers::with_error_display(&ctx, value)?))
                    }
                }
            });

            quote! {
                #[rquickjs::function]
                fn #rust_function_ident<'js>(ctx: rquickjs::Ctx<'js>, #(#param_list),*) -> #ret {
                    #body
                }
            }
        } else {
            let ret = returns_plain(quote! { #wrapped_result });
            let value = plain_body(wrap_result);
            let body = body(quote! {
                let result: #original_result = #bindgen_path(#(#param_refs),*) #maybe_await;
                #value
            });
            if needs_ctx || is_async {
                quote! {
                    #[rquickjs::function]
                    fn #rust_function_ident<'js>(ctx: rquickjs::Ctx<'js>, #(#param_list),*) -> #ret {
                        #body
                    }
                }
            } else {
                quote! {
                    #[rquickjs::function]
                    fn #rust_function_ident(#(#param_list),*) -> #ret {
                        #body
                    }
                }
            }
        }
    };

    Ok(FreestandingImportBridge {
        declaration,
        export,
        bridge_fn,
    })
}

/// Builds the bridge function for an **async import that lowers JS `future<T>` / `stream<T>`
/// parameters**.
///
/// Such a bridge cannot use the ordinary `#[rquickjs::function] async fn` shape (whose body is
/// wrapped by rquickjs into a `Promised`/`ctx.spawn` task): while the root exported call is parked
/// awaiting its result promise it is the sole rquickjs runtime driver, and a writer that drives the
/// runtime via `async_with!` from another task clobbers that single scheduler driver waker, causing
/// a cross-executor lost-wakeup deadlock in which the guest promise never resumes.
///
/// Instead this generates a **synchronous** bridge that:
///
/// 1. creates a deferred JS promise (`Promise::new`) and immediately returns it to JS;
/// 2. lowers each `future<T>` / `stream<T>` parameter into a component reader whose writer is fed
///    entirely from JS (promise `.then` callbacks / a JS async pump) plus a *pure* component-only
///    write task (see [`crate::async_values::js_to_reader_pure_expr`] /
///    `crate::internal::future_writer_from_js` / `crate::internal::stream_writer_from_js`), so no
///    background task ever drives the rquickjs runtime — this works whether the host consumes the
///    reader during the import call or stores it and consumes it from a later call;
/// 3. spawns a wit-bindgen task that awaits the component import and sends its Rust result through
///    a oneshot channel;
/// 4. spawns a task in the originating JS context that receives the result and settles the
///    deferred promise ([`crate::internal::settle_import_promise`], which also pumps the QuickJS
///    job queue so the awaiting JS continuation resumes). Runtime teardown drops the receiver and
///    the JS callbacks, so a late native result cannot retain a destroyed runtime.
fn build_deferred_import_bridge(
    context: &GeneratorContext<'_>,
    rust_fn: &RustWitFunction,
    import: &ImportedInterface<'_>,
    name: &str,
    function: &Function,
    rust_function_ident: &Ident,
    async_return: Option<&crate::async_values::AsyncValue>,
) -> anyhow::Result<TokenStream> {
    let bindgen_path = ident_in_imported_interface_or_global(
        context,
        rust_function_ident.clone(),
        import.name_and_interface(),
    );
    let guard = preinit_guard(import, function);
    // The JS-facing bridge parameter list.
    let mut param_list: Vec<TokenStream> = Vec::new();
    // `let` bindings evaluated in the synchronous bridge body (while a `Ctx` is available), before
    // the background task is spawned. For a `future<T>` / `stream<T>` parameter this lowers the JS
    // value into a component reader and pushes the writer future onto `__writers`; for an ordinary
    // parameter this binds the owned wit-bindgen value (so it can be moved into the `'static`
    // background task; the possibly-borrowing import-arg conversion is applied *inside* the task,
    // where the owned local outlives the borrow).
    let mut arg_bindings: Vec<TokenStream> = Vec::new();
    // The expressions passed to the wit-bindgen import call inside the background task.
    let mut arg_exprs: Vec<TokenStream> = Vec::new();

    for (index, ((param, export_parameter), import_parameter)) in function
        .params
        .iter()
        .zip(rust_fn.export_parameters.clone())
        .zip(rust_fn.import_parameters.clone())
        .enumerate()
    {
        let arg_ident = Ident::new(&format!("__async_arg{index}"), Span::call_site());
        if let Some(async_value) = crate::async_values::detect(context, &param.ty)? {
            let name = Ident::new(&export_parameter.name, Span::call_site());
            param_list.push(quote! { #name: rquickjs::Value<'js> });
            // Lower the JS value into a component reader synchronously (a `Ctx` is available in the
            // bridge body). The writer is fed by JS promise `.then` callbacks / a JS async pump and
            // a pure component-model write task, so it never drives the rquickjs runtime and works
            // whether the host consumes the reader during or after the import call.
            let reader_expr = crate::async_values::js_to_reader_pure_expr(
                context,
                &async_value,
                quote! { &ctx },
                quote! { #name },
            )?;
            arg_bindings.push(quote! { let #arg_ident = #reader_expr; });
            arg_exprs.push(quote! { #arg_ident });
        } else {
            let processed = process_parameter(
                context,
                &param.name,
                &param.ty,
                &export_parameter,
                &import_parameter,
            )?;
            let slice = std::slice::from_ref(&processed);
            param_list.extend(to_wrapped_func_arg_list(slice));

            let wrapped = processed
                .wrapped_type
                .as_ref()
                .expect("process_parameter always produces a wrapped type");
            let owned = wrapped.unwrap.run(quote! { #arg_ident });
            let param_ident = &processed.ident;
            // Bind the JS-wrapped parameter to an owned wit-bindgen value.
            arg_bindings.push(quote! {
                let #arg_ident = #param_ident;
                let #arg_ident = #owned;
            });
            // Apply the (possibly borrowing) export->import conversion at the call site inside the
            // task, where the owned `#arg_ident` local outlives the borrow.
            let conversion = processed
                .export_parameter
                .typ
                .conversion_into_type(&processed.import_parameter.typ)
                .run(quote! { #arg_ident });
            arg_exprs.push(conversion);
        }
    }

    let (result_ty, produce_body) = if let Some(async_value) = async_return {
        let reader_type = crate::async_values::reader_type(context, async_value)?;
        let reader_to_js =
            crate::async_values::reader_to_js_expr(context, async_value, quote! { __result })?;
        (
            reader_type,
            quote! {
                Ok(crate::internal::PromiseOutcome::Resolve(
                    rquickjs::IntoJs::into_js(#reader_to_js, __ctx)?
                ))
            },
        )
    } else {
        let return_types = get_return_type(context, function, name, rust_fn)?;
        let original_result = return_types.wit_level_ret.original_type_ref.clone();
        let wrap = &return_types.func_ret.wrap;

        if let Some(exception) = &return_types.expected_exception {
            let wrap_result = wrap.run(quote! { __ok });
            let wrap_exception = exception.wrap.run(quote! { __err });
            (
                original_result,
                quote! {
                    match __result {
                        Ok(__ok) => Ok(crate::internal::PromiseOutcome::Resolve(
                            rquickjs::IntoJs::into_js(#wrap_result, __ctx)?
                        )),
                        Err(__err) => Ok(crate::internal::PromiseOutcome::Reject(
                            crate::wrappers::with_error_display(
                                __ctx, rquickjs::IntoJs::into_js(#wrap_exception, __ctx)?
                            )?
                        )),
                    }
                },
            )
        } else {
            let wrap_result = wrap.run(quote! { __result });
            (
                original_result,
                quote! {
                    Ok(crate::internal::PromiseOutcome::Resolve(
                        rquickjs::IntoJs::into_js(#wrap_result, __ctx)?
                    ))
                },
            )
        }
    };

    Ok(quote! {
        #[rquickjs::function]
        fn #rust_function_ident<'js>(ctx: rquickjs::Ctx<'js>, #(#param_list),*) -> rquickjs::Result<rquickjs::Promise<'js>> {
            #guard
            let (__promise, __resolve, __reject) = rquickjs::Promise::new(&ctx)?;
            // The current import signal. An already aborted signal rejects before any parameter
            // is lowered, so no import starts and no JS source is read.
            let __abort_signal = match crate::internal::import_abort::deferred_import_abort(&ctx)? {
                crate::internal::import_abort::DeferredImportAbort::None => None,
                crate::internal::import_abort::DeferredImportAbort::Aborted(__reason) => {
                    __reject.call::<_, ()>((__reason,))?;
                    return Ok(__promise);
                }
                crate::internal::import_abort::DeferredImportAbort::Current(__signal) => Some(__signal),
            };
            // Lower each `future<T>` / `stream<T>` parameter into a component reader here, while a
            // `Ctx` is available. The writers are fed from JS (promise callbacks / a JS pump) and
            // pure component-model tasks, so they keep running correctly after the import returns.
            #(#arg_bindings)*
            // The abort listener is registered only after every parameter is lowered, so a
            // lowering error leaves no listener on the signal. A signal that aborted meanwhile
            // rejects without starting the import; dropping the lowered readers closes them.
            let (__abort_signal, __abort_registration) = match __abort_signal {
                None => (None, None),
                Some(__signal) => match crate::internal::import_abort::arm_deferred_import_abort(&ctx, __signal)? {
                    crate::internal::import_abort::ArmedImportAbort::Aborted(__reason) => {
                        __reject.call::<_, ()>((__reason,))?;
                        return Ok(__promise);
                    }
                    crate::internal::import_abort::ArmedImportAbort::Armed(__signal, __registration) => {
                        (Some(__signal), Some(__registration))
                    }
                },
            };
            let (__result_tx, __result_rx) = futures::channel::oneshot::channel();
            crate::internal::spawn_local(crate::internal::custom_invocation_context::scoped(async move {
                let __import = #bindgen_path(#(#arg_exprs),*);
                // `None` when the signal aborted: the import future is dropped, which cancels its
                // subtask.
                let __result: Option<#result_ty> = match __abort_registration {
                    None => Some(__import.await),
                    Some(__registration) => {
                        futures::future::Abortable::new(__import, __registration).await.ok()
                    }
                };
                // The receiver is dropped if the originating JavaScript runtime shuts down.
                let _ = __result_tx.send(__result);
            }));
            let __settle_ctx = ctx.clone();
            ctx.spawn(async move {
                let __result = __result_rx.await
                    .expect("async import task dropped without returning a result");
                crate::internal::settle_import_promise(
                    &__settle_ctx,
                    __resolve,
                    __reject,
                    move |__ctx| {
                        if let Some(__signal) = __abort_signal
                            && let Some(__reason) = __signal.finish(__ctx, __result.is_none())?
                        {
                            return Ok(crate::internal::PromiseOutcome::Reject(__reason));
                        }
                        let __result = __result.expect("an import without an aborted signal has a result");
                        #produce_body
                    },
                );
            });
            Ok(__promise)
        }
    })
}

/// Generates `CUSTOM_INVOCATION_CONTEXT_HOST`, which connects the runtime's custom invocation
/// context (`crate::internal::custom_invocation_context`) to
/// `golem:durability/durability@1.6.0.{exchange-custom-invocation-context}`. It is `None` when the
/// world does not import that function, and the runtime then never opens a scope.
/// The imported `golem:durability/durability@1.6.0` interface when it provides
/// `exchange-custom-invocation-context`, which enables `wasm-rquickjs:custom-invocation-context`.
pub fn custom_invocation_context_interface<'a, 'b>(
    all_imported_interfaces: &'b [ImportedInterface<'a>],
) -> Option<&'b ImportedInterface<'a>> {
    all_imported_interfaces.iter().find(|interface| {
        interface.name == "durability"
            && interface.package_name.is_some_and(|package| {
                package.namespace == "golem"
                    && package.name == "durability"
                    && package.version.as_ref().map(|version| version.to_string())
                        == Some("1.6.0".to_string())
            })
            && interface
                .functions
                .iter()
                .any(|(name, _)| *name == "exchange-custom-invocation-context")
    })
}

fn custom_invocation_context_host(
    context: &GeneratorContext<'_>,
    all_imported_interfaces: &[ImportedInterface<'_>],
) -> TokenStream {
    let Some(durability) = custom_invocation_context_interface(all_imported_interfaces) else {
        return quote! {
            pub static CUSTOM_INVOCATION_CONTEXT_HOST: Option<crate::internal::custom_invocation_context::Host> = None;
        };
    };
    let exchange = ident_in_imported_interface_or_global(
        context,
        Ident::new("exchange_custom_invocation_context", Span::call_site()),
        durability.name_and_interface(),
    );
    let snapshot = ident_in_imported_interface_or_global(
        context,
        Ident::new("CustomInvocationContext", Span::call_site()),
        durability.name_and_interface(),
    );
    quote! {
        fn __custom_invocation_context_exchange(next: Option<u32>) -> u32 {
            // SAFETY: the runtime passes only handles it received from this function and owns.
            let next = next.map(|handle| unsafe { #snapshot::from_handle(handle) });
            #exchange(next).take_handle()
        }

        fn __custom_invocation_context_drop(handle: u32) {
            // SAFETY: the runtime passes only handles it received from the exchange and owns.
            drop(unsafe { #snapshot::from_handle(handle) });
        }

        pub static CUSTOM_INVOCATION_CONTEXT_HOST: Option<crate::internal::custom_invocation_context::Host> =
            Some(crate::internal::custom_invocation_context::Host {
                exchange: __custom_invocation_context_exchange,
                drop_snapshot: __custom_invocation_context_drop,
            });
    }
}

fn generate_import_module(
    context: &GeneratorContext<'_>,
    import: &ImportedInterface<'_>,
    all_imported_interfaces: &[ImportedInterface<'_>],
    native_modules: &[NativeModuleSpec],
    global_module_name: Option<&str>,
) -> anyhow::Result<TokenStream> {
    let mut submodules = Vec::new();
    let mut loader_init = quote! {};
    if import.interface.is_none() {
        let mut resolver_chain = Vec::new();
        let mut loader_chain = Vec::new();

        // This is the global module
        for interface in all_imported_interfaces {
            let module_name = interface.module_name()?;
            let module_ident = Ident::new(&module_name, Span::call_site());
            submodules.push(quote! { pub mod #module_ident; });

            let rust_module_struct_ident = interface.rust_interface_name();
            let fully_qualified_interface = interface.fully_qualified_interface_name();
            let fully_qualified_interface_lit =
                LitStr::new(&fully_qualified_interface, Span::call_site());

            resolver_chain.push(quote! { with_module(#fully_qualified_interface_lit)});
            loader_chain.push(quote! { with_module(#fully_qualified_interface_lit, crate::modules::#module_ident::#rust_module_struct_ident) });
        }

        if let Some(name) = global_module_name {
            let name_lit = LitStr::new(name, Span::call_site());
            let module_struct = import.rust_interface_name();
            resolver_chain.push(quote! { with_module(#name_lit) });
            loader_chain.push(quote! { with_module(#name_lit, crate::modules::#module_struct) });
        }

        let native_names = native_modules
            .iter()
            .map(|module| LitStr::new(&module.name, Span::call_site()))
            .collect::<Vec<_>>();
        for module in native_modules {
            let name_lit = LitStr::new(&module.name, Span::call_site());
            let module_def: syn::Path = syn::parse_str(&module.module_def).with_context(|| {
                format!("invalid Rust path for native module `{}`", module.name)
            })?;
            resolver_chain.push(quote! { with_module(#name_lit) });
            loader_chain.push(quote! { with_module(#name_lit, #module_def) });
        }

        let custom_invocation_context_host =
            custom_invocation_context_host(context, all_imported_interfaces);
        let native_names = quote! {
            /// Native modules resolve before schemeless builtin aliases, as embedded
            /// JavaScript modules do.
            pub const NATIVE_MODULE_NAMES: &[&str] = &[#(#native_names),*];

            #custom_invocation_context_host
        };
        if resolver_chain.is_empty() {
            loader_init = quote! {
                #native_names

                pub fn add_native_module_resolvers(resolver: rquickjs::loader::BuiltinResolver) -> rquickjs::loader::BuiltinResolver {
                    resolver
                }

                pub fn module_loader() -> rquickjs::loader::ModuleLoader {
                  rquickjs::loader::ModuleLoader::default()
                }
            };
        } else {
            loader_init = quote! {
                #native_names

                pub fn add_native_module_resolvers(resolver: rquickjs::loader::BuiltinResolver) -> rquickjs::loader::BuiltinResolver {
                    resolver.#(#resolver_chain).*
                }

                pub fn module_loader() -> rquickjs::loader::ModuleLoader {
                  rquickjs::loader::ModuleLoader::default().#(#loader_chain).*
                }
            };
        }
    }

    let rust_interface_name = import.rust_interface_name();

    let mut bridge_functions = Vec::new();
    let mut bridge_classes = Vec::new();
    let mut declarations = Vec::new();
    let mut exports = Vec::new();
    let mut resource_functions = BTreeMap::new();

    // Preinitialize resource_functions from types to have entries for resources with no methods
    if let Some(iface) = import.interface {
        for (_, type_id) in &iface.types {
            let typ = context
                .resolve
                .types
                .get(*type_id)
                .ok_or_else(|| anyhow!("Unknown type id {type_id:?}"))?;
            if typ.kind == TypeDefKind::Resource {
                resource_functions.insert(*type_id, Vec::new());
            }
        }
    }

    // Process all imported functions
    for (name, function) in &import.functions {
        match &function.kind {
            FunctionKind::Freestanding => {
                // A synchronous imported function. Generates a synchronous rquickjs bridge that
                // calls the wit-bindgen import directly.
                let bridge = build_freestanding_import_bridge(
                    context, import, name, function, /* is_async */ false,
                )?;
                declarations.push(bridge.declaration);
                exports.push(bridge.export);
                bridge_functions.push(bridge.bridge_fn);
            }
            FunctionKind::AsyncFreestanding => {
                // An async imported function: the bridge is an `async fn` that `.await`s the
                // component-model async import; the rquickjs `#[function]` macro turns it into a
                // JS function returning a promise.
                let bridge = build_freestanding_import_bridge(
                    context, import, name, function, /* is_async */ true,
                )?;
                declarations.push(bridge.declaration);
                exports.push(bridge.export);
                bridge_functions.push(bridge.bridge_fn);
            }
            FunctionKind::AsyncMethod(type_id) | FunctionKind::AsyncStatic(type_id) => {
                // Async imported resource methods/statics: the bridge is an `async fn` awaiting
                // the component-model async import.
                resource_functions
                    .entry(*type_id)
                    .or_insert_with(Vec::new)
                    .push((name, function));
            }
            FunctionKind::Method(type_id)
            | FunctionKind::Static(type_id)
            | FunctionKind::Constructor(type_id) => {
                resource_functions
                    .entry(*type_id)
                    .or_insert_with(Vec::new)
                    .push((name, function));
            }
        }
    }

    for (resource_type_id, resource_funcs) in resource_functions {
        let typ = context
            .resolve
            .types
            .get(resource_type_id)
            .ok_or_else(|| anyhow!("Unknown resource type id"))?;

        let resource_name = typ
            .name
            .as_ref()
            .ok_or_else(|| anyhow!("Resource type has no name"))?;
        let resource_name_ident =
            Ident::new(&resource_name.to_upper_camel_case(), Span::call_site());
        let borrow_wrapper_ident = Ident::new(
            &format!("Borrow{resource_name_ident}Wrapper"),
            Span::call_site(),
        );
        let resource_name_lit = LitStr::new(
            &resource_name_ident.to_string().to_upper_camel_case(),
            Span::call_site(),
        );

        let bindgen_path = ident_in_imported_interface_or_global(
            context,
            resource_name_ident.clone(),
            import.name_and_interface(),
        );

        let constructor_function = resource_funcs
            .iter()
            .find(|(_, f)| matches!(f.kind, FunctionKind::Constructor(_)));
        let constructor = if let Some((_, constructor_function)) = constructor_function {
            let rust_fn = RustWitFunction::new(context, "new", constructor_function);

            let parameters = constructor_function
                .params
                .iter()
                .zip(rust_fn.export_parameters)
                .zip(rust_fn.import_parameters)
                .map(|((param, export_parameter), import_parameter)| {
                    process_parameter(
                        context,
                        &param.name,
                        &param.ty,
                        &export_parameter,
                        &import_parameter,
                    )
                })
                .collect::<anyhow::Result<Vec<_>>>()?;

            let param_list: Vec<TokenStream> = to_wrapped_func_arg_list(&parameters);
            let param_refs: Vec<TokenStream> = to_unwrapped_param_refs(&parameters);
            let guard = preinit_guard(import, constructor_function);
            let ctx_param = guard.as_ref().map(|_| quote! { ctx: rquickjs::Ctx<'_>, });
            quote! {
                #[qjs(constructor)]
                pub fn new(#ctx_param #(#param_list),*) -> Self {
                  #guard
                  Self {
                    inner: Some(std::rc::Rc::new(#bindgen_path::new(#(#param_refs),*))),
                  }
                }
            }
        } else {
            quote! {
                #[qjs(constructor)]
                pub fn new() -> Self {
                  Self {
                    inner: None,
                  }
                }
            }
        };

        let mut methods: Vec<TokenStream> = Vec::new();
        for (name, function) in resource_funcs {
            let name = get_function_name(name, function)?;

            let rust_fn = RustWitFunction::new(context, &name, function);

            let rust_method_name_ident = rust_fn.function_name_ident();
            // The TypeScript declarations name the method the same way.
            let js_method_name_lit = LitStr::new(
                &escape_js_ident(name.to_lower_camel_case()),
                Span::call_site(),
            );

            let parameters = function
                .params
                .iter()
                .zip(rust_fn.export_parameters.clone())
                .zip(rust_fn.import_parameters.clone())
                .map(|((param, export_parameter), import_parameter)| {
                    process_parameter(
                        context,
                        &param.name,
                        &param.ty,
                        &export_parameter,
                        &import_parameter,
                    )
                })
                .collect::<anyhow::Result<Vec<_>>>()
                .with_context(|| {
                    format!("Failed to generate resource function {resource_name}.{name}")
                })?;

            let param_list: Vec<TokenStream> = to_wrapped_func_arg_list(&parameters);

            let param_refs: Vec<TokenStream> = to_unwrapped_param_refs(&parameters);

            let return_types = get_return_type(context, function, &name, &rust_fn)?;
            let original_result = &return_types.wit_level_ret.original_type_ref;
            let wrapped_result = &return_types.func_ret.wrapped_type_ref;
            let wrap = &return_types.func_ret.wrap;
            let wrap_result = wrap.run(quote! { result });

            // Async imported resource methods/statics generate `async fn` bridges awaiting the
            // component-model async import; rquickjs turns them into promise-returning JS
            // methods.
            //
            // An async bridge builds the import future during the JavaScript call, so the import
            // runs in the caller's custom invocation context. A method clones the resource's `Rc`
            // so the future does not borrow the JavaScript object.
            let is_async = matches!(
                &function.kind,
                FunctionKind::AsyncMethod(_) | FunctionKind::AsyncStatic(_)
            );
            let maybe_await = if is_async {
                quote! { .await }
            } else {
                quote! {}
            };
            // An async bridge returns `AbortableImport<'js, T>` for a body that evaluates to
            // `rquickjs::Result<T>`, and takes a `Ctx` to read the current import signal.
            let returns_result = |ty: TokenStream| {
                if is_async {
                    quote! { crate::internal::import_abort::AbortableImport<'js, #ty> }
                } else {
                    quote! { rquickjs::Result<#ty> }
                }
            };
            let returns_plain = |ty: TokenStream| {
                if is_async {
                    quote! { crate::internal::import_abort::AbortableImport<'js, #ty> }
                } else {
                    ty
                }
            };
            let plain_body = |value: TokenStream| {
                if is_async {
                    quote! { Ok(#value) }
                } else {
                    value
                }
            };
            // Only `Static` and `AsyncStatic` need the guard: a method needs an instance, and only
            // a guarded import returns one.
            let guard = matches!(
                &function.kind,
                FunctionKind::Static(_) | FunctionKind::AsyncStatic(_)
            )
            .then(|| preinit_guard(import, function))
            .flatten();
            let ctx_param = if is_async {
                quote! { ctx: rquickjs::Ctx<'js>, }
            } else if guard.is_some() {
                quote! { ctx: rquickjs::Ctx<'_>, }
            } else {
                quote! {}
            };
            let body = |prelude: TokenStream, body: TokenStream| {
                if is_async {
                    quote! {
                        #prelude
                        let __import_ctx = ctx.clone();
                        crate::internal::import_abort::abortable_import(&__import_ctx, async move { #body })
                    }
                } else {
                    quote! { #prelude #body }
                }
            };
            let inner = quote! {
                self
                    .inner
                    .as_ref()
                    .expect("Resource has already been disposed")
            };
            let (method_prelude, method_target) = if is_async {
                (
                    quote! { let inner = std::rc::Rc::clone(#inner); },
                    quote! { inner },
                )
            } else {
                (quote! {}, quote! { #inner.deref() })
            };
            let lifetime = if is_async {
                quote! { <'js> }
            } else {
                quote! {}
            };
            let ctx_type = if is_async {
                quote! { rquickjs::Ctx<'js> }
            } else {
                quote! { rquickjs::Ctx<'_> }
            };

            match &function.kind {
                FunctionKind::Method(_) | FunctionKind::AsyncMethod(_) => {
                    let param_list = param_list[1..].to_vec();
                    let param_refs = param_refs[1..].to_vec();
                    if let Some(exception) = &return_types.expected_exception {
                        let wrapped_exception = &exception.wrapped_type_ref;
                        let wrap_exception = exception.wrap.run(quote! { error });

                        let ret = returns_result(quote! { #wrapped_result });
                        let body = body(
                            method_prelude,
                            quote! {
                                let result: #original_result = #method_target
                                    .#rust_method_name_ident(#(#param_refs),*)
                                    #maybe_await;
                                match result {
                                    Ok(result) => Ok(#wrap_result),
                                    Err(error) => {
                                        let error: #wrapped_exception = #wrap_exception;
                                        let value = rquickjs::IntoJs::into_js(error, &ctx)?;
                                        Err(ctx.throw(crate::wrappers::with_error_display(&ctx, value)?))
                                    }
                                }
                            },
                        );
                        methods.push(quote! {
                            #[qjs(rename = #js_method_name_lit)]
                            pub fn #rust_method_name_ident #lifetime (&self, ctx: #ctx_type, #(#param_list),*) -> #ret {
                                #body
                            }
                        });
                    } else {
                        let ret = returns_plain(quote! { #wrapped_result });
                        let value = plain_body(wrap_result);
                        let body = body(
                            method_prelude,
                            quote! {
                                let result: #original_result = #method_target
                                    .#rust_method_name_ident(#(#param_refs),*)
                                    #maybe_await;
                                #value
                            },
                        );
                        methods.push(quote! {
                           #[qjs(rename = #js_method_name_lit)]
                           pub fn #rust_method_name_ident #lifetime (&self, #ctx_param #(#param_list),*) -> #ret {
                                #body
                            }
                        });
                    }
                }
                FunctionKind::Static(_) | FunctionKind::AsyncStatic(_) => {
                    if let Some(exception) = &return_types.expected_exception {
                        let wrapped_exception = &exception.wrapped_type_ref;
                        let wrap_exception = exception.wrap.run(quote! { error });

                        let ret = returns_result(quote! { #wrapped_result });
                        let body = body(
                            quote! { #guard },
                            quote! {
                                let result: #original_result = #bindgen_path::#rust_method_name_ident(#(#param_refs),*) #maybe_await;
                                match result {
                                    Ok(result) => Ok(#wrap_result),
                                    Err(error) => {
                                        let error: #wrapped_exception = #wrap_exception;
                                        let value = rquickjs::IntoJs::into_js(error, &ctx)?;
                                        Err(ctx.throw(crate::wrappers::with_error_display(&ctx, value)?))
                                    }
                                }
                            },
                        );
                        methods.push(quote! {
                            #[qjs(static, rename = #js_method_name_lit)]
                            pub fn #rust_method_name_ident #lifetime (ctx: #ctx_type, #(#param_list),*) -> #ret {
                                #body
                            }
                        });
                    } else {
                        let ret = returns_plain(quote! { #wrapped_result });
                        let value = plain_body(wrap_result);
                        let body = body(
                            quote! { #guard },
                            quote! {
                                let result: #original_result = #bindgen_path::#rust_method_name_ident(#(#param_refs),*) #maybe_await;
                                #value
                            },
                        );
                        methods.push(quote! {
                           #[qjs(static, rename = #js_method_name_lit)]
                           pub fn #rust_method_name_ident #lifetime (#ctx_param #(#param_list),*) -> #ret {
                                #body
                           }
                        });
                    }
                }
                _ => {
                    // skip
                }
            }
        }

        let mut special_methods = Vec::new();
        // The `wasi:io/poll.pollable` async helpers (`promise` / `abortable_promise`).
        //
        // P2 pollables are not waitables in the component-model async ABI, so the helpers poll
        // `ready()` in a loop interleaved with short `wasip3` monotonic-clock async sleeps —
        // this keeps the executor running (JS timers, abort callbacks) while waiting.
        if resource_name == "pollable"
            && &import.name == "poll"
            && import
                .package_name
                .as_ref()
                .map(|p| format!("{}:{}", p.namespace, p.name))
                == Some("wasi:io".to_string())
        {
            // The future the helpers await on.
            let wait_future = quote! {
                async move {
                    while !pollable.ready() {
                        wasip3::clocks::monotonic_clock::wait_for(1_000_000).await;
                    }
                }
            };
            let take_pollable = quote! {
                let pollable = self.inner.take().expect("Resource has already been disposed");
            };

            special_methods.push(quote! {
                pub async fn promise(&mut self) -> () {
                    #take_pollable
                    let wait_for = #wait_future;
                    wait_for.await;
                }
            });
            special_methods.push(quote! {
                pub async fn abortable_promise<'js>(&mut self, ctx: rquickjs::Ctx<'js>, signal: rquickjs::Value<'js>) -> rquickjs::Result<()> {
                    use rquickjs::function::This;
                    use futures::future::{AbortHandle, Abortable};

                    let signal_obj = rquickjs::Object::from_value(signal.clone())?;

                    // Fast path: already aborted
                    if signal_obj.get::<_, bool>("aborted")? {
                        let reason: rquickjs::Value<'js> = signal_obj.get("reason")?;
                        return Err(ctx.throw(reason));
                    }

                    // Validate signal interface and set up abort machinery before consuming the pollable
                    let add_event_listener: rquickjs::Function<'js> = signal_obj.get("addEventListener")?;
                    let remove_event_listener: rquickjs::Function<'js> = signal_obj.get("removeEventListener")?;

                    let (abort_handle, abort_reg) = AbortHandle::new_pair();
                    let abort_fn = rquickjs::Function::new(ctx.clone(), move || {
                        abort_handle.abort();
                    })?;

                    let signal_persistent = rquickjs::Persistent::save(&ctx, signal);
                    let abort_fn_persistent = rquickjs::Persistent::save(&ctx, abort_fn.clone());

                    let opts = rquickjs::Object::new(ctx.clone())?;
                    opts.set("once", true)?;

                    add_event_listener.call::<_, ()>((
                        This(signal_obj.clone()),
                        "abort",
                        abort_fn.clone(),
                        opts,
                    ))?;

                    // Close race: signal may have been aborted between the first check and listener registration
                    if signal_obj.get::<_, bool>("aborted")? {
                        let _ = remove_event_listener.call::<_, ()>((
                            This(signal_obj.clone()),
                            "abort",
                            abort_fn,
                        ));
                        let reason: rquickjs::Value<'js> = signal_obj.get("reason")?;
                        return Err(ctx.throw(reason));
                    }

                    // Only consume the pollable after signal setup succeeds
                    #take_pollable
                    let wait_for = #wait_future;

                    let result = Abortable::new(wait_for, abort_reg).await;

                    // Cleanup: remove the abort listener
                    let signal_obj = rquickjs::Object::from_value(signal_persistent.restore(&ctx)?)?;
                    let abort_fn = abort_fn_persistent.restore(&ctx)?;

                    let _ = remove_event_listener.call::<_, ()>((
                        This(signal_obj.clone()),
                        "abort",
                        abort_fn,
                    ));

                    match result {
                        Ok(()) => Ok(()),
                        Err(_aborted) => {
                            let reason: rquickjs::Value<'js> = signal_obj.get("reason")?;
                            Err(ctx.throw(reason))
                        }
                    }
                }
            });
        }

        let rquickjs_class =
            generate_rquickjs_class_module(resource_name, &resource_name_ident, &resource_name_lit);

        // For WASI-remapped resources, skip the IntoJs/FromJs impls on the foreign
        // bindgen type (they're from wasip3:: and would violate the orphan rule).
        // The BorrowWrapper is always generated since it's a local type.
        let foreign_type_impls = if context.is_wasi_remapped_type(resource_type_id) {
            quote! {
                pub struct #borrow_wrapper_ident(pub #bindgen_path);

                impl<'js> rquickjs::FromJs<'js> for #borrow_wrapper_ident {
                    fn from_js(ctx: &rquickjs::Ctx<'js>, value: rquickjs::Value<'js>) -> rquickjs::Result<Self> {
                        let wrapper = #resource_name_ident::from_js(ctx, value)?;
                        unsafe {
                            Ok(#borrow_wrapper_ident(
                                #bindgen_path::from_handle(
                                    wrapper
                                      .inner
                                      .ok_or_else(|| rquickjs::Error::FromJs { from: "JavaScript object", to: #resource_name_lit, message: Some("Resource has already been disposed".to_string()) })?
                                      .handle(),
                                ),
                            ))
                        }
                    }
                }

                impl Drop for #borrow_wrapper_ident {
                    fn drop(&mut self) {
                        // By taking out the handle from the resource it is not going to be dropped
                        let _ = self.0.take_handle();
                    }
                }
            }
        } else {
            quote! {
                impl<'js> rquickjs::IntoJs<'js> for #bindgen_path {
                    fn into_js(self, ctx: &rquickjs::Ctx<'js>) -> rquickjs::Result<rquickjs::Value<'js>> {
                        #resource_name_ident {
                            inner: Some(std::rc::Rc::new(self)),
                        }
                        .into_js(ctx)
                    }
                }

                impl<'js> rquickjs::FromJs<'js> for #bindgen_path {
                    fn from_js(ctx: &rquickjs::Ctx<'js>, value: rquickjs::Value<'js>) -> rquickjs::Result<Self> {
                        let wrapper = #resource_name_ident::from_js(ctx, value)?;
                        unsafe {
                            Ok(
                                #bindgen_path::from_handle(
                                    wrapper
                                      .inner
                                      .ok_or_else(|| rquickjs::Error::FromJs { from: "JavaScript object", to: #resource_name_lit, message: Some("Resource has already been disposed".to_string()) })?
                                      .take_handle(),
                                ),
                            )
                        }
                    }
                }

                pub struct #borrow_wrapper_ident(pub #bindgen_path);

                impl<'js> rquickjs::FromJs<'js> for #borrow_wrapper_ident {
                    fn from_js(ctx: &rquickjs::Ctx<'js>, value: rquickjs::Value<'js>) -> rquickjs::Result<Self> {
                        let wrapper = #resource_name_ident::from_js(ctx, value)?;
                        unsafe {
                            Ok(#borrow_wrapper_ident(
                                #bindgen_path::from_handle(
                                    wrapper
                                      .inner
                                      .ok_or_else(|| rquickjs::Error::FromJs { from: "JavaScript object", to: #resource_name_lit, message: Some("Resource has already been disposed".to_string()) })?
                                      .handle(),
                                ),
                            ))
                        }
                    }
                }

                impl Drop for #borrow_wrapper_ident {
                    fn drop(&mut self) {
                        // By taking out the handle from the resource it is not going to be dropped
                        let _ = self.0.take_handle();
                    }
                }
            }
        };

        bridge_classes.push(quote! {
            #[derive(Clone, JsLifetime, Trace)]
            pub struct #resource_name_ident {
                #[qjs(skip_trace = true)]
                pub(crate) inner: Option<std::rc::Rc<#bindgen_path>>,
            }

            #rquickjs_class

            #[rquickjs::methods(rename_all = "camelCase")]
            impl #resource_name_ident {
                #constructor

                #(#methods)*

                #[qjs(rename="__dispose")]
                pub fn __dispose(&mut self) {
                    let _ = self.inner.take();
                }

                #(#special_methods)*
            }

            #foreign_type_impls
        });

        let js_class_lit = LitStr::new(
            &resource_name_ident.to_string().to_upper_camel_case(),
            Span::call_site(),
        );
        declarations.push(quote! { decl.declare(#js_class_lit)? });
        exports.push(
            quote! { exports.export(#js_class_lit, #resource_name_ident::constructor(ctx)?)? },
        );
    }

    let module = quote! {
        use rquickjs::JsLifetime;
        use rquickjs::class::{JsClass, Trace};
        use std::ops::Deref;

        #(#submodules)*

        #loader_init

        #(#bridge_functions)*

        #(#bridge_classes)*

        pub struct #rust_interface_name;

        impl rquickjs::module::ModuleDef for #rust_interface_name {
            fn declare(decl: &rquickjs::module::Declarations) -> rquickjs::Result<()> {
                #(#declarations);*;
                Ok(())
            }

            fn evaluate<'js>(
                ctx: &rquickjs::Ctx<'js>,
                exports: &rquickjs::module::Exports<'js>,
            ) -> rquickjs::Result<()> {
                #(#exports);*;
                Ok(())
            }
        }
    };

    Ok(module)
}

/// This function generates what the #[rquickjs::class] macro would, with an additional
/// wiring of the `[Symbol.dispose]` method to the `__dispose` method of the class.
///
/// This is necessary because we cannot bind the Rust dispose method to `Symbol.dispose` with
/// the macros.
fn generate_rquickjs_class_module(
    resource_name: &str,
    resource_name_ident: &Ident,
    resource_name_lit: &LitStr,
) -> TokenStream {
    let mod_name = Ident::new(
        &format!("__impl_class_{}_", resource_name.to_snake_case()),
        Span::call_site(),
    );

    quote! {
        mod #mod_name {
            pub use super::*;
            use rquickjs::{Atom, Symbol, Value};
            impl<'js> rquickjs::class::JsClass<'js> for #resource_name_ident {
                const NAME: &'static str = #resource_name_lit;
                type Mutable = rquickjs::class::Writable;
                fn prototype(ctx: &rquickjs::Ctx<'js>) -> rquickjs::Result<Option<rquickjs::Object<'js>>> {
                    use rquickjs::class::impl_::MethodImplementor;
                    let proto = rquickjs::Object::new(ctx.clone())?;
                    let implementor = rquickjs::class::impl_::MethodImpl::<Self>::new();
                    (&implementor).implement(&proto)?;

                    let dispose_symbol: Symbol = ctx.globals().get(crate::internal::DISPOSE_SYMBOL)?;
                    let dispose_fn: Value = proto.get("__dispose")?;
                    proto.set(dispose_symbol, dispose_fn)?;

                    Ok(Some(proto))
                }
                fn constructor(
                    ctx: &rquickjs::Ctx<'js>,
                ) -> rquickjs::Result<Option<rquickjs::function::Constructor<'js>>> {
                    use rquickjs::class::impl_::ConstructorCreator;
                    let implementor = rquickjs::class::impl_::ConstructorCreate::<Self>::new();
                    (&implementor).create_constructor(ctx)
                }
            }
            impl<'js> rquickjs::IntoJs<'js> for #resource_name_ident {
                fn into_js(self, ctx: &rquickjs::Ctx<'js>) -> rquickjs::Result<rquickjs::Value<'js>> {
                    let cls = rquickjs::class::Class::<Self>::instance(ctx.clone(), self)?;
                    rquickjs::IntoJs::into_js(cls, ctx)
                }
            }
            impl<'js> rquickjs::FromJs<'js> for #resource_name_ident
            where
                for<'a> rquickjs::class::impl_::CloneWrapper<'a, Self>:
                    rquickjs::class::impl_::CloneTrait<Self>,
            {
                fn from_js(
                    ctx: &rquickjs::Ctx<'js>,
                    value: rquickjs::Value<'js>,
                ) -> rquickjs::Result<Self> {
                    use rquickjs::class::impl_::CloneTrait;
                    let value = rquickjs::class::Class::<Self>::from_js(ctx, value)?;
                    let borrow = value.try_borrow()?;
                    Ok(rquickjs::class::impl_::CloneWrapper(&*borrow).wrap_clone())
                }
            }
        }
    }
}
