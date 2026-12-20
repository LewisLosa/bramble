import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import confRaw from "../src-tauri/tauri.conf.json?raw";
import hooks from "../src-tauri/windows/hooks.nsh?raw";
import template from "../src-tauri/windows/installer.nsi?raw";

// The Windows installer is Tauri's own template with a few changes, so that installing another
// version never runs the old one's offer to delete the vault (#397).
describe("the Windows installer template", () => {
	it("is the one the build uses", () => {
		const conf = JSON.parse(confRaw) as {
			bundle: { windows: { nsis: { template?: string } } };
		};
		expect(conf.bundle.windows.nsis.template).toBe("./windows/installer.nsi");
	});

	it("starts from the Tauri CLI the lockfile installs", () => {
		// A Tauri bump changes the CLI's own template; start again from that one and carry the
		// "Bramble:" changes over, or the installer quietly keeps the old version's script.
		const lock = readFileSync(new URL("../../../pnpm-lock.yaml", import.meta.url), "utf8");
		const installed = /^ {2}'@tauri-apps\/cli@(\d+\.\d+\.\d+)':/m.exec(lock)?.[1];
		const forked = /^; Tauri CLI (\d+\.\d+\.\d+)'s installer\.nsi/.exec(template)?.[1];
		expect(installed).toBeTruthy();
		expect(forked).toBe(installed);
	});

	it("installs an upgrade over the old version without uninstalling it", () => {
		expect(template).toContain("${IfThen} $WixMode <> 1 ${|} Abort ${|}");
	});

	it("keeps the app's data when an installer runs the uninstaller in place", () => {
		expect(template).toContain("${IfThen} $EXEDIR == $INSTDIR ${|} StrCpy $UpdateMode 1 ${|}");
		expect(hooks).toMatch(/NSIS_HOOK_PREUNINSTALL[\s\S]*\$UpdateMode = 1\s+Goto keep_data/);
		expect(hooks).toMatch(/NSIS_HOOK_POSTUNINSTALL\s+\$\{If\} \$UpdateMode <> 1/);
	});
});
