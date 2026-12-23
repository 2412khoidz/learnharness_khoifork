import React, { act, useRef, useState } from "react";
(globalThis as Record<string, unknown>).React = React;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { createRoot } from "react-dom/client";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { PathInput } from "../components/path-input.tsx";
import { readPathInput, restorePathSelection } from "../components/path-input-dom.ts";
import { PhoneUploadButton, resetPhoneUploadCoordinatorForTests } from "../components/phone-upload-button.tsx";
import { MobileCompanionButton } from "../components/mobile-companion-button.tsx";
import { Composer } from "../components/composer.tsx";
import { QuestionDock } from "../components/question-dock.tsx";
import { PracticeDock } from "../components/practice-dock.tsx";
import { ATTACHMENT_NOTICE_EVENT } from "../src/core/index.ts";
import { installModalDom } from "./modal-dom.ts";

const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
const originalFetch = globalThis.fetch;
const cleanups: (() => Promise<void> | void)[] = [];

function setupDom() {
	const dom = parseHTML("<html><head></head><body><div id='root'></div></body></html>");
	const selection = {
		anchorNode: null as Node | null,
		anchorOffset: 0,
		focusNode: null as Node | null,
		focusOffset: 0,
		setBaseAndExtent(anchorNode: Node, anchorOffset: number, focusNode: Node, focusOffset: number) {
			Object.assign(this, { anchorNode, anchorOffset, focusNode, focusOffset });
		},
	};
	Object.assign(dom.document, { getSelection: () => selection, oninput: null });
	const globals = {
		window: dom.window,
		document: dom.document,
		Element: dom.window.Element,
		HTMLElement: dom.window.HTMLElement,
		Event: dom.window.Event,
		KeyboardEvent: dom.window.KeyboardEvent,
	};
	const saved = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	Object.assign(globalThis, globals);
	const restoreModal = installModalDom(dom);
	return {
		dom,
		cleanup() {
			restoreModal();
			for (const [key, descriptor] of saved) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
		},
	};
}

async function mount(element: React.ReactElement) {
	const env = setupDom();
	const host = env.dom.document.createElement("div") as unknown as HTMLElement;
	env.dom.document.body.append(host);
	const root = createRoot(host);
	const dispose = async () => {
		await act(async () => { root.unmount(); });
		host.remove();
		env.cleanup();
	};
	cleanups.push(dispose);
	await act(async () => {
		root.render(<InteractionLayersProvider>{element}</InteractionLayersProvider>);
	});
	return { dom: env.dom, host, dispose };
}

afterEach(async () => {
	globalThis.fetch = originalFetch;
	resetPhoneUploadCoordinatorForTests();
	for (const fn of cleanups.splice(0).reverse()) await fn();
});

function InputHarness({ fileInsertion = true, initial = "" }: { fileInsertion?: boolean; initial?: string }) {
	const [value, setValue] = useState(initial);
	const ref = useRef<HTMLDivElement>(null);
	return (
		<div>
			<PathInput ref={ref} value={value} onValueChange={setValue} fileInsertion={fileInsertion} />
			<PhoneUploadButton editorRef={ref} />
		</div>
	);
}

