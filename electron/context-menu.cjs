"use strict";

const DOWNLOADABLE_IMAGE_URL = /^(?:data:image\/|blob:|https?:\/\/)/i;

/** Electron shows no context menu by default, so the spellchecker's
 * suggestions were unreachable. Editable fields get the suggestions and the
 * standard edit commands; images get Copy/Save actions; other right-clicks
 * keep no menu. Renderer menus that call preventDefault() never reach the
 * "context-menu" event. */
function contextMenuTemplate(params, webContents) {
	if (!params.isEditable) {
		if (params.mediaType !== "image") return null;
		const canCopyImage = params.hasImageContents !== false && Number.isFinite(params.x) && Number.isFinite(params.y);
		const canSaveImage = typeof params.srcURL === "string" && DOWNLOADABLE_IMAGE_URL.test(params.srcURL);
		return [
			{ label: "Copy image", enabled: canCopyImage, click: () => webContents.copyImageAt(params.x, params.y) },
			{ label: "Save image as…", enabled: canSaveImage, click: () => webContents.downloadURL(params.srcURL) },
		];
	}
	const template = [];
	if (params.misspelledWord) {
		const suggestions = params.dictionarySuggestions ?? [];
		for (const suggestion of suggestions) {
			template.push({ label: suggestion, click: () => webContents.replaceMisspelling(suggestion) });
		}
		if (suggestions.length === 0) template.push({ label: "No Spelling Suggestions", enabled: false });
	}
	const flags = params.editFlags ?? {};
	template.push(
		{ role: "cut", enabled: Boolean(flags.canCut) },
		{ role: "copy", enabled: Boolean(flags.canCopy) },
		{ role: "paste", enabled: Boolean(flags.canPaste) },
		{ type: "separator" },
		{ role: "selectAll", enabled: Boolean(flags.canSelectAll) },
	);
	return template;
}

function attachContextMenu(win, { Menu }) {
	win.webContents.on("context-menu", (_event, params) => {
		const template = contextMenuTemplate(params, win.webContents);
		if (template) Menu.buildFromTemplate(template).popup({ window: win, frame: params.frame ?? undefined, sourceType: params.menuSourceType });
	});
}

module.exports = { contextMenuTemplate, attachContextMenu };
