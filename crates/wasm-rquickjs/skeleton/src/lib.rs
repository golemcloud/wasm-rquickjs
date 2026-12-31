// Empty file, to be generated

mod builtin;
pub mod internal;
mod modules;
pub mod wrappers;

static JS_EXPORT_MODULE_NAME: &str = "bundle/script_module";
static JS_EXPORT_MODULE_SOURCE: &str = include_str!("bundle_script_module.js");

fn js_export_module() -> &'static str {
    JS_EXPORT_MODULE_SOURCE
}

fn injected_lazy_modules() -> &'static [(String, String)] {
    &[]
}

type GetModuleFn = Box<dyn (Fn() -> String) + Send + Sync>;

/// Name, source and whether initialization leaves the module unimported.
static JS_ADDITIONAL_MODULES: std::sync::LazyLock<Vec<(&str, GetModuleFn, bool)>> =
    std::sync::LazyLock::new(Vec::new);
