//! Answering the agent's questions on this terminal. Prompts go to standard error, so standard
//! output carries only the command's result.

use std::io::{BufRead, Write};

pub fn ask(kind: &str, prompt: &str) -> Result<String, String> {
    if kind == "secret" {
        return rpassword::prompt_password(format!("{prompt} "))
            .map_err(|e| format!("reading the terminal: {e}"));
    }
    eprint!("{prompt} ");
    let _ = std::io::stderr().flush();
    let mut line = String::new();
    std::io::stdin()
        .lock()
        .read_line(&mut line)
        .map_err(|e| format!("reading the terminal: {e}"))?;
    Ok(line.trim_end_matches(['\r', '\n']).to_string())
}

/// `--master-password-stdin`: the first line of standard input.
pub fn password_from_stdin() -> Result<String, String> {
    let mut line = String::new();
    std::io::stdin()
        .lock()
        .read_line(&mut line)
        .map_err(|e| format!("reading standard input: {e}"))?;
    Ok(line.trim_end_matches(['\r', '\n']).to_string())
}
