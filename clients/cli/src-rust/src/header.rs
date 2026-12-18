//! The interactive mode's look, after `vp` (Vite+): a header line in a gradient of Bramble's pink
//! over the command menu, the pickers and `--help`, and the same pink for the row that is chosen.
//! The colours are Old rose from packages/theme/theme.css, the tint the apps use when no vault
//! colour applies.
//!
//! Plain text when NO_COLOR is set or TERM is unset or `dumb`; the nearest of 256 colours where the
//! terminal doesn't say it takes 24-bit colour.

use crossterm::style::{Attribute, Color, Stylize};

/// OKLCH (lightness 0..1, chroma, hue in degrees) to 8-bit sRGB, as CSS defines it.
pub fn oklch(l: f64, c: f64, h: f64) -> (u8, u8, u8) {
    let (a, b) = (c * h.to_radians().cos(), c * h.to_radians().sin());
    let l_ = (l + 0.396_337_777_4 * a + 0.215_803_757_3 * b).powi(3);
    let m_ = (l - 0.105_561_345_8 * a - 0.063_854_172_8 * b).powi(3);
    let s_ = (l - 0.089_484_177_5 * a - 1.291_485_548 * b).powi(3);
    let linear = [
        4.076_741_662_1 * l_ - 3.307_711_591_3 * m_ + 0.230_969_929_2 * s_,
        -1.268_438_004_6 * l_ + 2.609_757_401_1 * m_ - 0.341_319_396_5 * s_,
        -0.004_196_086_3 * l_ - 0.703_418_614_7 * m_ + 1.707_614_701 * s_,
    ];
    let encode = |x: f64| {
        let x = x.clamp(0.0, 1.0);
        let v = if x <= 0.003_130_8 {
            12.92 * x
        } else {
            1.055 * x.powf(1.0 / 2.4) - 0.055
        };
        (v * 255.0).round() as u8
    };
    (encode(linear[0]), encode(linear[1]), encode(linear[2]))
}

/// Where the gradient starts: a deeper rose, readable on a dark terminal.
pub const START: (f64, f64, f64) = (0.64, 0.14, 0.0);
/// Where it ends: Old rose itself, `oklch(82% 0.075 12)`.
pub const END: (f64, f64, f64) = (0.82, 0.075, 12.0);

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Palette {
    None,
    Ansi256,
    TrueColor,
}

pub fn palette() -> Palette {
    if std::env::var_os("NO_COLOR").is_some_and(|v| !v.is_empty()) {
        return Palette::None;
    }
    // As clap decides for `--help`, so the menu and the help agree: a terminal says what it is.
    #[cfg(unix)]
    if matches!(std::env::var("TERM").as_deref(), Err(_) | Ok("dumb")) {
        return Palette::None;
    }
    match std::env::var("COLORTERM").as_deref() {
        Ok("truecolor") | Ok("24bit") => Palette::TrueColor,
        _ => Palette::Ansi256,
    }
}

/// The nearest colour in the 6x6x6 cube of the 256-colour palette, whose levels aren't evenly
/// spaced.
pub fn ansi256((r, g, b): (u8, u8, u8)) -> u8 {
    const LEVELS: [u8; 6] = [0, 95, 135, 175, 215, 255];
    let step = |v: u8| {
        (0..6u8)
            .min_by_key(|&i| (LEVELS[i as usize] as i16 - v as i16).abs())
            .unwrap_or(0)
    };
    16 + 36 * step(r) + 6 * step(g) + step(b)
}

fn color(rgb: (u8, u8, u8), palette: Palette) -> Option<Color> {
    match palette {
        Palette::None => None,
        Palette::TrueColor => Some(Color::Rgb {
            r: rgb.0,
            g: rgb.1,
            b: rgb.2,
        }),
        Palette::Ansi256 => Some(Color::AnsiValue(ansi256(rgb))),
    }
}

/// The colour `t` of the way along the gradient (0 to 1), blended in OKLCH so it stays a rose
/// throughout instead of going muddy halfway.
pub fn at(t: f64) -> (u8, u8, u8) {
    let mix = |a: f64, b: f64| a + (b - a) * t;
    oklch(
        mix(START.0, END.0),
        mix(START.1, END.1),
        mix(START.2, END.2),
    )
}

/// What the header says after the name (translated where it shows).
pub const TAGLINE: &str = crate::en!("The password manager you own.");

/// "Bramble" in bold, in the gradient's first shade, then the tagline running through the rest of
/// it to Old rose, one shade per character: `vp`'s header, in our pink.
pub fn banner(palette: Palette) -> String {
    let word = "Bramble";
    let rest = format!(" - {}", crate::i18n::tr(TAGLINE));
    if palette == Palette::None {
        return format!("{word}{rest}");
    }
    let paint = |ch: char, t: f64| match color(at(t), palette) {
        Some(c) => ch
            .to_string()
            .with(c)
            .attribute(Attribute::Bold)
            .to_string(),
        None => ch.to_string(),
    };
    let mut out: String = word.chars().map(|ch| paint(ch, 0.0)).collect();
    let n = (rest.chars().count() as f64 - 1.0).max(1.0);
    for (i, ch) in rest.chars().enumerate() {
        out += &paint(ch, i as f64 / n);
    }
    out
}

/// The chosen row, in Old rose.
pub fn accent(text: &str) -> String {
    match color(at(1.0), palette()) {
        Some(c) => text.with(c).attribute(Attribute::Bold).to_string(),
        None => text.to_string(),
    }
}

/// The pointer, the hint and the detail beside a label: grey, as `vp` shows them.
pub fn dim(text: &str) -> String {
    if palette() == Palette::None || text.is_empty() {
        return text.to_string();
    }
    text.attribute(Attribute::Dim).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn old_rose_converts_as_css_does() {
        // oklch(82% 0.075 12) is #f0b1b7; its deep shade oklch(43% 0.109 12) is #803240.
        assert_eq!(oklch(0.82, 0.075, 12.0), (240, 177, 183));
        assert_eq!(oklch(0.43, 0.10875, 12.0), (128, 50, 64));
    }

    #[test]
    fn the_gradient_runs_from_the_deeper_rose_to_old_rose() {
        assert_eq!(at(0.0), (206, 100, 137));
        assert_eq!(at(1.0), (240, 177, 183));
        let mid = at(0.5);
        assert!(
            mid.0 > 206 && mid.0 < 240 && mid.1 > 100 && mid.1 < 177,
            "{mid:?}"
        );
    }

    #[test]
    fn the_banner_is_plain_without_colour_and_runs_the_gradient_with_it() {
        assert_eq!(
            banner(Palette::None),
            "Bramble - The password manager you own."
        );
        let colored = banner(Palette::TrueColor);
        let shades = colored.matches("38;2;").count();
        assert_eq!(shades, "Bramble - The password manager you own.".len());
        // The name in the first shade, the line ending in Old rose.
        assert!(
            colored.starts_with("\u{1b}[38;2;206;100;137m"),
            "{colored:?}"
        );
        assert!(colored.contains("38;2;240;177;183"));
        assert_eq!(ansi256((240, 177, 183)), 217);
    }
}
