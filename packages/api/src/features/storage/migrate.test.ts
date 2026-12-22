import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import sharp from "sharp";

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	read: vi.fn(),
	write: vi.fn(),
	delete: vi.fn(),
	healthcheck: vi.fn(),
}));

const env = vi.hoisted(() => ({
	APP_URL: "https://resume.example",
	STORAGE_BACKEND: "local",
	LOCAL_STORAGE_PATH: "./data",
	FLAG_DISABLE_IMAGE_PROCESSING: false,
}));
vi.mock("@reactive-resume/env/server", () => ({ env }));

const { configureStorageService, migrateUserStorage, processImageForUpload, readStoredType } =
	await import("./service");

beforeEach(() => {
	mocks.list.mockReset();
	mocks.read.mockReset();
	mocks.write.mockReset();
	mocks.delete.mockReset();
	configureStorageService(mocks);
});

describe("migrateUserStorage", () => {
	it("copies all files from the guest prefix to the target user prefix and deletes the originals", async () => {
		const guestKey1 = "uploads/guest-1/pictures/photo.png";
		const guestKey2 = "uploads/guest-1/pictures/resume.pdf";
		const data1 = new Uint8Array([1, 2, 3]);
		const data2 = new Uint8Array([4, 5, 6]);

		mocks.list.mockResolvedValue([guestKey1, guestKey2]);
		mocks.read.mockImplementation(async (key: string) => {
			if (key === guestKey1) return { data: data1, size: 3, contentType: "image/png" };
			if (key === guestKey2) return { data: data2, size: 3, contentType: "application/pdf" };
			return null;
		});
		mocks.write.mockResolvedValue(undefined);
		mocks.delete.mockResolvedValue(true);

		const cleanup = await migrateUserStorage("guest-1", "user-2");
		expect(mocks.delete).not.toHaveBeenCalled();
		await cleanup?.();

		expect(mocks.list).toHaveBeenCalledWith("uploads/guest-1/");
		expect(mocks.write).toHaveBeenCalledWith({
			key: "uploads/user-2/pictures/photo.png",
			data: data1,
			contentType: "image/png",
		});
		expect(mocks.write).toHaveBeenCalledWith({
			key: "uploads/user-2/pictures/resume.pdf",
			data: data2,
			contentType: "application/pdf",
		});
		expect(mocks.delete).toHaveBeenCalledWith(guestKey1);
		expect(mocks.delete).toHaveBeenCalledWith(guestKey2);
	});

	it("completes cleanly when the guest has no uploaded files", async () => {
		mocks.list.mockResolvedValue([]);

		await migrateUserStorage("guest-empty", "user-2");

		expect(mocks.list).toHaveBeenCalledWith("uploads/guest-empty/");
		expect(mocks.read).not.toHaveBeenCalled();
		expect(mocks.write).not.toHaveBeenCalled();
		expect(mocks.delete).not.toHaveBeenCalled();
	});

	it("does not delete any original files if writing a target file fails", async () => {
		const guestKey = "uploads/guest-1/pictures/photo.png";
		const data = new Uint8Array([1, 2, 3]);

		mocks.list.mockResolvedValue([guestKey]);
		mocks.read.mockResolvedValue({ data, size: 3, contentType: "image/png" });
		mocks.write.mockRejectedValue(new Error("Disk full"));

		await expect(migrateUserStorage("guest-1", "user-2")).rejects.toThrow("Disk full");
		expect(mocks.delete).not.toHaveBeenCalled();
	});

	it("skips keys that do not start with fromPrefix", async () => {
		mocks.list.mockResolvedValue(["other-prefix/photo.png"]);

		const cleanup = await migrateUserStorage("guest-1", "user-2");
		expect(mocks.delete).not.toHaveBeenCalled();
		await cleanup?.();

		expect(mocks.read).not.toHaveBeenCalled();
		expect(mocks.write).not.toHaveBeenCalled();
		expect(mocks.delete).not.toHaveBeenCalled();
	});

	it("does nothing and never deletes files when fromUserId equals toUserId", async () => {
		mocks.list.mockResolvedValue(["uploads/user-1/pictures/photo.png"]);

		await migrateUserStorage("user-1", "user-1");

		expect(mocks.list).not.toHaveBeenCalled();
		expect(mocks.read).not.toHaveBeenCalled();
		expect(mocks.write).not.toHaveBeenCalled();
		expect(mocks.delete).not.toHaveBeenCalled();
	});

	it("excludes exact erased keys and descendant prefixes without excluding sibling names", async () => {
		const erased = "uploads/guest-1/pdfs/removed";
		const removedFile = "uploads/guest-1/pictures/old.png";
		const kept = [`${erased}-next/cache.pdf`, `${removedFile}-next`, "uploads/guest-1/pictures/new.png"];
		mocks.list.mockResolvedValue([`${erased}/cache.pdf`, removedFile, ...kept]);
		mocks.read.mockResolvedValue({ data: new Uint8Array([1]), size: 1 });
		mocks.write.mockResolvedValue(undefined);
		mocks.delete.mockResolvedValue(true);
		const cleanup = await migrateUserStorage("guest-1", "user-2", [erased, removedFile]);
		expect(mocks.read.mock.calls.map(([key]) => key)).toEqual(kept);
		expect(mocks.write.mock.calls.map(([file]) => file.key)).toEqual(
			kept.map((key) => key.replace("/guest-1/", "/user-2/")),
		);
		await cleanup?.();
		expect(mocks.delete.mock.calls.map(([key]) => key)).toEqual(kept);
	});

	it("attempts every copied key cleanup even if one delete fails, without deleting the prefix", async () => {
		const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const guestKey1 = "uploads/guest-1/pictures/photo1.png";
		const guestKey2 = "uploads/guest-1/pictures/photo2.png";
		mocks.list.mockResolvedValue([guestKey1, guestKey2]);
		mocks.read.mockImplementation(async () => ({
			data: new Uint8Array([1]),
			size: 1,
			contentType: "image/png",
		}));
		mocks.write.mockResolvedValue(undefined);
		mocks.delete.mockRejectedValueOnce(new Error("Storage timeout on key 1")).mockResolvedValue(true);

		const cleanup = await migrateUserStorage("guest-1", "user-2");
		expect(mocks.delete).not.toHaveBeenCalled();
		await cleanup?.();
		expect(mocks.delete).toHaveBeenCalledWith(guestKey1);
		expect(mocks.delete).toHaveBeenCalledWith(guestKey2);
		expect(mocks.delete).not.toHaveBeenCalledWith("uploads/guest-1/");
		expect(mocks.delete).toHaveBeenCalledTimes(2);
		expect(consoleWarn).toHaveBeenCalled();
		consoleWarn.mockRestore();
	});

	it("preserves every source file when one listed file cannot be read", async () => {
		const guestKey1 = "uploads/guest-1/pictures/photo1.png";
		const guestKey2 = "uploads/guest-1/pictures/photo2.png";
		mocks.list.mockResolvedValue([guestKey1, guestKey2]);
		mocks.read.mockImplementation(async (key: string) => {
			if (key === guestKey1) return { data: new Uint8Array([1]), size: 1, contentType: "image/png" };
			return null;
		});
		mocks.write.mockResolvedValue(undefined);
		mocks.delete.mockResolvedValue(true);

		await expect(migrateUserStorage("guest-1", "user-2")).rejects.toThrow("Could not read");
		expect(mocks.delete).not.toHaveBeenCalled();
	});
});

