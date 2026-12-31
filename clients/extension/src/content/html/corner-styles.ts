import { brambleGlyphDataUrl } from "./bramble-glyph-data";
import { themeTokens } from "./theme-tokens";

// Colours reference the --tp-* tokens (./theme-tokens.ts), never literals: the card is drawn in the
// colours Bramble draws with, as the menu is. Its shape is the app's dialog: round, a bold title
// with a close button, filled fields, and a tinted text button beside a black pill.
export const cornerStyles = `
			:host {
				display: block;
				color-scheme: light dark;
			}
${themeTokens(".tp-card")}
			.tp-card {
				background: var(--tp-surface);
				border: 1px solid var(--tp-border);
				border-radius: 24px;
				box-shadow:
					0 25px 50px -12px rgba(0, 0, 0, 0.3),
					0 2px 8px rgba(0, 0, 0, 0.06);
				font-family: system-ui, sans-serif;
				font-size: calc(14px * var(--tp-text-scale, 1));
				/* A long unbroken username wraps rather than running off the card. */
				overflow-wrap: anywhere;
				color: var(--tp-foreground);
				/* Inherited through the shadow boundary, and it beats color: a page could blank the text. */
				-webkit-text-fill-color: currentcolor;
				text-align: start;
				letter-spacing: normal;
				text-transform: none;
				font-style: normal;
				text-indent: 0;
				margin: 0;
				padding: 18px 20px 20px;
				box-sizing: border-box;
				/* Wider for larger text (--tp-text-scale, content/text-scale.ts), short of the window. */
				width: calc(360px * min(var(--tp-text-scale, 1), 1.6));
				max-width: calc(100vw - 24px);
			}
			/* Generic families only, buttons included: a page's own @font-face can claim any font name. */
			button {
				font-family: inherit;
			}
			.tp-head {
				display: flex;
				align-items: flex-start;
				justify-content: space-between;
				gap: 12px;
				margin-bottom: 16px;
			}
			.tp-head-main {
				display: flex;
				align-items: center;
				gap: 12px;
				min-width: 0;
			}
			/* Bramble's glyph in the text's colour, as on the app's unlock screen. */
			.tp-icon {
				flex-shrink: 0;
				width: 38px;
				height: 38px;
				border-radius: 999px;
				background: var(--tp-fill);
				display: flex;
				align-items: center;
				justify-content: center;
				color: var(--tp-foreground);
			}
			.tp-glyph {
				width: 22px;
				height: 22px;
				background: currentColor;
				-webkit-mask: url(${brambleGlyphDataUrl}) center / contain no-repeat;
				mask: url(${brambleGlyphDataUrl}) center / contain no-repeat;
			}
			/* Vault text is generated content, which the page's find and selection don't reach. */
			[data-tp-text]::before {
				content: attr(data-tp-text);
			}
			/* Rows to pick from, as the app's lists: no box around each, a fill under the pointer.
			   They reach into the card's padding so their text lines up with the title. */
			.tp-choices,
			.tp-candidates {
				display: flex;
				flex-direction: column;
				gap: 2px;
				margin: 0 -10px 4px;
			}
			.tp-candidates {
				margin-bottom: 14px;
				max-height: min(calc(240px * var(--tp-text-scale, 1)), 45vh);
				overflow-y: auto;
			}
			.tp-choice,
			.tp-candidate {
				display: flex;
				align-items: center;
				gap: 12px;
				width: 100%;
				box-sizing: border-box;
				padding: 9px 10px;
				background: transparent;
				border: 0;
				border-radius: 14px;
				color: inherit;
				font: inherit;
				text-align: start;
				cursor: pointer;
				transition:
					background 0.1s ease,
					transform 0.05s ease;
			}
			.tp-choice:hover,
			.tp-candidate:hover {
				background: var(--tp-fill);
			}
			/* Its own rule: an engine without :has() drops only this one. */
			.tp-candidate:has(input:checked) {
				background: var(--tp-fill);
			}
			.tp-choice:focus-visible {
				outline: 2px solid var(--tp-ink);
				outline-offset: -2px;
			}
			.tp-choice:active {
				transform: scale(0.99);
			}
			.tp-chevron {
				width: 18px;
				height: 18px;
				margin-inline-start: auto;
				flex-shrink: 0;
				color: var(--tp-muted);
			}
			[dir="rtl"] .tp-chevron {
				transform: scaleX(-1);
			}
			.tp-choice:hover .tp-chevron {
				color: var(--tp-foreground);
			}
			.tp-avatar {
				flex-shrink: 0;
				width: 34px;
				height: 34px;
				border-radius: 999px;
				background: var(--tp-fill);
				display: flex;
				align-items: center;
				justify-content: center;
				font-size: calc(12px * var(--tp-text-scale, 1));
				font-weight: 600;
				letter-spacing: 0.2px;
				color: var(--tp-foreground);
			}
			.tp-choice-text {
				display: flex;
				flex-direction: column;
				min-width: 0;
			}
			.tp-choice-primary {
				font-size: calc(15px * var(--tp-text-scale, 1));
				font-weight: 600;
				white-space: nowrap;
				overflow: hidden;
				text-overflow: ellipsis;
			}
			.tp-choice-sub {
				font-size: calc(13px * var(--tp-text-scale, 1));
				color: var(--tp-muted);
				margin-top: 1px;
				white-space: nowrap;
				overflow: hidden;
				text-overflow: ellipsis;
			}
			.tp-title {
				font-weight: 700;
				font-size: calc(18px * var(--tp-text-scale, 1));
				letter-spacing: -0.01em;
				line-height: 1.25;
			}
			.tp-host {
				color: var(--tp-muted);
				font-size: calc(13px * var(--tp-text-scale, 1));
				margin-top: 2px;
			}
			.tp-note {
				color: var(--tp-muted);
				font-size: calc(14px * var(--tp-text-scale, 1));
				line-height: 1.45;
				margin: 2px 0 6px;
			}
			.tp-close {
				flex-shrink: 0;
				display: flex;
				align-items: center;
				justify-content: center;
				width: 30px;
				height: 30px;
				margin: -4px -6px 0 0;
				padding: 0;
				background: transparent;
				border: 0;
				border-radius: 999px;
				color: var(--tp-muted);
				cursor: pointer;
				font-size: calc(20px * var(--tp-text-scale, 1));
				line-height: 1;
			}
			.tp-close:hover {
				background: var(--tp-fill);
				color: var(--tp-foreground);
			}
			.tp-row {
				display: flex;
				flex-direction: column;
				gap: 6px;
				margin-bottom: 12px;
			}
			.tp-label {
				font-size: calc(13px * var(--tp-text-scale, 1));
				color: var(--tp-muted);
				font-weight: 500;
			}
			/* The app's field: a soft fill inside an edge that clears 3:1, the tint's ring on focus. */
			input.tp-input {
				background: var(--tp-fill);
				border: 1px solid var(--tp-field-border);
				border-radius: 14px;
				color: var(--tp-foreground);
				padding: 10px 14px;
				font: inherit;
				font-size: calc(14px * var(--tp-text-scale, 1));
				outline: none;
				width: 100%;
				box-sizing: border-box;
			}
			input.tp-input:focus {
				border-color: var(--tp-ink);
				box-shadow: inset 0 0 0 1px var(--tp-ink);
			}
			iframe.tp-field {
				display: block;
				width: 100%;
				border: 0;
				margin: 0;
				padding: 0;
				background: transparent;
				color-scheme: light dark;
			}
			iframe.tp-field[hidden] {
				display: none;
			}
			.tp-password-wrap {
				position: relative;
			}
			.tp-password-toggle {
				position: absolute;
				inset-inline-end: 6px;
				top: 50%;
				transform: translateY(-50%);
				background: transparent;
				border: 0;
				color: var(--tp-ink);
				cursor: pointer;
				font-size: calc(12.5px * var(--tp-text-scale, 1));
				font-weight: 500;
				padding: 5px 9px;
				border-radius: 999px;
			}
			.tp-password-toggle:hover {
				background: var(--tp-fill);
			}
			.tp-candidate input[type="radio"] {
				flex-shrink: 0;
				margin: 0 2px;
				accent-color: var(--tp-ink);
			}
			/* The username beside a single account's name on the update card. */
			.tp-dim {
				color: var(--tp-muted);
			}
			/* Spans, not divs: Firefox runs a label's generated text together across divs. */
			.tp-candidate .tp-cand-name {
				display: block;
				font-weight: 600;
				font-size: calc(15px * var(--tp-text-scale, 1));
			}
			.tp-candidate .tp-cand-user {
				display: block;
				color: var(--tp-muted);
				font-size: calc(13px * var(--tp-text-scale, 1));
				margin-top: 1px;
			}
			/* The app's dialog footer: what else there is on the left, then a text button and a pill. */
			/* The keyboard fallback when the card cannot vouch for a click. */
			.tp-hint {
				margin-top: 14px;
				color: var(--tp-muted);
				font-size: calc(12px * var(--tp-text-scale, 1));
			}
			/* What went wrong reads as the card's own text, not as an aside. */
			.tp-hint[role="alert"] {
				color: var(--tp-foreground);
				font-size: calc(14px * var(--tp-text-scale, 1));
			}
			.tp-actions {
				display: flex;
				gap: 6px;
				align-items: center;
				justify-content: flex-end;
				margin-top: 18px;
				position: relative;
			}
			button.tp-btn {
				background: transparent;
				color: var(--tp-foreground);
				border: 1px solid var(--tp-border);
				border-radius: 999px;
				padding: 8px 16px;
				font: inherit;
				font-size: calc(14px * var(--tp-text-scale, 1));
				font-weight: 600;
				cursor: pointer;
				transition:
					background 0.1s ease,
					transform 0.05s ease;
			}
			.tp-btn:hover {
				background: var(--tp-fill);
			}
			.tp-btn:active {
				transform: scale(0.98);
			}
			button.tp-btn-primary {
				background: var(--tp-primary);
				color: var(--tp-on-primary);
				border-color: var(--tp-primary);
			}
			button.tp-btn-primary:hover {
				background: color-mix(in oklab, var(--tp-primary) 88%, var(--tp-surface));
				border-color: color-mix(in oklab, var(--tp-primary) 88%, var(--tp-surface));
			}
			button.tp-btn-primary:disabled {
				opacity: 0.4;
				cursor: default;
				transform: none;
				background: var(--tp-primary);
			}
			/* Not now: words in the tint, as the app's Cancel. */
			button.tp-btn-text {
				border-color: transparent;
				color: var(--tp-ink);
				font-weight: 500;
				padding-inline: 10px;
			}
			.tp-btn-text:hover {
				background: transparent;
				opacity: 0.8;
			}
			.tp-btn:focus-visible,
			.tp-overflow:focus-visible,
			.tp-close:focus-visible,
			.tp-password-toggle:focus-visible {
				outline: 2px solid var(--tp-ink);
				outline-offset: 2px;
			}
			.tp-overflow {
				margin-inline-end: auto;
				display: flex;
				align-items: center;
				justify-content: center;
				width: 34px;
				height: 34px;
				padding: 0;
				background: transparent;
				border: 0;
				color: var(--tp-muted);
				cursor: pointer;
				font-size: calc(18px * var(--tp-text-scale, 1));
				border-radius: 999px;
				line-height: 1;
			}
			.tp-overflow:hover {
				background: var(--tp-fill);
				color: var(--tp-foreground);
			}
			/* A vault's name, in its colour. */
			.tp-vault-tag,
			button.tp-vault-pick {
				display: inline-block;
				align-self: flex-start;
				box-sizing: border-box;
				max-width: 100%;
				padding: 3px 9px;
				border-radius: 999px;
				background: var(--tp-wash);
				color: var(--tp-ink);
				font-size: calc(12px * var(--tp-text-scale, 1));
				font-weight: 600;
				line-height: 1.35;
				unicode-bidi: plaintext;
			}
			/* Cut short here; the menu has the whole name. */
			.tp-vault-tag,
			.tp-vault-pick [data-tp-text] {
				overflow: hidden;
				text-overflow: ellipsis;
				white-space: nowrap;
			}
			:is(.tp-choice-text, .tp-candidate) .tp-vault-tag {
				margin-top: 5px;
			}
			.tp-vault-row {
				position: relative;
				flex-direction: row;
				align-items: center;
				justify-content: space-between;
				gap: 12px;
			}
			/* A new login's, so it lines up with the row that makes one. */
			.tp-choices + .tp-vault-row {
				padding-inline-start: 46px;
			}
			.tp-vault-row .tp-label {
				flex-shrink: 0;
			}
			button.tp-vault-pick {
				display: inline-flex;
				align-items: center;
				gap: 5px;
				min-width: 0;
				padding: 6px 10px 6px 13px;
				border: 0;
				font-size: calc(14px * var(--tp-text-scale, 1));
				cursor: pointer;
			}
			[dir="rtl"] button.tp-vault-pick {
				padding: 6px 13px 6px 10px;
			}
			.tp-vault-pick svg {
				flex-shrink: 0;
			}
			.tp-vault-pick:focus-visible {
				outline: 2px solid var(--tp-ink);
				outline-offset: 2px;
			}
			.tp-menu {
				position: absolute;
				inset-inline-start: 0;
				bottom: 44px;
				background: var(--tp-surface);
				border: 1px solid var(--tp-border);
				border-radius: 16px;
				padding: 5px;
				box-shadow: 0 12px 28px -6px rgba(0, 0, 0, 0.25);
				z-index: 1;
				min-width: 180px;
			}
			.tp-menu button {
				background: transparent;
				color: var(--tp-foreground);
				border: 0;
				padding: 9px 12px;
				font: inherit;
				font-size: calc(14px * var(--tp-text-scale, 1));
				cursor: pointer;
				border-radius: 11px;
				width: 100%;
				text-align: start;
			}
			.tp-menu button:hover {
				background: var(--tp-fill);
			}
			.tp-menu button:focus-visible {
				outline: 2px solid var(--tp-ink);
				outline-offset: -2px;
			}
			.tp-menu.tp-vault-menu {
				inset-inline: auto 0;
				top: calc(100% + 6px);
				bottom: auto;
				box-sizing: border-box;
				max-width: 100%;
				max-height: min(calc(240px * var(--tp-text-scale, 1)), 45vh);
				overflow-y: auto;
			}
			.tp-vault-menu button {
				display: flex;
				align-items: center;
				gap: 10px;
			}
			.tp-vault-dot {
				flex-shrink: 0;
				width: 10px;
				height: 10px;
				border-radius: 999px;
				background: var(--tp-ink);
			}
			.tp-vault-option {
				min-width: 0;
				margin-inline-end: auto;
				unicode-bidi: plaintext;
			}
			.tp-vault-state {
				display: flex;
				color: var(--tp-muted);
			}
			:is(.tp-vault-lock, .tp-vault-check) {
				flex-shrink: 0;
				width: 16px;
				height: 16px;
			}
			@media (forced-colors: active) {
				.tp-vault-tag,
				button.tp-vault-pick {
					border: 1px solid CanvasText;
				}
				.tp-vault-dot {
					forced-color-adjust: none;
				}
			}
`;
