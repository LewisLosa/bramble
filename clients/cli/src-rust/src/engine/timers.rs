//! Cancellable sleeps, which the web layer turns into `setTimeout` and `setInterval`.

use std::{cell::RefCell, collections::HashMap, time::Duration};

use tokio::sync::oneshot;

#[derive(Default)]
pub struct Timers {
    pending: RefCell<HashMap<u32, oneshot::Sender<()>>>,
}

/// About 24.8 days, the most a browser waits; anything longer fires at once in a browser, here it
/// waits the most.
const MAX_MS: f64 = 2_147_483_647.0;

impl Timers {
    /// Registers the sleep now, so a cancel that arrives before it is first polled still counts.
    pub fn start(&self, id: u32) -> oneshot::Receiver<()> {
        let (tx, rx) = oneshot::channel();
        self.pending.borrow_mut().insert(id, tx);
        rx
    }

    /// True when `ms` passed, false when cancelled first.
    pub async fn wait(&self, id: u32, ms: f64, cancelled: oneshot::Receiver<()>) -> bool {
        let ms = if ms.is_finite() {
            ms.clamp(0.0, MAX_MS)
        } else {
            0.0
        };
        let elapsed = tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs_f64(ms / 1000.0)) => true,
            _ = cancelled => false,
        };
        self.pending.borrow_mut().remove(&id);
        elapsed
    }

    pub fn cancel(&self, id: u32) {
        if let Some(tx) = self.pending.borrow_mut().remove(&id) {
            let _ = tx.send(());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn a_sleep_elapses_and_a_cancelled_one_does_not() {
        let timers = Timers::default();
        let rx = timers.start(1);
        assert!(timers.wait(1, 50.0, rx).await);

        let rx = timers.start(2);
        timers.cancel(2);
        assert!(!timers.wait(2, 60_000.0, rx).await);
        assert!(timers.pending.borrow().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn odd_delays_are_clamped_rather_than_panicking() {
        let timers = Timers::default();
        for ms in [f64::NAN, -5.0, f64::INFINITY] {
            let rx = timers.start(3);
            assert!(timers.wait(3, ms, rx).await);
        }
    }
}
