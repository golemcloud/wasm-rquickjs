use camino::{Utf8Path, Utf8PathBuf};
use clap::{Parser, Subcommand, ValueEnum};
use std::str::FromStr;
use wasm_rquickjs::{
    DependencySpec, EmbeddingMode, GenerationTarget, JsModuleSpec, NativeModuleSpec,
};

/// The WASI generation target selectable on the command line.
#[derive(ValueEnum, Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum WasiTarget {
    /// WASI Preview 3 (default and only target): component-model async exports and imports.
    #[default]
    #[value(name = "wasi-p3")]
    WasiP3,
}

impl From<WasiTarget> for GenerationTarget {
    fn from(value: WasiTarget) -> Self {
        match value {
            WasiTarget::WasiP3 => GenerationTarget::WasiP3,
        }
    }
}

/// Wraps a JavaScript module as a WASM Component using Rust and the rquickjs crate
#[derive(Parser, Debug)]
#[command(version, about, long_about = None)]
pub struct Args {
    #[command(subcommand)]
    pub command: Command,
}

#[derive(Subcommand, Debug)]
pub enum Command {
    /// Generate the wrapper crate for a JavaScript module
    GenerateWrapperCrate {
        /// Path to the JavaScript module to wrap
        #[arg(long, conflicts_with = "js_modules")]
        js: Option<Utf8PathBuf>,

        /// Advanced list of pairs consisting JS module names and how they should be loaded.
        /// The format should be `name=from`, where `from` is `@composition`, `@slot` or a path to
        /// a JS module to be embedded. `name=@lazy:from` registers an additional module without
        /// importing it during initialization, so that it evaluates on its first import
        #[arg(long, conflicts_with = "js")]
        js_modules: Vec<JsModuleSpecArg>,

        /// Path to the WIT package the JavaScript module implements
        #[arg(long)]
        wit: Utf8PathBuf,

        /// Path of the directory to generate the wrapper crate to
        #[arg(long)]
        output: Utf8PathBuf,

        /// The WIT world to use
        #[arg(long)]
        world: Option<String>,

        /// The WASI generation target. `wasi-p3` is the default and only target; the option is
        /// kept so existing invocations that pass it explicitly keep working.
        #[arg(long, value_enum, default_value_t = WasiTarget::WasiP3)]
        target: WasiTarget,

        /// A Rust module JavaScript can import, as `name=rust::path::Type`, where the type
        /// implements `rquickjs::module::ModuleDef`. Add its crate with `--dependency`. It takes
        /// precedence over a schemeless builtin alias with the same name, such as `fs`
        #[arg(long)]
        native_module: Vec<NativeModuleSpecArg>,

        /// A `[dependencies]` entry of the generated crate, as `key=<TOML value>`, for example
        /// `my-crate={ path = "../my-crate" }`. It replaces an entry with the same key. A
        /// relative `path` is resolved against the current directory. With any dependency, the
        /// skeleton's `Cargo.lock` is not copied; a lock already in the output directory is kept
        #[arg(long)]
        dependency: Vec<DependencySpecArg>,

        /// An exported interface, as `namespace:package/interface` (every exported version) or
        /// `namespace:package/interface@version`, whose async exports drain
        /// their JavaScript work before they return, also with the skeleton's
        /// `post-return-drain` feature. Use it for exports whose host stops driving the call at
        /// the return
        #[arg(long)]
        drain_before_return: Vec<String>,
    },
    /// Generate TypeScript module definitions
    GenerateDTS {
        /// Path to the WIT package the JavaScript module implements
        #[arg(long)]
        wit: Utf8PathBuf,

        /// Path of the directory to generate the wrapper crate to
        #[arg(long)]
        output: Utf8PathBuf,

        /// The WIT world to use
        #[arg(long)]
        world: Option<String>,

        /// The WASI generation target whose JavaScript export contract is described. `wasi-p3`
        /// is the default and only target.
        #[arg(long, value_enum, default_value_t = WasiTarget::WasiP3)]
        target: WasiTarget,
    },
    /// Pre-initialize a WebAssembly component using Wizer to speed up startup
    Optimize {
        /// Path to the input WebAssembly component
        #[arg(long)]
        input: Utf8PathBuf,

        /// Path for the pre-initialized output WebAssembly component
        #[arg(long)]
        output: Utf8PathBuf,

        /// Initialization function name
        #[arg(long, default_value = "wizer-initialize")]
        init_func: String,

        /// Source file(s) for binary slots in slot order. Pass an unmodified
        /// template as input; sources are supplied during initialization.
        #[arg(long)]
        js: Vec<Utf8PathBuf>,

        /// A lazily evaluated module, as `chunk:name=path`, that the sources can import by
        /// name. Requires `--js`
        #[arg(long, requires = "js")]
        lazy_js: Vec<LazyModuleArg>,

        /// Remove core Wasm names after preinitialization.
        #[arg(long)]
        strip_core_names: bool,
    },
    /// Inject JavaScript source into a compiled WASM component template
    InjectJs {
        /// Path to the template WASM component (compiled with --js-modules name=@slot)
        #[arg(long)]
        input: Utf8PathBuf,

        /// Path for the output WASM component with injected JS
        #[arg(long)]
        output: Utf8PathBuf,

        /// Path(s) to JavaScript source file(s) to inject. Order must match the
        /// BinarySlot module order used during crate generation (primary module first,
        /// then additional modules in order).
        #[arg(long, required = true)]
        js: Vec<Utf8PathBuf>,

        /// A lazily evaluated module, as `chunk:name=path`, that the sources can import by name
        #[arg(long)]
        lazy_js: Vec<LazyModuleArg>,
    },
    /// Extract a name table from a named component (use the production post-Wizer output for optimized builds).
    ExtractNames {
        #[arg(long)]
        input: Utf8PathBuf,
        #[arg(long)]
        output: Utf8PathBuf,
    },
    /// Resolve Wasm frames in module-index:function-index form using a verified table.
    DecodeNames {
        /// Exact Wasm component that raised the trap.
        #[arg(long)]
        input: Utf8PathBuf,
        #[arg(long)]
        table: Utf8PathBuf,
        /// BLAKE3 digest of the table from a trusted release record.
        #[arg(long)]
        table_digest: String,
        #[arg(required = true)]
        frames: Vec<String>,
    },
}

