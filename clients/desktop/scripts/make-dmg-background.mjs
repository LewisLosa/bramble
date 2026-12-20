/*
 * Build src-tauri/dmg/background.tiff, the picture behind the .dmg window: the home page hero's
 * line drawings on the app's dark background, and an arrow from Bramble to Applications.
 *
 * Finder draws the icon labels dark on any background picture, in Dark Mode too, so each label
 * sits on a light tag. The window in tauri.conf.json is 32px taller than the 400 meant to show,
 * for the title bar; older macOS has a 28px one, so the picture runs on past the window.
 * Everything is laid out around bundle.macOS.dmg's icon positions.
 *
 * Run: pnpm dmg:background   (from clients/desktop, on a Mac: tiffutil joins the 1x and 2x; needs
 * exiftool, which strips the colour profile and file names tiffutil writes)
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import sharp from "sharp";

const CONF = resolve(import.meta.dirname, "../src-tauri/tauri.conf.json");
const OUT = resolve(import.meta.dirname, "../src-tauri/dmg/background.tiff");

const dmg = JSON.parse(readFileSync(CONF, "utf8")).bundle.macOS.dmg;
const app = dmg.appPosition;
const apps = dmg.applicationFolderPosition;
const W = dmg.windowSize.width;
const H = 440;

// packages/theme/theme.css in dark: --background, --muted-foreground, --foreground, and Old rose.
const PAGE = "#191c20";
const GREY = "#a9b2bd";
const TAG = "#f3f5f8";
const ROSE = "#f0b1b7";

// 48 x 48, stroked by the wallpaper.
const THINGS = [
	'<circle cx="12" cy="24" r="7"/><circle cx="12" cy="24" r="2.5"/><path d="M19 24h22M35 24v5M39 24v4M31 24v3"/>',
	'<rect x="12" y="22" width="24" height="18" rx="3"/><path d="M17 22v-6a7 7 0 0 1 14 0v6M24 29v4"/>',
	'<rect x="15" y="6" width="18" height="36" rx="4"/><path d="M21 37h6"/>',
	'<rect x="10" y="12" width="28" height="18" rx="2"/><path d="M6 34h36l-3 3H9z"/>',
	'<rect x="6" y="13" width="36" height="22" rx="3"/><path d="M6 19h36M11 29h8M23 29h4"/>',
	'<rect x="12" y="7" width="24" height="34" rx="2.5"/><circle cx="24" cy="21" r="6"/><path d="M18 21h12M24 15c-2.5 3-2.5 9 0 12M24 15c2.5 3 2.5 9 0 12M18 34h12"/>',
	'<rect x="7" y="13" width="34" height="22" rx="2"/><path d="M7 15l17 12 17-12"/>',
	'<rect x="12" y="10" width="24" height="28" stroke-dasharray="2 2.2"/><rect x="15.5" y="13.5" width="17" height="21"/><path d="M18 30l4-6 3 4 2-3 3 5"/>',
	'<path d="M10 10h28v20l-8 8H10z"/><path d="M30 38v-8h8M15 17h18M15 22h14"/>',
	'<path d="M8 15h32v6a3 3 0 0 0 0 6v6H8v-6a3 3 0 0 0 0-6z"/><path d="M28 16v16" stroke-dasharray="2 2.5"/>',
	'<circle cx="15" cy="15" r="6"/><path d="M19.5 19.5L36 36M30 30l3.5-3.5M33.5 33.5l3.5-3.5"/>',
	'<rect x="15" y="14" width="18" height="20" rx="5"/><path d="M19 14l1-7h8l1 7M19 34l1 7h8l1-7M24 20v4l3 2"/>',
	'<rect x="9" y="9" width="30" height="28" rx="3"/><circle cx="24" cy="23" r="7"/><path d="M24 16v3M24 27v3M17 23h3M28 23h3M13 37v3M35 37v3"/>',
	'<path d="M9 16h27a3 3 0 0 1 3 3v15a3 3 0 0 1-3 3H12a3 3 0 0 1-3-3z"/><path d="M9 16l20-6 2 6M39 23h-7a3 3 0 0 0 0 6h7"/>',
	'<rect x="16" y="6" width="16" height="26" rx="4"/><circle cx="24" cy="19" r="3.5"/><path d="M19 32h10v10H19zM22 36v2M26 36v2"/>',
	'<rect x="11" y="8" width="26" height="32" rx="1.5"/><rect x="14.5" y="11.5" width="19" height="19"/><path d="M17 27l5-6 4 4 3-3 4 5"/>',
	'<path d="M14 7h14l8 8v26H14z"/><rect x="19" y="22" width="12" height="12" rx="1.5"/><path d="M19 28h12M25 22v12"/>',
	'<rect x="12" y="8" width="22" height="32" rx="2"/><path d="M16 8v32"/><rect x="31" y="20" width="6" height="8" rx="1"/>',
	'<rect x="12" y="12" width="24" height="30" rx="3"/><path d="M20 12V7h8v5"/><circle cx="24" cy="23" r="4"/><path d="M18 34c1.5-4 10.5-4 12 0"/>',
	'<rect x="10" y="7" width="28" height="34" rx="3.5"/><path d="M22 37h4"/>',
	'<path d="M13 7h22v34l-3.6-2.5L28 41l-3.7-2.5L21 41l-3.6-2.5L13 41z"/><path d="M18 15h12M18 21h12M18 27h8"/>',
	'<rect x="9" y="9" width="11" height="11"/><rect x="28" y="9" width="11" height="11"/><rect x="9" y="28" width="11" height="11"/><path d="M28 28h4v4h-4zM35 35h4v4h-4zM28 36v3M35 28h4"/>',
	'<rect x="6" y="12" width="36" height="24" rx="1.5"/><path d="M25 16v16M10 18h11M10 23h11M10 28h8"/><rect x="31" y="16" width="7" height="8" stroke-dasharray="1.5 1.5"/>',
];

// Seeded, so every run draws the same wallpaper: a jittered grid with one thing per cell, mostly
// grey with about one in five in Old rose.
function wallpaper() {
	let seed = 20261207;
	const random = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
	const CELL = 44;
	const cols = Math.ceil(W / CELL);
	const rows = Math.ceil(H / CELL);
	const picks = [];
	let grey = "";
	let rose = "";
	for (let row = 0; row < rows; row++) {
		for (let col = 0; col < cols; col++) {
			const near = [picks[picks.length - 1], picks[picks.length - cols]];
			let pick = Math.floor(random() * THINGS.length);
			while (near.includes(pick)) pick = (pick + 1) % THINGS.length;
			picks.push(pick);
			const scale = (0.6 + random() * 0.2) * (CELL / 48);
			const room = CELL - 48 * scale;
			const cx = col * CELL + 24 * scale + room * random();
			const cy = row * CELL + 24 * scale + room * random();
			const turn = ((random() - 0.5) * Math.PI) / 3;
			const a = scale * Math.cos(turn);
			const b = scale * Math.sin(turn);
			const m = [a, b, -b, a, cx - 24 * (a - b), cy - 24 * (a + b)].map((n) => +n.toFixed(2));
			const placed = `<use href="#thing-${pick}" transform="matrix(${m.join(" ")})"/>`;
			if (random() < 0.2) rose += placed;
			else grey += placed;
		}
	}
	return `<g fill="none" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
		<g stroke="${GREY}" opacity="0.13">${grey}</g><g stroke="${ROSE}" opacity="0.24">${rose}</g></g>`;
}

// The wallpaper fades out around the icons, the arrow and the labels.
const cx = (app.x + apps.x) / 2;
const cy = app.y + 10;
const quiet = `<radialGradient id="quiet" cx="${cx}" cy="${cy}" r="260" gradientUnits="userSpaceOnUse"
	gradientTransform="translate(${cx} ${cy}) scale(1 0.55) translate(${-cx} ${-cy})">
	<stop offset="0" stop-color="${PAGE}" stop-opacity="0.94"/>
	<stop offset="0.62" stop-color="${PAGE}" stop-opacity="0.9"/>
	<stop offset="1" stop-color="${PAGE}" stop-opacity="0"/></radialGradient>`;

// Finder centres a 16px label 85px below its 128px icon's centre.
const labelY = app.y + 85;
const tag = (x, width) =>
	`<rect x="${x - width / 2}" y="${labelY - 14}" width="${width}" height="28" rx="14" fill="${TAG}"/>`;

// A curve between the icons, its head's two barbs even about the curve's direction at the tip.
function arrow() {
	const [x0, x3, y] = [app.x + 86, apps.x - 86, app.y + 4];
	const [x2, y2] = [x3 - 34, y - 22];
	const back = Math.atan2(y2 - y, x2 - x3);
	const barb = (degrees) => {
		const angle = back + (degrees * Math.PI) / 180;
		return `${(x3 + 15 * Math.cos(angle)).toFixed(1)} ${(y + 15 * Math.sin(angle)).toFixed(1)}`;
	};
	return `<g fill="none" stroke="${ROSE}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
		<path d="M${x0} ${y} C ${x0 + 34} ${y - 22}, ${x2} ${y2}, ${x3} ${y}"/>
		<path d="M${barb(32)} L${x3} ${y} L${barb(-32)}"/></g>`;
}

const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
	<defs>${THINGS.map((thing, i) => `<g id="thing-${i}">${thing}</g>`).join("")}${quiet}</defs>
	<rect width="${W}" height="${H}" fill="${PAGE}"/>
	${wallpaper()}
	<rect width="${W}" height="${H}" fill="url(#quiet)"/>
	${tag(app.x, 96)}${tag(apps.x, 128)}
	${arrow()}
</svg>`);

const tmp = mkdtempSync(join(tmpdir(), "dmg-background-"));
try {
	const one = join(tmp, "background.png");
	const two = join(tmp, "background@2x.png");
	await sharp(svg, { density: 72 }).removeAlpha().png().toFile(one);
	await sharp(svg, { density: 144 }).removeAlpha().png().toFile(two);
	mkdirSync(dirname(OUT), { recursive: true });
	execFileSync("tiffutil", ["-cathidpicheck", one, two, "-out", OUT], { stdio: "inherit" });
	const tags = ["-IFD0:ImageDescription=", "-IFD1:ImageDescription=", "-IFD0:Software=", "-IFD1:Software="];
	execFileSync("exiftool", ["-q", "-q", "-overwrite_original", "-all=", ...tags, OUT], { stdio: "inherit" });
} finally {
	rmSync(tmp, { recursive: true, force: true });
}