describe("processImageForUpload", () => {
	it("stores the format the bytes have, not the one the client declared, and rejects anything else", async () => {
		const png = new Uint8Array(
			await sharp({ create: { width: 2, height: 2, channels: 3, background: "#fff" } })
				.png()
				.toBuffer(),
		);
		const html = new TextEncoder().encode("<html><script>alert(1)</script></html>");

		await expect(processImageForUpload(new File([png], "a.gif", { type: "image/gif" }))).resolves.toMatchObject({
			contentType: "image/jpeg",
		});
		await expect(processImageForUpload(new File([html], "a.png", { type: "image/png" }))).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});

		env.FLAG_DISABLE_IMAGE_PROCESSING = true;
		try {
			await expect(processImageForUpload(new File([png], "a.gif", { type: "image/gif" }))).resolves.toEqual({
				data: png,
				contentType: "image/png",
			});
			await expect(processImageForUpload(new File([html], "a.png", { type: "image/png" }))).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
		} finally {
			env.FLAG_DISABLE_IMAGE_PROCESSING = false;
		}
	});
});

describe("readStoredType", () => {
	const image = (width: number, height: number) =>
		sharp({ create: { width, height, channels: 3, background: "#fff" } });

	it("tells pictures and PDFs from their bytes, and refuses anything else", async () => {
		for (const format of ["png", "jpeg", "webp", "gif"] as const)
			await expect(readStoredType(await image(2, 2).toFormat(format).toBuffer())).resolves.toBe(`image/${format}`);
		await expect(readStoredType(new TextEncoder().encode("%PDF-1.7"))).resolves.toBe("application/pdf");
		await expect(readStoredType(new TextEncoder().encode("<html>%PDF-1.7</html>"))).resolves.toBeNull();
		await expect(readStoredType(await image(2, 2).tiff().toBuffer())).resolves.toBeNull();
	});

	it("refuses a picture that doesn't open or is over the pixel limit", async () => {
		const jpeg = await image(64, 64).jpeg().toBuffer();
		await expect(readStoredType(jpeg.subarray(0, 20))).resolves.toBeNull();
		await expect(readStoredType(await image(5000, 5000).png().toBuffer())).resolves.toBe("image/png");
		await expect(readStoredType(await image(5001, 5000).png().toBuffer())).resolves.toBeNull();
	});

	it("goes by the bytes alone where pictures aren't processed, as uploads do", async () => {
		env.FLAG_DISABLE_IMAGE_PROCESSING = true;
		try {
			const jpeg = await image(64, 64).jpeg().toBuffer();
			await expect(readStoredType(jpeg.subarray(0, 20))).resolves.toBe("image/jpeg");
			await expect(readStoredType(new TextEncoder().encode("<html></html>"))).resolves.toBeNull();
		} finally {
			env.FLAG_DISABLE_IMAGE_PROCESSING = false;
		}
	});
});
