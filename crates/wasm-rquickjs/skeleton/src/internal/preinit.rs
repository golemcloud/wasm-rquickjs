//! Component-wide initialization policy, shared by the main runtime, VM contexts
//! and the execution-job creation boundary.

use super::source_positions;
use rquickjs::Ctx;
use std::fmt::{Display, Write};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

static ACTIVE: AtomicBool = AtomicBool::new(false);
static VIOLATED: AtomicBool = AtomicBool::new(false);
static FIRST_VIOLATION: Mutex<Option<String>> = Mutex::new(None);
static LIVE_HTTP: AtomicUsize = AtomicUsize::new(0);

/// Tracks a guest-owned HTTP capability that cannot survive Wizer restoration.
pub(crate) struct HttpHandle;

impl HttpHandle {
    pub(crate) fn track() -> Option<Self> {
        if is_active() {
            LIVE_HTTP.fetch_add(1, Ordering::Relaxed);
            Some(Self)
        } else {
            None
        }
    }
}

impl Drop for HttpHandle {
    fn drop(&mut self) {
        LIVE_HTTP.fetch_sub(1, Ordering::Relaxed);
    }
}

pub(crate) fn begin() {
    if ACTIVE.swap(true, Ordering::Relaxed) {
        reject("initialization re-entry", "wizer-initialize");
    }
    VIOLATED.store(false, Ordering::Relaxed);
    FIRST_VIOLATION.lock().unwrap().take();
    source_positions::clear();
    // The optimizer forwards guest stderr to the build output. A failed
    // initialization panics with the JavaScript diagnostic; print only that
    // message, without the runtime's thread name, source location and
    // backtrace note.
    std::panic::set_hook(Box::new(|info| {
        let message = info
            .payload_as_str()
            .map_or_else(|| info.to_string(), str::to_owned);
        report(&message);
    }));
}

pub(crate) fn complete() {
    if VIOLATED.load(Ordering::Relaxed) {
        trap();
    }
    assert_eq!(
        LIVE_HTTP.load(Ordering::Relaxed),
        0,
        "Cannot snapshot live HTTP requests or response bodies; finish the request and consume or cancel the response body during module initialization"
    );
    // Restore the default hook so the snapshot and restored agents keep it.
    drop(std::panic::take_hook());
    source_positions::clear();
    ACTIVE.store(false, Ordering::Relaxed);
}

#[inline]
pub(crate) fn is_active() -> bool {
    ACTIVE.load(Ordering::Relaxed)
}

/// `error` is a bounded diagnostic of `error_formatting`.
#[cold]
pub(crate) fn uncaught_error(error: &str) -> ! {
    if !VIOLATED.swap(true, Ordering::Relaxed) {
        *FIRST_VIOLATION.lock().unwrap() = Some(format!(
            "WRQJS_PREINITIALIZATION_ERROR: uncaught JavaScript error during Wizer \
             pre-initialization: {error}"
        ));
    }
    trap()
}

/// Filesystem absence is catchable, but must be synthesized before libc/preopen
/// discovery or loader caches can observe the optimizer's empty filesystem.
#[inline]
pub(crate) fn filesystem() -> std::io::Result<()> {
    if is_active() {
        Err(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "ENOENT during Wizer pre-initialization",
        ))
    } else {
        Ok(())
    }
}

/// Check before touching libc caches, host resources or runtime filesystem
/// caches. `target` must contain only native strings/numbers, never JS values.
#[inline]
pub(crate) fn check(operation: &'static str, target: impl Display) {
    if is_active() {
        reject(operation, target);
    }
}

#[cold]
fn reject(operation: &'static str, target: impl Display) -> ! {
    if !VIOLATED.swap(true, Ordering::Relaxed) {
        let mut bounded = DiagnosticTarget::default();
        let _ = write!(&mut bounded, "{target}");
        let target = bounded.text;
        let diagnostic = format!(
            "WRQJS_PREINITIALIZATION_IO: cannot perform {operation} on {target:?} during \
             Wizer pre-initialization. Move this operation to an exported function or lazy \
             initialization after restoration, or build without pre-initialization."
        );
        *FIRST_VIOLATION.lock().unwrap() = Some(diagnostic);
    }
    trap()
}

/// The bindings of host functions that the optimizer does not provide call this first. Only the
/// guest knows the JavaScript stack, so it reports the call instead of the host's trapping stub.
#[inline]
pub fn check_import(ctx: &Ctx<'_>, import: &'static str) {
    if is_active() {
        reject_import(ctx, import);
    }
}

#[cold]
fn reject_import(ctx: &Ctx<'_>, import: &str) -> ! {
    if !VIOLATED.swap(true, Ordering::Relaxed) {
        let diagnostic = format!(
            "wizer pre-initialization called unknown import `{import}` — \
             this import is not available during pre-initialization"
        );
        // An application's `Error.prepareStackTrace` can run here and violate the policy again.
        *FIRST_VIOLATION.lock().unwrap() = Some(diagnostic.clone());
        if let Some(stack) = super::error_formatting::caller_stack(ctx) {
            *FIRST_VIOLATION.lock().unwrap() = Some(format!("{diagnostic}\nStack:\n{stack}"));
        }
    }
    trap()
}

#[derive(Default)]
struct DiagnosticTarget {
    text: String,
    characters: usize,
}

impl Write for DiagnosticTarget {
    fn write_str(&mut self, text: &str) -> std::fmt::Result {
        for character in text.chars().take(384 - self.characters) {
            self.text.push(if character.is_control() {
                ' '
            } else {
                character
            });
            self.characters += 1;
        }
        Ok(())
    }
}

fn report(diagnostic: &str) {
    let diagnostic = source_positions::restore(diagnostic);
    // stderr can itself fail. A formatting/output panic is catchable by
    // rquickjs, so diagnostic emission must never prevent the Wasm trap.
    let _ = std::io::Write::write_fmt(&mut std::io::stderr(), format_args!("{diagnostic}\n"));
}

#[cold]
fn trap() -> ! {
    // Release the native lock before output or any engine/host boundary.
    let diagnostic = FIRST_VIOLATION.lock().unwrap().clone();
    if let Some(diagnostic) = diagnostic {
        report(&diagnostic);
    }
    // rquickjs catches Rust panics in native callbacks. A WebAssembly trap must
    // leave initialization immediately, even through JS try/catch and promises.
    core::arch::wasm32::unreachable()
}
