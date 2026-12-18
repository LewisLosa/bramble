//! The JavaScript engine: one QuickJS runtime and one context, running the TypeScript half.
//!
//! Everything the context can reach is in `host` (`globalThis.__host`). See docs/cli.md, "The
//! runtime".

mod host;
mod rejections;
mod timers;

use std::rc::Rc;

use rquickjs::{
    context::EvalOptions, AsyncContext, AsyncRuntime, CatchResultExt, CaughtError, Function, Value,
};

use crate::commands::Host;

/// Far above what a vault needs (a 5,000-entry vault is a few MB of JSON), far below what would
/// take the machine down if something ran away.
const MEMORY_LIMIT: usize = 512 * 1024 * 1024;
/// QuickJS's own default, set explicitly so it can never exceed the thread's real stack.
const STACK_LIMIT: usize = 1024 * 1024;

/// Where `console` and the engine's own complaints go.
pub trait Log {
    fn write(&self, level: &str, message: &str);
}

/// Standard error, for a command run in the terminal and for tests.
pub struct Stderr;

impl Log for Stderr {
    fn write(&self, level: &str, message: &str) {
        eprintln!("[{level}] {message}");
    }
}

pub struct Engine {
    runtime: AsyncRuntime,
    context: AsyncContext,
}

fn describe(error: CaughtError<'_>) -> String {
    match error {
        CaughtError::Exception(e) => {
            let message = e.message().unwrap_or_default();
            match e.stack() {
                Some(stack) if !stack.is_empty() => format!("{message}\n{stack}"),
                _ => message,
            }
        }
        other => other.to_string().trim_end().to_string(),
    }
}

impl Engine {
    pub async fn new(host: Rc<Host>, log: Rc<dyn Log>) -> Result<Self, String> {
        let runtime = AsyncRuntime::new().map_err(|e| e.to_string())?;
        runtime.set_memory_limit(MEMORY_LIMIT).await;
        runtime.set_max_stack_size(STACK_LIMIT).await;
        let rejections = rejections::Rejections::new(log.clone());
        runtime
            .set_host_promise_rejection_tracker(Some(Box::new(
                move |ctx, promise, reason, handled| {
                    rejections.track(ctx, promise, reason, handled)
                },
            )))
            .await;
        let context = AsyncContext::full(&runtime)
            .await
            .map_err(|e| e.to_string())?;
        context
            .with(|ctx| host::install(&ctx, host, log).catch(&ctx).map_err(describe))
            .await?;
        Ok(Engine { runtime, context })
    }

    /// Runs a classic script (the bundle) and leaves its globals in place.
    pub async fn eval(&self, name: &str, source: &str) -> Result<(), String> {
        let mut options = EvalOptions::default();
        options.global = true;
        options.strict = true;
        options.filename = Some(name.to_string());
        self.context
            .with(|ctx| {
                ctx.eval_with_options::<(), _>(source, options)
                    .catch(&ctx)
                    .map_err(describe)
            })
            .await
    }

    /// Calls `globalThis[function](argument)` and waits for what it returns, a string or a
    /// promise of one, running timers and commands it starts meanwhile.
    pub async fn call(&self, function: &str, argument: &str) -> Result<String, String> {
        self.context
            .async_with(async |ctx| {
                let f: Function = ctx.globals().get(function).catch(&ctx).map_err(describe)?;
                let result: Value = f.call((argument,)).catch(&ctx).map_err(describe)?;
                match result.into_promise() {
                    Some(promise) => promise
                        .into_future::<String>()
                        .await
                        .catch(&ctx)
                        .map_err(describe),
                    None => Err(format!("{function} did not return a promise")),
                }
            })
            .await
            .map_err(|e| e.to_string())?
    }

    /// Keeps timers and commands started by earlier calls running between calls. Resolves when the
    /// runtime is dropped, or with the first job that throws.
    pub fn drive(&self) -> impl std::future::Future<Output = Result<(), String>> {
        let drive = self.runtime.drive();
        async move { drive.await.map_err(|e| e.to_string()) }
    }

    /// Runs whatever is still pending (timers, commands) until there is nothing left.
    pub async fn idle(&self) -> Result<(), String> {
        self.runtime.idle().await.map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[derive(Default)]
    struct Captured(RefCell<Vec<String>>);

    impl Log for Captured {
        fn write(&self, level: &str, message: &str) {
            self.0.borrow_mut().push(format!("{level}: {message}"));
        }
    }

    fn logged(script: &str) -> Vec<String> {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        let dir = tempfile::tempdir().unwrap();
        let log = Rc::new(Captured::default());
        rt.block_on(async {
            let host = Host::new(dir.path().to_path_buf());
            let engine = Engine::new(Rc::new(host), log.clone()).await.unwrap();
            engine.eval("test.js", script).await.unwrap();
            engine.idle().await.unwrap();
        });
        let out = log.0.borrow().clone();
        out
    }

    #[test]
    fn a_rejection_nobody_handles_is_logged() {
        let out = logged("Promise.reject(new Error('lost'));");
        assert_eq!(out.len(), 1, "{out:?}");
        assert!(
            out[0].starts_with("error: unhandled rejection: Error: lost"),
            "{out:?}"
        );
    }

    #[test]
    fn a_rejection_handled_a_few_jobs_later_is_not() {
        let out = logged(
            "const p = Promise.reject(new Error('later'));
             Promise.resolve().then(() => Promise.resolve()).then(() => p.catch(() => {}));",
        );
        assert!(out.is_empty(), "{out:?}");
    }

    #[test]
    fn scripts_reach_nothing_but_the_host() {
        let out = logged(
            "for (const name of ['require', 'process', 'Deno', 'Bun', 'std', 'os', 'fetch', 'XMLHttpRequest']) {
                if (typeof globalThis[name] !== 'undefined') throw new Error(name + ' is reachable');
             }",
        );
        assert!(out.is_empty(), "{out:?}");
    }
}
