import { describe, expect, it } from "vitest";
import { isLightInk, markBaseInset, markMetrics, reservedAtEnd } from "./mark";

describe("markMetrics", () => {
	it("grows the icon with the field, between 16 and 28px", () => {
		expect(markMetrics(18).glyph).toBe(16);
		expect(markMetrics(40).glyph).toBe(23);
		expect(markMetrics(48).glyph).toBe(28);
		expect(markMetrics(80).glyph).toBe(28);
	});

	it("keeps the same space beside the icon as above and below it", () => {
		for (const height of [32, 40, 48, 64]) {
			const { glyph, button, inset } = markMetrics(height);
			const beside = inset + (button - glyph) / 2;
			expect(Math.abs(beside - (height - glyph) / 2)).toBeLessThanOrEqual(0.5);
		}
	});

	it("keeps the click area at least 24px on any field", () => {
		for (let height = 12; height <= 80; height++) {
			expect(markMetrics(height).button).toBeGreaterThanOrEqual(24);
		}
	});

	it("never pushes the button past the field's edge on a small field", () => {
		expect(markMetrics(14).inset).toBe(2);
	});
});

describe("reservedAtEnd", () => {
	const plain = {
		width: 300,
		rtl: false,
		paddingStart: 10,
		paddingEnd: 10,
		paddingInUse: false,
		backgroundImage: "none",
		backgroundRepeat: "repeat",
		backgroundPositionX: "0%",
		backgroundSize: "auto",
		edgeReveal: false,
		autoFillKey: false,
	};

	it("reserves nothing on a plain field", () => {
		expect(reservedAtEnd(plain)).toBe(0);
	});

	it("keeps clear the end padding a site's icon sits in", () => {
		expect(reservedAtEnd({ ...plain, paddingEnd: 44, paddingInUse: true })).toBe(44);
		// An even few px more at the end is just the site's taste, not room for an icon.
		expect(reservedAtEnd({ ...plain, paddingEnd: 16, paddingInUse: true })).toBe(0);
	});

	it("ignores end padding with nothing in it", () => {
		// Apple's sign-in keeps 43px for an arrow it now draws below the field.
		expect(reservedAtEnd({ ...plain, paddingStart: 15, paddingEnd: 43 })).toBe(0);
	});

	it("clears an icon drawn in the field's background at its end", () => {
		const icon = { ...plain, backgroundImage: 'url("eye.svg")', backgroundRepeat: "no-repeat" };
		// right 10px, 20px wide: it reaches 30px in, and the mark keeps 4px from it.
		expect(
			reservedAtEnd({
				...icon,
				backgroundPositionX: "calc(100% - 10px)",
				backgroundSize: "20px 20px",
			}),
		).toBe(34);
		// right center, size unknown: a 20px icon flush with the edge.
		expect(reservedAtEnd({ ...icon, backgroundPositionX: "100%" })).toBe(24);
		// 95% of a 300px field with a 20px icon: 14px from the edge.
		expect(reservedAtEnd({ ...icon, backgroundPositionX: "95%", backgroundSize: "20px" })).toBe(38);
		// A left-side icon (an envelope before the text) is not at the end.
		expect(reservedAtEnd({ ...icon, backgroundPositionX: "8px" })).toBe(0);
		// A gradient fill is decoration, not an icon.
		expect(
			reservedAtEnd({
				...plain,
				backgroundImage: "linear-gradient(red, blue)",
				backgroundRepeat: "no-repeat",
			}),
		).toBe(0);
	});

	it("reads the end as the left of an RTL field", () => {
		const icon = {
			...plain,
			rtl: true,
			backgroundImage: 'url("x.png")',
			backgroundRepeat: "no-repeat",
		};
		expect(
			reservedAtEnd({ ...icon, backgroundPositionX: "8px", backgroundSize: "20px 20px" }),
		).toBe(32);
		expect(reservedAtEnd({ ...icon, backgroundPositionX: "100%" })).toBe(0);
	});

	it("leaves room for Edge's own reveal button", () => {
		expect(reservedAtEnd({ ...plain, edgeReveal: true })).toBe(36);
	});

	it("leaves room for the AutoFill key a WebKit browser draws", () => {
		// 10px padding, then WebKit's 24px key with 1px after it and 2px before.
		expect(reservedAtEnd({ ...plain, autoFillKey: true })).toBe(37);
	});
});

describe("markBaseInset", () => {
	it("starts past what the field reserves at its end", () => {
		// A 340px field reserving 44px: the mark starts 46px in.
		expect(markBaseInset(340, 42, 44)).toBe(46);
		expect(markBaseInset(340, 42, 0)).toBe(markMetrics(42).inset);
	});

	it("keeps half a narrow field for the text, and sits over the end instead", () => {
		// 120px with 44px reserved would leave 42px of text beside the mark: too little.
		expect(markBaseInset(120, 42, 44)).toBe(markMetrics(42).inset);
	});
});

describe("isLightInk", () => {
	it("reads a colour in the space the page wrote it in", () => {
		// What Chromium 151 and Firefox 161 return for a field in Tailwind's neutral-100 and -900.
		expect(isLightInk("oklch(0.97 0 0)")).toBe(true);
		expect(isLightInk("oklch(0.205 0 0)")).toBe(false);
		expect(isLightInk("oklab(0.9 0 5.36442e-8)")).toBe(true);
		expect(isLightInk("lab(96.5 0 0)")).toBe(true);
		expect(isLightInk("lch(30 20 40)")).toBe(false);
		expect(isLightInk("color(srgb 0.960587 0.960587 0.960587)")).toBe(true);
		expect(isLightInk("color(display-p3 1 1 1)")).toBe(true);
		expect(isLightInk("color(srgb-linear 0.05 0.05 0.05)")).toBe(false);
		expect(isLightInk("color(xyz-d65 0.5 0.5 0.5)")).toBe(true);
		expect(isLightInk("color(xyz-d50 0.05 0.05 0.05)")).toBe(false);
	});

	it("reads rgb(), alpha, percentages and missing channels", () => {
		expect(isLightInk("rgb(245, 245, 245)")).toBe(true);
		expect(isLightInk("rgb(17, 17, 17)")).toBe(false);
		expect(isLightInk("rgba(245, 245, 245, 0.5)")).toBe(true);
		expect(isLightInk("oklch(0.97 0 0 / 0.5)")).toBe(true);
		expect(isLightInk("oklch(50% 0 0)")).toBe(false);
		// `none` is zero: no red leaves a light cyan.
		expect(isLightInk("oklch(0.97 0 none)")).toBe(true);
		expect(isLightInk("color(srgb none 1 1)")).toBe(true);
	});

	it("is light where black contrasts more than white", () => {
		// Red: black 5.3:1, white 4:1. Blue: white 8.6:1.
		expect(isLightInk("rgb(255, 0, 0)")).toBe(true);
		expect(isLightInk("rgb(0, 0, 255)")).toBe(false);
	});

	it("takes a colour it can't read for dark, the usual ink", () => {
		expect(isLightInk("")).toBe(false);
		expect(isLightInk("color-mix(in srgb, white, black)")).toBe(false);
		expect(isLightInk("oklch(bright 0 0)")).toBe(false);
	});
});
