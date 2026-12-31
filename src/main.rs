use crate::cli::{Args, Command, LazyModuleArg};
use camino::Utf8PathBuf;
use clap::Parser;
use wasm_rquickjs::{
    EmbeddingMode, JsModuleSpec, LazyModule, WrapperCrateOptions, generate_dts_with_target,
    generate_wrapper_crate_with_options,
};

mod cli;

fn read_js(path: &Utf8PathBuf) -> String {
    std::fs::read_to_string(path.as_std_path()).unwrap_or_else(|err| {
        eprintln!("Error reading JS file {path}: {err:#}");
        std::process::exit(1);
    })
}

fn read_lazy_modules(modules: &[LazyModuleArg]) -> Vec<LazyModule> {
    modules
        .iter()
        .map(|module| LazyModule {
            name: module.name.clone(),
            source: read_js(&module.path),
        })
        .collect()
}

fn main() {
    let args = Args::parse();
    match &args.command {
        Command::GenerateWrapperCrate {
            js: maybe_js,
            js_modules,
            wit,
            output,
            world,
            target,
            native_module,
            dependency,
            drain_before_return,
        } => {
            let modules = if let Some(js) = maybe_js {
                vec![JsModuleSpec {
                    name: "bundle/script_module".to_string(),
                    mode: EmbeddingMode::EmbedFile(js.clone()),
                    lazy: false,
                }]
            } else {
                js_modules.iter().cloned().map(JsModuleSpec::from).collect()
            };

            let options = WrapperCrateOptions {
                native_modules: native_module.iter().map(|arg| arg.0.clone()).collect(),
                dependencies: dependency.iter().map(|arg| arg.0.clone()).collect(),
                drain_before_return: drain_before_return.clone(),
            };
            if let Err(err) = generate_wrapper_crate_with_options(
                wit,
                &modules,
                output,
                world.as_deref(),
                (*target).into(),
                &options,
            ) {
                eprintln!("Error generating wrapper crate: {err:#}");
                std::process::exit(1);
            }
        }
        Command::GenerateDTS {
            wit,
            output,
            world,
            target,
        } => {
            if let Err(err) =
                generate_dts_with_target(wit, output, world.as_deref(), (*target).into())
            {
                eprintln!("Error generating TypeScript .d.ts: {err:#}");
                std::process::exit(1);
            }
        }
        Command::Optimize {
            input,
            output,
            init_func,
            js,
            lazy_js,
            strip_core_names,
        } => {
            let sources: Vec<String> = js.iter().map(read_js).collect();
            let lazy_modules = read_lazy_modules(lazy_js);
            let options = wasm_rquickjs::OptimizeOptions {
                sources: (!js.is_empty()).then_some(sources.as_slice()),
                lazy_modules: &lazy_modules,
                strip_core_names: *strip_core_names,
                ..Default::default()
            };
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("Failed to create tokio runtime");
            if let Err(err) = rt.block_on(wasm_rquickjs::optimize_component_with_options(
                input, output, init_func, &options,
            )) {
                eprintln!("Error optimizing component: {err:#}");
                std::process::exit(1);
            }
        }
        Command::InjectJs {
            input,
            output,
            js: js_paths,
            lazy_js,
        } => {
            let js_sources: Vec<String> = js_paths.iter().map(read_js).collect();
            let js_refs: Vec<&str> = js_sources.iter().map(|s| s.as_str()).collect();
            if let Err(err) = wasm_rquickjs::inject_js_with_lazy_modules(
                input,
                output,
                &js_refs,
                &read_lazy_modules(lazy_js),
            ) {
                eprintln!("Error injecting JS: {err:#}");
                std::process::exit(1);
            }
        }
        Command::ExtractNames { input, output } => {
            let extracted = std::fs::read(input)
                .map_err(anyhow::Error::from)
                .and_then(|named| wasm_rquickjs::names::extract(&named))
                .and_then(|extracted| {
                    std::fs::write(output, &extracted.table)?;
                    Ok(extracted)
                });
            match extracted {
                Ok(extracted) => println!("digest {}", extracted.digest),
                Err(err) => {
                    eprintln!("Error extracting names: {err:#}");
                    std::process::exit(1);
                }
            }
        }
        Command::DecodeNames {
            input,
            table,
            table_digest,
            frames,
        } => match std::fs::read(input)
            .and_then(|wasm| Ok((wasm, std::fs::read(table)?)))
            .map_err(anyhow::Error::from)
            .and_then(|(wasm, table)| {
                wasm_rquickjs::names::decode(&wasm, &table, table_digest, frames)
            }) {
            Ok(lines) => lines.into_iter().for_each(|line| println!("{line}")),
            Err(err) => {
                eprintln!("Error decoding names: {err:#}");
                std::process::exit(1);
            }
        },
    };
}
