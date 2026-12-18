//! The interactive picker: a list to choose from, filtered as you type, as `vp` (Vite+) shows one
//! when a command is missing an argument. See docs/cli.md, "Interactive mode".
//!
//! `State` is the whole behaviour, with no terminal in it, so it is tested on its own; `run` only
//! reads keys and draws.

use std::io::{self, Write};

use super::header;
pub use crate::protocol::Choice;
use crossterm::{
    cursor,
    event::{self, Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers},
    queue,
    style::{Attribute, Print, SetAttribute},
    terminal::{self, ClearType},
};

/// Rows shown at once; the list scrolls past them.
pub const ROWS: usize = 10;

#[derive(Debug, PartialEq)]
pub enum Key {
    Up,
    Down,
    PageUp,
    PageDown,
    Enter,
    Escape,
    Backspace,
    Cancel,
    Char(char),
}

#[derive(Debug, PartialEq)]
pub enum Step {
    Continue,
    Chosen(usize),
    Cancelled,
}

pub struct State {
    choices: Vec<Choice>,
    pub query: String,
    /// Indices into `choices` that match the query, best first.
    pub matches: Vec<usize>,
    /// Position in `matches`.
    pub selected: usize,
    /// First position in `matches` shown.
    pub top: usize,
}

/// How well `query` matches `text`, fuzzily: every query character in order, ignoring case. Higher
/// is better; None when it doesn't match. Runs of consecutive characters, a match at the start of a
/// word and an early first match each count for more, as in other fuzzy finders.
pub fn score(query: &str, text: &str) -> Option<i64> {
    if query.is_empty() {
        return Some(0);
    }
    let text: Vec<char> = text.chars().flat_map(char::to_lowercase).collect();
    let mut total = 0i64;
    let mut at = 0usize;
    let mut previous: Option<usize> = None;
    for q in query.chars().flat_map(char::to_lowercase) {
        let found = (at..text.len()).find(|&i| text[i] == q)?;
        let word_start = found == 0 || !text[found - 1].is_alphanumeric();
        total += 1;
        if previous == Some(found.wrapping_sub(1)) {
            total += 5;
        }
        if word_start {
            total += 3;
        }
        if previous.is_none() {
            total -= found.min(10) as i64;
        }
        previous = Some(found);
        at = found + 1;
    }
    Some(total)
}

impl State {
    pub fn new(choices: Vec<Choice>) -> Self {
        let mut state = State {
            choices,
            query: String::new(),
            matches: vec![],
            selected: 0,
            top: 0,
        };
        state.refilter();
        state
    }

    pub fn choice(&self, index: usize) -> &Choice {
        &self.choices[index]
    }

    fn refilter(&mut self) {
        let mut scored: Vec<(i64, usize)> = self
            .choices
            .iter()
            .enumerate()
            .filter_map(|(i, c)| {
                let name = score(&self.query, &c.label);
                let all = score(&self.query, &format!("{} {}", c.label, c.detail));
                // The label counts for more than the detail beside it.
                name.map(|s| s + 10).or(all).map(|s| (s, i))
            })
            .collect();
        // Best first; equal scores keep the order they came in.
        scored.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
        self.matches = scored.into_iter().map(|(_, i)| i).collect();
        self.selected = 0;
        self.top = 0;
    }

    fn move_by(&mut self, delta: isize) {
        if self.matches.is_empty() {
            return;
        }
        let last = self.matches.len() - 1;
        self.selected = (self.selected as isize + delta).clamp(0, last as isize) as usize;
        if self.selected < self.top {
            self.top = self.selected;
        } else if self.selected >= self.top + ROWS {
            self.top = self.selected + 1 - ROWS;
        }
    }

    pub fn key(&mut self, key: Key) -> Step {
        match key {
            Key::Up => self.move_by(-1),
            Key::Down => self.move_by(1),
            Key::PageUp => self.move_by(-(ROWS as isize)),
            Key::PageDown => self.move_by(ROWS as isize),
            Key::Enter => {
                if let Some(&i) = self.matches.get(self.selected) {
                    return Step::Chosen(i);
                }
            }
            Key::Escape => {
                if !self.query.is_empty() {
                    self.query.clear();
                    self.refilter();
                }
            }
            Key::Backspace => {
                if self.query.pop().is_some() {
                    self.refilter();
                }
            }
            Key::Cancel => return Step::Cancelled,
            Key::Char(c) => {
                self.query.push(c);
                self.refilter();
            }
        }
        Step::Continue
    }

