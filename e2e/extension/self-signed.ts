import { type KeyObject, randomBytes, sign } from "node:crypto";

// A self-signed loopback certificate built in DER (X.690) here, so the suite needs no openssl.

const INTEGER = 0x02;
const BIT_STRING = 0x03;
const OCTET_STRING = 0x04;
const OID = 0x06;
const UTF8_STRING = 0x0c;
const UTC_TIME = 0x17;
const SEQUENCE = 0x30;
const SET = 0x31;
const DAY_MS = 86_400_000;

function der(tag: number, ...content: Uint8Array[]): Buffer {
	const body = Buffer.concat(content);
	const length =
		body.length < 0x80
			? [body.length]
			: body.length < 0x100
				? [0x81, body.length]
				: [0x82, body.length >> 8, body.length & 0xff];
	return Buffer.concat([Buffer.from([tag, ...length]), body]);
}

const oid = (hex: string) => der(OID, Buffer.from(hex, "hex"));
const ECDSA_WITH_SHA256 = der(SEQUENCE, oid("2a8648ce3d040302"));
const COMMON_NAME = oid("550403");
const SUBJECT_ALT_NAME = oid("551d11");

/** UTCTime, YYMMDDHHMMSSZ: X.509's form for dates before 2050. */
function utcTime(ms: number): Buffer {
	const stamp = new Date(ms).toISOString().slice(2, 19).replace(/[-:T]/g, "");
	return der(UTC_TIME, Buffer.from(`${stamp}Z`));
}

/** A P-256 self-signed PEM certificate for `hosts`, valid a day either side of now. */
export function selfSignedCertificate(
	publicKey: KeyObject,
	privateKey: KeyObject,
	hosts: string[],
): string {
	const name = der(
		SEQUENCE,
		der(SET, der(SEQUENCE, COMMON_NAME, der(UTF8_STRING, Buffer.from(hosts[0]!)))),
	);
	// Positive, and never a leading zero byte: the shortest form DER asks for.
	const serial = randomBytes(8);
	serial[0] = (serial[0]! & 0x7f) | 0x40;
	const now = Date.now();
	const dnsNames = hosts.map((host) => der(0x82, Buffer.from(host)));
	const subjectAltName = der(
		SEQUENCE,
		SUBJECT_ALT_NAME,
		der(OCTET_STRING, der(SEQUENCE, ...dnsNames)),
	);
	const tbs = der(
		SEQUENCE,
		der(0xa0, der(INTEGER, Buffer.from([2]))),
		der(INTEGER, serial),
		ECDSA_WITH_SHA256,
		name,
		der(SEQUENCE, utcTime(now - DAY_MS), utcTime(now + DAY_MS)),
		name,
		publicKey.export({ type: "spki", format: "der" }),
		der(0xa3, der(SEQUENCE, subjectAltName)),
	);
	// node:crypto signs ECDSA as the DER pair of integers a certificate carries.
	const signature = der(BIT_STRING, Buffer.from([0]), sign("sha256", tbs, privateKey));
	const lines = der(SEQUENCE, tbs, ECDSA_WITH_SHA256, signature)
		.toString("base64")
		.match(/.{1,64}/g)!;
	return `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----\n`;
}
