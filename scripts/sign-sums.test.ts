// node --test scripts/sign-sums.test.ts

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { signedBy, sumsOf } from "./sign-sums.ts";

describe("sumsOf", () => {
	it("lists every file by name, sorted, in sha256sum's own format", () => {
		const sums = sumsOf([
			["b.deb", Buffer.from("b")],
			["a.tar.gz", Buffer.from("a")],
		]);
		assert.equal(
			sums,
			"ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb  a.tar.gz\n" +
				"3e23e8160039594a33894f6564e1b1348bbd7a0088d42c4acb73eeaed59c009d  b.deb\n",
		);
	});
});

describe("signedBy", () => {
	const FPR = "F6A840761E00875560B1CA1AC265880E1ED5826E";
	const SUB = "0123456789ABCDEF0123456789ABCDEF01234567";
	it("takes a good signature by the key or by its subkey", () => {
		assert.ok(
			signedBy(`[GNUPG:] VALIDSIG ${FPR} 2026-12-20 1797000000 0 4 0 22 10 00 ${FPR}\n`, FPR),
		);
		assert.ok(
			signedBy(`[GNUPG:] VALIDSIG ${SUB} 2026-12-20 1797000000 0 4 0 22 10 00 ${FPR}\n`, FPR),
		);
		assert.ok(
			signedBy(`[GNUPG:] VALIDSIG ${FPR} x\n`, FPR.toLowerCase().replace(/(.{4})/g, "$1 ")),
		);
	});
	it("refuses another key's signature, and output with no good one", () => {
		assert.ok(
			!signedBy(`[GNUPG:] VALIDSIG ${SUB} 2026-12-20 1797000000 0 4 0 22 10 00 ${SUB}\n`, FPR),
		);
		assert.ok(!signedBy(`[GNUPG:] BADSIG ${FPR} someone\n`, FPR));
		assert.ok(!signedBy("", FPR));
	});
});
