//! The interactive picker: a list to choose from, filtered as you type, drawn as `vp` (Vite+) draws
//! its command menu. The same list is the command menu (`bramble` on its own) and the question a
//! command asks when it is missing an argument. See docs/cli.md, "Interactive mode".
//!
//! `State` is the whole behaviour, with no terminal in it, so it is tested on its own; `run` only
//! reads keys and draws.

use std::io::{self, Write};

pub use crate::protocol::Choice;
use crate::{columns, header, i18n::tr};
use crossterm::{
    cursor,
    event::{self, Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers},
    queue,
    style::Print,
    terminal::{self, ClearType},
};

/// Rows an inline picker shows at once; the list scrolls past them.
pub const ROWS: usize = 10;

/// How a picker looks and where it draws.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Look {
    /// The hint after the prompt: what the keys do, Enter's part included.
    pub hint: &'static str,
    /// As `vp`'s command menu: the whole screen under the header, gone once chosen, with the
    /// detail only beside the selected row. Otherwise inline, with every row's detail beside it.
    pub menu: bool,
}

/// A question a command asks: which entry, which vault, which field.
pub const LIST: Look = Look {
    hint: crate::en!("(↑/↓, Enter to choose, type to search)"),
    menu: false,
};

/// The command menu.
pub const MENU: Look = Look {
    hint: crate::en!("(↑/↓, Enter to run, type to search)"),
    menu: true,
};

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
    /// How many rows show at once.
    pub rows: usize,
    /// As `vp`'s command menu matches: the start of a name or of one of its words, not fuzzily.
    prefix: bool,
}