describe("PathInput Ctrl+V clipboard image paste", () => {
	it("uploads pasted image files via /api/attachments and inserts path chips at the caret", async () => {
		const calls: string[] = [];
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			calls.push(String(input));
			return new Response(JSON.stringify({
				path: "C:\\data\\attachments\\paste-1.png",
				filename: "paste-1.png",
				mimeType: "image/png",
				size: 12,
			}), { status: 200, headers: { "Content-Type": "application/json" } });
		}) as typeof fetch;

		const { dom, host } = await mount(<InputHarness initial="See  now" />);
		const editor = host.querySelector<HTMLDivElement>("[data-file-path-input]")!;
		editor.focus();
		restorePathSelection(editor, { anchor: 4, focus: 4 });
		dom.document.dispatchEvent(new dom.window.Event("selectionchange"));

		const file = new File([PNG_BYTES], "clip.png", { type: "image/png" });
		const paste = new dom.window.Event("paste", { bubbles: true, cancelable: true });
		Object.assign(paste, {
			clipboardData: {
				getData: () => "",
				items: [{ kind: "file", type: "image/png", getAsFile: () => file }],
				files: [file],
			},
		});

		await act(async () => {
			editor.dispatchEvent(paste);
			await new Promise((r) => setTimeout(r, 25));
		});

		assert.deepEqual(calls, ["/api/attachments"]);
		assert.equal(readPathInput(editor), "See `C:\\data\\attachments\\paste-1.png` now");
	});

	it("skips /api/attachments upload and path-chip insertion when onPasteImages already claimed the image", async () => {
		const calls: string[] = [];
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			calls.push(String(input));
			return new Response(JSON.stringify({ path: "C:\\data\\attachments\\should-not-upload.png" }), { status: 200 });
		}) as typeof fetch;

		let claimed = 0;
		function NativeImageInputHarness() {
			const [value, setValue] = useState("");
			return (
				<PathInput
					value={value}
					onValueChange={setValue}
					onPasteImages={(event) => {
						claimed++;
						event.preventDefault();
					}}
				/>
			);
		}

		const { dom, host } = await mount(<NativeImageInputHarness />);
		const editor = host.querySelector<HTMLDivElement>("[data-file-path-input]")!;
		editor.focus();

		const file = new File([PNG_BYTES], "clip.png", { type: "image/png" });
		const imageOnlyPaste = new dom.window.Event("paste", { bubbles: true, cancelable: true });
		Object.assign(imageOnlyPaste, {
			clipboardData: {
				getData: () => "",
				items: [{ kind: "file", type: "image/png", getAsFile: () => new File([PNG_BYTES], "clip.png", { type: "image/png" }) }],
				files: [file],
			},
		});
		await act(async () => {
			editor.dispatchEvent(imageOnlyPaste);
			await new Promise((r) => setTimeout(r, 25));
		});
		assert.equal(claimed, 1);
		assert.deepEqual(calls, []);
		assert.equal(readPathInput(editor), "");

		const mixedPaste = new dom.window.Event("paste", { bubbles: true, cancelable: true });
		Object.assign(mixedPaste, {
			clipboardData: {
				getData: (t: string) => t === "text/plain" ? "kept text" : "",
				items: [{ kind: "file", type: "image/png", getAsFile: () => file }],
				files: [file],
			},
		});
		await act(async () => {
			editor.dispatchEvent(mixedPaste);
			await new Promise((r) => setTimeout(r, 25));
		});
		assert.equal(claimed, 2);
		assert.deepEqual(calls, []);
		assert.equal(readPathInput(editor), "kept text");
	});

	it("prefers text/plain over image when both are present and skips upload when fileInsertion=false", async () => {
		let fetchCount = 0;
		globalThis.fetch = (async () => {
			fetchCount++;
			return new Response("{}", { status: 500 });
		}) as typeof fetch;

		const first = await mount(<InputHarness />);
		const editor = first.host.querySelector<HTMLDivElement>("[role='textbox']")!;
		editor.focus();
		const file = new File([PNG_BYTES], "excel.png", { type: "image/png" });
		const mixedPaste = new first.dom.window.Event("paste", { bubbles: true, cancelable: true });
		Object.assign(mixedPaste, {
			clipboardData: {
				getData: (t: string) => t === "text/plain" ? "copied text" : "",
				files: [file],
			},
		});
		await act(async () => { editor.dispatchEvent(mixedPaste); });
		assert.equal(fetchCount, 0);
		assert.equal(readPathInput(editor), "copied text");
		await first.dispose();

		const disabled = await mount(<InputHarness fileInsertion={false} />);
		const disabledEditor = disabled.host.querySelector<HTMLDivElement>("[role='textbox']")!;
		disabledEditor.focus();
		const imgOnly = new disabled.dom.window.Event("paste", { bubbles: true, cancelable: true });
		Object.assign(imgOnly, { clipboardData: { getData: () => "", files: [file] } });
		await act(async () => { disabledEditor.dispatchEvent(imgOnly); });
		assert.equal(fetchCount, 0);
		assert.equal(readPathInput(disabledEditor), "");
	});

	it("emits ATTACHMENT_NOTICE_EVENT without mutating draft when upload fails", async () => {
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ error: "Image exceeds 25 MB" }), { status: 413 })
		) as typeof fetch;

		const { dom, host } = await mount(<InputHarness initial="keep draft" />);
		const notices: string[] = [];
		const onNotice = (e: Event) => { notices.push(String((e as CustomEvent).detail)); };
		dom.window.addEventListener(ATTACHMENT_NOTICE_EVENT, onNotice);
		cleanups.push(() => dom.window.removeEventListener(ATTACHMENT_NOTICE_EVENT, onNotice));

		const editor = host.querySelector<HTMLDivElement>("[data-file-path-input]")!;
		const file = new File([PNG_BYTES], "huge.png", { type: "image/png" });
		const paste = new dom.window.Event("paste", { bubbles: true, cancelable: true });
		Object.assign(paste, { clipboardData: { getData: () => "", files: [file] } });

		await act(async () => {
			editor.dispatchEvent(paste);
			await new Promise((r) => setTimeout(r, 25));
		});
		assert.equal(readPathInput(editor), "keep draft");
		assert.deepEqual(notices, ["Image exceeds 25 MB"]);
	});
});

