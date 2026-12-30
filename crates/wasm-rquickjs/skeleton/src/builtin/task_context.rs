use rquickjs::class::Trace;
use rquickjs::{JsLifetime, qjs};

pub const TASK_CONTEXT_JS: &str = include_str!("task_context.js");

/// A framework retains this handle while it can submit work for its captured task.
#[derive(Trace, JsLifetime)]
#[rquickjs::class(rename = "TaskContext")]
pub struct Token {
    #[qjs(skip_trace)]
    owner: Option<u64>,
}

impl Token {
    fn close(&mut self) {
        if let Some(owner) = self.owner.take() {
            crate::internal::invocation::retain_owner(owner, false);
        }
    }
}

impl Drop for Token {
    fn drop(&mut self) {
        self.close();
    }
}

unsafe extern "C" fn run_callback(
    ctx: *mut qjs::JSContext,
    _argc: std::ffi::c_int,
    argv: *mut qjs::JSValue,
) -> qjs::JSValue {
    unsafe { qjs::JS_Call(ctx, *argv, qjs::JS_UNDEFINED, 0, std::ptr::null_mut()) }
}

#[rquickjs::module]
pub mod native_module {
    use super::{Token, run_callback};
    use crate::internal::invocation;
    use rquickjs::runtime::job_owner;
    use rquickjs::{Class, Ctx, Exception, Function, qjs};

    #[rquickjs::function]
    pub fn capture(ctx: Ctx<'_>) -> rquickjs::Result<Class<'_, Token>> {
        let owner = invocation::job_owner_of(&ctx);
        invocation::retain_owner(owner, true);
        Class::instance(ctx, Token { owner: Some(owner) })
    }

    #[rquickjs::function]
    pub fn is_current(ctx: Ctx<'_>, token: Class<'_, Token>) -> bool {
        token.borrow().owner == Some(invocation::job_owner_of(&ctx))
    }

    #[rquickjs::function]
    pub fn close(token: Class<'_, Token>) {
        token.borrow_mut().close();
    }

    #[rquickjs::function]
    pub fn enqueue<'js>(
        ctx: Ctx<'js>,
        token: Class<'js, Token>,
        callback: Function<'js>,
    ) -> rquickjs::Result<()> {
        let owner = token
            .borrow()
            .owner
            .ok_or_else(|| Exception::throw_type(&ctx, "task context is closed"))?;
        // Tag the job here; user code runs only when the captured task's driver executes it.
        let rt = unsafe { qjs::JS_GetRuntime(ctx.as_raw().as_ptr()) };
        let previous = unsafe { job_owner::set(rt, owner) };
        let mut argument = callback.as_value().as_raw();
        let status = unsafe {
            qjs::JS_EnqueueJob(ctx.as_raw().as_ptr(), Some(run_callback), 1, &mut argument)
        };
        unsafe { job_owner::set(rt, previous) };
        invocation::wake_owner(owner);
        if status < 0 {
            Err(rquickjs::Error::Exception)
        } else {
            Ok(())
        }
    }
}
