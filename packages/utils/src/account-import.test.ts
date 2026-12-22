import { describe, expect, it } from "vite-plus/test";
import fc from "fast-check";
import { replaceUploadAddress, replaceUploadAddresses } from "./account-import";

const restored = new Map([["uploads/old/pictures/a.jpeg", "https://new.test/api/uploads/me/pictures/b.jpeg"]]);
const addressOf = (key: string) => restored.get(key) ?? "";
const NEW = "https://new.test/api/uploads/me/pictures/b.jpeg";

describe("replaceUploadAddress", () => {
	it.each([
		"/uploads/old/pictures/a.jpeg",
		"/api/uploads/old/pictures/a.jpeg",
		"uploads/old/pictures/a.jpeg",
		"https://old.test/uploads/old/pictures/a.jpeg",
		"http://localhost:3000/api/uploads/old/pictures/a.jpeg?v=2#x",
		"//old.test/uploads/old/pictures/a.jpeg",
		"https://old.test/x/../uploads/old/./pictures/a.jpeg",
	])("gives %s the restored file's address", (address) => {
		expect(replaceUploadAddress(address, addressOf)).toBe(NEW);
	});

	it.each([
		"/uploads/old/pictures/missing.jpeg",
		"https://old.test/api/uploads/someone/pictures/a.jpeg",
		"https://old.test/uploads/a.jpeg",
		"\\uploads\\someone\\pictures\\a.jpeg",
		" /uploads/someone/pictures/a.jpeg",
		"/up\tloads/someone/pictures/a.jpeg",
	])("empties %s, whose file wasn't restored", (address) => {
		expect(replaceUploadAddress(address, addressOf)).toBe("");
	});

	it.each([
		"",
		"https://photos.test/me.jpg",
		"https://blog.test/wp-content/uploads/old/pictures/a.jpeg",
		"data:image/png;base64,/uploads/old/pictures/a.jpeg",
		"https://proxy.test/?src=/uploads/old/pictures/a.jpeg",
		"http://",
	])("leaves %s as it is", (address) => {
		expect(replaceUploadAddress(address, addressOf)).toBe(address);
	});
});

describe("replaceUploadAddresses", () => {
	it("rewrites the picture and the links in a document's data, and leaves other sites' addresses", () => {
		const data = {
			picture: { hidden: false, url: "https://old.test/uploads/old/pictures/a.jpeg", size: 80 },
			basics: { website: { url: "https://old.test/api/uploads/old/pictures/a.jpeg", label: "Card" }, name: "Sam" },
			sections: [
				{ html: '<p><a href="/uploads/old/pictures/a.jpeg?v=1">my card</a> and /uploads/old/pictures/a.jpeg.</p>' },
				{ html: '<a href="https://old.test/uploads/someone/pictures/x.png">x</a>' },
				{ url: "https://example.test/uploads/cv.pdf" },
				{ url: "https://blog.test/wp-content/uploads/2024/pictures/a.jpg" },
				{ url: "https://archive.test/web/https://old.test/uploads/old/pictures/a.jpeg" },
			],
			count: 3,
			empty: null,
		};
		expect(replaceUploadAddresses(data, addressOf)).toEqual({
			picture: { hidden: false, url: NEW, size: 80 },
			basics: { website: { url: NEW, label: "Card" }, name: "Sam" },
			sections: [
				{ html: `<p><a href="${NEW}">my card</a> and ${NEW}.</p>` },
				{ html: '<a href="">x</a>' },
				{ url: "https://example.test/uploads/cv.pdf" },
				{ url: "https://blog.test/wp-content/uploads/2024/pictures/a.jpg" },
				{ url: "https://archive.test/web/https://old.test/uploads/old/pictures/a.jpeg" },
			],
			count: 3,
			empty: null,
		});
	});

	it("empties a picture that wasn't restored, whatever its path under /uploads/", () => {
		const picture = { url: "https://old.test/uploads/someone.png" };
		expect(replaceUploadAddresses({ style: { picture } }, addressOf)).toEqual({ style: { picture: { url: "" } } });
	});

	it("never leaves an old account's file behind, and changes nothing else", () => {
		const host = fc.constantFrom("", "https://old.test", "http://localhost:3000", "//old.test");
		const path = fc.constantFrom("/uploads/", "/api/uploads/");
		const id = fc.stringMatching(/^[a-z0-9_-]{1,12}$/);
		const folder = fc.constantFrom("pictures", "pdfs", "screenshots", "agent");
		const address = fc.tuple(host, path, id, folder, id).map(([h, p, account, f, name]) => ({
			key: `uploads/${account}/${f}/${name}x.png`,
			address: `${h}${p}${account}/${f}/${name}x.png`,
		}));
		const words = fc.constantFrom("", "See ", "<b>é</b> ", "a/b ", "(");
		fc.assert(
			fc.property(fc.array(fc.tuple(words, address, fc.boolean()), { maxLength: 6 }), (parts) => {
				const files = new Map(parts.filter(([, , kept]) => kept).map(([, { key }], i) => [key, `new:${i}`]));
				const text = parts.map(([word, { address: at }]) => `${word}${at} `).join("");
				const expected = parts.map(([word, { key }]) => `${word}${files.get(key) ?? ""} `).join("");
				expect(replaceUploadAddresses({ list: [text] }, (key) => files.get(key) ?? "")).toEqual({ list: [expected] });
				for (const [, { address: at, key }] of parts)
					expect(replaceUploadAddresses({ picture: { url: at } }, (k) => files.get(k) ?? "")).toEqual({
						picture: { url: files.get(key) ?? "" },
					});
			}),
		);
	});
});