describe("PhoneUploadButton QR modal and docks", () => {
	it("keeps companion alive on Done/close, supports New code forceNew, and stops server on Disconnect", async () => {
		let deletedSession = "";
		let pollCount = 0;
		const postBodies: Array<Record<string, unknown> | null> = [];
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === "/api/attachments/phone" && init?.method === "POST") {
				let parsed: Record<string, unknown> | null = null;
				if (typeof init.body === "string") {
					parsed = JSON.parse(init.body) as Record<string, unknown>;
				}
				postBodies.push(parsed);
				return new Response(JSON.stringify({
					sessionId: parsed?.forceNew ? "sess-2" : "sess-1",
					token: parsed?.forceNew ? "tok-xyz" : "tok-abc",
					port: 49999,
					defaultAddress: "192.168.1.42",
					addresses: [
						{ address: "192.168.1.42", interfaceName: "Wi-Fi", recommended: true },
						{ address: "10.0.0.9", interfaceName: "Ethernet", recommended: false },
					],
					expiresAt: Date.now() + 60_000,
				}), { status: 200 });
			}
			if (url.startsWith("/api/attachments/phone?sessionId=") && (!init?.method || init.method === "GET")) {
				pollCount++;
				if (pollCount === 1) {
					return new Response(JSON.stringify({
						active: true,
						expiresAt: Date.now() + 60_000,
						uploads: [{
							index: 0,
							path: "C:\\data\\attachments\\phone-page1.jpg",
							filename: "phone-page1.jpg",
							mimeType: "image/jpeg",
							size: 4200,
							receivedAt: Date.now(),
						}],
						nextIndex: 1,
					}), { status: 200 });
				}
				return new Response(JSON.stringify({ active: true, expiresAt: Date.now() + 60_000, uploads: [], nextIndex: 1 }), { status: 200 });
			}
			if (url.startsWith("/api/attachments/phone?sessionId=") && init?.method === "DELETE") {
				deletedSession = new URL(`http://localhost${url}`).searchParams.get("sessionId") ?? "";
				return new Response(JSON.stringify({ closed: true }), { status: 200 });
			}
			return new Response("{}", { status: 404 });
		}) as typeof fetch;

		const { dom, host } = await mount(<InputHarness />);
		const button = host.querySelector<HTMLButtonElement>('[data-testid="phone-upload"]')!;
		const editor = host.querySelector<HTMLDivElement>("[data-file-path-input]")!;

		await act(async () => {
			button.click();
			await new Promise((r) => setTimeout(r, 30));
		});

		const dialog = dom.document.body.querySelector('[data-testid="phone-upload-dialog"]')!;
		assert.ok(dialog, "QR dialog must mount when clicked");
		assert.ok(dialog.querySelector('svg[role="img"]'), "QR SVG must render");
		assert.match(dialog.textContent ?? "", /http:\/\/192\.168\.1\.42:49999\/p\/tok-abc/);

		// Switch LAN IP interface
		const select = dialog.querySelector("select")!;
		await act(async () => {
			select.options[1]!.selected = true;
			select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
		});
		assert.match(dialog.textContent ?? "", /http:\/\/10\.0\.0\.9:49999\/p\/tok-abc/);

		// Wait for poll interval to deliver uploaded photo path
		await act(async () => {
			await new Promise((r) => setTimeout(r, 850));
		});
		assert.match(dialog.querySelector('[data-testid="phone-upload-received"]')?.textContent ?? "", /phone-page1\.jpg/);
		assert.equal(readPathInput(editor), "`C:\\data\\attachments\\phone-page1.jpg`");

		// Close via Done button -> hides dialog WITHOUT tearing down the phone session (no HTTP 404 on phone)
		const doneBtn = Array.from(dialog.querySelectorAll("button")).find((b) => b.textContent?.includes("Done"))!;
		await act(async () => {
			doneBtn.click();
			await new Promise((r) => setTimeout(r, 30));
		});
		assert.equal(dom.document.body.querySelector('[data-testid="phone-upload-dialog"]'), null);
		assert.equal(deletedSession, "");
		assert.ok(host.querySelector('[data-testid="phone-connected-dot"]'), "Background indicator stays lit");

		// Reopen QR dialog, trigger New code (forceNew), then explicitly click Disconnect -> calls DELETE
		await act(async () => {
			button.click();
			await new Promise((r) => setTimeout(r, 30));
		});
		const reopened = dom.document.body.querySelector('[data-testid="phone-upload-dialog"]')!;
		const newCodeBtn = Array.from(reopened.querySelectorAll("button")).find((b) => b.textContent?.includes("New code"))!;
		await act(async () => {
			newCodeBtn.click();
			await new Promise((r) => setTimeout(r, 30));
		});
		assert.ok(postBodies.some((b) => b?.forceNew === true));

		const disconnectBtn = Array.from(reopened.querySelectorAll("button")).find((b) => b.textContent?.includes("Disconnect"))!;
		await act(async () => {
			disconnectBtn.click();
			await new Promise((r) => setTimeout(r, 30));
		});
		assert.equal(deletedSession, "sess-2");
		assert.equal(host.querySelector('[data-testid="phone-connected-dot"]'), null);
	});

	it("renders PhoneUploadButton inside Composer, QuestionDock, and PracticeDock", async () => {
		const cMount = await mount(
			<Composer busy={false} value="" onChange={() => {}} onSend={() => {}} onStop={() => {}} canSend={false} />,
		);
		assert.ok(cMount.host.querySelector('[data-testid="phone-upload"]'));
		await cMount.dispose();

		const qMount = await mount(
			<QuestionDock toolName="ask_user_question" toolCallId="q1" input={{ question: "Show your proof" }} expanded onExpand={() => {}} onSubmit={() => {}} />,
		);
		assert.ok(qMount.host.querySelector('[data-testid="phone-upload"]'));
		await qMount.dispose();

		const pMount = await mount(
			<PracticeDock problemCallId="p1" input={{ statement: "Prove it" }} expanded onExpand={() => {}} onSubmit={() => {}} />,
		);
		assert.ok(pMount.host.querySelector('[data-testid="phone-upload"]'));
	});

	it("transitions from tunnel starting to ready on poll and lets the user toggle HTTPS vs LAN mode", async () => {
		let pollCount = 0;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === "/api/attachments/phone" && init?.method === "POST") {
				return new Response(JSON.stringify({
					sessionId: "sess-tun",
					token: "tok-tun",
					port: 49999,
					defaultAddress: "192.168.1.42",
					addresses: [
						{ address: "192.168.1.42", interfaceName: "Wi-Fi", recommended: true },
						{ address: "10.0.0.9", interfaceName: "Ethernet", recommended: false },
					],
					expiresAt: Date.now() + 60_000,
					tunnelStatus: "starting",
					tunnelUrl: null,
					tunnelError: null,
				}), { status: 200 });
			}
			if (url.startsWith("/api/attachments/phone?sessionId=sess-tun") && (!init?.method || init.method === "GET")) {
				pollCount++;
				if (pollCount === 1) {
					return new Response(JSON.stringify({
						active: true,
						expiresAt: Date.now() + 60_000,
						uploads: [],
						nextIndex: 0,
						tunnelStatus: "ready",
						tunnelUrl: "https://demo123.lhr.life",
						tunnelError: null,
					}), { status: 200 });
				}
				return new Response(JSON.stringify({
					active: true,
					expiresAt: Date.now() + 60_000,
					uploads: [],
					nextIndex: 0,
					tunnelStatus: "ready",
					tunnelUrl: "https://demo123.lhr.life",
					tunnelError: null,
				}), { status: 200 });
			}
			if (url.startsWith("/api/attachments/phone?sessionId=sess-tun") && init?.method === "DELETE") {
				return new Response(JSON.stringify({ closed: true }), { status: 200 });
			}
			return new Response("{}", { status: 404 });
		}) as typeof fetch;

		const { dom, host } = await mount(<InputHarness />);
		const button = host.querySelector<HTMLButtonElement>('[data-testid="phone-upload"]')!;

		await act(async () => {
			button.click();
			await new Promise((r) => setTimeout(r, 30));
		});

		const dialog = dom.document.body.querySelector('[data-testid="phone-upload-dialog"]')!;
		assert.ok(dialog.querySelector('[data-testid="phone-tunnel-starting"]'));
		assert.ok(dialog.querySelector('[data-testid="phone-mode-toggle"]'), "mode toggle must appear immediately");
		assert.equal(dialog.querySelector('svg[role="img"]'), null, "must not show LAN QR while HTTPS mode is selected");
		assert.equal(dialog.textContent?.includes("http://192.168.1.42:49999/p/tok-tun"), false);

		// User can immediately switch to Same Wi-Fi (LAN) while HTTPS tunnel is still starting.
		const switchNowBtn = dialog.querySelector<HTMLButtonElement>('[data-testid="phone-switch-lan-now"]')!;
		assert.ok(switchNowBtn);
		await act(async () => {
			switchNowBtn.click();
		});
		assert.match(dialog.textContent ?? "", /http:\/\/192\.168\.1\.42:49999\/p\/tok-tun/);
		assert.ok(dialog.querySelector('svg[role="img"]'));
		assert.ok(dialog.querySelector('select[aria-label="Network IP"]'));

		// Switch back to HTTPS mode and wait for poll to transition from starting -> ready.
		await act(async () => {
			dialog.querySelector<HTMLButtonElement>('[data-testid="phone-mode-tunnel"]')!.click();
		});
		assert.ok(dialog.querySelector('[data-testid="phone-tunnel-starting"]'));

		await act(async () => {
			await new Promise((r) => setTimeout(r, 950));
		});

		assert.equal(dialog.querySelector('[data-testid="phone-tunnel-starting"]'), null);
		assert.ok(dialog.querySelector('[data-testid="phone-mode-toggle"]'));
		assert.match(dialog.textContent ?? "", /https:\/\/demo123\.lhr\.life\/p\/tok-tun/);
		assert.equal(dialog.querySelector('select[aria-label="Network IP"]'), null);

		const lanBtn = dialog.querySelector<HTMLButtonElement>('[data-testid="phone-mode-lan"]')!;
		const tunnelBtn = dialog.querySelector<HTMLButtonElement>('[data-testid="phone-mode-tunnel"]')!;
		assert.equal(tunnelBtn.getAttribute("aria-pressed"), "true");

		await act(async () => {
			lanBtn.click();
		});
		assert.match(dialog.textContent ?? "", /http:\/\/192\.168\.1\.42:49999\/p\/tok-tun/);
		assert.ok(dialog.querySelector('select[aria-label="Network IP"]'));

		await act(async () => {
			tunnelBtn.click();
		});
		assert.match(dialog.textContent ?? "", /https:\/\/demo123\.lhr\.life\/p\/tok-tun/);

		const doneBtn = Array.from(dialog.querySelectorAll("button")).find((b) => b.textContent?.includes("Done"))!;
		await act(async () => {
			doneBtn.click();
			await new Promise((r) => setTimeout(r, 30));
		});
		assert.equal(dom.document.body.querySelector('[data-testid="phone-upload-dialog"]'), null);
	});

	it("persistent QR session across remounted docks auto-inserts only new photos and allows explicit re-insert of earlier photos", async () => {
		const uploads = [
			{
				index: 0,
				path: "C:\\data\\attachments\\photo1.jpg",
				filename: "photo1.jpg",
				mimeType: "image/jpeg",
				size: 3100,
				receivedAt: Date.now(),
			},
		];
		const sinceCalls: number[] = [];
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === "/api/attachments/phone" && init?.method === "POST") {
				return new Response(JSON.stringify({
					sessionId: "sess-persist",
					token: "tok-persist",
					port: 49999,
					defaultAddress: "192.168.1.42",
					addresses: [{ address: "192.168.1.42", interfaceName: "Wi-Fi", recommended: true }],
					expiresAt: Date.now() + 60_000,
				}), { status: 200 });
			}
			if (url.startsWith("/api/attachments/phone?sessionId=sess-persist") && (!init?.method || init.method === "GET")) {
				const since = Number(new URL(`http://localhost${url}`).searchParams.get("since") ?? "0");
				sinceCalls.push(since);
				return new Response(JSON.stringify({
					active: true,
					expiresAt: Date.now() + 60_000,
					uploads: uploads.slice(since),
					nextIndex: uploads.length,
				}), { status: 200 });
			}
			return new Response("{}", { status: 404 });
		}) as typeof fetch;

		// Turn 1: take photo1 inside dock 1, then close via Done and unmount dock 1.
		const dock1 = await mount(<InputHarness />);
		await act(async () => {
			dock1.host.querySelector<HTMLButtonElement>('[data-testid="phone-upload"]')!.click();
			await new Promise((r) => setTimeout(r, 30));
		});
		await act(async () => {
			await new Promise((r) => setTimeout(r, 800));
		});
		const editor1 = dock1.host.querySelector<HTMLDivElement>("[data-file-path-input]")!;
		assert.equal(readPathInput(editor1), "`C:\\data\\attachments\\photo1.jpg`");
		const done1 = Array.from(dock1.dom.document.body.querySelectorAll("button")).find((b) => b.textContent?.includes("Done"))!;
		await act(async () => { done1.click(); });
		await dock1.dispose();

		// Phone captures photo2 during turn 2.
		uploads.push({
			index: 1,
			path: "C:\\data\\attachments\\photo2.jpg",
			filename: "photo2.jpg",
			mimeType: "image/jpeg",
			size: 4200,
			receivedAt: Date.now(),
		});

		// Turn 2: fresh dock mounts with persistent session indicator already lit.
		const dock2 = await mount(<InputHarness />);
		assert.ok(dock2.host.querySelector('[data-testid="phone-connected-dot"]'));
		await act(async () => {
			dock2.host.querySelector<HTMLButtonElement>('[data-testid="phone-upload"]')!.click();
			await new Promise((r) => setTimeout(r, 30));
		});
		await act(async () => {
			await new Promise((r) => setTimeout(r, 800));
		});

		const editor2 = dock2.host.querySelector<HTMLDivElement>("[data-file-path-input]")!;
		assert.ok(sinceCalls.every((s, idx) => idx === 0 || s >= 1), `turn 2 poll must advance since cursor (${sinceCalls.join(",")})`);
		assert.equal(readPathInput(editor2), "`C:\\data\\attachments\\photo2.jpg`", "earlier photo1 must NOT be auto-inserted into turn 2");

		// User explicitly picks earlier photo1 with 1 click -> inserts alongside photo2.
		const dialog2 = dock2.dom.document.body.querySelector('[data-testid="phone-upload-dialog"]')!;
		const earlierBox = dialog2.querySelector('[data-testid="phone-upload-earlier"]')!;
		assert.match(earlierBox.textContent ?? "", /photo1\.jpg/);
		const reinsertBtn = dialog2.querySelector<HTMLButtonElement>('[data-testid="phone-insert-0"]')!;
		await act(async () => { reinsertBtn.click(); });
		assert.equal(
			readPathInput(editor2),
			"`C:\\data\\attachments\\photo2.jpg` `C:\\data\\attachments\\photo1.jpg`",
		);
		const done2 = Array.from(dialog2.querySelectorAll("button")).find((b) => b.textContent?.includes("Done"))!;
		await act(async () => {
			done2.click();
			await new Promise((r) => setTimeout(r, 30));
		});
	});

	it("offers quick no-password /p/<token> QR and opt-in Quick HTTPS fallback while Named Tunnel is active", async () => {
		const postBodies: Array<Record<string, unknown>> = [];
		let quickStarted = false;
		let tokenSeq = 1;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === "/api/attachments/phone" && init?.method === "POST") {
				const parsed = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
				postBodies.push(parsed);
				if (parsed.forceNew) tokenSeq += 1;
				if (parsed.forceQuickTunnel) {
					quickStarted = true;
					return new Response(JSON.stringify({
						sessionId: "sess-named",
						token: `tok-named-${tokenSeq}`,
						port: 49999,
						defaultAddress: "192.168.1.42",
						addresses: [{ address: "192.168.1.42", interfaceName: "Wi-Fi", recommended: true }],
						expiresAt: Date.now() + 60_000,
						tunnelStatus: "ready",
						tunnelUrl: "https://study.khoivahaanh.dev",
						namedTunnelUrl: "https://study.khoivahaanh.dev",
						namedTunnelStatus: "ready",
						passwordLoginActive: true,
						quickTunnelStatus: "starting",
						quickTunnelUrl: null,
						quickTunnelError: null,
					}), { status: 200 });
				}
				return new Response(JSON.stringify({
					sessionId: "sess-named",
					token: `tok-named-${tokenSeq}`,
					port: 49999,
					defaultAddress: "192.168.1.42",
					addresses: [{ address: "192.168.1.42", interfaceName: "Wi-Fi", recommended: true }],
					expiresAt: Date.now() + 60_000,
					tunnelStatus: "ready",
					tunnelUrl: "https://study.khoivahaanh.dev",
					namedTunnelUrl: "https://study.khoivahaanh.dev",
					namedTunnelStatus: "ready",
					passwordLoginActive: true,
				}), { status: 200 });
			}
			if (url.startsWith("/api/attachments/phone?sessionId=sess-named") && (!init?.method || init.method === "GET")) {
				return new Response(JSON.stringify({
					active: true,
					expiresAt: Date.now() + 60_000,
					uploads: [],
					nextIndex: 0,
					tunnelStatus: "ready",
					tunnelUrl: "https://study.khoivahaanh.dev",
					namedTunnelUrl: "https://study.khoivahaanh.dev",
					namedTunnelStatus: "ready",
					passwordLoginActive: true,
					...(quickStarted
						? {
							quickTunnelStatus: "ready",
							quickTunnelUrl: "https://backup-quick.trycloudflare.com",
							quickTunnelError: null,
						}
						: {}),
				}), { status: 200 });
			}
			return new Response("{}", { status: 404 });
		}) as typeof fetch;

		const { dom, host } = await mount(<InputHarness />);
		await act(async () => {
			host.querySelector<HTMLButtonElement>('[data-testid="phone-upload"]')!.click();
			await new Promise((r) => setTimeout(r, 30));
		});

		const dialog = dom.document.body.querySelector('[data-testid="phone-upload-dialog"]')!;
		assert.ok(dialog.querySelector('[data-testid="phone-mode-named"]'));
		assert.ok(dialog.querySelector('[data-testid="phone-mode-tunnel"]'));
		assert.ok(dialog.querySelector('[data-testid="phone-mode-lan"]'));
		assert.match(dialog.textContent ?? "", /https:\/\/study\.khoivahaanh\.dev\/mobile/);
		assert.equal(postBodies.some((b) => b.forceQuickTunnel === true), false, "must NOT auto-spawn Quick HTTPS when Named Tunnel is active");

		// Toggle to no-password /p/<token> QR directly on Named Tunnel
		const toggleQuickToken = dialog.querySelector<HTMLButtonElement>('[data-testid="phone-toggle-quick-token"]')!;
		assert.ok(toggleQuickToken);
		await act(async () => { toggleQuickToken.click(); });
		assert.match(dialog.textContent ?? "", /https:\/\/study\.khoivahaanh\.dev\/p\/tok-named-1/);
		assert.match(dialog.textContent ?? "", /Dùng link \/mobile/);

		// Toggle back to /mobile
		await act(async () => { toggleQuickToken.click(); });
		assert.match(dialog.textContent ?? "", /https:\/\/study\.khoivahaanh\.dev\/mobile/);

		// Clicking New code rotates token and switches straight to fresh /p/<token> QR
		const newCodeBtn = Array.from(dialog.querySelectorAll("button")).find((b) => b.textContent?.includes("New code"))!;
		await act(async () => {
			newCodeBtn.click();
			await new Promise((r) => setTimeout(r, 30));
		});
		assert.match(dialog.textContent ?? "", /https:\/\/study\.khoivahaanh\.dev\/p\/tok-named-2/);

		// Click Quick HTTPS fallback tab -> triggers forceQuickTunnel: true and transitions starting -> ready
		await act(async () => {
			dialog.querySelector<HTMLButtonElement>('[data-testid="phone-mode-tunnel"]')!.click();
			await new Promise((r) => setTimeout(r, 30));
		});
		assert.equal(postBodies.some((b) => b.forceQuickTunnel === true), true);
		assert.ok(dialog.querySelector('[data-testid="phone-tunnel-starting"]'));

		await act(async () => {
			await new Promise((r) => setTimeout(r, 900));
		});
		assert.match(dialog.textContent ?? "", /https:\/\/backup-quick\.trycloudflare\.com\/p\/tok-named-2/);

		// Named Tunnel tab remains intact and instant
		await act(async () => {
			dialog.querySelector<HTMLButtonElement>('[data-testid="phone-mode-named"]')!.click();
		});
		assert.match(dialog.textContent ?? "", /https:\/\/study\.khoivahaanh\.dev\/p\/tok-named-2/);

		const doneBtn = Array.from(dialog.querySelectorAll("button")).find((b) => b.textContent?.includes("Done"))!;
		await act(async () => {
			doneBtn.click();
			await new Promise((r) => setTimeout(r, 30));
		});
	});

	it("keeps Quick HTTPS selected in captureMode inside Composer without re-running startSession", async () => {
		let captureCreateCount = 0;
		let quickForced = false;
		let quickPollCount = 0;
		const captureBodyCalls: Array<{ includeSession?: boolean }> = [];
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === "/api/attachments/phone/capture" && init?.method === "POST") {
				captureCreateCount++;
				const parsed = typeof init.body === "string" ? (JSON.parse(init.body) as { includeSession?: boolean }) : {};
				captureBodyCalls.push(parsed);
				return new Response(JSON.stringify({
					capture: {
						captureId: "cap-fix-1",
						label: "Luyện giải tích",
						deviceLabel: "Windows App",
						chatId: "chat-1",
						dockKind: "composer",
						state: "open",
						createdAt: Date.now(),
						expiresAt: Date.now() + 60_000,
						items: [],
					},
					...(parsed.includeSession !== false ? {
						session: {
							sessionId: "sess-cap",
							token: "tok-cap",
							port: 49999,
							defaultAddress: "192.168.1.42",
							addresses: [{ address: "192.168.1.42", interfaceName: "Wi-Fi", recommended: true }],
							expiresAt: Date.now() + 60_000,
							tunnelStatus: "ready",
							tunnelUrl: "https://study.khoivahaanh.dev",
							namedTunnelUrl: "https://study.khoivahaanh.dev",
							namedTunnelStatus: "ready",
							passwordLoginActive: true,
							quickTunnelStatus: "off",
							quickTunnelUrl: null,
						},
					} : {}),
				}), { status: 200 });
			}
			if (url === "/api/attachments/phone" && init?.method === "POST") {
				const body = typeof init.body === "string" ? (JSON.parse(init.body) as { forceQuickTunnel?: boolean }) : {};
				if (body.forceQuickTunnel) {
					quickForced = true;
					return new Response(JSON.stringify({
						sessionId: "sess-cap",
						token: "tok-cap",
						port: 49999,
						defaultAddress: "192.168.1.42",
						addresses: [{ address: "192.168.1.42", interfaceName: "Wi-Fi", recommended: true }],
						expiresAt: Date.now() + 60_000,
						namedTunnelUrl: "https://study.khoivahaanh.dev",
						namedTunnelStatus: "ready",
						passwordLoginActive: true,
						quickTunnelStatus: "starting",
						quickTunnelUrl: null,
					}), { status: 200 });
				}
				return new Response(JSON.stringify({
					sessionId: "sess-cap",
					token: "tok-cap",
					port: 49999,
					defaultAddress: "192.168.1.42",
					addresses: [{ address: "192.168.1.42", interfaceName: "Wi-Fi", recommended: true }],
					expiresAt: Date.now() + 60_000,
					tunnelStatus: "ready",
					tunnelUrl: "https://study.khoivahaanh.dev",
					namedTunnelUrl: "https://study.khoivahaanh.dev",
					namedTunnelStatus: "ready",
					passwordLoginActive: true,
					quickTunnelStatus: "off",
					quickTunnelUrl: null,
				}), { status: 200 });
			}
			if (url.startsWith("/api/attachments/phone?sessionId=sess-cap")) {
				if (quickForced) quickPollCount++;
				return new Response(JSON.stringify({
					active: true,
					expiresAt: Date.now() + 60_000,
					uploads: [],
					nextIndex: 0,
					namedTunnelUrl: "https://study.khoivahaanh.dev",
					namedTunnelStatus: "ready",
					passwordLoginActive: true,
					quickTunnelStatus: quickForced && quickPollCount >= 1 ? "ready" : (quickForced ? "starting" : "off"),
					quickTunnelUrl: quickForced && quickPollCount >= 1 ? "https://quick-cap.trycloudflare.com" : null,
				}), { status: 200 });
			}
			if (url.startsWith("/api/attachments/phone/capture/cap-fix-1")) {
				return new Response(JSON.stringify({
					capture: {
						captureId: "cap-fix-1",
						label: "Luyện giải tích",
						deviceLabel: "Windows App",
						chatId: "chat-1",
						dockKind: "composer",
						state: "open",
						createdAt: Date.now(),
						expiresAt: Date.now() + 60_000,
						items: [],
					},
				}), { status: 200 });
			}
			return new Response("{}", { status: 404 });
		}) as typeof fetch;

		const { dom, host } = await mount(
			<Composer
				busy={false}
				value=""
				onChange={() => {}}
				onSend={() => {}}
				onStop={() => {}}
				canSend={false}
				chatId="chat-1"
				sessionLabel="Luyện giải tích"
			/>,
		);

		// Step 1: click Camera icon -> fast capture (includeSession: false), opens compact zero-loading popover
		await act(async () => {
			host.querySelector<HTMLButtonElement>('[data-testid="phone-upload"]')!.click();
			await new Promise((r) => setTimeout(r, 40));
		});
		const dialog = dom.document.body.querySelector('[data-testid="phone-upload-dialog"]')!;
		assert.equal(captureCreateCount, 1);
		assert.equal(captureBodyCalls[0]?.includeSession, false);
		assert.ok(dialog.querySelector('[data-testid="phone-capture-compact"]'), "compact popover must open immediately without Starting local receiver");

		// Step 2: explicitly click "Hiện QR" -> shows Named Tunnel QR with ?capture=cap-fix-1
		await act(async () => {
			dialog.querySelector<HTMLButtonElement>('[data-testid="phone-capture-show-qr"]')!.click();
			await new Promise((r) => setTimeout(r, 40));
		});
		assert.match(dialog.textContent ?? "", /https:\/\/study\.khoivahaanh\.dev\/mobile\?capture=cap-fix-1/);

		// Step 3: switch to Quick HTTPS -> must NOT re-create capture or snap back to Named Tunnel
		await act(async () => {
			dialog.querySelector<HTMLButtonElement>('[data-testid="phone-mode-tunnel"]')!.click();
			await new Promise((r) => setTimeout(r, 40));
		});
		assert.equal(quickForced, true);
		assert.equal(captureCreateCount, 1, "capture must not be recreated when switching tabs");
		assert.equal(dialog.querySelector('[data-testid="phone-mode-tunnel"]')?.getAttribute("aria-pressed"), "true");

		// After poll completes, Quick HTTPS QR renders with ?capture=cap-fix-1
		await act(async () => {
			await new Promise((r) => setTimeout(r, 900));
		});
		assert.equal(dialog.querySelector('[data-testid="phone-mode-tunnel"]')?.getAttribute("aria-pressed"), "true");
		assert.match(dialog.textContent ?? "", /https:\/\/quick-cap\.trycloudflare\.com\/p\/tok-cap\?capture=cap-fix-1/);

		const doneBtn = Array.from(dialog.querySelectorAll("button")).find((b) => b.textContent?.includes("Done"))!;
		await act(async () => {
			doneBtn.click();
			await new Promise((r) => setTimeout(r, 30));
		});
	});

	it("renders MobileCompanionButton with instant Named Tunnel QR and zero phone session start until requested", async () => {
		let phonePostCount = 0;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === "/api/web-share") {
				return new Response(JSON.stringify({
					active: true,
					passwordLoginActive: true,
					tunnelMode: "named",
					tunnelStatus: "ready",
					tunnelUrl: "https://study.khoivahaanh.dev",
					namedTunnel: {
						configured: true,
						publicUrl: "https://study.khoivahaanh.dev",
						port: 3847,
						hasToken: true,
					},
				}), { status: 200 });
			}
			if (url === "/api/attachments/phone" && init?.method === "POST") {
				phonePostCount++;
				return new Response(JSON.stringify({
					sessionId: "sess-mc",
					token: "tok-mc",
					port: 49999,
					defaultAddress: "192.168.1.42",
					addresses: [{ address: "192.168.1.42", interfaceName: "Wi-Fi", recommended: true }],
					expiresAt: Date.now() + 60_000,
					namedTunnelUrl: "https://study.khoivahaanh.dev",
					namedTunnelStatus: "ready",
					passwordLoginActive: true,
					quickTunnelStatus: "off",
				}), { status: 200 });
			}
			return new Response("{}", { status: 404 });
		}) as typeof fetch;

		const { dom, host } = await mount(<MobileCompanionButton />);
		await act(async () => {
			host.querySelector<HTMLButtonElement>('[data-testid="mobile-companion-button"]')!.click();
			await new Promise((r) => setTimeout(r, 30));
		});
		const dialog = dom.document.body.querySelector('[data-testid="mobile-companion-dialog"]')!;
		try {
			assert.ok(dialog);
			assert.match(dialog.textContent ?? "", /https:\/\/study\.khoivahaanh\.dev\/mobile/);
			assert.equal(phonePostCount, 0, "must show fixed Named Tunnel QR instantly without starting local receiver");

			// Clicking "QR nhanh (không MK)" fetches token session on demand
			await act(async () => {
				dialog.querySelector<HTMLButtonElement>('[data-testid="mobile-companion-toggle-quick-token"]')!.click();
				await new Promise((r) => setTimeout(r, 30));
			});
			assert.equal(phonePostCount, 1);
			assert.match(dialog.textContent ?? "", /https:\/\/study\.khoivahaanh\.dev\/p\/tok-mc/);
		} finally {
			const doneBtn = Array.from(dialog.querySelectorAll("button")).find((b) => b.textContent?.includes("Done"));
			if (doneBtn) {
				await act(async () => {
					doneBtn.click();
					await new Promise((r) => setTimeout(r, 30));
				});
			}
		}
	});
});
