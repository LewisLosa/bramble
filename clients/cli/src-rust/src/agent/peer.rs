//! Who is on the other end of the socket: the same user, or nobody. Which program it is gets
//! logged, so a user can see what asked for their secrets.

#[cfg(unix)]
pub fn same_user(stream: &tokio::net::UnixStream) -> Result<Option<i32>, String> {
    let cred = stream
        .peer_cred()
        .map_err(|e| format!("peer credentials: {e}"))?;
    // SAFETY: getuid has no preconditions.
    let me = unsafe { libc::getuid() };
    if cred.uid() != me {
        return Err(format!("refused a connection from user {}", cred.uid()));
    }
    Ok(cred.pid())
}

/// The executable behind a process id, for the log.
pub fn program(pid: Option<i32>) -> String {
    let Some(pid) = pid else {
        return "an unknown program".into();
    };
    #[cfg(target_os = "linux")]
    if let Ok(path) = std::fs::read_link(format!("/proc/{pid}/exe")) {
        return format!("{} (pid {pid})", path.display());
    }
    #[cfg(target_os = "macos")]
    {
        let mut buf = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
        // SAFETY: the buffer is as long as the size passed.
        let n = unsafe { libc::proc_pidpath(pid, buf.as_mut_ptr().cast(), buf.len() as u32) };
        if n > 0 {
            buf.truncate(n as usize);
            return format!("{} (pid {pid})", String::from_utf8_lossy(&buf));
        }
    }
    format!("pid {pid}")
}
