//! Answering the agent's questions on this terminal. Prompts go to standard error, so standard
//! output carries only the command's result.

use std::io::{self, BufRead, Write};

use crossterm::{
    event::{self, Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers},
    terminal,
};

use crate::i18n::tr_with;

fn reading_failed(e: &io::Error) -> String {
    tr_with(
        "reading the terminal: {error}",
        &[("error", &e.to_string())],
    )
}

pub fn ask(kind: &str, prompt: &str) -> Result<String, String> {
    if kind == "secret" {
        return secret(prompt).map_err(|e| reading_failed(&e));
    }
    eprint!("{prompt} ");
    let _ = std::io::stderr().flush();
    let mut line = String::new();
    std::io::stdin()
        .lock()
        .read_line(&mut line)
        .map_err(|e| reading_failed(&e))?;
    Ok(line.trim_end_matches(['\r', '\n']).to_string())
}

/// What a key does to a secret being typed.
#[derive(Debug, PartialEq)]
enum Typed {
    /// Draw this: a `*` for a character, or erase some.
    Echo(String),
    Done,
    Cancelled,
}

/// Back one column, a space over the star, back again.
const ERASE: &str = "\x08 \x08";

fn type_key(answer: &mut String, key: KeyEvent) -> Typed {
    if key.kind == KeyEventKind::Release {
        return Typed::Echo(String::new());
    }
    // Windows reports AltGr as Ctrl+Alt, and the characters it types belong in the answer.
    let ctrl =
        key.modifiers.contains(KeyModifiers::CONTROL) && !key.modifiers.contains(KeyModifiers::ALT);
    match key.code {
        KeyCode::Enter => Typed::Done,
        KeyCode::Char('c') if ctrl => Typed::Cancelled,
        KeyCode::Char('d') if ctrl && answer.is_empty() => Typed::Cancelled,
        KeyCode::Char('u') if ctrl => {
            let erased = ERASE.repeat(answer.chars().count());
            answer.clear();
            Typed::Echo(erased)
        }
        KeyCode::Char(c) if !ctrl => {
            answer.push(c);
            Typed::Echo("*".into())
        }
        KeyCode::Backspace if answer.pop().is_some() => Typed::Echo(ERASE.into()),
        _ => Typed::Echo(String::new()),
    }
}

/// A secret, typed with a `*` showing for each character. Ctrl+C ends this client with the exit
/// code a cancelled command has (130), as the picker does; the agent sees it go and runs nothing.
fn secret(prompt: &str) -> io::Result<String> {
    let mut out = io::stderr();
    write!(out, "{prompt} ")?;
    out.flush()?;
    terminal::enable_raw_mode()?;
    let mut answer = String::new();
    let typed = (|| -> io::Result<Typed> {
        loop {
            let Event::Key(key) = event::read()? else {
                continue;
            };
            match type_key(&mut answer, key) {
                Typed::Echo(echo) => {
                    out.write_all(echo.as_bytes())?;
                    out.flush()?;
                }
                end => return Ok(end),
            }
        }
    })();
    terminal::disable_raw_mode()?;
    writeln!(out)?;
    if typed? == Typed::Cancelled {
        std::process::exit(130);
    }
    Ok(answer)
}

/// The first line of standard input: `--master-password-stdin`'s, or a mailbox account number.
pub fn line_from_stdin() -> Result<String, String> {
    let mut line = String::new();
    std::io::stdin().lock().read_line(&mut line).map_err(|e| {
        tr_with(
            "reading standard input: {error}",
            &[("error", &e.to_string())],
        )
    })?;
    Ok(line.trim_end_matches(['\r', '\n']).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn press(code: KeyCode, modifiers: KeyModifiers) -> KeyEvent {
        KeyEvent::new(code, modifiers)
    }

    fn key(code: KeyCode) -> KeyEvent {
        press(code, KeyModifiers::NONE)
    }

    fn chars(text: &str) -> Vec<KeyEvent> {
        text.chars().map(|c| key(KeyCode::Char(c))).collect()
    }

    /// The answer, what the screen got, and how typing ended (None: it hadn't).
    fn typing(keys: &[KeyEvent]) -> (String, String, Option<Typed>) {
        let mut answer = String::new();
        let mut shown = String::new();
        for &k in keys {
            match type_key(&mut answer, k) {
                Typed::Echo(echo) => shown += &echo,
                end => return (answer, shown, Some(end)),
            }
        }
        (answer, shown, None)
    }

    #[test]
    fn each_character_shows_as_a_star_and_enter_ends_it() {
        let mut keys = chars("hunter2");
        keys.push(key(KeyCode::Enter));
        assert_eq!(
            typing(&keys),
            ("hunter2".into(), "*******".into(), Some(Typed::Done))
        );
    }

    #[test]
    fn backspace_takes_back_a_character_and_its_star() {
        let mut keys = chars("ab");
        keys.push(key(KeyCode::Backspace));
        keys.extend(chars("c"));
        assert_eq!(typing(&keys), ("ac".into(), "**\x08 \x08*".into(), None));
    }

    #[test]
    fn backspace_with_nothing_typed_leaves_the_prompt_alone() {
        assert_eq!(
            typing(&[key(KeyCode::Backspace)]),
            (String::new(), String::new(), None)
        );
    }

    #[test]
    fn ctrl_u_clears_what_was_typed() {
        let mut keys = chars("abc");
        keys.push(press(KeyCode::Char('u'), KeyModifiers::CONTROL));
        assert_eq!(
            typing(&keys),
            (String::new(), format!("***{}", "\x08 \x08".repeat(3)), None)
        );
    }

    #[test]
    fn ctrl_c_cancels_and_ctrl_d_does_only_before_anything_is_typed() {
        let ctrl = |c| press(KeyCode::Char(c), KeyModifiers::CONTROL);
        assert_eq!(typing(&[ctrl('c')]).2, Some(Typed::Cancelled));
        assert_eq!(typing(&[ctrl('d')]).2, Some(Typed::Cancelled));
        let mut keys = chars("a");
        keys.push(ctrl('d'));
        assert_eq!(typing(&keys), ("a".into(), "*".into(), None));
    }

    #[test]
    fn characters_from_shift_altgr_and_beyond_ascii_are_kept() {
        // Windows reports AltGr as Ctrl+Alt: a German keyboard types @ with it.
        let keys = [
            press(KeyCode::Char('A'), KeyModifiers::SHIFT),
            press(
                KeyCode::Char('@'),
                KeyModifiers::CONTROL | KeyModifiers::ALT,
            ),
            key(KeyCode::Char('é')),
        ];
        assert_eq!(typing(&keys), ("A@é".into(), "***".into(), None));
    }

    #[test]
    fn releases_and_keys_that_type_nothing_change_nothing() {
        let keys = [
            KeyEvent::new_with_kind(
                KeyCode::Char('a'),
                KeyModifiers::NONE,
                KeyEventKind::Release,
            ),
            key(KeyCode::Tab),
            key(KeyCode::Esc),
            key(KeyCode::Left),
            press(KeyCode::Char('w'), KeyModifiers::CONTROL),
        ];
        assert_eq!(typing(&keys), (String::new(), String::new(), None));
    }
}