/// How well `query` starts `text` or one of its words, ignoring case: 2 for the whole text, 1 for
/// a later word, None otherwise.
pub fn prefix_score(query: &str, text: &str) -> Option<i64> {
    let (query, text) = (query.to_lowercase(), text.to_lowercase());
    if text.starts_with(&query) {
        return Some(2);
    }
    text.split_whitespace()
        .any(|word| word.starts_with(&query))
        .then_some(1)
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
        Self::with_rows(choices, ROWS)
    }

    /// The command menu's list: `rows` at once, matched by `prefix_score`.
    pub fn menu(choices: Vec<Choice>, rows: usize) -> Self {
        Self::build(choices, rows, true)
    }

    fn with_rows(choices: Vec<Choice>, rows: usize) -> Self {
        Self::build(choices, rows, false)
    }

    fn build(choices: Vec<Choice>, rows: usize, prefix: bool) -> Self {
        let mut state = State {
            choices,
            query: String::new(),
            matches: vec![],
            selected: 0,
            top: 0,
            rows: rows.max(1),
            prefix,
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
                let names = std::iter::once(&c.label).chain(&c.keywords);
                if self.prefix {
                    let best = names.filter_map(|n| prefix_score(&self.query, n)).max();
                    return best.map(|s| (s, i));
                }
                let name = names.filter_map(|word| score(&self.query, word)).max();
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
        } else if self.selected >= self.top + self.rows {
            self.top = self.selected + 1 - self.rows;
        }
    }

    pub fn key(&mut self, key: Key) -> Step {
        match key {
            Key::Up => self.move_by(-1),
            Key::Down => self.move_by(1),
            Key::PageUp => self.move_by(-(self.rows as isize)),
            Key::PageDown => self.move_by(self.rows as isize),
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
            .take(self.rows)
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
    columns::fit(text, width)
}

/// The lines of one frame, styled, without line ends: the prompt with what was typed, a blank
/// line, the rows, and "↑ more" or "↓ more" where the list goes on past them.
pub fn frame(prompt: &str, state: &State, look: Look, width: usize) -> Vec<String> {
    let hint = format!("{prompt} {}: ", tr(look.hint));
    let mut lines = vec![fit(&format!("{hint}{}", state.query), width), String::new()];
    if state.matches.is_empty() {
        lines.push(header::dim(&format!("  {}", tr("No matches"))));
        return lines;
    }
    if state.top > 0 {
        lines.push(header::dim(&format!("  {}", tr("↑ more"))));
    }
    let label_width = state
        .window()
        .map(|(c, _)| columns::width(&c.label))
        .max()
        .unwrap_or(0)
        .min(32);
    for (choice, selected) in state.window() {
        let pointer = header::dim(if selected { "  › " } else { "    " });
        let room = width.saturating_sub(4);
        let row = if look.menu {
            // vp: the name alone, and "name: what it does" for the selected one.
            if selected && !choice.detail.is_empty() {
                let label = fit(&format!("{}:", choice.label), room);
                let left = room.saturating_sub(columns::width(&label) + 1);
                let detail = fit(&choice.detail, left);
                format!(
                    "{}{}",
                    header::accent(&label),
                    header::dim(&format!(" {detail}"))
                )
            } else if selected {
                header::accent(&fit(&choice.label, room))
            } else {
                fit(&choice.label, room)
            }
        } else {
            let label = fit(&choice.label, label_width.min(room));
            let left = room.saturating_sub(label_width + 2);
            let (label, detail) = if choice.detail.is_empty() || left == 0 {
                (label, String::new())
            } else {
                let detail = header::dim(&format!("  {}", fit(&choice.detail, left)));
                (columns::pad(&label, label_width), detail)
            };
            let label = if selected {
                header::accent(&label)
            } else {
                label
            };
            format!("{label}{detail}")
        };
        lines.push(format!("{pointer}{row}"));
    }
    if state.matches.len() > state.top + state.rows {
        lines.push(header::dim(&format!("  {}", tr("↓ more"))));
    }
    lines
}

fn width() -> usize {
    // 80 where the terminal reports no width (some report 0), and never narrower than 20.
    terminal::size()
        .ok()
        .filter(|(w, _)| *w > 0)
        .map_or(80, |(w, _)| w as usize)
        .max(20)
}

/// Rows the command menu has room for: the screen less the header, prompt and hints.
fn menu_rows() -> usize {
    let height = terminal::size()
        .ok()
        .filter(|(_, h)| *h > 0)
        .map_or(24, |(_, h)| h as usize);
    height.saturating_sub(6).clamp(3, 20)
}

/// Shows the picker on the terminal (standard error) and returns the chosen value, or None when
/// cancelled with Ctrl+C. Restores the terminal either way.
///
/// Inline, a chosen row stays on as "prompt: label", and the command goes on below it. The menu
/// draws on the alternate screen under `banner`, as `vp` does, and leaves nothing behind.
pub fn run(
    prompt: &str,
    choices: Vec<Choice>,
    look: Look,
    banner: &str,
) -> io::Result<Option<Choice>> {
    let mut out = io::stderr();
    let mut state = if look.menu {
        State::menu(choices, menu_rows())
    } else {
        State::new(choices)
    };
    terminal::enable_raw_mode()?;
    let result = (|| -> io::Result<Option<Choice>> {
        if look.menu {
            queue!(out, terminal::EnterAlternateScreen)?;
        }
        queue!(out, cursor::Hide)?;
        let mut drawn = 0usize;
        loop {
            if look.menu {
                queue!(
                    out,
                    cursor::MoveTo(0, 0),
                    terminal::Clear(ClearType::All),
                    Print(banner),
                    Print("\r\n\r\n")
                )?;
            } else {
                if drawn > 0 {
                    queue!(out, cursor::MoveUp(drawn as u16))?;
                }
                queue!(
                    out,
                    cursor::MoveToColumn(0),
                    terminal::Clear(ClearType::FromCursorDown)
                )?;
            }
            let lines = frame(prompt, &state, look, width());
            for line in &lines {
                queue!(out, Print(line), Print("\r\n"))?;
            }
            drawn = lines.len();
            out.flush()?;
            let Event::Key(key) = event::read()? else {
                continue;
            };
            let Some(key) = to_key(key) else { continue };
            let step = state.key(key);
            if step == Step::Continue {
                continue;
            }
            if look.menu {
                queue!(out, terminal::LeaveAlternateScreen)?;
            } else {
                queue!(
                    out,
                    cursor::MoveUp(drawn as u16),
                    cursor::MoveToColumn(0),
                    terminal::Clear(ClearType::FromCursorDown)
                )?;
            }
            let Step::Chosen(i) = step else {
                return Ok(None);
            };
            let choice = state.choice(i).clone();
            if !look.menu {
                queue!(
                    out,
                    Print(format!("{prompt}: ")),
                    Print(header::accent(&choice.label)),
                    Print("\r\n")
                )?;
            }
            return Ok(Some(choice));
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
                ..Default::default()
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

    /// A frame as it reads, without its colours.
    fn plain(lines: Vec<String>) -> Vec<String> {
        lines
            .into_iter()
            .map(|l| {
                let mut out = String::new();
                let mut chars = l.chars();
                while let Some(c) = chars.next() {
                    if c == '\u{1b}' {
                        chars.by_ref().find(|c| c.is_ascii_alphabetic());
                    } else {
                        out.push(c);
                    }
                }
                out
            })
            .collect()
    }

    #[test]
    fn the_menu_shows_what_the_selected_command_does_and_only_that_one() {
        let rows = choices(&[
            ("get", "Print a password"),
            ("list", "List entries"),
            ("lock", "Lock now"),
        ]);
        let mut s = State::menu(rows, 2);
        let shown = plain(frame("Select a command", &s, MENU, 80));
        assert_eq!(
            shown,
            [
                "Select a command (↑/↓, Enter to run, type to search): ",
                "",
                "  › get: Print a password",
                "    list",
                "  ↓ more",
            ]
        );
        s.key(Key::Down);
        s.key(Key::Down);
        let shown = plain(frame("Select a command", &s, MENU, 80));
        assert_eq!(shown[2..], ["  ↑ more", "    list", "  › lock: Lock now"]);
    }

    #[test]
    fn a_question_shows_every_row_with_its_detail() {
        let s = State::new(choices(&[("GitHub", "me@example.com"), ("Bank", "")]));
        let shown = plain(frame("Select an entry", &s, LIST, 80));
        assert_eq!(
            shown,
            [
                "Select an entry (↑/↓, Enter to choose, type to search): ",
                "",
                "  › GitHub  me@example.com",
                "    Bank",
            ]
        );
        let mut s = State::new(choices(&[("a", "")]));
        s.key(Key::Char('z'));
        assert_eq!(plain(frame("Pick", &s, LIST, 80))[2], "  No matches");
    }

    #[test]
    fn long_text_is_cut_to_the_width() {
        assert_eq!(fit("abcdef", 4), "abc…");
        assert_eq!(fit("abc", 4), "abc");
    }
}