    /// The matches on screen now, with whether each is the selected one.
    pub fn window(&self) -> impl Iterator<Item = (&Choice, bool)> {
        self.matches
            .iter()
            .enumerate()
            .skip(self.top)
            .take(ROWS)
            .map(|(pos, &i)| (&self.choices[i], pos == self.selected))
    }
}

fn to_key(event: KeyEvent) -> Option<Key> {
    if event.kind != KeyEventKind::Press {
        return None;
    }
    let ctrl = event.modifiers.contains(KeyModifiers::CONTROL);
    Some(match event.code {
        KeyCode::Char('c') if ctrl => Key::Cancel,
        KeyCode::Char('p') if ctrl => Key::Up,
        KeyCode::Char('n') if ctrl => Key::Down,
        KeyCode::Char(c) if !ctrl => Key::Char(c),
        KeyCode::Up => Key::Up,
        KeyCode::Down | KeyCode::Tab => Key::Down,
        KeyCode::BackTab => Key::Up,
        KeyCode::PageUp => Key::PageUp,
        KeyCode::PageDown => Key::PageDown,
        KeyCode::Enter => Key::Enter,
        KeyCode::Esc => Key::Escape,
        KeyCode::Backspace => Key::Backspace,
        _ => return None,
    })
}

/// Cut to fit the terminal, so no line wraps and throws the redraw off.
fn fit(text: &str, width: usize) -> String {
    if text.chars().count() <= width {
        return text.to_string();
    }
    let mut cut: String = text.chars().take(width.saturating_sub(1)).collect();
    cut.push('…');
    cut
}

fn draw(out: &mut impl Write, prompt: &str, state: &State, width: usize) -> io::Result<usize> {
    let head = format!("{prompt} (↑/↓, Enter to choose, type to search): ");
    queue!(
        out,
        Print(fit(&format!("{head}{}", state.query), width)),
        Print("\r\n\r\n")
    )?;
    let mut lines = 2;
    let label_width = state
        .window()
        .map(|(c, _)| c.label.chars().count())
        .max()
        .unwrap_or(0)
        .min(32);
    if state.matches.is_empty() {
        queue!(out, Print("  No matches\r\n"))?;
        lines += 1;
    }
    for (choice, selected) in state.window() {
        let label = format!(
            "{:width$}",
            fit(&choice.label, label_width),
            width = label_width
        );
        let row = fit(
            &format!(
                "  {} {label}  {}",
                if selected { "›" } else { " " },
                choice.detail
            ),
            width,
        );
        if selected {
            queue!(out, Print(header::accent(&row)), Print("\r\n"))?;
        } else {
            queue!(
                out,
                Print(header::dim_after(&row, label_width + 4)),
                Print("\r\n")
            )?;
        }
        lines += 1;
    }
    let hidden = state.matches.len().saturating_sub(state.top + ROWS);
    if hidden > 0 {
        queue!(
            out,
            SetAttribute(Attribute::Dim),
            Print(format!("  … {hidden} more\r\n")),
            SetAttribute(Attribute::Reset)
        )?;
        lines += 1;
    }
    Ok(lines)
}

