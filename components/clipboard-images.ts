import { isSubmissionImageMimeType } from "@/src/core";
import { MAX_IMPORT_BODY_BYTES } from "@/lib/notes-import-limits";

/** Clipboard files and items can expose the same native file through separate
 * JS wrappers. Keep one copy across the two lists and preserve repeats within
 * a list when the learner actually copied the same image more than once. */
export function claimClipboardImages(event: ClipboardEvent, receive?: (files: File[]) => void): boolean {
	const transfer = event.clipboardData;
	if (!receive || event.defaultPrevented || !transfer) return false;
	const files = Array.from(transfer.files ?? []).filter(file => file.type.startsWith("image/"));
	const key = (file: File) => JSON.stringify([file.name, file.size, file.type]);
	const remainingMatches = new Map<string, number>();
	for (const file of files) {
		const signature = key(file);
		remainingMatches.set(signature, (remainingMatches.get(signature) ?? 0) + 1);
	}
	for (const item of Array.from(transfer.items ?? [])) {
		if (item.kind !== "file" || !item.type.startsWith("image/")) continue;
		let file = item.getAsFile();
		if (!file) continue;
		if (!file.type) file = new File([file], file.name, { type: item.type, lastModified: file.lastModified });
		const signature = key(file);
		const matches = remainingMatches.get(signature) ?? 0;
		if (matches) remainingMatches.set(signature, matches - 1);
		else files.push(file);
	}
	if (!files.length) return false;
	event.preventDefault();
	receive(files);
	return true;
}

export type ClipboardImage = { id: number; file: File; externalKey?: string };

/** In-memory only, owned alongside the eligible field's existing text draft.
 * Preview URLs belong to the mounted thumbnails, not to this draft. */
export class ClipboardImageDraft {
	images: ClipboardImage[] = [];
	notice = "";
	private nextId = 0;
	private acceptedListeners = new Set<(removedExternalKeys: string[]) => void>();
	private removeListeners = new Set<(externalKey: string) => void>();

	onAccepted(listener: (removedExternalKeys: string[]) => void): () => void {
		this.acceptedListeners.add(listener);
		return () => {
			this.acceptedListeners.delete(listener);
		};
	}

	onExternalRemove(listener: (externalKey: string) => void): () => void {
		this.removeListeners.add(listener);
		return () => {
			this.removeListeners.delete(listener);
		};
	}

	add(files: readonly File[]) {
		const next = [...this.images];
		// The existing Next proxy limit also applies to /api/chat's JSON body.
		// Check encoded size (not just original file size); the final request
		// including other channels is checked after preparation.
		const encodedSize = (file: File) => 4 * Math.ceil(file.size / 3);
		let size = next.reduce((sum, image) => sum + encodedSize(image.file), 0);
		const notices = new Set<string>();
		for (const file of files) {
			if (!file.size || !isSubmissionImageMimeType(file.type)) notices.add("Paste a PNG, JPEG, WebP, or GIF image.");
			else if (size + encodedSize(file) >= MAX_IMPORT_BODY_BYTES) notices.add("The pasted images are too large to submit together. Remove an image or paste a smaller one.");
			else { next.push({ id: ++this.nextId, file }); size += encodedSize(file); }
		}
		this.images = next;
		this.notice = [...notices].join(" ");
	}

	upsertExternal(externalKey: string, file: File): boolean {
		if (this.images.some(image => image.externalKey === externalKey)) return false;
		const encodedSize = (f: File) => 4 * Math.ceil(f.size / 3);
		const size = this.images.reduce((sum, image) => sum + encodedSize(image.file), 0);
		if (!file.size || !isSubmissionImageMimeType(file.type)) {
			this.notice = "Paste a PNG, JPEG, WebP, or GIF image.";
			return false;
		}
		if (size + encodedSize(file) >= MAX_IMPORT_BODY_BYTES) {
			this.notice = "The pasted images are too large to submit together. Remove an image or paste a smaller one.";
			return false;
		}
		this.images = [...this.images, { id: ++this.nextId, file, externalKey }];
		this.notice = "";
		return true;
	}

	replaceExternal(oldKey: string, newKey: string, file: File): boolean {
		const idx = this.images.findIndex(image => image.externalKey === oldKey);
		if (idx < 0) return this.upsertExternal(newKey, file);
		const encodedSize = (f: File) => 4 * Math.ceil(f.size / 3);
		const size = this.images.reduce((sum, image, i) => sum + (i === idx ? 0 : encodedSize(image.file)), 0);
		if (!file.size || !isSubmissionImageMimeType(file.type)) {
			this.notice = "Paste a PNG, JPEG, WebP, or GIF image.";
			return false;
		}
		if (size + encodedSize(file) >= MAX_IMPORT_BODY_BYTES) {
			this.notice = "The pasted images are too large to submit together. Remove an image or paste a smaller one.";
			return false;
		}
		const next = [...this.images];
		next[idx] = { id: ++this.nextId, file, externalKey: newKey };
		this.images = next;
		this.notice = "";
		return true;
	}

	removeExternal(externalKey: string): boolean {
		const before = this.images.length;
		this.images = this.images.filter(image => image.externalKey !== externalKey);
		if (this.images.length !== before) {
			this.notice = "";
			return true;
		}
		return false;
	}

	remove(ids: ReadonlySet<number>, notifyExternal = false) {
		const removedKeys: string[] = [];
		if (notifyExternal) {
			for (const image of this.images) {
				if (ids.has(image.id) && image.externalKey) removedKeys.push(image.externalKey);
			}
		}
		this.images = this.images.filter(image => !ids.has(image.id));
		this.notice = "";
		if (notifyExternal) {
			for (const key of removedKeys) {
				for (const fn of this.removeListeners) fn(key);
			}
		}
	}

	capture(onChange: () => void) {
		const files = this.images.map(image => image.file);
		const ids = new Set(this.images.map(image => image.id));
		const externalKeys = this.images
			.filter(image => ids.has(image.id) && image.externalKey)
			.map(image => image.externalKey!);
		return {
			files,
			ids,
			accepted: () => {
				this.remove(ids, false);
				onChange();
				for (const fn of this.acceptedListeners) fn(externalKeys);
			},
		};
	}
}
