//! Unhandled promise rejections, reported the way a browser decides them: a promise rejected with no
//! handler is held until the jobs queued meanwhile have run, and reported only if still unhandled.
//! QuickJS calls the tracker at the moment of rejection, before code that awaits the promise a few
//! jobs later has attached its handler, so reporting at once logs failures that never happened.

use std::{
    cell::RefCell,
    collections::HashMap,
    future::Future,
    hash::{DefaultHasher, Hash, Hasher},
    pin::Pin,
    rc::Rc,
    task::{Context, Poll},
};

use rquickjs::{Ctx, Persistent, Value};

use super::Log;

pub struct Rejections {
    /// Held by identity; the Persistent keeps the promise alive so its identity can't be reused.
    pending: RefCell<HashMap<u64, (Persistent<Value<'static>>, String)>>,
    log: Rc<dyn Log>,
}

fn identity(value: &Value<'_>) -> u64 {
    let mut h = DefaultHasher::new();
    value.hash(&mut h);
    h.finish()
}

fn text_of(reason: &Value<'_>) -> String {
    match reason.as_exception() {
        Some(e) => e.to_string().trim_end().to_string(),
        None => reason
            .as_string()
            .and_then(|s| s.to_string().ok())
            .unwrap_or_else(|| format!("{reason:?}")),
    }
}

/// Lets everything already queued run before the check.
struct YieldOnce(bool);

impl Future for YieldOnce {
    type Output = ();
    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<()> {
        if self.0 {
            return Poll::Ready(());
        }
        self.0 = true;
        cx.waker().wake_by_ref();
        Poll::Pending
    }
}

impl Rejections {
    pub fn new(log: Rc<dyn Log>) -> Rc<Self> {
        Rc::new(Rejections {
            pending: RefCell::default(),
            log,
        })
    }

    pub fn track<'js>(
        self: &Rc<Self>,
        ctx: Ctx<'js>,
        promise: Value<'js>,
        reason: Value<'js>,
        handled: bool,
    ) {
        let key = identity(&promise);
        if handled {
            self.pending.borrow_mut().remove(&key);
            return;
        }
        let saved = Persistent::save(&ctx, promise);
        self.pending
            .borrow_mut()
            .insert(key, (saved, text_of(&reason)));
        let me = self.clone();
        ctx.spawn(async move {
            YieldOnce(false).await;
            let still = me.pending.borrow_mut().remove(&key);
            if let Some((_, text)) = still {
                me.log
                    .write("error", &format!("unhandled rejection: {text}"));
            }
        });
    }
}