/// Shows the picker on the terminal (standard error) and returns the chosen value, or None when
/// cancelled with Ctrl+C. Restores the terminal either way.
pub fn run(prompt: &str, choices: Vec<Choice>) -> io::Result<Option<Choice>> {
    let mut out = io::stderr();
    let mut state = State::new(choices);
    terminal::enable_raw_mode()?;
    let result = (|| -> io::Result<Option<Choice>> {
        queue!(out, cursor::Hide)?;
        let mut drawn = 0usize;
        loop {
            // 80 where the terminal reports no width (some report 0), and never narrower than 20.
            let width = terminal::size()
                .ok()
                .filter(|(w, _)| *w > 0)
                .map_or(80, |(w, _)| w as usize)
                .max(20);
            if drawn > 0 {
                queue!(out, cursor::MoveUp(drawn as u16))?;
            }
            queue!(
                out,
                cursor::MoveToColumn(0),
                terminal::Clear(ClearType::FromCursorDown)
            )?;
            drawn = draw(&mut out, prompt, &state, width)?;
            out.flush()?;
            let Event::Key(key) = event::read()? else {
                continue;
            };
            let Some(key) = to_key(key) else { continue };
            match state.key(key) {
                Step::Continue => {}
                step => {
                    queue!(
                        out,
                        cursor::MoveUp(drawn as u16),
                        cursor::MoveToColumn(0),
                        terminal::Clear(ClearType::FromCursorDown)
                    )?;
                    return Ok(match step {
                        Step::Chosen(i) => {
                            let choice = state.choice(i).clone();
                            queue!(
                                out,
                                Print(format!("{prompt}: ")),
                                Print(header::accent(&choice.label)),
                                Print("\r\n")
                            )?;
                            Some(choice)
                        }
                        _ => None,
                    });
                }
            }
        }
    })();
    let _ = queue!(out, cursor::Show);
    let _ = out.flush();
    terminal::disable_raw_mode()?;
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn choices(labels: &[(&str, &str)]) -> Vec<Choice> {
        labels
            .iter()
            .map(|(l, d)| Choice {
                label: l.to_string(),
                detail: d.to_string(),
                value: l.to_lowercase(),
            })
            .collect()
    }

    fn shown(state: &State) -> Vec<&str> {
        state
            .matches
            .iter()
            .map(|&i| state.choice(i).label.as_str())
            .collect()
    }

    #[test]
    fn fuzzy_matching_takes_characters_in_order_ignoring_case() {
        assert!(score("ghb", "GitHub").is_some());
        assert!(score("hg", "GitHub").is_none());
        assert!(score("", "anything").is_some());
        // A match at the start of a word, in a run, beats one buried mid-word.
        assert!(score("git", "GitHub").unwrap() > score("git", "Digital").unwrap());
    }

    #[test]
    fn typing_filters_and_ranks_names_above_details() {
        let mut s = State::new(choices(&[
            ("Bank", "me@git.example"),
            ("GitHub", "me@example.com"),
            ("GitLab", ""),
        ]));
        for c in "git".chars() {
            s.key(Key::Char(c));
        }
        assert_eq!(shown(&s), ["GitHub", "GitLab", "Bank"]);
        s.key(Key::Char('h'));
        assert_eq!(shown(&s), ["GitHub"]);
        s.key(Key::Backspace);
        assert_eq!(shown(&s).len(), 3);
        s.key(Key::Escape);
        assert_eq!(s.query, "");
    }

    #[test]
    fn arrows_move_within_the_list_and_enter_chooses() {
        let mut s = State::new(choices(&[("a", ""), ("b", ""), ("c", "")]));
        s.key(Key::Up);
        assert_eq!(s.selected, 0, "stays at the top");
        s.key(Key::Down);
        s.key(Key::Down);
        s.key(Key::Down);
        assert_eq!(s.key(Key::Enter), Step::Chosen(2));
        assert_eq!(s.key(Key::Cancel), Step::Cancelled);
    }

    #[test]
    fn enter_with_nothing_matching_does_nothing() {
        let mut s = State::new(choices(&[("a", "")]));
        s.key(Key::Char('z'));
        assert!(s.matches.is_empty());
        assert_eq!(s.key(Key::Enter), Step::Continue);
    }

    #[test]
    fn a_long_list_scrolls_to_keep_the_selection_shown() {
        let many: Vec<(String, &str)> = (0..25).map(|i| (format!("entry {i:02}"), "")).collect();
        let refs: Vec<(&str, &str)> = many.iter().map(|(l, d)| (l.as_str(), *d)).collect();
        let mut s = State::new(choices(&refs));
        for _ in 0..12 {
            s.key(Key::Down);
        }
        assert_eq!(s.selected, 12);
        assert_eq!(s.top, 12 + 1 - ROWS);
        assert_eq!(s.window().count(), ROWS);
        assert!(s.window().any(|(c, sel)| sel && c.label == "entry 12"));
        s.key(Key::PageDown);
        s.key(Key::PageDown);
        assert_eq!(s.selected, 24);
        s.key(Key::PageUp);
        assert_eq!(s.selected, 14);
    }

    #[test]
    fn keys_map_as_a_terminal_sends_them() {
        let press = |code, modifiers| to_key(KeyEvent::new(code, modifiers));
        assert_eq!(
            press(KeyCode::Char('c'), KeyModifiers::CONTROL),
            Some(Key::Cancel)
        );
        assert_eq!(
            press(KeyCode::Char('c'), KeyModifiers::NONE),
            Some(Key::Char('c'))
        );
        assert_eq!(
            press(KeyCode::Char('n'), KeyModifiers::CONTROL),
            Some(Key::Down)
        );
        assert_eq!(press(KeyCode::F(1), KeyModifiers::NONE), None);
    }

    #[test]
    fn long_text_is_cut_to_the_width() {
        assert_eq!(fit("abcdef", 4), "abc…");
        assert_eq!(fit("abc", 4), "abc");
    }
}
