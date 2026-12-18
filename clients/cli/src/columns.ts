// How wide text is on a terminal, for lining up columns: Korean and Chinese characters take two
// cells, and the marks Bengali writes its vowels with take none, so `.length` misaligns both.

/** What a terminal draws in two cells: Hangul, Chinese characters, kana, and the full-width forms. */
const WIDE =
	/[\p{Script=Hangul}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f\uff01-\uff60\uffe0-\uffe6]/u;
/** Combining marks (Bengali's vowel signs) and invisible format characters: no cell of their own. */
const ZERO = /[\p{M}\p{Cf}]/u;

/** The terminal cells `text` takes. */
export function columns(text: string): number {
	let n = 0;
	for (const ch of text) n += ZERO.test(ch) ? 0 : WIDE.test(ch) ? 2 : 1;
	return n;
}

/** `text` padded with spaces to `width` cells. */
export function padEnd(text: string, width: number): string {
	return text + " ".repeat(Math.max(0, width - columns(text)));
}
