//! Keeping the computer awake while it hosts a server. It stops idle sleep only: the screen may still turn
//! off, and closing the lid or choosing Sleep still puts the computer to sleep.

/// Holds the computer awake until it's dropped, or the app ends.
pub struct Awake(#[allow(dead_code, reason = "held for its drop")] Hold);

impl Awake {
    pub fn start() -> Result<Self, String> {
        Hold::start().map(Self).map_err(|error| format!("Can't keep this computer awake: {error}"))
    }
}

#[cfg(windows)]
use windows::Hold;

#[cfg(windows)]
mod windows {
    use std::sync::mpsc::{Sender, channel};
    use std::thread::JoinHandle;

    use windows_sys::Win32::System::Power::{ES_CONTINUOUS, ES_SYSTEM_REQUIRED, SetThreadExecutionState};

    /// The request belongs to the thread that made it, so one waits for as long as it should last.
    pub struct Hold {
        end: Option<Sender<()>>,
        thread: Option<JoinHandle<()>>,
    }

    impl Hold {
        pub fn start() -> Result<Self, String> {
            let (end, ended) = channel::<()>();
            let (tell, told) = channel();
            let hold = move || {
                // SAFETY: the call takes flags only. It answers 0 when it failed.
                let _ = tell.send(unsafe { SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED) } != 0);
                let _ = ended.recv();
                // SAFETY: as above; this takes the request back.
                unsafe { SetThreadExecutionState(ES_CONTINUOUS) };
            };
            let thread = std::thread::Builder::new().name("openboard-awake".into()).spawn(hold);
            let thread = thread.map_err(|error| error.to_string())?;
            let hold = Self { end: Some(end), thread: Some(thread) };
            if told.recv() == Ok(true) { Ok(hold) } else { Err("Windows refused.".into()) }
        }
    }

    impl Drop for Hold {
        fn drop(&mut self) {
            drop(self.end.take());
            if let Some(thread) = self.thread.take() {
                let _ = thread.join();
            }
        }
    }
}

/// The system's own command for it, which ends by itself when this process does.
#[cfg(not(windows))]
struct Hold(std::process::Child);

#[cfg(not(windows))]
impl Hold {
    fn start() -> Result<Self, String> {
        use std::process::{Command, Stdio};
        let app = std::process::id().to_string();
        let mut command = if cfg!(target_os = "macos") {
            let mut command = Command::new("/usr/bin/caffeinate");
            command.args(["-i", "-w", &app]);
            command
        } else {
            let mut command = Command::new("systemd-inhibit");
            command.args(["--what=idle:sleep", "--who=OpenBoard", "--why=Hosting a team server", "--mode=block"]);
            command.args(["tail", &format!("--pid={app}"), "-f", "/dev/null"]);
            command
        };
        let started = command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn();
        let mut child = started.map_err(|error| error.to_string())?;
        // One that isn't allowed to ends at once.
        std::thread::sleep(std::time::Duration::from_millis(200));
        match child.try_wait() {
            Ok(None) => Ok(Self(child)),
            Ok(Some(status)) => Err(format!("the system refused ({status}).")),
            Err(error) => Err(error.to_string()),
        }
    }
}

#[cfg(not(windows))]
impl Drop for Hold {
    fn drop(&mut self) {
        // `systemd-inhibit` passes no signal on, so its own `tail` lives until the app ends; the lock goes
        // with the parent.
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[cfg(all(test, windows))]
mod tests {
    #[test]
    fn it_starts_and_ends() {
        drop(super::Awake::start().unwrap());
    }
}
