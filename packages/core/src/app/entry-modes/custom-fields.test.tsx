/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { type FieldValues, FormProvider, useForm } from "react-hook-form";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { CustomField, EntryType } from "../../hooks/useVault";
import {
	CUSTOM_FIELDS_NAME,
	CustomFieldsDetail,
	CustomFieldsEditor,
	customFieldsCopyItems,
	customFieldsToForm,
	formToCustomFields,
} from "./custom-fields";

afterEach(cleanup);

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});

const codesField = (value: string, used?: string[]): CustomField => ({
	key: "Recovery codes",
	value,
	hidden: true,
	type: "codes",
	...(used ? { used } : {}),
});

describe("form round trip", () => {
	it("keeps every type, and what this build doesn't know", () => {
		const fields: CustomField[] = [
			{ key: "PIN", value: "1234", hidden: true },
			{ key: "Mail", value: "a@example.org", type: "login-id" },
			{ key: "Site", value: "example.org", type: "link" },
			codesField("a1\nb2", ["b2"]),
			{ key: "Later", value: "x", type: "from-a-newer-build", note: "kept" } as CustomField,
		];
		expect(formToCustomFields(customFieldsToForm(fields))).toEqual(fields);
	});

	it("saves pasted codes one per line, and drops marks for codes that are gone", () => {
		const form = customFieldsToForm([codesField("a1\nb2", ["b2"])]);
		expect(
			formToCustomFields([{ ...form[0]!, paste: "Codes\n1. k7pq-2mzx\n2. 9w4r-hh3d" }]),
		).toEqual([codesField("k7pq-2mzx\n9w4r-hh3d")]);
	});

	it("keeps every pasted line when none reads as a code", () => {
		const [field] = customFieldsToForm([codesField("")]);
		expect(formToCustomFields([{ ...field!, paste: "Only words here" }])?.[0]?.value).toBe(
			"Only words here",
		);
	});

	it("saves text with nothing that reads as a code as it was split, losing none of it", () => {
		const [field] = customFieldsToForm([codesField("")]);
		expect(
			formToCustomFields([{ ...field!, paste: "I lost my codes, please help" }])?.[0]?.value,
		).toBe("I lost my codes\nplease help");
	});

	it("copies the next unused code from the vault list", () => {
		expect(customFieldsCopyItems([codesField("a1\nb2", ["a1"]), codesField("c3", ["c3"])])).toEqual(
			[{ label: "Recovery codes", value: "b2" }],
		);
	});
});

let saved: CustomField[] | undefined;

function Editor({ type = "login", fields }: { type?: EntryType; fields: CustomField[] }) {
	const methods = useForm<FieldValues>({
		defaultValues: { username: "albert", [CUSTOM_FIELDS_NAME]: customFieldsToForm(fields) },
	});
	return (
		<I18nProvider i18n={i18n}>
			<FormProvider {...methods}>
				<form
					onSubmit={methods.handleSubmit((v) => {
						saved = formToCustomFields(v[CUSTOM_FIELDS_NAME]);
					})}
				>
					<CustomFieldsEditor entryType={type} />
					<button type="submit">Save</button>
				</form>
			</FormProvider>
		</I18nProvider>
	);
}

const typeSelects = () => screen.getAllByLabelText("Type") as HTMLSelectElement[];
const save = async () => {
	await act(async () => {
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
	});
	return saved;
};
const renderIn = (ui: ReactNode) => render(ui);

