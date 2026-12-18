// What each pairing symbol is called, apart from SasDisplay so the command-line app can say the same
// names without React: its catalog extracts this file too, and takes core's translations of it
// (docs/cli.md, "Localization"). A .tsx for the Lingui macro (scripts/vite-lingui.mjs).

import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";

/**
 * What each symbol is called, keyed by the symbol so it cannot silently drift out of step with
 * the alphabet's order (which is a wire format and must never move).
 *
 * One rule for translators: within a language these must stay mutually distinct, or verbal
 * comparison breaks in that language alone, which is the kind of bug nobody catches.
 */
export const SAS_EMOJI_NAMES: Record<string, MessageDescriptor> = {
	"🐶": msg`Dog`,
	"🐱": msg`Cat`,
	"🦁": msg`Lion`,
	"🐎": msg`Horse`,
	"🦄": msg`Unicorn`,
	"🐷": msg`Pig`,
	"🐘": msg`Elephant`,
	"🐰": msg`Rabbit`,
	"🐼": msg`Panda`,
	"🐓": msg`Rooster`,
	"🐧": msg`Penguin`,
	"🐢": msg`Turtle`,
	"🐟": msg`Fish`,
	"🐙": msg`Octopus`,
	"🦋": msg`Butterfly`,
	"🌷": msg`Flower`,
	"🌳": msg`Tree`,
	"🌵": msg`Cactus`,
	"🍄": msg`Mushroom`,
	"🌏": msg`Globe`,
	"🌙": msg`Moon`,
	"☁️": msg`Cloud`,
	"🔥": msg`Fire`,
	"🍌": msg`Banana`,
	"🍎": msg`Apple`,
	"🍓": msg`Strawberry`,
	"🌽": msg`Corn`,
	"🍕": msg`Pizza`,
	"🎂": msg`Cake`,
	"❤️": msg`Heart`,
	"🙂": msg`Smiley`,
	"🤖": msg`Robot`,
	"🎩": msg`Hat`,
	"👓": msg`Glasses`,
	"🔧": msg`Spanner`,
	"🎅": msg`Santa`,
	"👍": msg`Thumbs up`,
	"☂️": msg`Umbrella`,
	"⌛": msg`Hourglass`,
	"⏰": msg`Clock`,
	"🎁": msg`Gift`,
	"💡": msg`Light bulb`,
	"📖": msg`Book`,
	"✏️": msg`Pencil`,
	"📎": msg`Paperclip`,
	"✂️": msg`Scissors`,
	"🔒": msg`Lock`,
	"🔑": msg`Key`,
	"🔨": msg`Hammer`,
	"☎️": msg`Telephone`,
	"🏁": msg`Flag`,
	"🚂": msg`Train`,
	"🚲": msg`Bicycle`,
	"✈️": msg`Aeroplane`,
	"🚀": msg`Rocket`,
	"🏆": msg`Trophy`,
	"⚽": msg`Ball`,
	"🎸": msg`Guitar`,
	"🎺": msg`Trumpet`,
	"🔔": msg`Bell`,
	"⚓": msg`Anchor`,
	"🎧": msg`Headphones`,
	"📁": msg`Folder`,
	"📌": msg`Pin`,
};
