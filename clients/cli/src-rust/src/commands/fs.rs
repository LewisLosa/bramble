//! Reading a file the client named on this command, and no other. JavaScript has no file access of
//! its own; a path reaches here only if the request granted it. See docs/cli.md, Vaults.

use std::{
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::Path,
};

use serde::Deserialize;
use serde_json::{json, Value};

use super::{args, CmdResult, Host, Reply};

/// Reads are bounded so one call can't ask for the whole of a huge file at once.
const MAX_READ: u64 = 16 * 1024 * 1024;

#[derive(Deserialize)]
struct Stat {
    path: String,
}

#[derive(Deserialize)]
struct ReadArgs {
    path: String,
    offset: u64,
    length: u64,
}

fn granted<'a>(host: &Host, path: &'a str) -> Result<&'a Path, String> {
    let p = Path::new(path);
    if host.scope()?.grants.iter().any(|g| g == p) {
        Ok(p)
    } else {
        Err(format!("{path} wasn't named on this command"))
    }
}

pub fn dispatch(host: &Host, name: &str, raw: Value) -> CmdResult {
    match name {
        "stat" => {
            let path = granted(host, &args::<Stat>(raw)?.path)?.to_path_buf();
            let meta = std::fs::metadata(&path).map_err(|e| format!("{}: {e}", path.display()))?;
            if !meta.is_file() {
                return Err(format!("{} isn't a file", path.display()));
            }
            Ok(Reply::Json(json!({ "size": meta.len() })))
        }
        "read" => {
            let a: ReadArgs = args(raw)?;
            let path = granted(host, &a.path)?;
            let mut file = File::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
            file.seek(SeekFrom::Start(a.offset))
                .map_err(|e| e.to_string())?;
            let mut out = Vec::new();
            file.take(a.length.min(MAX_READ))
                .read_to_end(&mut out)
                .map_err(|e| e.to_string())?;
            Ok(Reply::Bytes(out))
        }
        other => Err(format!("unknown command fs_{other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::{Asker, Scope};
    use std::{future::Future, pin::Pin, rc::Rc};

    struct Silent;
    impl Asker for Silent {
        fn ask(
            &self,
            _: String,
            _: String,
        ) -> Pin<Box<dyn Future<Output = Result<String, String>>>> {
            Box::pin(async { Err("no".into()) })
        }
        fn say(&self, _: String) -> Pin<Box<dyn Future<Output = Result<(), String>>>> {
            Box::pin(async { Ok(()) })
        }
    }

    #[test]
    fn only_a_granted_path_is_read() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("backup.bramble");
        std::fs::write(&file, b"0123456789").unwrap();
        let other = dir.path().join("secret");
        std::fs::write(&other, b"no").unwrap();
        let host = Host::new(dir.path().to_path_buf());
        *host.scope.borrow_mut() = Some(Scope {
            asker: Rc::new(Silent),
            grants: vec![file.clone()],
        });
        let path = file.to_string_lossy().to_string();
        assert_eq!(
            dispatch(&host, "stat", json!({ "path": path })),
            Ok(Reply::Json(json!({ "size": 10 })))
        );
        assert_eq!(
            dispatch(
                &host,
                "read",
                json!({ "path": path, "offset": 2, "length": 3 })
            ),
            Ok(Reply::Bytes(b"234".to_vec()))
        );
        let refused = dispatch(
            &host,
            "read",
            json!({ "path": other.to_string_lossy(), "offset": 0, "length": 2 }),
        );
        assert!(refused.unwrap_err().contains("wasn't named"));
        *host.scope.borrow_mut() = None;
        assert!(dispatch(&host, "stat", json!({ "path": path })).is_err());
    }
}
