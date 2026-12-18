// The pairing SAS, as the user compares it. One component for both ends of the ceremony, so the
// inviter and the joiner cannot drift into showing the same bits differently.
//
// Emoji lead, because a row of distinct pictures is faster and more reliable to compare than
// twelve digits, and much harder to accept a near-miss on. Names sit under each one: the same
// codepoint is DRAWN differently on every platform, so what is really being compared is the
// concept, and the name is what makes it sayable out loud and readable by a screen reader.
//
// The digits stay, quietly, underneath. Comparison happens between TWO devices, and the other one
// may be a released version that only has digits. Without them there would be nothing to compare
// against and the user's options would be to guess or give up. Drop that row once no supported
// version is digits-only. See @core/sync/pairing-sas.

import { Trans, useLingui } from "@lingui/react/macro";
import { SAS_EMOJI } from "../../sync/sas-emoji";
import { SAS_EMOJI_NAMES } from "./sas-emoji-names";

interface SasDisplayProps {
	/** The 12-digit form. Always present. */
	digits: string;
	/** Seven indices into the emoji alphabet. Absent from a peer that predates the emoji SAS. */
	emoji?: number[];
	/** Larger type, for the full-screen joiner view rather than a modal. */
	large?: boolean;
}

export function SasDisplay({ digits, emoji, large }: SasDisplayProps) {
	const { i18n } = useLingui();
	const indices = emoji ?? [];
	const symbols = indices.flatMap((i) => {
		const char = SAS_EMOJI[i];
		const name = char === undefined ? undefined : SAS_EMOJI_NAMES[char];
		return char !== undefined && name !== undefined ? [{ char, name }] : [];
	});
	// An index we have no symbol for can only come from a peer on a newer alphabet, and showing a
	// gap where it has a picture would read as a mismatch. Fall back to digits for the whole row
	// rather than displaying something the other device cannot be compared against.
	const renderable = symbols.length > 0 && symbols.length === indices.length;

	if (!renderable) {
		return <p className="text-center font-mono text-3xl tracking-[0.2em] tabular-nums">{digits}</p>;
	}

	return (
		<div className="space-y-3">
			<div className="flex flex-wrap justify-center gap-x-4 gap-y-3">
				{symbols.map(({ char, name }, i) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: fixed-length positional list, and one symbol can legitimately repeat
					<div key={`${i}-${char}`} className="flex flex-col items-center gap-0.5 w-14">
						<span className={large ? "text-4xl" : "text-3xl"} aria-hidden="true">
							{char}
						</span>
						<span className="text-[0.65rem] leading-tight text-muted-foreground text-center">
							{i18n._(name)}
						</span>
					</div>
				))}
			</div>
			{/* The fallback rail, for another device that has not updated yet. */}
			<p className="text-center text-[0.65rem] text-muted-foreground">
				<Trans>Older version on the other device? Compare this instead:</Trans>{" "}
				<span className="font-mono tabular-nums">{digits}</span>
			</p>
		</div>
	);
}
