import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { ClipboardImageDraft } from "../components/clipboard-images.ts";
import {
	addPhoneCaptureItem,
	closePhoneCapture,
	createPhoneCapture,
	getPhoneCapture,
	getPhoneCaptureItemFile,
	listOpenPhoneCaptures,
	removePhoneCaptureItem,
	resetPhoneCapturesForTests,
	subscribePhoneCapture,
	subscribePhoneCaptureList,
} from "../src/server/phone-capture.ts";
import { buildMobileHtml } from "../src/server/phone-mobile-ui.ts";
import {
	closePhoneUploadSession,
	createPhoneUploadSession,
} from "../src/server/phone-upload.ts";

const PNG_BYTES = Buffer.from([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
	0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
	0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
	0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
	0x89,
]);

let tempDir = "";

before(() => {
	tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-capture-test-"));
});

after(() => {
	resetPhoneCapturesForTests();
	if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("phone live capture store and 2-way draft sync", () => {
	it("isolates concurrent captures, replaces in-place, removes items, notifies subscribers, and closes cleanly on submit", () => {
		resetPhoneCapturesForTests();
		let listEvents = 0;
		const unsubList = subscribePhoneCaptureList(() => { listEvents++; });

		const capA = createPhoneCapture({
			label: "Luyện giải tích",
			deviceLabel: "Windows App",
			chatId: "chat_math",
			dockKind: "practice",
		});
		const capB = createPhoneCapture({
			label: "Tiếng Anh Hà Meo",
			deviceLabel: "Mac Chrome",
			chatId: "chat_eng",
			dockKind: "composer",
		});

		// Deduplication: repeated calls for the same box on the same device reuse the open captureId
		const capADupe = createPhoneCapture({
			label: "Luyện giải tích",
			deviceLabel: "Windows App",
			chatId: "chat_math",
			dockKind: "practice",
		});
		assert.equal(capADupe.captureId, capA.captureId, "same lesson box must not spawn duplicate banners");
		assert.equal(listOpenPhoneCaptures().length, 2);

		let capAEvents = 0;
		const unsubA = subscribePhoneCapture(capA.captureId, () => { capAEvents++; });

		assert.equal(listOpenPhoneCaptures().length, 2);
		assert.equal(capA.state, "open");
		assert.equal(capB.state, "open");

		const added1 = addPhoneCaptureItem(capA.captureId, {
			path: path.join(tempDir, "p1.png"),
			filename: "p1.png",
			mimeType: "image/png",
			size: 1200,
		});
		assert.equal(added1.ok, true);
		const added2 = addPhoneCaptureItem(capA.captureId, {
			path: path.join(tempDir, "p2.png"),
			filename: "p2.png",
			mimeType: "image/png",
			size: 1400,
		});
		assert.equal(added2.ok, true);

		// Replace first photo in place -> preserves order and count === 2
		const replaced = addPhoneCaptureItem(
			capA.captureId,
			{
				path: path.join(tempDir, "p1-sharp.png"),
				filename: "p1-sharp.png",
				mimeType: "image/png",
				size: 1800,
			},
			{ replaceItemId: added1.item.id },
		);
		assert.equal(replaced.ok, true);
		assert.equal(replaced.capture.items.length, 2);
		assert.equal(replaced.capture.items[0]?.filename, "p1-sharp.png");
		assert.equal(replaced.capture.items[0]?.replacedItemId, added1.item.id);
		assert.equal(replaced.capture.items[1]?.filename, "p2.png");
		assert.equal(getPhoneCaptureItemFile(capA.captureId, replaced.item.id)?.filename, "p1-sharp.png");

		// Undo / remove second item
		const removed = removePhoneCaptureItem(capA.captureId, added2.item.id);
		assert.equal(removed.ok, true);
		assert.equal(removed.capture.items.length, 1);

		// Closing capA on submit clears its items and leaves capB untouched
		const closed = closePhoneCapture(capA.captureId, "submitted");
		assert.equal(closed?.state, "submitted");
		assert.equal(closed?.items.length, 0);
		assert.equal(listOpenPhoneCaptures().length, 1);
		assert.equal(listOpenPhoneCaptures()[0]?.captureId, capB.captureId);
		// Tombstone remains readable briefly so phone can render "submitted"
		assert.equal(getPhoneCapture(capA.captureId)?.state, "submitted");

		// Uploads to a submitted capture fail cleanly with 410
		const rejected = addPhoneCaptureItem(capA.captureId, {
			path: path.join(tempDir, "late.png"),
			filename: "late.png",
			mimeType: "image/png",
			size: 500,
		});
		assert.equal(rejected.ok, false);
		assert.equal(rejected.status, 410);

		assert.ok(listEvents >= 5);
		assert.ok(capAEvents >= 5);
		unsubA();
		unsubList();
	});

	it("serves mobile companion capture upload and undo endpoints end-to-end", async () => {
		resetPhoneCapturesForTests();
		const attachmentsDir = path.join(tempDir, "attachments");
		fs.mkdirSync(attachmentsDir, { recursive: true });
		const session = await createPhoneUploadSession({
			enableTunnel: false,
			reuseExisting: false,
			attachmentsDir,
		});
		try {
			const cap = createPhoneCapture({ label: "Bài tập hình", dockKind: "question" });
			const baseUrl = `http://127.0.0.1:${session.port}/p/${encodeURIComponent(session.token)}/companion`;

			// List captures
			const listRes = await fetch(`${baseUrl}/captures`);
			assert.equal(listRes.status, 200);
			const listJson = (await listRes.json()) as { captures: Array<{ captureId: string }> };
			assert.equal(listJson.captures.length, 1);
			assert.equal(listJson.captures[0]?.captureId, cap.captureId);

			// Upload photo directly to capture
			const upRes = await fetch(
				`${baseUrl}/captures/${encodeURIComponent(cap.captureId)}/upload?name=page1.png&mime=image%2Fpng`,
				{
					method: "POST",
					headers: { "Content-Type": "image/png" },
					body: PNG_BYTES,
				},
			);
			assert.equal(upRes.status, 200);
			const upJson = (await upRes.json()) as { ok: boolean; item: { id: string; filename: string; path: string }; capture: { items: Array<{ id: string }> } };
			assert.equal(upJson.ok, true);
			assert.equal(upJson.capture.items.length, 1);
			assert.ok(fs.existsSync(upJson.item.path));

			// Replace photo in place
			const repRes = await fetch(
				`${baseUrl}/captures/${encodeURIComponent(cap.captureId)}/upload?name=page1-v2.png&mime=image%2Fpng&replace=${encodeURIComponent(upJson.item.id)}`,
				{
					method: "POST",
					headers: { "Content-Type": "image/png" },
					body: PNG_BYTES,
				},
			);
			assert.equal(repRes.status, 200);
			const repJson = (await repRes.json()) as { item: { id: string; replacedItemId?: string }; capture: { items: Array<{ id: string }> } };
			assert.equal(repJson.item.replacedItemId, upJson.item.id);
			assert.equal(repJson.capture.items.length, 1);

			// Undo / delete item from phone
			const delRes = await fetch(
				`${baseUrl}/captures/${encodeURIComponent(cap.captureId)}/items/${encodeURIComponent(repJson.item.id)}`,
				{ method: "DELETE" },
			);
			assert.equal(delRes.status, 200);
			const delJson = (await delRes.json()) as { capture: { items: unknown[] } };
			assert.equal(delJson.capture.items.length, 0);
		} finally {
			await closePhoneUploadSession(session.sessionId);
			resetPhoneCapturesForTests();
		}
	});

	it("supports 2-way external image sync and accept hook in ClipboardImageDraft", () => {
		const draft = new ClipboardImageDraft();
		const removedKeys: string[] = [];
		const acceptedBatches: string[][] = [];
		draft.onExternalRemove((key) => removedKeys.push(key));
		draft.onAccepted((keys) => acceptedBatches.push(keys));

		const f1 = new File([PNG_BYTES], "a.png", { type: "image/png" });
		const f2 = new File([PNG_BYTES], "b.png", { type: "image/png" });
		const f1New = new File([PNG_BYTES], "a-fixed.png", { type: "image/png" });

		assert.equal(draft.upsertExternal("item-1", f1), true);
		assert.equal(draft.upsertExternal("item-1", f1), false); // dedupe
		assert.equal(draft.upsertExternal("item-2", f2), true);
		assert.equal(draft.images.length, 2);

		// Replace in place preserves slot order
		assert.equal(draft.replaceExternal("item-1", "item-1b", f1New), true);
		assert.equal(draft.images[0]?.externalKey, "item-1b");
		assert.equal(draft.images[0]?.file.name, "a-fixed.png");
		assert.equal(draft.images[1]?.externalKey, "item-2");

		// Desktop × removal fires external remove listener
		draft.remove(new Set([draft.images[1]!.id]), true);
		assert.deepEqual(removedKeys, ["item-2"]);
		assert.equal(draft.images.length, 1);

		// Submit accept clears thumbnails and notifies accepted listener without firing remove
		const captured = draft.capture(() => {});
		captured.accepted();
		assert.equal(draft.images.length, 0);
		assert.deepEqual(acceptedBatches, [["item-1b"]]);
		assert.deepEqual(removedKeys, ["item-2"]);
	});

	it("renders valid ES5-compatible mobile companion script with live capture UI", () => {
		const html = buildMobileHtml("/mobile/upload");
		assert.ok(html.includes("capture-live-banner"));
		assert.ok(html.includes("capture-empty-card"));
		assert.ok(html.includes("/captures/stream"));
		const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
		assert.ok(scriptMatch?.[1], "mobile HTML must contain inline script");
		assert.doesNotThrow(() => new Function(scriptMatch[1]!));
	});
});
