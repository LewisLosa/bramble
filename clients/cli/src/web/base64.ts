// atob and btoa, for when QuickJS lacks them. Latin-1 strings in and out, as in a browser.

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function btoa(data: string): string {
	let out = "";
	for (let i = 0; i < data.length; i += 3) {
		const [a, b, c] = [data.charCodeAt(i), data.charCodeAt(i + 1), data.charCodeAt(i + 2)];
		if (a > 255 || b > 255 || c > 255) {
			throw new DOMException(
				"btoa: the string has characters outside Latin1",
				"InvalidCharacterError",
			);
		}
		const n = (a << 16) | ((b || 0) << 8) | (c || 0);
		out += B64.charAt(n >> 18) + B64.charAt((n >> 12) & 63);
		out += i + 1 < data.length ? B64.charAt((n >> 6) & 63) : "=";
		out += i + 2 < data.length ? B64.charAt(n & 63) : "=";
	}
	return out;
}

export function atob(data: string): string {
	const clean = String(data)
		.replace(/[\t\n\f\r ]/g, "")
		.replace(/==?$/, "");
	if (clean.length % 4 === 1 || /[^A-Za-z0-9+/]/.test(clean)) {
		throw new DOMException("atob: the string is not valid base64", "InvalidCharacterError");
	}
	let out = "";
	let bits = 0;
	let n = 0;
	for (const ch of clean) {
		n = (n << 6) | B64.indexOf(ch);
		bits += 6;
		if (bits >= 8) {
			bits -= 8;
			out += String.fromCharCode((n >> bits) & 255);
		}
	}
	return out;
}
