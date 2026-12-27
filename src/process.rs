//! Running FFmpeg, Python and the assistant CLIs without a console window,
//! and stopping them on cancel or when the app closes.
use std::{
    io::{Read, Seek, Write},
    path::Path,
    process::Command,
    sync::atomic::{AtomicBool, Ordering},
    sync::OnceLock,
    time::{Duration, Instant},
};

pub type Res<T> = Result<T, String>;
pub static CANCEL: AtomicBool = AtomicBool::new(false);

pub fn err(e: impl ToString) -> String {
    e.to_string()
}

pub fn cmd(name: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut c = Command::new(name);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x08000000);
    }
    c
}

/// Read a filter graph from a file, since long ones do not fit on a command
/// line. FFmpeg 7 added a new option for this and FFmpeg 9 removed the old one.
pub fn filter_script(c: &mut Command, graph: &Path) {
    static OPTION: OnceLock<&str> = OnceLock::new();
    let option = OPTION.get_or_init(|| {
        let version = cmd("ffmpeg").arg("-version").output();
        script_option(&version.map_or(String::new(), |o| {
            String::from_utf8_lossy(&o.stdout).into_owned()
        }))
    });
    c.arg(option).arg(graph);
}

/// Development builds have no version number and count as new.
fn script_option(version: &str) -> &'static str {
    let major = version
        .strip_prefix("ffmpeg version ")
        .and_then(|v| v.trim_start_matches('n').split(['.', '-', ' ']).next())
        .and_then(|v| v.parse::<u32>().ok());
    if major.is_some_and(|v| v < 7) {
        "-filter_complex_script"
    } else {
        "-/filter_complex"
    }
}

// A Windows virtual environment may start a second Python process. Keep the
// whole tree in one non-inheritable job so it ends even on abrupt app exit.
#[cfg(windows)]
pub fn worker_group(
    child: &std::process::Child,
) -> std::io::Result<std::os::windows::io::OwnedHandle> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::System::JobObjects::*;
    // SAFETY: CreateJobObjectW transfers ownership of a non-null handle.
    // The info buffer and child handle remain valid for both synchronous calls.
    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return Err(std::io::Error::last_os_error());
        }
        let owned = OwnedHandle::from_raw_handle(job);
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            std::mem::size_of_val(&info) as u32,
        ) == 0
            || AssignProcessToJobObject(job, child.as_raw_handle()) == 0
        {
            return Err(std::io::Error::last_os_error());
        }
        Ok(owned)
    }
}

pub fn run(c: &mut Command, input: &str, timeout: u64) -> Res<Vec<u8>> {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        c.process_group(0);
    }
    let mut stdout = tempfile::tempfile().map_err(err)?;
    let mut stderr = tempfile::tempfile().map_err(err)?;
    let mut data = tempfile::tempfile().map_err(err)?;
    data.write_all(input.as_bytes()).map_err(err)?;
    data.rewind().map_err(err)?;
    let mut child = c
        .stdin(data)
        .stdout(stdout.try_clone().map_err(err)?)
        .stderr(stderr.try_clone().map_err(err)?)
        .spawn()
        .map_err(|e| format!("Cannot start {}: {}", c.get_program().to_string_lossy(), e))?;
    #[cfg(windows)]
    let _group = match worker_group(&child) {
        Ok(group) => group,
        Err(e) => {
            if child.try_wait().map_err(err)?.is_none() {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("Cannot manage background worker: {e}"));
            }
            return Err("Worker exited during startup. Please retry.".into());
        }
    };
    let start = Instant::now();
    loop {
        if let Some(status) = child.try_wait().map_err(err)? {
            if !status.success() {
                stderr.rewind().map_err(err)?;
                let mut s = String::new();
                let _ = stderr.take(1200).read_to_string(&mut s);
                return Err(if s.is_empty() {
                    "Command failed. Check installation and login.".into()
                } else {
                    s
                });
            }
            stdout.rewind().map_err(err)?;
            let mut out = vec![];
            stdout.read_to_end(&mut out).map_err(err)?;
            return Ok(out);
        }
        if CANCEL.load(Ordering::Relaxed) || start.elapsed().as_secs() > timeout {
            #[cfg(unix)]
            // SAFETY: this live child leads its own process group.
            unsafe {
                libc::kill(-(child.id() as i32), libc::SIGKILL);
            }
            #[cfg(windows)]
            drop(_group);
            let _ = child.kill();
            let _ = child.wait();
            return Err(if CANCEL.load(Ordering::Relaxed) {
                "Cancelled."
            } else {
                "Processing timed out."
            }
            .into());
        }
        std::thread::sleep(Duration::from_millis(45))
    }
}

#[cfg(test)]
mod tests {
    use super::script_option;

    #[test]
    fn filter_option_fits_the_ffmpeg_version() {
        for old in ["6.1.1-3ubuntu5 Copyright", "n4.4 Copyright"] {
            let option = script_option(&format!("ffmpeg version {old}"));
            assert_eq!(option, "-filter_complex_script");
        }
        for new in ["7.1", "8.1-full_build", "n9.1 Copyright", "N-121000-gabc"] {
            let option = script_option(&format!("ffmpeg version {new}"));
            assert_eq!(option, "-/filter_complex");
        }
    }
}