describe("CustomFieldsEditor", () => {
	it("offers every type, and a handle to move each field", () => {
		renderIn(<Editor fields={[{ key: "A", value: "1" }]} />);
		expect(
			within(typeSelects()[0]!)
				.getAllByRole("option")
				.map((o) => o.textContent),
		).toEqual(["Text", "Password", "Link", "Recovery codes", "Login ID"]);
		expect(screen.getByRole("button", { name: "Move A" })).toBeTruthy();
	});

	it("keeps a type a field already has, and saves it as it was", async () => {
		renderIn(
			<Editor
				fields={[codesField("a1\nb2", ["a1"]), { key: "Mail", value: "m", type: "login-id" }]}
			/>,
		);
		expect((typeSelects()[0] as HTMLSelectElement).value).toBe("codes");
		expect((typeSelects()[1] as HTMLSelectElement).value).toBe("login-id");
		expect(await save()).toEqual([
			codesField("a1\nb2", ["a1"]),
			{ key: "Mail", value: "m", type: "login-id" },
		]);
	});

	it("offers Login ID on logins only", () => {
		renderIn(<Editor fields={[{ key: "A", value: "1" }]} />);
		expect(within(typeSelects()[0]!).queryByRole("option", { name: "Login ID" })).toBeTruthy();
		cleanup();
		renderIn(<Editor type="note" fields={[{ key: "A", value: "1" }]} />);
		expect(within(typeSelects()[0]!).queryByRole("option", { name: "Login ID" })).toBeNull();
	});

	it("keeps one Login ID: choosing it on a second field turns the first back to Text", async () => {
		renderIn(
			<Editor
				fields={[
					{ key: "Mail", value: "a@example.org", type: "login-id" },
					{ key: "Account", value: "4471" },
				]}
			/>,
		);
		expect(screen.getByText(/Fills the username box instead of/).textContent).toContain("albert");
		fireEvent.change(typeSelects()[1]!, { target: { value: "login-id" } });
		expect(await save()).toEqual([
			{ key: "Mail", value: "a@example.org" },
			{ key: "Account", value: "4471", type: "login-id" },
		]);
	});

	it("says what a Link opens, and when it opens nothing", () => {
		renderIn(
			<Editor
				fields={[
					{ key: "Mail", value: "a@example.org", type: "link" },
					{ key: "Share", value: "file:///team", type: "link" },
				]}
			/>,
		);
		expect(screen.getByText("mailto:a@example.org")).toBeTruthy();
		expect(screen.getByText("Saved as text. Bramble doesn't open file: links")).toBeTruthy();
	});

	it("reads pasted codes as they're pasted, naming what it leaves out", async () => {
		renderIn(<Editor fields={[{ key: "", value: "" }]} />);
		fireEvent.change(typeSelects()[0]!, { target: { value: "codes" } });
		expect((screen.getByLabelText("Field name") as HTMLInputElement).value).toBe("Recovery codes");
		fireEvent.change(screen.getByLabelText("Paste your codes"), {
			target: { value: "Your backup codes\n1. 8471 2290\n2. 3306 5918\nKeep these safe." },
		});
		expect(screen.getByText("2 codes found")).toBeTruthy();
		expect(screen.getByText("Your backup codes, Keep these safe.")).toBeTruthy();
		expect(await save()).toEqual([codesField("8471 2290\n3306 5918")]);
	});

	it("ticks saved codes used, and replaces them", async () => {
		renderIn(<Editor fields={[codesField("a1\nb2")]} />);
		fireEvent.click(screen.getByLabelText("Code 2 used"));
		expect(await save()).toEqual([codesField("a1\nb2", ["b2"])]);
		fireEvent.click(screen.getByRole("button", { name: "Replace with new codes" }));
		fireEvent.change(screen.getByLabelText("Paste your codes"), {
			target: { value: "c3c3\nd4d4" },
		});
		expect(await save()).toEqual([codesField("c3c3\nd4d4")]);
	});

	it("moves a field with the keyboard and puts it back with Escape", async () => {
		renderIn(
			<Editor
				fields={[
					{ key: "One", value: "1" },
					{ key: "Two", value: "2" },
					{ key: "Three", value: "3" },
				]}
			/>,
		);
		const handle = screen.getByRole("button", { name: "Move Three" });
		fireEvent.keyDown(handle, { key: " " });
		fireEvent.keyDown(handle, { key: "ArrowUp" });
		fireEvent.keyDown(screen.getByRole("button", { name: "Move Three" }), { key: "ArrowUp" });
		expect(screen.getByText("Three, moved to position 1 of 3")).toBeTruthy();
		fireEvent.keyDown(screen.getByRole("button", { name: "Move Three" }), { key: " " });
		expect((await save())?.map((f) => f.key)).toEqual(["Three", "One", "Two"]);

		const two = screen.getByRole("button", { name: "Move Two" });
		fireEvent.keyDown(two, { key: "Enter" });
		fireEvent.keyDown(two, { key: "ArrowUp" });
		fireEvent.keyDown(screen.getByRole("button", { name: "Move Two" }), { key: "Escape" });
		expect((await save())?.map((f) => f.key)).toEqual(["Three", "One", "Two"]);
	});
});

function detail(fields: CustomField[], onChange?: (f: CustomField[]) => Promise<void>) {
	const copy = vi.fn();
	render(
		<I18nProvider i18n={i18n}>
			<CustomFieldsDetail fields={fields} copied={null} copy={copy} onChange={onChange} />
		</I18nProvider>,
	);
	return copy;
}

describe("CustomFieldsDetail", () => {
	it("copies the next unused code and marks it used only when asked", async () => {
		const onChange = vi.fn(async () => {});
		const copy = detail([codesField("a1\nb2\nc3", ["a1"])], onChange);
		expect(screen.getByText("2 of 3 left")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Copy next" }));
		expect(copy).toHaveBeenCalledWith("Recovery codes", "b2");
		expect(onChange).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: "Mark used" }));
		expect(onChange).toHaveBeenCalledWith([codesField("a1\nb2\nc3", ["a1", "b2"])]);
	});

	it("masks codes until shown, and folds the used ones", () => {
		detail([codesField("a1\nb2\nc3", ["a1"])], async () => {});
		expect(screen.queryByText("b2")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Show all" }));
		expect(screen.getByText("b2")).toBeTruthy();
		expect(screen.queryByText("a1")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "1 used" }));
		expect(screen.getByText("a1")).toBeTruthy();
	});

	it("says to get new codes when few are left", () => {
		detail([codesField("a1\nb2\nc3\nd4\ne5", ["a1", "b2", "c3"])], async () => {});
		expect(screen.getByText("Get new codes from the site")).toBeTruthy();
	});

	it("links a Link field's value, but never a scheme off the list", () => {
		detail([
			{ key: "Mail", value: "a@example.org", type: "link" },
			{ key: "Run", value: "javascript:alert(1)", type: "link" },
		]);
		expect(screen.getByRole("link", { name: "a@example.org" }).getAttribute("href")).toBe(
			"mailto:a@example.org",
		);
		expect(screen.queryByRole("link", { name: "javascript:alert(1)" })).toBeNull();
		expect(screen.getByText("javascript:alert(1)")).toBeTruthy();
	});

	it("tags the Login ID", () => {
		detail([{ key: "Mail", value: "a@example.org", type: "login-id" }]);
		expect(screen.getByText("Login ID")).toBeTruthy();
	});

	it("offers no Mark used where the fields can't be saved", () => {
		detail([codesField("a1\nb2")]);
		fireEvent.click(screen.getByRole("button", { name: "Copy next" }));
		expect(screen.queryByRole("button", { name: "Mark used" })).toBeNull();
		expect(screen.queryByLabelText("Code 1 used")).toBeNull();
	});
});