#[derive(Debug, Clone)]
pub struct LazyModuleArg {
    pub name: String,
    pub path: Utf8PathBuf,
}

impl FromStr for LazyModuleArg {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        let (name, path) = s
            .split_once('=')
            .ok_or_else(|| format!("Invalid lazy module: {s}"))?;
        Ok(LazyModuleArg {
            name: name.to_string(),
            path: path.into(),
        })
    }
}

#[derive(Debug, Clone)]
pub struct NativeModuleSpecArg(pub NativeModuleSpec);

impl FromStr for NativeModuleSpecArg {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        let (name, module_def) = s
            .split_once('=')
            .ok_or_else(|| format!("Invalid native module spec: {s}"))?;
        Ok(NativeModuleSpecArg(NativeModuleSpec {
            name: name.to_string(),
            module_def: module_def.to_string(),
        }))
    }
}

#[derive(Debug, Clone)]
pub struct DependencySpecArg(pub DependencySpec);

impl FromStr for DependencySpecArg {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        let (key, value) = s
            .split_once('=')
            .ok_or_else(|| format!("Invalid dependency spec: {s}"))?;
        Ok(DependencySpecArg(DependencySpec {
            key: key.trim().to_string(),
            value: value.trim().to_string(),
        }))
    }
}

#[derive(Debug, Clone)]
pub struct JsModuleSpecArg {
    pub name: String,
    pub mode: EmbeddingMode,
    pub lazy: bool,
}

impl From<JsModuleSpecArg> for JsModuleSpec {
    fn from(value: JsModuleSpecArg) -> Self {
        JsModuleSpec {
            name: value.name,
            mode: value.mode,
            lazy: value.lazy,
        }
    }
}

impl FromStr for JsModuleSpecArg {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        let parts: Vec<&str> = s.splitn(2, '=').collect();
        if parts.len() != 2 {
            return Err(format!("Invalid JS module spec: {s}"));
        }
        let name = parts[0].to_string();
        let (lazy, from) = match parts[1].strip_prefix("@lazy:") {
            Some(from) => (true, from),
            None => (false, parts[1]),
        };
        let mode = match from {
            "@composition" => EmbeddingMode::Composition,
            "@slot" => EmbeddingMode::BinarySlot,
            path => EmbeddingMode::EmbedFile(Utf8Path::new(path).to_path_buf()),
        };
        Ok(JsModuleSpecArg { name, mode, lazy })
    }
}
