import * as fs from "node:fs";
import * as path from "node:path";
import { PATHS } from "../../config.ts";
import { DEFAULT_THEME, effectiveColors, themeVars } from "../core/themes.ts";
import { readThemeBoot } from "./theme-boot.ts";

export interface ResolvedMobileAsset {
	filePath: string;
	contentType: string;
}

const KATEX_WOFF2_RE = /^KaTeX_[A-Za-z0-9_-]+\.woff2$/;

function resolveAssetFile(relativeSegments: string[]): string | null {
	const roots = [PATHS.root, process.cwd()];
	const seen = new Set<string>();
	for (const root of roots) {
		if (!root || seen.has(root)) continue;
		seen.add(root);
		const candidate = path.join(/* turbopackIgnore: true */ root, ...relativeSegments);
		if (fs.existsSync(/* turbopackIgnore: true */ candidate)) {
			return candidate;
		}
	}
	return null;
}

/** Resolve local font and KaTeX static assets bundled into both dev and packaged standalone builds. */
export function resolveMobileAsset(assetSegments: string[]): ResolvedMobileAsset | null {
	if (assetSegments.length === 1 && (assetSegments[0] === "phone-voice.js" || assetSegments[0] === "pcm-capture.js")) {
		const filePath = resolveAssetFile(assetSegments[0] === "phone-voice.js"
			? ["public", "phone-voice.js"] : ["public", "worklets", "pcm-capture.js"]);
		return filePath ? { filePath, contentType: "application/javascript; charset=utf-8" } : null;
	}
	if (assetSegments.length === 1 && assetSegments[0] === "cmunbx.ttf") {
		const filePath = resolveAssetFile(["public", "fonts", "cmunbx.ttf"]);
		return filePath ? { filePath, contentType: "font/ttf" } : null;
	}
	if (assetSegments.length === 1 && assetSegments[0] === "katex.min.css") {
		const filePath = resolveAssetFile(["node_modules", "katex", "dist", "katex.min.css"]);
		return filePath ? { filePath, contentType: "text/css; charset=utf-8" } : null;
	}
	if (assetSegments.length === 1 && assetSegments[0] === "katex.min.js") {
		const filePath = resolveAssetFile(["node_modules", "katex", "dist", "katex.min.js"]);
		return filePath ? { filePath, contentType: "application/javascript; charset=utf-8" } : null;
	}
	if (assetSegments.length === 2 && assetSegments[0] === "fonts" && KATEX_WOFF2_RE.test(assetSegments[1]!)) {
		const filePath = resolveAssetFile(["node_modules", "katex", "dist", "fonts", assetSegments[1]!]);
		return filePath ? { filePath, contentType: "font/woff2" } : null;
	}
	return null;
}

function readDesktopThemeTokens(): { mode: "light" | "dark"; vars: Record<string, string> } {
	try {
		const boot = readThemeBoot();
		return {
			mode: boot.theme.mode === "dark" ? "dark" : "light",
			vars: boot.vars,
		};
	} catch {
		const fallbackTheme = DEFAULT_THEME;
		return {
			mode: fallbackTheme.mode === "dark" ? "dark" : "light",
			vars: themeVars(effectiveColors(fallbackTheme, undefined), fallbackTheme.mode),
		};
	}
}

export interface BuildMobileHtmlOptions {
	initialState?: unknown;
	accountBadge?: { name: string; emoji: string } | null;
	logoutUrl?: string | null;
}

function escapeMobileHtmlText(raw: string): string {
	return raw
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function serializeInlineJson(value: unknown): string {
	return JSON.stringify(value ?? null)
		.replace(/</g, "\\u003c")
		.replace(/\//g, "\\/")
		.replace(/\u2028/g, "\\u2028")
		.replace(/\u2029/g, "\\u2029");
}

export function buildMobileHtml(uploadEndpoint: string, options?: BuildMobileHtmlOptions): string {
	const baseTokenPath = uploadEndpoint.replace(/\/upload$/, "");
	const uploadEndpointLiteral = JSON.stringify(uploadEndpoint);
	const companionEndpointLiteral = JSON.stringify(`${baseTokenPath}/companion`);
	const katexCssUrlLiteral = JSON.stringify(`${baseTokenPath}/assets/katex.min.css`);
	const katexJsUrlLiteral = JSON.stringify(`${baseTokenPath}/assets/katex.min.js`);
	const cmunbxFontUrlLiteral = JSON.stringify(`${baseTokenPath}/assets/cmunbx.ttf`);
	const voiceJsUrlLiteral = JSON.stringify(`${baseTokenPath}/assets/phone-voice.js`);
	const initialStateLiteral = serializeInlineJson(options?.initialState ?? null);

	const theme = readDesktopThemeTokens();
	const v = theme.vars;
	const cssVars = [
		`--bg: ${v["--background"] ?? "#f6f3ec"};`,
		`--fg: ${v["--foreground"] ?? "#26231d"};`,
		`--card: ${v["--card"] ?? "#efeae0"};`,
		`--muted: ${v["--muted-foreground"] ?? "#736c60"};`,
		`--border: ${v["--border"] ?? "#ddd6c9"};`,
		`--accent: ${v["--lh-accent"] ?? "#4f7a59"};`,
		`--primary: ${v["--primary"] ?? "#26231d"};`,
		`--primary-fg: ${v["--primary-foreground"] ?? "#f6f3ec"};`,
		`--hover: ${v["--accent"] ?? "#e3ddd0"};`,
		`--success: ${v["--lh-success"] ?? "#3a7d52"};`,
		`--warning: ${v["--lh-warning"] ?? "#b46d1e"};`,
		`--error: ${v["--lh-error"] ?? "#b83c3c"};`,
		`--ink-strong: ${v["--lh-ink-strong"] ?? v["--foreground"] ?? "#1c1914"};`,
		`--ink-code: ${v["--lh-ink-code"] ?? "#6b543b"};`,
	].join("\n    ");

	const accountChipHtml =
		options?.accountBadge && options?.logoutUrl
			? `<a href="${escapeMobileHtmlText(options.logoutUrl)}" class="status-pill" style="text-decoration:none;color:inherit;margin-right:4px" title="Đăng xuất">${escapeMobileHtmlText(options.accountBadge.emoji)} ${escapeMobileHtmlText(options.accountBadge.name)} · Thoát</a>`
			: options?.logoutUrl
				? `<a href="${escapeMobileHtmlText(options.logoutUrl)}" class="status-pill" style="text-decoration:none;color:inherit;margin-right:4px" title="Đăng xuất">Đăng xuất</a>`
				: "";

	return `<!doctype html>
<html lang="en" data-mode="${theme.mode}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<title>ChronoHarness · Mobile Study</title>
<style>
  :root {
    color-scheme: ${theme.mode};
    ${cssVars}
    --font-serif: "CMU Serif", Georgia, "Times New Roman", serif;
    --font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    --font-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
  html, body { margin: 0; padding: 0; background: var(--bg); color: var(--fg); font-family: var(--font-sans); min-height: 100dvh; }
  body { padding: 14px 12px calc(24px + env(safe-area-inset-bottom)); display: flex; justify-content: center; align-items: flex-start; }
  .shell { width: 100%; max-width: 540px; border: 1px solid var(--border); border-radius: 18px; background: var(--bg); overflow: hidden; box-shadow: 0 10px 32px rgba(0, 0, 0, 0.08); }
  .topbar { position: sticky; top: 0; z-index: 20; display: flex; justify-content: space-between; align-items: center; gap: 10px; padding: calc(12px + env(safe-area-inset-top)) 16px 10px; border-bottom: 1px solid var(--border); background: color-mix(in srgb, var(--card) 90%, transparent); backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px); }
  .brand-wrap { min-width: 0; }
  .brand { font-family: var(--font-serif); font-size: 20px; font-weight: 700; letter-spacing: -0.015em; line-height: 1.15; margin: 0; color: var(--fg); }
  .brand-sub { font-family: var(--font-mono); font-size: 10px; color: var(--muted); margin-top: 2px; letter-spacing: 0.03em; text-transform: uppercase; }
  .status-pill { font-family: var(--font-mono); font-size: 11px; font-weight: 600; padding: 4px 10px; border-radius: 999px; border: 1px solid var(--border); background: var(--bg); color: var(--fg); white-space: nowrap; display: inline-flex; align-items: center; gap: 6px; }
  #header-badge::before { content: ""; width: 7px; height: 7px; border-radius: 999px; background: var(--success); flex-shrink: 0; }
  .tabs { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 4px; padding: 8px 10px; background: var(--card); border-bottom: 1px solid var(--border); }
  .tab-btn { border: 1px solid transparent; background: transparent; color: var(--muted); border-radius: 11px; padding: 7px 4px; min-height: 40px; font-size: 11.5px; font-weight: 600; cursor: pointer; text-align: center; white-space: nowrap; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 3px; transition: background 0.15s, color 0.15s, border-color 0.15s, transform 0.1s; }
  .tab-btn svg { width: 17px; height: 17px; flex-shrink: 0; }
  .tab-label { overflow: hidden; text-overflow: ellipsis; max-width: 100%; line-height: 1.1; }
  .tab-btn:active { transform: scale(0.97); }
  .tab-btn.active { background: var(--bg); color: var(--fg); border-color: var(--border); box-shadow: 0 1px 3px rgba(0, 0, 0, 0.07); }
  @media (max-width: 560px) {
    body { padding: 0; }
    .shell { max-width: none; border: none; border-radius: 0; min-height: 100dvh; box-shadow: none; overflow: visible; padding-bottom: calc(78px + env(safe-area-inset-bottom)); }
    .tabs { position: fixed; left: 0; right: 0; bottom: 0; z-index: 30; border-top: 1px solid var(--border); border-bottom: none; padding: 6px 8px calc(8px + env(safe-area-inset-bottom)); background: color-mix(in srgb, var(--card) 92%, transparent); backdrop-filter: blur(16px); -webkit-backdrop-filter: blur(16px); box-shadow: 0 -6px 24px rgba(0, 0, 0, 0.06); }
    .tab-btn { font-size: 10.5px; padding: 5px 2px; min-height: 46px; }
    .field, textarea.field, input.field, select.field { font-size: 16px; }
  }
  .field-row { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
  .chk-row { display: flex; align-items: flex-start; gap: 8px; min-height: 44px; padding: 9px 11px; border-radius: 10px; border: 1px solid var(--border); background: var(--bg); width: 100%; text-align: left; color: var(--fg); font-size: 13px; cursor: pointer; }
  .chk-row.done { opacity: 0.6; }
  .panel { display: none; padding: 14px 14px 18px; min-width: 0; overflow-x: hidden; }
  .panel.active { display: block; }
  p { margin: 0 0 12px; font-size: 13.5px; line-height: 1.5; }
  .muted { color: var(--muted); }
  .mono { font-family: var(--font-mono); }
  .serif { font-family: var(--font-serif); }
  .subcard { padding: 14px; border-radius: 14px; border: 1px solid var(--border); background: var(--card); margin-bottom: 12px; min-width: 0; box-shadow: 0 1px 4px rgba(0, 0, 0, 0.03); }
  .row-between { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 44px; border-radius: 11px; padding: 9px 14px; font-size: 13.5px; font-weight: 600; cursor: pointer; border: 1px solid var(--border); background: var(--bg); color: var(--fg); transition: background 0.12s, opacity 0.12s, transform 0.1s; text-decoration: none; }
  .btn:active { transform: scale(0.98); }
  .btn:disabled { opacity: 0.45; cursor: not-allowed; }
  .btn-block { display: flex; width: 100%; min-height: 46px; }
  .btn-primary { background: var(--primary); color: var(--primary-fg); border-color: var(--primary); }
  .btn-ghost { background: transparent; border-color: var(--border); color: var(--fg); }
  .btn-sm { min-height: 36px; padding: 6px 11px; font-size: 12px; border-radius: 9px; }
  .seg-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 4px; padding: 4px; border-radius: 12px; background: var(--bg); border: 1px solid var(--border); margin-bottom: 8px; }
  .seg-grid-3 { grid-template-columns: repeat(3, 1fr); }
  .pill-btn { border: 1px solid transparent; background: transparent; color: var(--muted); border-radius: 8px; min-height: 36px; padding: 7px 10px; font-size: 12px; font-weight: 600; cursor: pointer; text-align: center; transition: background 0.12s, transform 0.1s; }
  .pill-btn:active { transform: scale(0.97); }
  .pill-btn.active { background: var(--card); color: var(--fg); border-color: var(--border); box-shadow: 0 1px 2px rgba(0, 0, 0, 0.05); }
  .scope-strip { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
  .scope-chip { border: 1px solid var(--border); background: var(--bg); color: var(--muted); border-radius: 999px; min-height: 32px; padding: 5px 11px; font-size: 11.5px; cursor: pointer; font-weight: 500; display: inline-flex; align-items: center; gap: 5px; max-width: 100%; }
  .scope-chip.active { background: var(--primary); color: var(--primary-fg); border-color: var(--primary); }
  .scope-chip span.title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .meter { height: 8px; border-radius: 999px; background: var(--bg); border: 1px solid var(--border); overflow: hidden; margin: 8px 0; }
  .meter-fill { height: 100%; background: var(--success); border-radius: 999px; transition: width 0.25s; }
  .meter-fill.warn { background: var(--warning); }
  .meter-fill.danger { background: var(--error); }
  input[type="file"] { display: none; }
  .list { margin-top: 10px; display: grid; gap: 8px; }
  .item { padding: 12px 13px; border-radius: 12px; border: 1px solid var(--border); background: var(--card); font-size: 13.5px; }
  .status-line { display: flex; justify-content: space-between; gap: 8px; font-weight: 600; }
  .ok { color: var(--success); }
  .err { color: var(--error); }
  .warn { color: var(--warning); }
  .flashcard { border: 1px solid var(--border); background: var(--card); border-radius: 16px; padding: 18px; min-height: 190px; display: flex; flex-direction: column; justify-content: space-between; gap: 14px; box-shadow: 0 2px 10px rgba(0, 0, 0, 0.04); }
  .fc-title { font-family: var(--font-serif); font-size: 18px; font-weight: 700; line-height: 1.3; margin-bottom: 8px; }
  .fc-q { font-size: 15.5px; font-weight: 500; line-height: 1.55; }
  .fc-a { font-size: 14.5px; line-height: 1.6; padding-top: 14px; border-top: 1px dashed var(--border); }
  .rate-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; margin-top: 12px; }
  .rate-btn { border: 1px solid var(--border); border-radius: 12px; min-height: 52px; padding: 9px 4px; background: var(--bg); color: var(--fg); font-size: 12.5px; font-weight: 600; cursor: pointer; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px; transition: transform 0.1s, opacity 0.12s; }
  .rate-btn:active { transform: scale(0.96); }
  .rate-btn:disabled { opacity: 0.45; cursor: not-allowed; }
  .rate-btn small { font-family: var(--font-mono); font-size: 10px; color: var(--muted); font-weight: 500; }
  .rate-1 { border-color: color-mix(in srgb, var(--error) 45%, var(--border)); background: color-mix(in srgb, var(--error) 6%, var(--bg)); }
  .rate-2 { border-color: color-mix(in srgb, var(--warning) 45%, var(--border)); background: color-mix(in srgb, var(--warning) 6%, var(--bg)); }
  .rate-3 { border-color: color-mix(in srgb, var(--success) 45%, var(--border)); background: color-mix(in srgb, var(--success) 6%, var(--bg)); }
  .rate-4 { border-color: color-mix(in srgb, var(--accent) 55%, var(--border)); background: color-mix(in srgb, var(--accent) 8%, var(--bg)); }
  .session-item { padding: 12px 13px; border-radius: 12px; border: 1px solid var(--border); background: var(--card); cursor: pointer; text-align: left; width: 100%; color: inherit; transition: background 0.12s; }
  .session-item:hover { background: var(--hover); }
  .session-title { font-family: var(--font-serif); font-size: 15.5px; font-weight: 700; line-height: 1.3; }
  .session-meta { font-family: var(--font-mono); font-size: 10.5px; color: var(--muted); display: flex; gap: 6px; align-items: center; margin-top: 3px; }
  .session-snippet { font-size: 12.5px; color: var(--muted); margin-top: 6px; line-height: 1.4; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .msg-list { display: grid; grid-template-columns: minmax(0, 1fr); align-content: start; gap: 10px; margin: 12px 0; max-height: 54dvh; overflow-y: auto; overflow-x: hidden; padding-right: 2px; }
  .msg { min-width: 0; max-width: 100%; padding: 11px 13px; border-radius: 14px; font-size: 14px; line-height: 1.55; overflow-wrap: break-word; word-break: normal; border: 1px solid var(--border); }
  .msg.user { background: var(--hover); margin-left: 22px; border-color: color-mix(in srgb, var(--accent) 42%, var(--border)); }
  .msg.assistant { background: var(--card); }
  .msg-role { font-family: var(--font-mono); font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); margin-bottom: 4px; }
  .msg.user .msg-role { color: var(--accent); }
  .rich { min-width: 0; max-width: 100%; overflow-wrap: break-word; word-break: normal; }
  .rich p { margin: 0 0 8px; font-size: inherit; }
  .rich p:last-child { margin-bottom: 0; }
  .rich strong { color: var(--ink-strong); font-weight: 700; }
  .rich code { font-family: var(--font-mono); font-size: 0.88em; color: var(--ink-code); background: var(--bg); padding: 1px 4px; border-radius: 4px; border: 1px solid var(--border); overflow-wrap: anywhere; }
  .rich pre { font-family: var(--font-mono); font-size: 12px; background: var(--bg); padding: 8px 10px; border-radius: 8px; border: 1px solid var(--border); max-width: 100%; overflow-x: auto; margin: 6px 0; }
  .rich ul { margin: 4px 0 8px 18px; padding: 0; }
  .rich ol { margin: 4px 0 8px 20px; padding: 0; }
  .rich li { margin-bottom: 3px; }
  .rich hr.rich-hr { border: none; border-top: 1px solid var(--border); margin: 10px 0; }
  .rich .table-wrap { width: 100%; max-width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; margin: 8px 0; border: 1px solid var(--border); border-radius: 10px; background: var(--bg); }
  .rich table { width: 100%; border-collapse: collapse; font-size: 13px; line-height: 1.45; min-width: 240px; }
  .rich th, .rich td { padding: 8px 10px; border-bottom: 1px solid var(--border); border-right: 1px solid color-mix(in srgb, var(--border) 65%, transparent); text-align: left; vertical-align: top; word-break: normal; overflow-wrap: break-word; }
  .rich th:last-child, .rich td:last-child { border-right: none; }
  .rich thead th { background: color-mix(in srgb, var(--card) 88%, var(--bg)); color: var(--ink-strong); font-weight: 700; font-size: 12px; }
  .rich tbody tr:last-child td { border-bottom: none; }
  .rich tbody tr:nth-child(even) td { background: color-mix(in srgb, var(--card) 38%, transparent); }
  .rich td code, .rich th code { font-size: 0.84em; overflow-wrap: anywhere; }
  .rich .katex-display { max-width: 100%; overflow-x: auto; overflow-y: hidden; padding: 4px 0; margin: 6px 0; }
  .field, textarea.field, input.field, select.field { width: 100%; border-radius: 11px; border: 1px solid var(--border); background: var(--bg); color: var(--fg); padding: 10px 12px; font-size: 14px; font-family: inherit; outline: none; }
  textarea.field { min-height: 76px; resize: vertical; }
  .q-card { min-width: 0; max-width: 100%; overflow-x: hidden; padding: 12px 13px; border-radius: 12px; border: 1px solid var(--warning); background: var(--card); margin-bottom: 10px; }
  .q-opt { display: flex; align-items: flex-start; gap: 8px; width: 100%; min-height: 44px; text-align: left; border: 1px solid var(--border); background: var(--bg); color: var(--fg); border-radius: 10px; padding: 10px 11px; font-size: 13.5px; margin-top: 6px; cursor: pointer; }
  .q-opt.selected { background: var(--primary); color: var(--primary-fg); border-color: var(--primary); }
  .pulse { display: inline-flex; align-items: center; gap: 6px; font-family: var(--font-mono); font-size: 11px; color: var(--accent); padding: 6px 10px; border-radius: 8px; border: 1px dashed var(--border); background: var(--card); margin-bottom: 8px; }
  .attach-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .attach-strip { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 4px; }
  .attach-strip.hidden { display: none !important; }
  .attach-chip { display: inline-flex; align-items: center; gap: 6px; padding: 4px 8px; border-radius: 999px; border: 1px solid var(--border); background: var(--card); font-size: 11px; max-width: 100%; }
  .attach-chip.uploading { border-color: var(--accent); color: var(--accent); }
  .attach-chip.error { border-color: var(--error); color: var(--error); }
  .attach-chip-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 175px; }
  .attach-chip-x { border: none; background: transparent; color: var(--muted); font-size: 13px; line-height: 1; padding: 0 2px; cursor: pointer; }
  .phone-voice-form { display:grid; gap:8px; }
  .phone-voice-form label { font-size:13px; }
  .phone-voice-form .field { font-size:16px; }
  .phone-voice-controls { display:flex; gap:6px; flex-wrap:wrap; padding:8px 0; }
  #phone-voice-transcript { white-space:pre-wrap; overflow-wrap:anywhere; }
  .sp-grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:8px; margin:6px 0; }
  .sp-tile { text-align:left; border:1px solid var(--border); background:var(--card); border-radius:10px; padding:9px 10px; cursor:pointer; display:flex; flex-direction:column; gap:3px; color:inherit; font:inherit; }
  .sp-tile.active { border-color:var(--accent); box-shadow:0 0 0 1px var(--accent); background:var(--bg); }
  .sp-tile-head { display:flex; justify-content:space-between; align-items:center; gap:6px; font-size:11px; color:var(--muted); }
  .sp-tile-title { font-size:13px; font-weight:600; line-height:1.25; }
  .sp-badge { font-size:11px; padding:1px 6px; border-radius:999px; border:1px solid var(--border); font-family:ui-monospace,monospace; }
  .sp-badge.ok { border-color:#16a34a66; color:#15803d; background:#16a34a14; }
  .sp-badge.mid { border-color:#d9770666; color:#b45309; background:#d9770614; }
  .sp-card { border:1px solid var(--border); border-radius:12px; background:var(--card); padding:12px; display:grid; gap:8px; margin-top:8px; }
  .sp-mode-switch { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:6px; }
  .sp-mode-btn { border:1px solid var(--border); background:var(--card); color:var(--fg); border-radius:10px; padding:9px 8px; font-size:13px; font-weight:600; cursor:pointer; text-align:center; }
  .sp-mode-btn.active { border-color:var(--accent); background:var(--bg); box-shadow:0 0 0 1px var(--accent); color:var(--accent); }
  .sp-subtabs { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:5px; margin-top:8px; }
  .sp-subtab { border:1px solid var(--border); background:var(--bg); color:var(--muted); border-radius:9px; padding:7px 4px; font-size:12px; font-weight:600; cursor:pointer; text-align:center; }
  .sp-subtab.active { border-color:var(--accent); color:var(--fg); background:var(--card); }
  .sp-pills { display:flex; flex-wrap:wrap; gap:5px; }
  .sp-pill { border:1px solid var(--border); background:var(--bg); color:var(--muted); border-radius:999px; padding:4px 9px; font-size:11.5px; font-weight:600; cursor:pointer; }
  .sp-pill.active { border-color:var(--accent); background:var(--primary); color:var(--primary-fg); }
  .sp-pill.done { border-color:var(--success); color:var(--success); }
  .sp-box { border:1px solid var(--border); border-radius:10px; background:var(--bg); padding:10px; display:grid; gap:5px; font-size:13px; }
  .sp-badge.bad { border-color:var(--error); color:var(--error); }
  .sp-parts { display:flex; gap:6px; font-size:12px; font-family:ui-monospace,monospace; }
  .sp-part { padding:2px 8px; border-radius:999px; border:1px solid var(--border); color:var(--muted); }
  .sp-part.cur { border-color:var(--accent); color:var(--accent); font-weight:600; }
  .sp-part.done { border-color:#16a34a66; color:#15803d; background:#16a34a12; }
  .sp-timer { font-family:ui-monospace,monospace; font-size:22px; font-weight:700; }
  .sp-timer.ok { color:#15803d; }
  .sp-timer.warn { color:#b45309; }
  .sp-meter { height:8px; width:100%; border-radius:999px; background:var(--border); overflow:hidden; }
  .sp-meter-fill { height:100%; background:var(--accent); transition:width 120ms linear; }
  .sp-big-btn { min-height:46px; font-size:15px; font-weight:600; }
  .sp-score-num { font-family:ui-monospace,monospace; font-size:28px; font-weight:700; }
  .sp-check-row { display:flex; gap:8px; align-items:flex-start; font-size:13px; }
  .sp-corr { border:1px solid var(--border); border-radius:8px; padding:8px; background:var(--bg); font-size:13px; display:grid; gap:3px; }
  .sp-corr-said { color:var(--muted); text-decoration:line-through; }
  .sp-audio-row { border:1px solid var(--border); border-radius:8px; padding:8px; background:var(--bg); display:grid; gap:6px; font-size:12px; }
  .sp-audio-row audio { width:100%; height:36px; }
  .l-card { min-width: 0; max-width: 100%; overflow-x: hidden; padding: 12px 13px; border-radius: 14px; border: 1px solid var(--border); background: var(--card); margin-bottom: 10px; display: flex; flex-direction: column; gap: 9px; }
  .l-card.is-pending { border-color: var(--accent); box-shadow: 0 2px 10px rgba(0, 0, 0, 0.04); }
  .l-tags { display: flex; flex-wrap: wrap; gap: 5px; align-items: center; }
  .l-pill { display: inline-flex; align-items: center; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--border); background: var(--bg); color: var(--muted); font-size: 11px; font-weight: 600; }
  .l-pill.mode { color: var(--fg); }
  .l-pill.ok { color: var(--success); border-color: color-mix(in srgb, var(--success) 45%, var(--border)); background: color-mix(in srgb, var(--success) 10%, var(--bg)); }
  .l-pill.warn { color: var(--warning); border-color: color-mix(in srgb, var(--warning) 45%, var(--border)); background: color-mix(in srgb, var(--warning) 10%, var(--bg)); }
  .l-pill.err { color: var(--error); border-color: color-mix(in srgb, var(--error) 45%, var(--border)); background: color-mix(in srgb, var(--error) 10%, var(--bg)); }
  .l-player { display: flex; flex-direction: column; gap: 8px; padding: 10px 11px; border-radius: 12px; border: 1px solid var(--border); background: var(--bg); }
  .l-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 12px; color: var(--muted); }
  .l-title { color: var(--fg); font-weight: 700; }
  .l-replays { margin-left: auto; font-size: 11px; }
  .l-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .l-btn { min-height: 40px; padding: 6px 11px; border-radius: 9px; border: 1px solid var(--border); background: var(--card); color: var(--fg); font-size: 13px; font-weight: 600; cursor: pointer; }
  .l-btn.primary { background: var(--primary); color: var(--primary-fg); border-color: var(--primary); }
  .l-btn.active { background: var(--hover); border-color: var(--primary); }
  .l-speeds { display: inline-flex; margin-left: auto; border: 1px solid var(--border); border-radius: 9px; overflow: hidden; }
  .l-speed { min-height: 40px; padding: 4px 8px; border: 0; background: transparent; color: var(--muted); font-size: 12px; font-weight: 600; cursor: pointer; }
  .l-speed.active { background: var(--primary); color: var(--primary-fg); }
  .l-prog { display: flex; align-items: center; gap: 8px; }
  .l-scrub { flex: 1; min-width: 0; accent-color: var(--primary); height: 22px; }
  .l-time { font-family: var(--font-mono); font-size: 11px; color: var(--muted); white-space: nowrap; }
  .l-err { font-size: 12px; color: var(--error); }
  .l-hint-row { display: flex; justify-content: flex-end; }
  .l-link { border: 0; background: transparent; color: var(--muted); font-size: 12.5px; cursor: pointer; padding: 2px 4px; text-decoration: underline; }
  .cap-banner { display: flex; flex-direction: column; gap: 6px; padding: 10px 12px; border-radius: 12px; border: 1px solid color-mix(in srgb, var(--success) 45%, var(--border)); background: color-mix(in srgb, var(--success) 10%, var(--card)); margin-bottom: 10px; }
  .cap-banner-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .cap-banner-title { font-size: 12.5px; font-weight: 700; color: var(--fg); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cap-banner-sub { font-size: 11px; color: var(--muted); }
  .cap-active-card { padding: 11px 12px; border-radius: 12px; border: 1px solid var(--border); background: var(--card); margin-bottom: 10px; }
  .cap-active-card.is-done { border-color: color-mix(in srgb, var(--success) 45%, var(--border)); background: color-mix(in srgb, var(--success) 10%, var(--card)); }
  .cap-item { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 10px; border-radius: 10px; border: 1px solid var(--border); background: var(--card); font-size: 12.5px; }
  .cap-item-actions { display: flex; align-items: center; gap: 5px; flex-shrink: 0; }
  .cap-empty { padding: 14px 12px; border-radius: 12px; border: 1px dashed var(--border); background: var(--card); text-align: center; }
  .cap-ico { width: 14px; height: 14px; display: inline-block; vertical-align: -2px; flex-shrink: 0; }
  .l-hint-box { padding: 8px 10px; border-radius: 9px; border: 1px dashed var(--border); background: var(--bg); font-family: var(--font-mono); font-size: 12.5px; color: var(--muted); line-height: 1.5; }
  .l-textarea { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 10px; border: 1px solid var(--border); background: var(--bg); color: var(--fg); font-family: inherit; font-size: 16px; line-height: 1.45; min-height: 76px; resize: vertical; }
  .l-gap-box { padding: 10px 11px; border-radius: 10px; border: 1px solid var(--border); background: var(--bg); font-size: 15px; line-height: 2.1; white-space: pre-wrap; }
  .l-gap-input { display: inline-block; margin: 0 3px; padding: 2px 6px; border: 0; border-bottom: 2px solid var(--primary); border-radius: 4px 4px 0 0; background: var(--card); color: var(--fg); font-family: inherit; font-size: 16px; line-height: 1.35; max-width: 100%; }
  .l-diff { padding: 9px 10px; border-radius: 10px; border: 1px solid var(--border); background: var(--bg); font-size: 14px; line-height: 1.75; }
  .l-tok { display: inline-block; padding: 1px 4px; border-radius: 4px; margin: 1px 2px 1px 0; }
  .l-tok.ok { background: color-mix(in srgb, var(--success) 16%, transparent); }
  .l-tok.sub { background: color-mix(in srgb, var(--error) 15%, transparent); }
  .l-tok.miss { background: color-mix(in srgb, var(--warning) 20%, transparent); text-decoration: underline; }
  .l-tok.ins { background: rgba(120, 120, 120, 0.16); color: var(--muted); }
  .l-transcript { border: 1px solid var(--border); border-radius: 10px; padding: 7px 9px; background: var(--bg); }
  .l-transcript > summary { font-size: 12px; font-weight: 600; color: var(--muted); cursor: pointer; }
  .l-cues { display: flex; flex-direction: column; gap: 3px; margin-top: 6px; }
  .l-cue { display: flex; align-items: baseline; gap: 7px; width: 100%; padding: 6px 7px; border-radius: 8px; border: 1px solid transparent; background: transparent; color: var(--fg); font-size: 13.5px; text-align: left; cursor: pointer; }
  .l-cue.is-ev { border-color: color-mix(in srgb, var(--success) 45%, transparent); background: color-mix(in srgb, var(--success) 10%, transparent); }
  .l-cue.is-playing { border-color: var(--primary); background: var(--hover); font-weight: 600; }
  .l-cue-time { font-family: var(--font-mono); font-size: 11px; color: var(--muted); flex-shrink: 0; }
  .hidden { display: none !important; }
  .error-box { padding: 10px 12px; border-radius: 10px; border: 1px solid var(--error); background: var(--card); font-size: 12px; display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 10px; }
</style>
</head>
<body>
  <main class="shell">
    <header class="topbar">
      <div class="brand-wrap">
        <h1 class="brand">ChronoHarness</h1>
        <div class="brand-sub" id="topbar-sub">Mobile Study Companion</div>
      </div>
      <div style="display:flex;align-items:center;gap:4px;flex-wrap:wrap;justify-content:flex-end">
        ${accountChipHtml}
        <span class="status-pill" id="header-badge">Syncing...</span>
      </div>
    </header>

    <nav class="tabs" role="tablist">
      <button type="button" class="tab-btn active" id="tab-photo">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/></svg>
        <span class="tab-label">Photo</span>
      </button>
      <button type="button" class="tab-btn" id="tab-cards">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="16" height="12" x="4" y="6" rx="2"/><path d="M8 2h8"/></svg>
        <span class="tab-label">Cards <span id="tab-cards-count"></span></span>
      </button>
      <button type="button" class="tab-btn" id="tab-plan">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="18" height="18" x="3" y="4" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg>
        <span class="tab-label">Plan</span>
      </button>
      <button type="button" class="tab-btn" id="tab-log">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
        <span class="tab-label">Log</span>
      </button>
      <button type="button" class="tab-btn" id="tab-exam">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
        <span class="tab-label">Chat</span>
      </button>
      <button type="button" class="tab-btn" id="tab-voice">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 17v5M9 22h6"/></svg>
        <span class="tab-label">Giọng nói</span>
      </button>
    </nav>

    <div id="capture-live-banner" class="hidden" aria-live="polite"></div>

    <section class="panel active" id="panel-photo">
      <div id="capture-status-card" class="cap-active-card hidden" aria-live="polite"></div>
      <div id="capture-empty-card" class="cap-empty hidden">
        <div class="serif" style="font-size:15px;font-weight:700;margin-bottom:4px">Chưa có ô nào gọi camera</div>
        <div class="muted" style="font-size:12px;line-height:1.45">Bấm biểu tượng <svg class="cap-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/></svg> ở ô nhập trên máy tính (hoặc <strong>Alt+P</strong>) để mở đúng lượt chụp cho câu đó — khỏi quét QR lại.</div>
        <button type="button" class="btn btn-sm" id="cap-go-chat" style="margin-top:10px">Dùng tab Chat để gửi ảnh trực tiếp</button>
      </div>
      <div id="capture-controls">
        <p class="muted" id="capture-hint" style="margin-top:0">Ảnh chụp được đẩy thẳng vào ô nhập đang mở trên máy tính dạng thumbnail (gửi xong tự đóng sạch).</p>
        <div class="list" style="margin-top:0">
          <label class="btn btn-primary btn-block" for="cam" id="cam-label">Take Photo with Camera</label>
          <input id="cam" type="file" accept="image/*" capture="environment" />
          <label class="btn btn-block" for="lib" id="lib-label">Choose from Photo Library</label>
          <input id="lib" type="file" accept="image/*" multiple />
        </div>
        <label class="muted" style="display:flex;align-items:center;gap:8px;margin-top:10px;font-size:12px;cursor:pointer">
          <input id="hd" type="checkbox" />
          <span>High detail (2400px · slower over 4G/5G)</span>
        </label>
      </div>
      <div class="list" id="capture-items-list" aria-live="polite"></div>
      <div class="list" id="upload-list" aria-live="polite"></div>
    </section>

    <section class="panel" id="panel-cards">
      <div class="row-between" style="margin-bottom:10px">
        <span class="muted mono" id="cards-stats" style="font-size:11px">Loading flashcards...</span>
        <button type="button" class="btn btn-sm btn-ghost" id="cards-refresh">Refresh</button>
      </div>
      <div id="cards-error" class="hidden"></div>
      <div id="cards-empty" class="subcard hidden">
        <div class="serif" style="font-size:16px;font-weight:700;margin-bottom:4px">All caught up!</div>
        <div class="muted" style="font-size:12px">No due flashcards right now. Check back later or start an interactive session in Exam &amp; Chat.</div>
      </div>
      <div id="card-box" class="hidden">
        <div class="flashcard">
          <div>
            <div class="row-between" style="margin-bottom:6px">
              <span class="muted mono" id="fc-progress" style="font-size:11px">1 / 1</span>
              <span class="status-pill" id="fc-due-tag" style="font-size:10px;padding:2px 7px">DUE</span>
            </div>
            <div class="fc-title" id="fc-name"></div>
            <div class="fc-q rich" id="fc-question"></div>
          </div>
          <div id="fc-answer-wrap" class="fc-a hidden">
            <div class="muted mono" style="font-size:10px;text-transform:uppercase;margin-bottom:4px">Answer</div>
            <div id="fc-answer" class="rich"></div>
            <div id="fc-statement" class="muted rich" style="margin-top:8px;font-size:12px"></div>
          </div>
        </div>
        <button type="button" class="btn btn-primary btn-block" id="fc-reveal" style="margin-top:10px">Show Answer</button>
        <div class="rate-grid hidden" id="fc-rates">
          <button type="button" class="rate-btn rate-1" data-rating="1">Again<small id="int-1">1m</small></button>
          <button type="button" class="rate-btn rate-2" data-rating="2">Hard<small id="int-2">6m</small></button>
          <button type="button" class="rate-btn rate-3" data-rating="3">Good<small id="int-3">10m</small></button>
          <button type="button" class="rate-btn rate-4" data-rating="4">Easy<small id="int-4">4d</small></button>
        </div>
      </div>
    </section>

    <section class="panel" id="panel-plan">
      <div id="plan-error" class="hidden"></div>
      <div class="subcard" id="planner-mobile-card">
        <div class="row-between">
          <span class="serif" style="font-size:16px;font-weight:700">Today&apos;s Study Plan</span>
          <div style="display:flex;align-items:center;gap:6px">
            <span class="status-pill" id="planner-target-pill">--h min</span>
            <button type="button" class="btn btn-sm btn-ghost" id="plan-refresh">Refresh</button>
          </div>
        </div>
        <div id="planner-sleep-line" class="muted mono" style="font-size:11px;margin:6px 0 8px"></div>
        <div class="muted mono" style="font-size:10px;text-transform:uppercase;margin-bottom:4px">Study Intensity</div>
        <div class="seg-grid seg-grid-3" id="mob-intensity-strip">
          <button type="button" class="pill-btn" data-intensity="healthy">Healthy</button>
          <button type="button" class="pill-btn" data-intensity="balanced">Balanced</button>
          <button type="button" class="pill-btn" data-intensity="intensive">Intensive</button>
        </div>
        <div id="planner-milestones" class="scope-strip" style="margin-top:4px"></div>
      </div>

      <div class="subcard" id="planner-quotas-card">
        <div class="row-between" style="margin-bottom:8px">
          <span class="serif" style="font-size:15px;font-weight:700">Subject Quotas &amp; Checklists</span>
          <span class="muted mono" id="planner-quotas-summary" style="font-size:11px"></span>
        </div>
        <div id="planner-quotas-list" class="list" style="margin-top:0"></div>
      </div>

      <div class="subcard" id="planner-blocks-card">
        <div class="row-between" style="margin-bottom:6px">
          <span class="serif" style="font-size:15px;font-weight:700">Time-Blocked Schedule</span>
          <span class="muted mono" style="font-size:10px">Tap block ✓</span>
        </div>
        <div id="planner-blocks" class="list" style="margin-top:4px"></div>
      </div>
    </section>

    <section class="panel" id="panel-log">
      <div id="log-error" class="hidden"></div>
      <div id="log-saved-pill" class="pulse hidden">Saved</div>

      <div class="subcard">
        <div class="row-between" style="margin-bottom:6px">
          <span class="serif" style="font-size:16px;font-weight:700">Sleep &amp; Energy</span>
          <button type="button" class="btn btn-sm btn-ghost" id="log-refresh">Refresh</button>
        </div>
        <div id="log-sleep-hint" class="muted mono" style="font-size:11px;margin-bottom:8px"></div>
        <div class="field-row" style="margin-bottom:8px">
          <label style="display:block;font-size:11px;color:var(--muted)">
            <span class="mono">Slept at</span>
            <input type="time" class="field" id="mob-bedtime" style="margin-top:3px;padding:6px 8px">
          </label>
          <label style="display:block;font-size:11px;color:var(--muted)">
            <span class="mono">Woke at</span>
            <input type="time" class="field" id="mob-waketime" style="margin-top:3px;padding:6px 8px">
          </label>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px">
          <button type="button" class="pill-btn" id="mob-sleep-ok" style="border:1px solid var(--border)">Sleep on Target</button>
          <button type="button" class="pill-btn" id="mob-woke-early" style="border:1px solid var(--border)">Woke Early (4-5 AM)</button>
        </div>
        <div style="display:flex;gap:4px;align-items:center;flex-wrap:wrap;margin-bottom:6px" id="mob-energy-strip">
          <span class="muted mono" style="font-size:11px;margin-right:2px">Energy:</span>
          <button type="button" class="pill-btn" data-energy="1" style="border:1px solid var(--border);padding:3px 8px">1</button>
          <button type="button" class="pill-btn" data-energy="2" style="border:1px solid var(--border);padding:3px 8px">2</button>
          <button type="button" class="pill-btn" data-energy="3" style="border:1px solid var(--border);padding:3px 8px">3</button>
          <button type="button" class="pill-btn" data-energy="4" style="border:1px solid var(--border);padding:3px 8px">4</button>
          <button type="button" class="pill-btn" data-energy="5" style="border:1px solid var(--border);padding:3px 8px">5</button>
        </div>
        <div style="display:flex;gap:4px;align-items:center;flex-wrap:wrap" id="mob-sleep-quality-strip">
          <span class="muted mono" style="font-size:11px;margin-right:2px">Sleep Q:</span>
          <button type="button" class="pill-btn" data-sleepq="1" style="border:1px solid var(--border);padding:3px 8px">1</button>
          <button type="button" class="pill-btn" data-sleepq="2" style="border:1px solid var(--border);padding:3px 8px">2</button>
          <button type="button" class="pill-btn" data-sleepq="3" style="border:1px solid var(--border);padding:3px 8px">3</button>
          <button type="button" class="pill-btn" data-sleepq="4" style="border:1px solid var(--border);padding:3px 8px">4</button>
          <button type="button" class="pill-btn" data-sleepq="5" style="border:1px solid var(--border);padding:3px 8px">5</button>
        </div>
      </div>

      <div class="subcard" id="mob-reset-card">
        <div class="row-between" style="margin-bottom:6px">
          <span class="serif" style="font-size:15px;font-weight:700">10m Active Reset &amp; Energy Dips</span>
          <span class="status-pill" id="mob-surfed-pill" style="font-size:10px;padding:2px 7px">Surfed 0</span>
        </div>
        <div id="mob-reset-guide" class="muted" style="font-size:12px;line-height:1.45;margin-bottom:8px"></div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px">
          <button type="button" class="btn btn-primary btn-sm" id="mob-reset-timer-btn">Start 10m Reset</button>
          <button type="button" class="btn btn-sm" id="mob-wave-surfed-btn">Wave Surfed ✓</button>
          <button type="button" class="pill-btn" id="mob-food-coma-btn" style="border:1px solid var(--border)">Post-Meal Dip</button>
        </div>
        <div class="scope-strip" id="mob-trigger-strip" style="margin-top:0">
          <button type="button" class="scope-chip" data-trigger="post_nap_wake">Post-Nap</button>
          <button type="button" class="scope-chip" data-trigger="early_morning_wake">Early AM</button>
          <button type="button" class="scope-chip" data-trigger="post_dinner_slump">Evening Dip</button>
          <button type="button" class="scope-chip" data-trigger="late_night">Late Night</button>
        </div>
      </div>

      <div class="subcard">
        <div class="serif" style="font-size:15px;font-weight:700;margin-bottom:4px">Meals, Hobbies &amp; Daily Note</div>
        <div id="mob-meals-summary" class="muted mono" style="font-size:11px;margin-bottom:8px"></div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px">
          <button type="button" class="pill-btn" id="mob-meals-ok" style="border:1px solid var(--border)">Meals OK</button>
          <button type="button" class="pill-btn" id="mob-hobby-ok" style="border:1px solid var(--border)">Hobby Done</button>
        </div>
        <div style="display:flex;gap:6px">
          <input type="text" class="field" id="mob-daily-note" placeholder="Quick habit note (e.g. skipped dinner, tired)..." />
          <button type="button" class="btn btn-sm" id="mob-note-save" style="flex-shrink:0">Save</button>
        </div>
      </div>

      <div class="subcard">
        <div class="serif" style="font-size:15px;font-weight:700;margin-bottom:6px">Log Completed Task / Study Bout</div>
        <div class="field-row" style="margin-bottom:8px">
          <select class="field" id="mob-task-subject"></select>
          <input type="number" class="field" id="mob-task-min" min="1" max="600" value="30" placeholder="Minutes" />
        </div>
        <div style="display:flex;gap:6px">
          <input type="text" class="field" id="mob-task-title" placeholder="Task finished (e.g. Solved 3 eigenvalue problems)..." />
          <button type="button" class="btn btn-primary btn-sm" id="mob-task-log-btn" style="flex-shrink:0">+ Log</button>
        </div>
      </div>

      <div class="subcard">
        <div class="row-between" style="margin-bottom:6px">
          <span class="serif" style="font-size:15px;font-weight:700">24h Reality Journal</span>
          <span class="muted mono" style="font-size:10px">Calibrates realism</span>
        </div>
        <div id="mob-switcher-status" class="hidden row-between" style="margin-bottom:6px;padding:6px 8px;border-radius:8px;border:1px solid var(--border);background:var(--bg);font-size:11px"></div>
        <div class="scope-strip" id="mob-switcher-chips" style="margin-top:0;margin-bottom:8px"></div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:6px">
          <button type="button" class="btn btn-sm hidden" id="mob-journal-draft-btn">Auto-fill Draft</button>
          <button type="button" class="btn btn-sm hidden" id="mob-journal-voice-btn">&#127908; Voice</button>
        </div>
        <textarea class="field" id="mob-journal-text" rows="4" placeholder="Example: 08:00-09:15 Solved LP Ex 1-4; 12:00-13:00 Lunch; 14:30-16:00 Review Cauchy..."></textarea>
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px">
          <button type="button" class="btn btn-primary" id="mob-journal-audit-btn" style="flex:1">Save &amp; Score 24h Log (0 tokens)</button>
          <button type="button" class="btn hidden" id="mob-journal-ai-btn" style="flex:1">Save &amp; AI Format</button>
        </div>
        <div id="mob-compliance-box" class="hidden" style="margin-top:10px;padding-top:10px;border-top:1px dashed var(--border)"></div>
      </div>
    </section>

    <section class="panel" id="panel-exam">
      <div id="companion-error" class="hidden"></div>

      <div id="exam-home">
        <div class="subcard">
          <div class="row-between">
            <span class="serif" style="font-size:16px;font-weight:700" id="exam-title-heading">Study Focus</span>
            <span class="status-pill" id="exam-readiness">Readiness --%</span>
          </div>
          <div class="meter"><div class="meter-fill" id="exam-meter" style="width:0%"></div></div>
          <div id="exam-countdown-line" class="muted mono" style="font-size:11px;margin-bottom:8px"></div>

          <div class="muted mono" style="font-size:10px;text-transform:uppercase;margin-bottom:4px">Subject Scope</div>
          <div class="scope-strip" id="exam-scopes"></div>

          <div class="muted mono" style="font-size:10px;text-transform:uppercase;margin:10px 0 4px">Study Mode</div>
          <div class="seg-grid">
            <button type="button" class="pill-btn" data-mode="long-term">Long-Term</button>
            <button type="button" class="pill-btn" data-mode="exam">Exam Prep</button>
          </div>
          <div class="muted mono" style="font-size:10px;text-transform:uppercase;margin:6px 0 4px">Teaching Pace</div>
          <div class="seg-grid seg-grid-3">
            <button type="button" class="pill-btn" data-pace="thorough">Thorough</button>
            <button type="button" class="pill-btn" data-pace="efficient">Efficient</button>
            <button type="button" class="pill-btn" data-pace="crash-course">Crash</button>
          </div>

          <div id="exam-profiles-wrap" class="hidden" style="margin-top:8px">
            <div class="muted mono" style="font-size:10px;text-transform:uppercase;margin-bottom:4px">Saved Exams</div>
            <div class="scope-strip" id="exam-profiles"></div>
          </div>

          <div id="exam-weak-summary" class="muted" style="font-size:12px;margin-top:8px;margin-bottom:0"></div>
        </div>

        <div class="subcard">
          <div class="row-between" style="margin-bottom:8px">
            <span class="serif" style="font-size:15px;font-weight:700">New Interactive Lesson</span>
            <button type="button" class="btn btn-sm" id="btn-drill-weak">Drill Weak Roots</button>
          </div>
          <div class="seg-grid" style="margin-bottom:8px">
            <button type="button" class="pill-btn active" id="new-mode-teach" data-new-mode="teach">Teach Me</button>
            <button type="button" class="pill-btn" id="new-mode-practice" data-new-mode="practice">Practice Problems</button>
          </div>
          <div style="display:flex;gap:6px">
            <input type="text" class="field" id="new-session-prompt" placeholder="Topic, question, or attach photo/file..." />
            <button type="button" class="btn btn-primary" id="btn-start-session" style="flex-shrink:0">Start</button>
          </div>
          <div class="attach-row" style="margin-top:8px">
            <input id="new-cam" type="file" accept="image/*" capture="environment" />
            <label class="btn btn-sm" for="new-cam">&#128247; Camera</label>
            <input id="new-file" type="file" multiple />
            <label class="btn btn-sm" for="new-file">&#128206; Attach File</label>
          </div>
          <div id="new-attachments" class="attach-strip hidden" aria-live="polite"></div>
        </div>

        <div class="row-between" style="margin:12px 0 8px">
          <span class="serif" style="font-size:15px;font-weight:700">Recent Sessions</span>
          <button type="button" class="btn btn-sm btn-ghost" id="exam-refresh">Refresh</button>
        </div>
        <div id="recent-sessions" class="list" style="margin-top:0">
          <div class="item muted">Loading sessions...</div>
        </div>
      </div>

      <div id="session-reader" class="hidden">
        <div class="row-between" style="margin-bottom:10px">
          <button type="button" class="btn btn-sm" id="reader-back">&#8592; Sessions</button>
          <div style="display:flex;gap:6px;align-items:center">
            <span class="status-pill" id="reader-mode-badge" style="font-size:10px">TEACH</span>
            <button type="button" class="btn btn-sm btn-ghost" id="reader-toggle-notes">Notes</button>
          </div>
        </div>
        <div class="serif" id="reader-title" style="font-size:18px;font-weight:700;line-height:1.25;margin-bottom:8px"></div>
        <button type="button" class="btn btn-sm" id="reader-voice" style="margin-bottom:10px">Học bằng giọng nói</button>

        <div id="reader-notes-box" class="subcard hidden">
          <div class="row-between" style="margin-bottom:6px">
            <label for="reader-notes" class="muted mono" style="font-size:10px;text-transform:uppercase">Per-Lesson Notes</label>
            <button type="button" class="btn btn-sm" id="reader-save-note">Save Note</button>
          </div>
          <textarea id="reader-notes" class="field" placeholder="Write personal study notes for this lesson..."></textarea>
        </div>

        <div id="reader-busy" class="pulse hidden">Tutor is thinking and composing a response...</div>
        <div id="reader-messages" class="msg-list"></div>
        <div id="reader-live-stream" class="msg assistant hidden" style="margin-bottom:8px;border:1px solid var(--border)">
          <div class="msg-role" id="reader-live-role">Tutor · live</div>
          <div class="rich" id="reader-live-body"></div>
        </div>

        <div id="reader-listening-wrap" class="l-card is-pending hidden"></div>

        <div id="reader-pending-wrap" class="q-card hidden">
          <div class="mono" style="font-size:10px;font-weight:700;text-transform:uppercase;color:var(--warning);margin-bottom:4px" id="reader-pending-kind">Tutor Check</div>
          <div id="reader-pending-text" class="rich" style="font-size:13px"></div>
          <div id="reader-pending-options"></div>
          <div style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap">
            <button type="button" class="btn btn-sm btn-primary hidden" id="reader-submit-opts">Submit Selected</button>
            <button type="button" class="btn btn-sm btn-ghost hidden" id="reader-dont-know">I don't know</button>
          </div>
        </div>

        <div style="display:grid;gap:6px;margin-top:8px">
          <div class="attach-row">
            <input id="reader-cam" type="file" accept="image/*" capture="environment" />
            <label class="btn btn-sm" for="reader-cam">&#128247; Camera</label>
            <input id="reader-file" type="file" multiple />
            <label class="btn btn-sm" for="reader-file">&#128206; Attach File</label>
          </div>
          <div id="reader-attachments" class="attach-strip hidden" aria-live="polite"></div>
          <button type="button" class="btn btn-block hidden" id="reader-next-problem" style="background:#2f855a;border-color:#2f855a;color:#fff;font-weight:700;letter-spacing:0.04em">NEXT PROBLEM &rarr;</button>
          <textarea id="reader-reply" class="field" placeholder="Write your answer, question, or reasoning..." style="min-height:58px"></textarea>
          <button type="button" class="btn btn-primary btn-block" id="reader-send-reply">Send to Tutor</button>
        </div>
        <p id="reader-status" class="muted mono" style="font-size:11px;margin-top:8px;margin-bottom:0"></p>
      </div>
    </section>
    <section class="panel" id="panel-voice" lang="vi" data-voice-base="${baseTokenPath}">
      <form class="phone-voice-form" id="phone-voice-form">
        <label for="phone-voice-mode">Chế độ</label>
        <select class="field" id="phone-voice-mode">
          <option value="speaking">Luyện nói & Thi nói theo đề (Speaking)</option>
          <option value="lesson">Học bằng giọng nói (trong phiên chat)</option>
          <option value="exam">Ôn vấn đáp tự do</option>
        </select>
        <div id="phone-voice-speaking" class="phone-voice-form">
          <div class="sp-mode-switch" role="tablist" aria-label="Chế độ Speaking">
            <button type="button" class="sp-mode-btn active" id="phone-sp-mode-coach" data-sp-mode="coach">Luyện cùng gia sư</button>
            <button type="button" class="sp-mode-btn" id="phone-sp-mode-mock" data-sp-mode="mock">Thi thử 3 phần</button>
          </div>
          <div style="display:flex;gap:6px;align-items:center">
            <select class="field" id="phone-sp-deck" style="flex:1"></select>
            <button type="button" class="btn btn-sm" id="phone-sp-random">Bốc đề</button>
          </div>
          <p class="muted" id="phone-sp-summary" style="font-size:12px;margin:0"></p>
          <div class="sp-grid" id="phone-sp-grid"></div>
          <div id="phone-sp-coach-opts" class="phone-voice-form">
            <label for="phone-sp-scope">Phạm vi luyện tập</label>
            <select class="field" id="phone-sp-scope">
              <option value="part2-guided">Part 2 tách 4 ý nhỏ → ghép bài (Khuyên dùng)</option>
              <option value="all">Luyện đủ 3 phần (Part 1 + 2 + 3)</option>
              <option value="part1">Chỉ Part 1 (3 câu cá nhân)</option>
              <option value="part2-full">Chỉ Part 2 trọn bài (1–2 phút)</option>
              <option value="part3">Chỉ Part 3 (3 câu hỏi phụ)</option>
            </select>
          </div>
          <div id="phone-sp-mock-opts" class="phone-voice-form hidden">
            <label for="phone-sp-engine">Chế độ giọng nói</label>
            <select class="field" id="phone-sp-engine">
              <option value="gemini-live">Gemini 4 Live (Thi thử chuẩn)</option>
              <option value="quota-saver">Tiết kiệm quota (STT + Giọng máy)</option>
            </select>
            <label style="display:flex;align-items:center;gap:8px;font-size:13px">
              <input type="checkbox" id="phone-sp-subtitles"> Hiện sẵn chữ câu hỏi giám khảo
            </label>
          </div>
          <label for="phone-sp-speed">Tốc độ nói mẫu / giám khảo</label>
          <select class="field" id="phone-sp-speed">
            <option value="slow">Chậm rõ (A2)</option>
            <option value="normal">Tự nhiên</option>
          </select>
          <label for="phone-sp-model">Model gia sư & chấm điểm</label>
          <select class="field" id="phone-sp-model"><option value="">Mặc định (Gemini chấm kèm âm thanh)</option></select>
        </div>
        <div id="phone-voice-source-wrap" class="phone-voice-form hidden">
          <label for="phone-voice-source">Phiên học</label>
          <select class="field" id="phone-voice-source"><option value="">Chọn phiên học</option></select>
        </div>
        <div id="phone-voice-lesson" class="phone-voice-form hidden">
          <label for="phone-voice-teacher">Model dạy học</label>
          <select class="field" id="phone-voice-teacher">
            <option value="gemini">Gemini 4 Live trực tiếp (nhanh ~1s)</option>
            <option value="session">Model của phiên + giọng Gemini</option>
          </select>
          <label for="phone-voice-lesson-lang">Ngôn ngữ & kiểu luyện</label>
          <select class="field" id="phone-voice-lesson-lang">
            <option value="bilingual">Luyện nói tiếng Anh (Gia sư sửa bằng tiếng Việt)</option>
            <option value="vi">Tiếng Việt (học bài / giảng lý thuyết)</option>
            <option value="en">100% English conversation</option>
          </select>
        </div>
        <div id="phone-voice-exam" class="phone-voice-form hidden">
          <label for="phone-voice-language">Ngôn ngữ</label>
          <select class="field" id="phone-voice-language">
            <option value="vi">Tiếng Việt</option>
            <option value="en">English</option>
          </select>
          <label for="phone-voice-topic">Chủ đề vấn đáp</label>
          <input class="field" id="phone-voice-topic" maxlength="400" placeholder="Dùng tên phiên nếu để trống">
          <label for="phone-voice-bank">Ngân hàng câu hỏi</label>
          <input class="field" id="phone-voice-bank" type="file" accept=".pdf,.txt,.md" style="display:block">
          <div id="phone-voice-bank-options" class="phone-voice-form hidden">
            <label for="phone-voice-order">Thứ tự câu hỏi</label>
            <select class="field" id="phone-voice-order"><option value="file">Theo thứ tự tệp</option><option value="shuffle">Xáo câu</option></select>
            <label for="phone-voice-examiner">Model giám khảo</label>
            <select class="field" id="phone-voice-examiner"><option value="">Model của phiên</option></select>
          </div>
          <label for="phone-voice-instructions">Yêu cầu giám khảo</label>
          <textarea class="field" id="phone-voice-instructions" maxlength="2000"></textarea>
        </div>
        <button type="submit" class="btn btn-primary btn-block sp-big-btn" id="phone-voice-start">Bắt đầu</button>
      </form>
      <div id="phone-sp-stage" class="hidden"></div>
      <div class="phone-voice-controls">
        <button type="button" class="btn btn-sm hidden" id="phone-voice-answer">Nói xong</button>
        <button type="button" class="btn btn-sm hidden" id="phone-voice-pause">Tắt mic</button>
        <button type="button" class="btn btn-sm hidden" id="phone-voice-retry">Thử lại</button>
        <button type="button" class="btn btn-sm hidden" id="phone-voice-stop">Kết thúc</button>
      </div>
      <p class="muted" role="status" id="phone-voice-status" aria-live="polite"></p>
      <div class="msg-list" id="phone-voice-transcript" aria-label="Bản chép giọng nói"></div>
    </section>
  </main>

<script>
(function () {
  var UPLOAD_URL = ${uploadEndpointLiteral};
  var COMPANION_URL = ${companionEndpointLiteral};
  var KATEX_CSS_URL = ${katexCssUrlLiteral};
  var KATEX_JS_URL = ${katexJsUrlLiteral};
  var CMUNBX_FONT_URL = ${cmunbxFontUrlLiteral};
  var VOICE_JS_URL = ${voiceJsUrlLiteral};
  var INITIAL_COMPANION_STATE = ${initialStateLiteral};
  var CONCURRENCY = 2;
  var readingFontsInjected = false;
  var katexLoadStarted = false;
  var voiceLoadStarted = false;
  var voiceLoaded = false;

  function byId(id) { return document.getElementById(id); }

  function escapeHtml(text) {
    return String(text || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  var katexFallbackUsed = false;

  function renderMathSnippet(tex, displayMode) {
    if (window.katex && typeof window.katex.renderToString === "function") {
      try {
        return window.katex.renderToString(tex, { displayMode: !!displayMode, throwOnError: false, strict: false });
      } catch (e) {}
    }
    katexFallbackUsed = true;
    return "<code>" + escapeHtml((displayMode ? "$$" : "$") + tex + (displayMode ? "$$" : "$")) + "</code>";
  }

  function formatInlineMarkdown(escaped) {
    var codeTokens = [];
    var html = String(escaped || "").replace(/\`([^\`\\n]+)\`/g, function (_, code) {
      var parts = code.split(String.fromCharCode(92)).join("/").split("/");
      var rendered;
      if (parts.indexOf("attachments") >= 0) {
        var base = parts[parts.length - 1] || code;
        rendered = "<code>&#128206; " + base + "</code>";
      } else {
        rendered = "<code>" + code + "</code>";
      }
      var token = "@@C_" + codeTokens.length + "_C@@";
      codeTokens.push(rendered);
      return token;
    });
    html = html.replace(/\\*\\*([^*\\n]+)\\*\\*/g, "<strong>$1</strong>");
    html = html.replace(/\\*([^*\\n]+)\\*/g, "<em>$1</em>");
    for (var i = 0; i < codeTokens.length; i++) {
      html = html.split("@@C_" + i + "_C@@").join(codeTokens[i]);
    }
    return html;
  }

  function isTableSeparatorLine(trimmed) {
    return /^\\|?\\s*:?-{2,}:?\\s*(\\|\\s*:?-{2,}:?\\s*)+\\|?$/.test(trimmed) ||
      /^\\|\\s*:?-{2,}:?\\s*\\|$/.test(trimmed);
  }

  function splitTableCells(line) {
    var s = String(line || "").trim();
    if (s.charAt(0) === "|") s = s.slice(1);
    if (s.length > 0 && s.charAt(s.length - 1) === "|") {
      var bs = 0;
      for (var j = s.length - 2; j >= 0 && s.charAt(j) === "\\\\"; j--) bs++;
      if (bs % 2 === 0) s = s.slice(0, -1);
    }
    var cells = [];
    var cur = "";
    var inCode = false;
    for (var i = 0; i < s.length; i++) {
      var ch = s.charAt(i);
      if (ch === "\\\\" && i + 1 < s.length && s.charAt(i + 1) === "|" && !inCode) {
        cur += "|";
        i++;
        continue;
      }
      if (ch === "\`") {
        inCode = !inCode;
        cur += ch;
        continue;
      }
      if (ch === "|" && !inCode) {
        cells.push(cur.trim());
        cur = "";
        continue;
      }
      cur += ch;
    }
    cells.push(cur.trim());
    return cells;
  }

  function parseTableAlignments(sepLine) {
    var cells = splitTableCells(sepLine);
    return cells.map(function (c) {
      var t = c.trim();
      var left = t.charAt(0) === ":";
      var right = t.length > 0 && t.charAt(t.length - 1) === ":";
      if (left && right) return "center";
      if (right) return "right";
      if (left) return "left";
      return "";
    });
  }

  function renderRichMath(raw) {
    var src = String(raw || "").replace(/\\r\\n/g, "\\n");
    if (!src.trim()) return "";
    var blockHolders = [];
    var inlineHolders = [];
    function holdBlock(html) {
      var token = "@@M_" + blockHolders.length + "_M@@";
      blockHolders.push(html);
      return token;
    }
    function holdInline(html) {
      var token = "@@I_" + inlineHolders.length + "_I@@";
      inlineHolders.push(html);
      return token;
    }

    // 1. Protect fenced code blocks and inline code spans before math/table parsing
    src = src.replace(/\`\`\`[a-zA-Z0-9_-]*\\n([\\s\\S]*?)\`\`\`/g, function (_, code) {
      return holdBlock("<pre>" + escapeHtml(code.trim()) + "</pre>");
    });
    src = src.replace(/\`([^\`\\n]+)\`/g, function (_, code) {
      var parts = code.split(String.fromCharCode(92)).join("/").split("/");
      if (parts.indexOf("attachments") >= 0) {
        var base = parts[parts.length - 1] || code;
        return holdInline("<code>&#128206; " + escapeHtml(base) + "</code>");
      }
      return holdInline("<code>" + escapeHtml(code) + "</code>");
    });
    // 2. Display math $$...$$ and \\[...\\]
    src = src.replace(/\\$\\$([\\s\\S]+?)\\$\\$/g, function (_, tex) {
      return holdBlock(renderMathSnippet(tex.trim(), true));
    });
    src = src.replace(/\\\\\\[([\\s\\S]+?)\\\\\\]/g, function (_, tex) {
      return holdBlock(renderMathSnippet(tex.trim(), true));
    });
    // 3. Inline math $...$ and \\(...\\)
    src = src.replace(/\\\\\\(([\\s\\S]+?)\\\\\\)/g, function (_, tex) {
      return holdInline(renderMathSnippet(tex.trim(), false));
    });
    src = src.replace(/(^|[^\\\\])\\$([^\\n$]+?)\\$/g, function (_, lead, tex) {
      return lead + holdInline(renderMathSnippet(tex.trim(), false));
    });

    var lines = src.split("\\n");
    var out = [];
    var listTag = null;
    var para = [];
    function flushPara() {
      if (!para.length) return;
      out.push("<p>" + formatInlineMarkdown(escapeHtml(para.join(" "))) + "</p>");
      para = [];
    }
    function closeList() {
      if (listTag) { out.push("</" + listTag + ">"); listTag = null; }
    }

    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var trimmed = line.trim();
      if (!trimmed) {
        flushPara();
        closeList();
        continue;
      }
      if (/^@@M_\\d+_M@@$/.test(trimmed)) {
        flushPara();
        closeList();
        out.push("<div>" + trimmed + "</div>");
        continue;
      }
      if (trimmed.indexOf("|") >= 0 && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1].trim())) {
        flushPara();
        closeList();
        var headers = splitTableCells(trimmed);
        var aligns = parseTableAlignments(lines[i + 1].trim());
        var colCount = Math.max(headers.length, aligns.length);
        var tblHtml = "<div class='table-wrap'><table><thead><tr>";
        for (var hc = 0; hc < colCount; hc++) {
          var hAlign = aligns[hc] ? (" style='text-align:" + aligns[hc] + "'") : "";
          tblHtml += "<th" + hAlign + ">" + formatInlineMarkdown(escapeHtml(headers[hc] || "")) + "</th>";
        }
        tblHtml += "</tr></thead><tbody>";
        i += 2;
        while (i < lines.length) {
          var rowTrimmed = lines[i].trim();
          if (!rowTrimmed || rowTrimmed.indexOf("|") < 0 || /^#{1,6}\\s/.test(rowTrimmed) || /^>\\s?/.test(rowTrimmed) || /^@@M_\\d+_M@@$/.test(rowTrimmed)) {
            i--;
            break;
          }
          var rowCells = splitTableCells(rowTrimmed);
          tblHtml += "<tr>";
          for (var rc = 0; rc < colCount; rc++) {
            var rAlign = aligns[rc] ? (" style='text-align:" + aligns[rc] + "'") : "";
            tblHtml += "<td" + rAlign + ">" + formatInlineMarkdown(escapeHtml(rowCells[rc] || "")) + "</td>";
          }
          tblHtml += "</tr>";
          i++;
        }
        tblHtml += "</tbody></table></div>";
        out.push(tblHtml);
        continue;
      }
      var ulMatch = /^[-*+]\\s+(.*)$/.exec(trimmed);
      if (ulMatch) {
        flushPara();
        if (listTag !== "ul") {
          closeList();
          out.push("<ul>");
          listTag = "ul";
        }
        out.push("<li>" + formatInlineMarkdown(escapeHtml(ulMatch[1])) + "</li>");
        continue;
      }
      var olMatch = /^\\d+\\.\\s+(.*)$/.exec(trimmed);
      if (olMatch) {
        flushPara();
        if (listTag !== "ol") {
          closeList();
          out.push("<ol>");
          listTag = "ol";
        }
        out.push("<li>" + formatInlineMarkdown(escapeHtml(olMatch[1])) + "</li>");
        continue;
      }
      closeList();
      if (/^([-*_])\\1{2,}$/.test(trimmed)) {
        flushPara();
        out.push("<hr class='rich-hr' />");
        continue;
      }
      var hMatch = /^#{1,4}\\s+(.*)$/.exec(trimmed);
      if (hMatch) {
        flushPara();
        out.push("<p><strong>" + formatInlineMarkdown(escapeHtml(hMatch[1])) + "</strong></p>");
        continue;
      }
      var bqMatch = /^>\\s?(.*)$/.exec(trimmed);
      if (bqMatch) {
        flushPara();
        if (bqMatch[1].trim()) {
          out.push("<blockquote style='margin:6px 0;padding:4px 10px;border-left:3px solid var(--border);color:var(--muted)'>" + formatInlineMarkdown(escapeHtml(bqMatch[1].trim())) + "</blockquote>");
        }
        continue;
      }
      para.push(trimmed);
    }
    flushPara();
    closeList();

    var joined = out.join("");
    for (var k = 0; k < blockHolders.length; k++) {
      joined = joined.split("@@M_" + k + "_M@@").join(blockHolders[k]);
    }
    for (var m = 0; m < inlineHolders.length; m++) {
      joined = joined.split("@@I_" + m + "_I@@").join(inlineHolders[m]);
    }
    return joined;
  }

  function fetchWithTimeout(url, options, timeoutMs) {
    var ms = timeoutMs || 25000;
    if (typeof AbortController === "undefined") {
      return fetch(url, options);
    }
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, ms);
    var opts = Object.assign({}, options || {}, { signal: ctrl.signal, cache: "no-store" });
    return fetch(url, opts).finally(function () { clearTimeout(timer); });
  }

  function fetchJson(url, options, timeoutMs) {
    return fetchWithTimeout(url, options, timeoutMs).then(function (r) {
      return r.text().then(function (txt) {
        var data = {};
        try { data = txt ? JSON.parse(txt) : {}; } catch (e) {}
        if (!r.ok) {
          throw new Error((data && data.error) ? data.error : ("HTTP " + r.status));
        }
        return data;
      });
    });
  }

  var state = {
    dueCards: [],
    totalDue: 0,
    totalTracked: 0,
    cardIndex: 0,
    activeCardKey: null,
    revealed: false,
    examPrep: null,
    planner: null,
    recentSessions: [],
    activeSession: null,
    selectedOptions: [],
    newSessionMode: "teach",
    newAttachments: [],
    readerAttachments: [],
    attachmentSeq: 0,
    activeTab: "photo",
    hydrated: false,
    pollGen: 0,
    companionSeq: 0,
    ratingInFlight: false,
    pollTimer: null,
    listeningPlayers: [],
    pendingListeningSig: "",
    pendingListeningPlayer: null,
    activeAudioStopper: null,
    eventSource: null,
    eventChatId: null,
    companionDirty: false,
    openCaptures: [],
    selectedCaptureId: null,
    lockedCaptureId: null,
    watchedCapture: null,
    replaceItemId: null,
    captureDoneNotice: null,
    captureEventSource: null,
    captureEventWatchId: null
  };
  var voiceSavedSession = null;
  document.addEventListener("lh-phone-voice-saved", function (event) {
    voiceSavedSession = event.detail;
    if (state.activeTab === "exam" && state.activeSession?.id === voiceSavedSession) {
      voiceSavedSession = null;
      openSessionReader(event.detail);
    }
  });

  function showErrorBox(containerId, message, onRetry) {
    var box = byId(containerId);
    if (!box) return;
    if (!message) {
      box.className = "hidden";
      box.innerHTML = "";
      return;
    }
    box.className = "error-box";
    box.innerHTML = "<span class='err'>" + escapeHtml(message) + "</span><button type='button' class='btn btn-sm'>Retry</button>";
    box.querySelector("button").addEventListener("click", onRetry);
  }

  function rerenderMathViews() {
    if (!katexFallbackUsed || !window.katex || typeof window.katex.renderToString !== "function") return;
    katexFallbackUsed = false;
    if (state.dueCards && state.dueCards.length) renderCards({ forceCollapse: false });
    if (state.activeSession) {
      var msgBox = byId("reader-messages");
      if (msgBox) msgBox.dataset.sig = "";
      renderSessionDetail(state.activeSession);
    }
  }

  function ensureReadingAssetsLoaded(includeMath) {
    if (!readingFontsInjected) {
      readingFontsInjected = true;
      var style = document.createElement("style");
      style.textContent = '@font-face{font-family:"CMU Serif";src:url(' + JSON.stringify(CMUNBX_FONT_URL) + ') format("truetype");font-weight:400 800;font-style:normal;font-display:swap;}';
      document.head.appendChild(style);
    }
    if (!includeMath || katexLoadStarted) return;
    if (window.katex && typeof window.katex.renderToString === "function") {
      katexLoadStarted = true;
      return;
    }
    katexLoadStarted = true;
    var link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = KATEX_CSS_URL;
    document.head.appendChild(link);
    var script = document.createElement("script");
    script.src = KATEX_JS_URL;
    script.async = true;
    script.onload = function () { rerenderMathViews(); };
    document.head.appendChild(script);
  }

  function ensureVoiceLoaded(onReady) {
    if (voiceLoaded) {
      if (typeof onReady === "function") onReady();
      return;
    }
    if (voiceLoadStarted) return;
    voiceLoadStarted = true;
    var statusEl = byId("phone-voice-status");
    if (statusEl && !statusEl.textContent) statusEl.textContent = "Đang tải mô-đun giọng nói...";
    var script = document.createElement("script");
    script.src = VOICE_JS_URL;
    script.async = true;
    script.onload = function () {
      voiceLoaded = true;
      if (statusEl && statusEl.textContent === "Đang tải mô-đun giọng nói...") statusEl.textContent = "";
      if (typeof onReady === "function") onReady();
    };
    script.onerror = function () {
      voiceLoadStarted = false;
      if (statusEl) statusEl.textContent = "Chưa tải được mô-đun giọng nói (mạng chậm). Nhấn lại tab Giọng nói để thử lại.";
    };
    document.head.appendChild(script);
  }

  function activateTab(name) {
    state.activeTab = name;
    ["photo", "cards", "plan", "log", "exam", "voice"].forEach(function (t) {
      byId("tab-" + t).classList.toggle("active", t === name);
      byId("panel-" + t).classList.toggle("active", t === name);
    });
    if (name !== "exam") {
      disconnectSessionEvents();
      stopPolling();
    }
    if (name === "cards" || name === "exam") ensureReadingAssetsLoaded(true);
    if (name !== "photo") loadCompanionState(state.hydrated && !state.companionDirty);
    if (name !== "exam") state.companionDirty = false;
    sendPresence(name);
    if (name === "voice") {
      ensureVoiceLoaded(function () {
        document.dispatchEvent(new CustomEvent("lh-phone-tab", { detail: state.activeTab }));
      });
      return;
    }
    document.dispatchEvent(new CustomEvent("lh-phone-tab", { detail: name }));
    if (name === "exam" && voiceSavedSession && state.activeSession?.id === voiceSavedSession) {
      var id = voiceSavedSession;
      voiceSavedSession = null;
      openSessionReader(id);
    }
  }

  byId("tab-photo").addEventListener("click", function () { activateTab("photo"); });
  byId("tab-cards").addEventListener("click", function () { activateTab("cards"); });
  byId("tab-plan").addEventListener("click", function () { activateTab("plan"); });
  byId("tab-log").addEventListener("click", function () { activateTab("log"); });
  byId("tab-exam").addEventListener("click", function () { activateTab("exam"); });
  byId("tab-voice").addEventListener("click", function () { activateTab("voice"); });

  function renderHeaderBadge() {
    var ex = state.examPrep;
    var badge = byId("header-badge");
    if (!ex) {
      badge.textContent = "Online";
      return;
    }
    var parts = [];
    if (ex.config && ex.config.mode === "exam") {
      parts.push(typeof ex.daysRemaining === "number" ? (ex.daysRemaining >= 0 ? "D-" + ex.daysRemaining : "+" + Math.abs(ex.daysRemaining) + "d") : "Exam");
    }
    parts.push("Due " + state.totalDue);
    parts.push(ex.examReadinessPct + "%");
    badge.textContent = parts.join(" · ");
    byId("tab-cards-count").textContent = state.totalDue > 0 ? "(" + state.totalDue + ")" : "";
  }

  function renderCards(opts) {
    renderHeaderBadge();
    byId("cards-stats").textContent = "Due now: " + state.totalDue + " · Tracked cards: " + state.totalTracked;
    if (!state.dueCards.length) {
      state.activeCardKey = null;
      state.revealed = false;
      byId("cards-empty").classList.remove("hidden");
      byId("card-box").classList.add("hidden");
      return;
    }
    byId("cards-empty").classList.add("hidden");
    byId("card-box").classList.remove("hidden");
    if (state.cardIndex < 0 || state.cardIndex >= state.dueCards.length) state.cardIndex = 0;
    var card = state.dueCards[state.cardIndex];
    var nextKey = card.propositionId + "::" + card.cueId;
    var forceCollapse = !!(opts && opts.forceCollapse);
    var keepRevealed = !forceCollapse && state.revealed && state.activeCardKey === nextKey;
    state.activeCardKey = nextKey;
    state.revealed = keepRevealed;

    byId("fc-progress").textContent = (state.cardIndex + 1) + " / " + state.dueCards.length;
    byId("fc-due-tag").textContent = card.isDue ? "DUE" : "NEW";
    byId("fc-name").textContent = card.propositionName;
    byId("fc-question").innerHTML = renderRichMath(card.question);
    byId("fc-answer").innerHTML = renderRichMath(card.answer);
    byId("fc-statement").innerHTML = card.statement && card.statement !== card.answer ? renderRichMath(card.statement) : "";

    byId("fc-answer-wrap").classList.toggle("hidden", !keepRevealed);
    byId("fc-rates").classList.toggle("hidden", !keepRevealed);
    byId("fc-reveal").classList.toggle("hidden", keepRevealed);
    for (var r = 1; r <= 4; r++) {
      byId("int-" + r).textContent = (card.intervals && card.intervals[String(r)]) || "";
    }
  }

  function renderExamAndSessions() {
    renderHeaderBadge();
    var ex = state.examPrep;
    if (ex) {
      var cfg = ex.config || {};
      var pct = ex.examReadinessPct || 0;
      byId("exam-title-heading").textContent = (cfg.examTitle && cfg.mode === "exam") ? cfg.examTitle : (ex.activeScopeLabels && ex.activeScopeLabels.length ? ex.activeScopeLabels[0] : "Study Focus");
      byId("exam-readiness").textContent = "Readiness " + pct + "%";
      var meter = byId("exam-meter");
      meter.style.width = Math.max(4, Math.min(100, pct)) + "%";
      meter.className = "meter-fill " + (pct >= 80 ? "" : pct >= 55 ? "warn" : "danger");

      var cdText = "";
      if (typeof ex.daysRemaining === "number") {
        cdText = ex.daysRemaining > 0 ? ex.daysRemaining + " day(s) until exam" : (ex.daysRemaining === 0 ? "Exam day today!" : Math.abs(ex.daysRemaining) + " day(s) past target");
      } else if (ex.scopedNodeCount !== ex.totalNodeCount) {
        cdText = "Scoped to " + ex.scopedNodeCount + " of " + ex.totalNodeCount + " propositions";
      } else {
        cdText = ex.totalNodeCount ? "Tracking all " + ex.totalNodeCount + " graph propositions" : "No graph propositions yet";
      }
      byId("exam-countdown-line").textContent = cdText;

      // Render subject scope filter chips
      var scopesEl = byId("exam-scopes");
      var scopes = ex.availableScopes || [];
      var selectedIds = cfg.clusterIds || [];
      scopesEl.innerHTML = "";
      var allBtn = document.createElement("button");
      allBtn.type = "button";
      allBtn.className = "scope-chip" + (selectedIds.length === 0 ? " active" : "");
      allBtn.textContent = "All (" + (ex.totalNodeCount || 0) + ")";
      allBtn.addEventListener("click", function () { updateExamPrep({ clusterIds: [] }); });
      scopesEl.appendChild(allBtn);

      scopes.forEach(function (sc) {
        var active = selectedIds.indexOf(sc.id) >= 0;
        var chip = document.createElement("button");
        chip.type = "button";
        chip.className = "scope-chip" + (active ? " active" : "");
        chip.innerHTML = "<span class='title'>" + escapeHtml(sc.label) + "</span><span class='mono' style='font-size:10px;opacity:.8'>" + sc.readinessPct + "%</span>";
        chip.addEventListener("click", function () {
          var next = selectedIds.slice();
          var idx = next.indexOf(sc.id);
          if (idx >= 0) next.splice(idx, 1);
          else next.push(sc.id);
          updateExamPrep({ clusterIds: next });
        });
        scopesEl.appendChild(chip);
      });

      document.querySelectorAll("[data-mode]").forEach(function (btn) {
        btn.classList.toggle("active", btn.getAttribute("data-mode") === cfg.mode);
      });
      document.querySelectorAll("[data-pace]").forEach(function (btn) {
        btn.classList.toggle("active", btn.getAttribute("data-pace") === cfg.pace);
      });

      // Saved exams switcher
      var profWrap = byId("exam-profiles-wrap");
      var profEl = byId("exam-profiles");
      var examsList = cfg.exams || [];
      if (examsList.length > 0) {
        profWrap.classList.remove("hidden");
        profEl.innerHTML = "";
        examsList.forEach(function (p) {
          var c = document.createElement("button");
          c.type = "button";
          c.className = "scope-chip" + (cfg.activeExamId === p.id ? " active" : "");
          c.textContent = p.title + (p.date ? " (" + p.date + ")" : "");
          c.addEventListener("click", function () { updateExamPrep({ selectExamId: p.id, mode: "exam" }); });
          profEl.appendChild(c);
        });
      } else {
        profWrap.classList.add("hidden");
      }

      var weakParts = [];
      if (ex.weakFoundationNames && ex.weakFoundationNames.length) weakParts.push("Weak roots: " + ex.weakFoundationNames.slice(0, 3).join(", "));
      if (ex.duePropositionNames && ex.duePropositionNames.length) weakParts.push("Due (" + ex.dueCount + "): " + ex.duePropositionNames.slice(0, 3).join(", "));
      byId("exam-weak-summary").textContent = weakParts.join(" · ");
    }

    renderMobilePlanner();

    var list = byId("recent-sessions");
    if (!state.recentSessions.length) {
      list.innerHTML = "<div class='item muted'>No active desktop sessions found yet. Start one above!</div>";
      return;
    }
    list.innerHTML = "";
    state.recentSessions.forEach(function (s) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "session-item";
      var pinMark = s.pinned ? "<span>PINNED · </span>" : "";
      var snippet = s.lastAssistantSnippet ? "<div class='session-snippet'>" + escapeHtml(s.lastAssistantSnippet) + "</div>" : "";
      btn.innerHTML =
        "<div class='session-title'>" + escapeHtml(s.title) + "</div>" +
        "<div class='session-meta'>" + pinMark + "<span>" + escapeHtml((s.mode || "teach").toUpperCase()) + "</span><span>·</span><span>" + (s.messageCount || 0) + " msgs</span></div>" +
        snippet;
      btn.addEventListener("click", function () { openSessionReader(s.id); });
      list.appendChild(btn);
    });
  }

  function applyCompanionState(data) {
    var prevKey = state.activeCardKey;
    var nextCards = data.dueCards || [];
    var matchedIdx = -1;
    if (prevKey) {
      for (var i = 0; i < nextCards.length; i++) {
        if ((nextCards[i].propositionId + "::" + nextCards[i].cueId) === prevKey) {
          matchedIdx = i;
          break;
        }
      }
    }
    state.dueCards = nextCards;
    state.cardIndex = matchedIdx >= 0 ? matchedIdx : 0;
    state.totalDue = data.totalDue || 0;
    state.totalTracked = data.totalTracked || 0;
    state.examPrep = data.examPrep || null;
    state.planner = data.planner || null;
    state.recentSessions = data.recentSessions || [];
    state.hydrated = true;
    showErrorBox("companion-error", "", loadCompanionState);
    showErrorBox("cards-error", "", loadCompanionState);
    showErrorBox("plan-error", "", loadCompanionState);
    showErrorBox("log-error", "", loadCompanionState);
    renderCards({ forceCollapse: false });
    renderExamAndSessions();
  }

  function loadCompanionState(silentIfHydrated) {
    var reqSeq = ++state.companionSeq;
    var quiet = !!(silentIfHydrated && state.hydrated);
    if (!quiet) {
      showErrorBox("companion-error", "", loadCompanionState);
      showErrorBox("cards-error", "", loadCompanionState);
      showErrorBox("plan-error", "", loadCompanionState);
      showErrorBox("log-error", "", loadCompanionState);
    }
    return fetchJson(COMPANION_URL, {}, 25000)
      .then(function (data) {
        if (reqSeq !== state.companionSeq) return;
        applyCompanionState(data);
      })
      .catch(function (err) {
        if (quiet && state.hydrated) return;
        var msg = (err && err.name === "AbortError") ? "Timed out connecting to desktop" : ("Sync failed: " + (err && err.message ? err.message : "offline"));
        byId("header-badge").textContent = "Offline";
        byId("cards-stats").textContent = msg;
        byId("exam-readiness").textContent = "Readiness --%";
        byId("recent-sessions").innerHTML = "<div class='item err'>" + escapeHtml(msg) + "</div>";
        showErrorBox("companion-error", msg, loadCompanionState);
        showErrorBox("cards-error", msg, loadCompanionState);
        showErrorBox("plan-error", msg, loadCompanionState);
        showErrorBox("log-error", msg, loadCompanionState);
      });
  }

  var logSaveTimer = null;
  function flashLogSaved(msg) {
    var pill = byId("log-saved-pill");
    if (!pill) return;
    pill.textContent = msg || "Saved";
    pill.classList.remove("hidden");
    if (logSaveTimer) clearTimeout(logSaveTimer);
    logSaveTimer = setTimeout(function () {
      pill.classList.add("hidden");
    }, 2200);
  }

  function renderMobilePlan() {
    var pl = state.planner;
    var card = byId("planner-mobile-card");
    var quotasCard = byId("planner-quotas-card");
    var blocksCard = byId("planner-blocks-card");
    if (!card) return;
    if (!pl) {
      card.classList.add("hidden");
      if (quotasCard) quotasCard.classList.add("hidden");
      if (blocksCard) blocksCard.classList.add("hidden");
      return;
    }
    card.classList.remove("hidden");
    if (quotasCard) quotasCard.classList.remove("hidden");
    if (blocksCard) blocksCard.classList.remove("hidden");

    byId("planner-target-pill").textContent = (pl.minDailyStudyHours || 0) + "h min · " + (pl.plannedStudyHours || 0) + "h";
    byId("planner-sleep-line").textContent =
      "Wake " + (pl.todayWakeTime || "--:--") +
      " · Bed " + (pl.recommendedBedtime || "--:--") +
      (typeof pl.freeHoursTotal === "number" ? (" · Free " + pl.freeHoursTotal + "h") : "") +
      (pl.sleepShiftAdvice ? " · " + pl.sleepShiftAdvice : "");

    Array.prototype.slice.call(document.querySelectorAll("#mob-intensity-strip [data-intensity]")).forEach(function (btn) {
      btn.classList.toggle("active", btn.getAttribute("data-intensity") === pl.intensity);
    });

    var msEl = byId("planner-milestones");
    msEl.innerHTML = "";
    (pl.upcomingMilestones || []).slice(0, 6).forEach(function (m) {
      var chip = document.createElement("span");
      chip.className = "scope-chip";
      chip.textContent = m.title + " (" + (m.daysLeft >= 0 ? "D-" + m.daysLeft : "+" + Math.abs(m.daysLeft) + "d") + ")";
      msEl.appendChild(chip);
    });

    var log = pl.todayLog || {};
    var doneIds = log.completedBlockIds || [];
    var doneChecklistIds = log.completedChecklistIds || [];
    var loggedBySubject = log.loggedStudyMinBySubject || {};

    var quotasEl = byId("planner-quotas-list");
    var quotasSummary = byId("planner-quotas-summary");
    if (quotasEl) {
      quotasEl.innerHTML = "";
      var quotas = pl.quotas || [];
      var totalTarget = 0;
      var totalLogged = 0;
      quotas.forEach(function (q) {
        totalTarget += (q.targetMin || 0);
        totalLogged += (loggedBySubject[q.subject] || 0);
      });
      if (quotasSummary) {
        quotasSummary.textContent = totalLogged + "m / " + totalTarget + "m";
      }
      if (!quotas.length) {
        quotasEl.innerHTML = "<div class='item muted'>No active subject quotas today.</div>";
      } else {
        quotas.forEach(function (q) {
          var logged = loggedBySubject[q.subject] || 0;
          var pct = q.targetMin > 0 ? Math.min(100, Math.round((logged / q.targetMin) * 100)) : 0;
          var wrap = document.createElement("div");
          wrap.className = "item";

          var head = document.createElement("div");
          head.className = "row-between";
          head.innerHTML =
            "<strong style='font-size:13px'>" + escapeHtml(q.subject) + "</strong>" +
            "<span class='mono " + (logged >= q.targetMin ? "ok" : "muted") + "' style='font-size:11px'>" + logged + "m / " + q.targetMin + "m (" + pct + "%)</span>";
          wrap.appendChild(head);

          if (q.weaknessSummary) {
            var weak = document.createElement("div");
            weak.className = "muted";
            weak.style.cssText = "font-size:11px;margin-top:3px";
            weak.textContent = q.weaknessSummary;
            wrap.appendChild(weak);
          }

          var meter = document.createElement("div");
          meter.className = "meter";
          meter.style.margin = "6px 0";
          meter.innerHTML = "<div class='meter-fill' style='width:" + pct + "%'></div>";
          wrap.appendChild(meter);

          var btnRow = document.createElement("div");
          btnRow.style.cssText = "display:flex;gap:6px;flex-wrap:wrap;margin-bottom:6px";
          [15, 30].forEach(function (mins) {
            var addBtn = document.createElement("button");
            addBtn.type = "button";
            addBtn.className = "btn btn-sm";
            addBtn.textContent = "+" + mins + "m";
            addBtn.addEventListener("click", function () {
              checkInMobilePlanner({ date: pl.date, addStudyMin: { subject: q.subject, minutes: mins, milestoneId: q.milestoneId } }, "+" + mins + "m logged");
            });
            btnRow.appendChild(addBtn);
          });
          wrap.appendChild(btnRow);

          var items = q.checklist || [];
          if (items.length) {
            var chkList = document.createElement("div");
            chkList.style.cssText = "display:grid;gap:5px";
            items.forEach(function (item) {
              var isChecked = doneChecklistIds.indexOf(item.id) >= 0;
              var chkBtn = document.createElement("button");
              chkBtn.type = "button";
              chkBtn.className = "chk-row" + (isChecked ? " done" : "");
              chkBtn.innerHTML =
                "<span class='mono' style='font-size:12px;flex-shrink:0'>" + (isChecked ? "☑" : "☐") + "</span>" +
                "<span class='rich' style='min-width:0;flex:1'>" + renderRichMath(item.text || "") + "</span>";
              chkBtn.addEventListener("click", function () {
                checkInMobilePlanner({ date: pl.date, toggleChecklistId: item.id });
              });
              chkList.appendChild(chkBtn);
            });
            wrap.appendChild(chkList);
          }
          quotasEl.appendChild(wrap);
        });
      }
    }

    var blocksEl = byId("planner-blocks");
    blocksEl.innerHTML = "";
    var shown = (pl.blocks || []).slice(0, 16);
    if (!shown.length) {
      blocksEl.innerHTML = "<div class='item muted'>No scheduled blocks today.</div>";
      return;
    }
    shown.forEach(function (b) {
      var interactive = b.type === "study" || b.type === "hobby" || b.type === "sleep";
      var isDone = doneIds.indexOf(b.id) >= 0;
      if (!interactive) {
        var staticRow = document.createElement("div");
        staticRow.className = "item muted";
        staticRow.style.padding = "8px 11px";
        staticRow.innerHTML =
          "<div class='row-between'><span style='font-size:12px'>" + escapeHtml(b.startTime + "–" + b.endTime + " · " + b.title) + "</span>" +
          "<span class='mono' style='font-size:10px;text-transform:uppercase'>" + escapeHtml(b.type) + "</span></div>";
        blocksEl.appendChild(staticRow);
        return;
      }
      var row = document.createElement("button");
      row.type = "button";
      row.className = "session-item";
      row.style.opacity = isDone ? "0.55" : "1";
      row.innerHTML =
        "<div class='row-between'><strong style='font-size:12px'>" + escapeHtml(b.startTime + "–" + b.endTime + " · " + b.title) + "</strong>" +
        "<span class='mono' style='font-size:11px'>" + (isDone ? "✓ Done" : "Tap ✓") + "</span></div>" +
        (b.reason ? "<div class='muted' style='font-size:11px;margin-top:2px'>" + escapeHtml(b.reason) + "</div>" : "");
      row.addEventListener("click", function () {
        checkInMobilePlanner({ date: pl.date, toggleBlockId: b.id }, isDone ? "Block unchecked" : "Block ✓");
      });
      blocksEl.appendChild(row);
    });
  }

  function renderMobileLog() {
    var pl = state.planner;
    if (!pl) return;
    var log = pl.todayLog || {};

    var hintEl = byId("log-sleep-hint");
    if (hintEl) {
      hintEl.textContent = "Target: bed " + (pl.recommendedBedtime || "--:--") + " · wake " + (pl.todayWakeTime || "--:--") + " · Realism " + Math.round((pl.realismFactor || 1) * 100) + "%";
    }
    var bedInput = byId("mob-bedtime");
    if (bedInput && document.activeElement !== bedInput) {
      bedInput.value = log.actualBedtime || pl.recommendedBedtime || "";
    }
    var wakeInput = byId("mob-waketime");
    if (wakeInput && document.activeElement !== wakeInput) {
      wakeInput.value = log.actualWakeTime || pl.todayWakeTime || "";
    }
    var sleepOkBtn = byId("mob-sleep-ok");
    if (sleepOkBtn) {
      sleepOkBtn.classList.toggle("active", Boolean(log.sleepOnTarget));
      sleepOkBtn.textContent = log.sleepOnTarget ? "Sleep Target ✓" : "Sleep on Target";
    }
    var wokeEarlyBtn = byId("mob-woke-early");
    if (wokeEarlyBtn) {
      wokeEarlyBtn.classList.toggle("active", Boolean(log.wokeEarlyUnintended));
      wokeEarlyBtn.textContent = log.wokeEarlyUnintended ? "Woke Early (4-5 AM) ✓" : "Woke Early (4-5 AM)";
    }
    Array.prototype.slice.call(document.querySelectorAll("#mob-energy-strip [data-energy]")).forEach(function (btn) {
      var val = Number(btn.getAttribute("data-energy"));
      btn.classList.toggle("active", Number(log.energyScore) === val);
    });
    Array.prototype.slice.call(document.querySelectorAll("#mob-sleep-quality-strip [data-sleepq]")).forEach(function (btn) {
      var val = Number(btn.getAttribute("data-sleepq"));
      btn.classList.toggle("active", Number(log.sleepQuality) === val);
    });

    var mealsBtn = byId("mob-meals-ok");
    if (mealsBtn) {
      mealsBtn.classList.toggle("active", Boolean(log.mealsOk));
      mealsBtn.textContent = log.mealsOk ? "Meals OK ✓" : "Meals OK";
    }
    var hobbyBtn = byId("mob-hobby-ok");
    if (hobbyBtn) {
      hobbyBtn.classList.toggle("active", Boolean(log.hobbyDone));
      hobbyBtn.textContent = log.hobbyDone ? "Hobby ✓" : "Hobby Done";
    }
    var mealsSummaryEl = byId("mob-meals-summary");
    if (mealsSummaryEl) {
      var mealParts = (pl.meals || []).map(function (m) { return m.label + " " + m.startTime; });
      var hobbyText = (pl.hobbies && pl.hobbies.length) ? (" · Hobbies: " + pl.hobbies.join(", ")) : "";
      mealsSummaryEl.textContent = (mealParts.length ? mealParts.join(" · ") : "Meals configured on desktop") + hobbyText;
    }

    var noteEl = byId("mob-daily-note");
    if (noteEl && document.activeElement !== noteEl) {
      noteEl.value = log.note || "";
    }

    var subjSelect = byId("mob-task-subject");
    if (subjSelect) {
      var prevSubj = subjSelect.value;
      var subjects = [];
      (pl.quotas || []).forEach(function (q) {
        if (q.subject && subjects.indexOf(q.subject) < 0) subjects.push(q.subject);
      });
      if (state.examPrep && state.examPrep.scopes) {
        state.examPrep.scopes.forEach(function (sc) {
          if (sc.label && subjects.indexOf(sc.label) < 0) subjects.push(sc.label);
        });
      }
      if (!subjects.length) subjects.push("General Study");
      else if (subjects.indexOf("General Study") < 0) subjects.push("General Study");
      subjSelect.innerHTML = "";
      subjects.forEach(function (s) {
        var opt = document.createElement("option");
        opt.value = s;
        opt.textContent = s;
        subjSelect.appendChild(opt);
      });
      if (prevSubj && subjects.indexOf(prevSubj) >= 0) {
        subjSelect.value = prevSubj;
      }
    }

    var journalEl = byId("mob-journal-text");
    if (journalEl && document.activeElement !== journalEl) {
      journalEl.value = log.journalText || "";
    }

    var swStatus = byId("mob-switcher-status");
    if (swStatus) {
      var act = log.activeActivity;
      swStatus.innerHTML = "";
      if (act && act.label) {
        swStatus.classList.remove("hidden");
        var infoSpan = document.createElement("span");
        infoSpan.innerHTML = "<strong class='ok'>Active:</strong> " + escapeHtml(act.label) + " <span class='muted mono'>(" + escapeHtml(act.startedAt || "") + ")</span>";
        var stopBtn = document.createElement("button");
        stopBtn.type = "button";
        stopBtn.className = "btn btn-sm";
        stopBtn.textContent = "Stop & Log";
        stopBtn.addEventListener("click", function () {
          checkInMobilePlanner({ date: pl.date, switchActivity: null }, "Logged " + act.label);
        });
        swStatus.appendChild(infoSpan);
        swStatus.appendChild(stopBtn);
      } else {
        swStatus.classList.add("hidden");
      }
    }

    var swChips = byId("mob-switcher-chips");
    if (swChips) {
      swChips.innerHTML = "";
      var chipItems = [];
      var seenChip = {};
      (pl.quotas || []).slice(0, 3).forEach(function (q) {
        if (q.subject && !seenChip[q.subject]) {
          seenChip[q.subject] = true;
          chipItems.push({ label: q.subject, category: "study", subject: q.subject });
        }
      });
      var presets = [
        { label: "Nghiên cứu / Lab", category: "study" },
        { label: "Đi học", category: "class" },
        { label: "Ăn uống", category: "meal" },
        { label: "Ngủ trưa", category: "sleep" },
        { label: "Nghỉ / Giải trí", category: "hobby" },
        { label: "Ra ngoài", category: "other" }
      ];
      presets.forEach(function (p) {
        if (!seenChip[p.label]) {
          seenChip[p.label] = true;
          chipItems.push(p);
        }
      });
      chipItems.forEach(function (item) {
        var btn = document.createElement("button");
        btn.type = "button";
        var isActive = Boolean(log.activeActivity && log.activeActivity.label === item.label);
        btn.className = "scope-chip" + (isActive ? " active" : "");
        btn.textContent = (isActive ? "● " : "") + item.label;
        btn.addEventListener("click", function () {
          var payload = isActive
            ? null
            : (item.subject ? { label: item.label, category: item.category, subject: item.subject } : { label: item.label, category: item.category });
          checkInMobilePlanner({ date: pl.date, switchActivity: payload }, isActive ? "Stopped " + item.label : "Now: " + item.label);
        });
        swChips.appendChild(btn);
      });
    }

    var draftBtn = byId("mob-journal-draft-btn");
    if (draftBtn) {
      if (pl.autoDraftCount && pl.autoDraftCount > 0 && pl.autoDraftLines) {
        draftBtn.classList.remove("hidden");
        draftBtn.textContent = "Auto-fill Draft (" + pl.autoDraftCount + ")";
      } else {
        draftBtn.classList.add("hidden");
      }
    }
    var aiBtn = byId("mob-journal-ai-btn");
    if (aiBtn) {
      aiBtn.classList.toggle("hidden", !pl.aiAuditAvailable);
    }

    var compBox = byId("mob-compliance-box");
    if (compBox) {
      var comp = log.compliance;
      if (!comp) {
        compBox.classList.add("hidden");
        compBox.innerHTML = "";
      } else {
        compBox.classList.remove("hidden");
        var hasScore = comp.scorable !== false && comp.plannedStudyMin > 0;
        var cls = hasScore ? (comp.adherencePct >= 75 ? "ok" : (comp.adherencePct >= 45 ? "warn" : "err")) : "muted";
        compBox.innerHTML =
          "<div class='row-between' style='margin-bottom:4px'>" +
            "<strong style='font-size:13px'>Adherence Score: <span class='" + cls + "'>" + (hasScore ? comp.adherencePct + "%" : "Not enough data") + "</span></strong>" +
            "<span class='mono muted' style='font-size:11px'>" + comp.actualStudyMin + "m / " + comp.plannedStudyMin + "m</span>" +
          "</div>" +
          "<div class='rich' style='font-size:12px;margin-bottom:4px'>" + renderRichMath(comp.summary || "") + "</div>" +
          (comp.nextDayAdvice ? "<div class='muted' style='font-size:11px'><strong>Next:</strong> " + escapeHtml(comp.nextDayAdvice) + "</div>" : "");
      }
    }

    var surfedPill = byId("mob-surfed-pill");
    if (surfedPill) {
      var surfedNum = Number(log.urgesSurfed || 0);
      surfedPill.textContent = "Surfed " + surfedNum;
    }
    var foodBtn = byId("mob-food-coma-btn");
    if (foodBtn) {
      foodBtn.classList.toggle("active", Boolean(log.foodComaHitToday));
      foodBtn.textContent = log.foodComaHitToday ? "Evening Dip ✓" : "Post-Meal Dip";
    }
    var resetGuide = byId("mob-reset-guide");
    if (resetGuide) {
      var rp = pl.resetProtocol || {};
      var parts = [];
      if (rp.wakeAnchor) parts.push("<strong>Anchor:</strong> " + escapeHtml(rp.wakeAnchor));
      if (rp.replacement) parts.push("<strong>Swap:</strong> " + escapeHtml(rp.replacement));
      if (rp.reframeNote) parts.push("<em>" + escapeHtml(rp.reframeNote) + "</em>");
      resetGuide.innerHTML = parts.join("<br />");
    }
    var loggedTriggers = log.urgeTriggerWindows || [];
    Array.prototype.slice.call(document.querySelectorAll("#mob-trigger-strip [data-trigger]")).forEach(function (btn) {
      var tr = btn.getAttribute("data-trigger");
      btn.classList.toggle("active", loggedTriggers.indexOf(tr) >= 0);
    });
  }

  function renderMobilePlanner() {
    renderMobilePlan();
    renderMobileLog();
  }

  function checkInMobilePlanner(patch, toastMsg) {
    showErrorBox("plan-error", "", function () { checkInMobilePlanner(patch, toastMsg); });
    showErrorBox("log-error", "", function () { checkInMobilePlanner(patch, toastMsg); });
    return fetchJson(COMPANION_URL + "/planner-checkin", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch)
    }, 25000)
      .then(function (res) {
        if (res && res.planner) {
          state.planner = res.planner;
          renderMobilePlanner();
          if (toastMsg) flashLogSaved(toastMsg);
        }
      })
      .catch(function (err) {
        var msg = "Check-in failed: " + (err && err.message ? err.message : "offline");
        showErrorBox("plan-error", msg, function () { checkInMobilePlanner(patch, toastMsg); });
        showErrorBox("log-error", msg, function () { checkInMobilePlanner(patch, toastMsg); });
      });
  }

  function updateExamPrep(patch) {
    byId("exam-readiness").textContent = "Updating...";
    return fetchJson(COMPANION_URL + "/exam-prep", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch)
    }, 25000)
      .then(function (res) {
        if (res && res.examPrep) {
          state.examPrep = res.examPrep;
          renderExamAndSessions();
        }
        return loadCompanionState();
      })
      .catch(function (err) {
        showErrorBox("companion-error", "Failed to save study setting: " + err.message, function () { updateExamPrep(patch); });
      });
  }

  function clearLiveStream() {
    var box = byId("reader-live-stream");
    var body = byId("reader-live-body");
    if (box) box.classList.add("hidden");
    if (body) body.innerHTML = "";
  }

  function showLiveStream(text, status) {
    var busyEl = byId("reader-busy");
    if (busyEl) {
      busyEl.textContent = status || "Tutor đang phản hồi...";
      busyEl.classList.remove("hidden");
    }
    var box = byId("reader-live-stream");
    var role = byId("reader-live-role");
    var body = byId("reader-live-body");
    if (!box || !body) return;
    if (text && text.trim()) {
      if (role) role.textContent = status || "Tutor · live";
      body.innerHTML = renderRichMath(text);
      box.classList.remove("hidden");
      var msgBox = byId("reader-messages");
      if (msgBox) msgBox.scrollTop = msgBox.scrollHeight;
    } else {
      box.classList.add("hidden");
    }
  }

  function disconnectSessionEvents() {
    if (state.eventSource) {
      try { state.eventSource.close(); } catch (e) {}
      state.eventSource = null;
    }
    state.eventChatId = null;
    clearLiveStream();
  }

  function connectSessionEvents(chatId) {
    if (!chatId || typeof EventSource !== "function") {
      if (state.activeSession && state.activeSession.busy) schedulePoll(chatId, 70);
      return;
    }
    if (state.eventSource && state.eventChatId === chatId && state.eventSource.readyState !== 2) return;
    disconnectSessionEvents();
    state.eventChatId = chatId;
    var es;
    try {
      es = new EventSource(COMPANION_URL + "/events?chatId=" + encodeURIComponent(chatId));
    } catch (e) {
      if (state.activeSession && state.activeSession.busy) schedulePoll(chatId, 70);
      return;
    }
    state.eventSource = es;

    es.addEventListener("ready", function () {
      if (state.eventSource !== es) return;
      stopPolling();
    });

    es.addEventListener("busy", function (ev) {
      if (state.eventSource !== es || state.activeTab !== "exam" || !state.activeSession || state.activeSession.id !== chatId) return;
      try {
        var data = JSON.parse(ev.data || "{}");
        var isBusy = Boolean(data.busy);
        state.activeSession.busy = isBusy;
        byId("reader-busy").classList.toggle("hidden", !isBusy);
        var nextBtn = byId("reader-next-problem");
        if (nextBtn) nextBtn.disabled = isBusy;
        if (isBusy) byId("reader-status").textContent = "Tutor đang phản hồi (live)...";
      } catch (e) {}
    });

    es.addEventListener("delta", function (ev) {
      if (state.eventSource !== es || state.activeTab !== "exam" || !state.activeSession || state.activeSession.id !== chatId) return;
      try {
        var data = JSON.parse(ev.data || "{}");
        showLiveStream(data.text || "", data.status || "Tutor đang viết...");
        byId("reader-status").textContent = data.status || "Tutor đang viết...";
      } catch (e) {}
    });

    es.addEventListener("session", function (ev) {
      if (state.eventSource !== es || state.activeTab !== "exam" || !state.activeSession || state.activeSession.id !== chatId) return;
      try {
        var detail = JSON.parse(ev.data || "null");
        if (!detail || detail.id !== chatId) return;
        clearLiveStream();
        renderSessionDetail(detail);
        state.companionDirty = true;
        byId("reader-status").textContent = detail.busy ? "Tutor đang phản hồi (live)..." : "Đã đồng bộ";
      } catch (e) {}
    });

    es.onerror = function () {
      if (state.eventSource !== es) return;
      if (state.activeTab === "exam" && state.activeSession && state.activeSession.id === chatId && state.activeSession.busy) {
        schedulePoll(chatId, 20);
      }
    };
  }

  function stopPolling() {
    state.pollGen++;
    if (state.pollTimer) {
      clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function schedulePoll(chatId, attemptsLeft) {
    stopPolling();
    if (!state.activeSession || state.activeSession.id !== chatId || state.activeTab !== "exam" || attemptsLeft <= 0) return;
    var gen = state.pollGen;
    state.pollTimer = setTimeout(function () {
      fetchJson(COMPANION_URL + "/session?chatId=" + encodeURIComponent(chatId), {}, 20000)
        .then(function (detail) {
          if (gen !== state.pollGen || state.activeTab !== "exam" || !state.activeSession || state.activeSession.id !== chatId) return;
          clearLiveStream();
          renderSessionDetail(detail);
          if (detail.busy) {
            schedulePoll(chatId, attemptsLeft - 1);
          } else {
            state.companionDirty = true;
            byId("reader-status").textContent = "Đã đồng bộ";
          }
        })
        .catch(function () {
          if (gen === state.pollGen && state.activeTab === "exam" && attemptsLeft > 1) schedulePoll(chatId, attemptsLeft - 1);
        });
    }, 900);
  }

  function formatSec(sec) {
    var s = (typeof sec === "number" && isFinite(sec) && sec > 0) ? Math.floor(sec) : 0;
    var m = Math.floor(s / 60);
    var r = s % 60;
    return m + ":" + (r < 10 ? "0" : "") + r;
  }

  function stopMobileListeningPlayers(list) {
    if (!list) return;
    while (list.length) {
      var p = list.pop();
      try { if (p && p.dispose) p.dispose(); } catch (e) {}
    }
  }

  function createMobileListeningPlayer(container, opts) {
    var clipStart = Math.max(0, isFinite(opts.startSec) ? opts.startSec : 0);
    var clipEnd = Math.max(clipStart + 0.5, isFinite(opts.endSec) ? opts.endSec : clipStart + 10);
    var activeStart = clipStart;
    var activeEnd = clipEnd;
    var loop = false;
    var replays = 0;
    var speed = 1;
    var playing = false;
    var disposed = false;
    var pendingSeek = null;
    var timer = null;

    var box = document.createElement("div");
    box.className = "l-player";

    var meta = document.createElement("div");
    meta.className = "l-meta";
    var titleEl = document.createElement("span");
    titleEl.className = "l-title";
    titleEl.textContent = opts.trackTitle || "Audio";
    var rangeEl = document.createElement("span");
    rangeEl.textContent = formatSec(clipStart) + " – " + formatSec(clipEnd);
    var replayEl = document.createElement("span");
    replayEl.className = "l-replays";
    replayEl.textContent = "Chưa nghe";
    meta.appendChild(titleEl);
    meta.appendChild(rangeEl);
    meta.appendChild(replayEl);

    var controls = document.createElement("div");
    controls.className = "l-controls";
    var playBtn = document.createElement("button");
    playBtn.type = "button";
    playBtn.className = "l-btn primary";
    playBtn.textContent = "▶ Nghe";
    var backBtn = document.createElement("button");
    backBtn.type = "button";
    backBtn.className = "l-btn";
    backBtn.textContent = "↺ -2s";
    var loopBtn = document.createElement("button");
    loopBtn.type = "button";
    loopBtn.className = "l-btn";
    loopBtn.textContent = "Lặp";

    var speeds = [0.75, 0.85, 1, 1.25];
    var speedWrap = document.createElement("div");
    speedWrap.className = "l-speeds";
    var speedBtns = [];
    speeds.forEach(function (val) {
      var sb = document.createElement("button");
      sb.type = "button";
      sb.className = "l-speed" + (val === 1 ? " active" : "");
      sb.textContent = val + "×";
      sb.addEventListener("click", function () { setSpeed(val); });
      speedBtns.push({ val: val, el: sb });
      speedWrap.appendChild(sb);
    });
    controls.appendChild(playBtn);
    controls.appendChild(backBtn);
    controls.appendChild(loopBtn);
    controls.appendChild(speedWrap);

    var prog = document.createElement("div");
    prog.className = "l-prog";
    var scrub = document.createElement("input");
    scrub.type = "range";
    scrub.className = "l-scrub";
    scrub.min = "0";
    scrub.max = String(Math.max(0.5, clipEnd - clipStart));
    scrub.step = "0.05";
    scrub.value = "0";
    var timeEl = document.createElement("span");
    timeEl.className = "l-time";
    timeEl.textContent = "0:00 / " + formatSec(clipEnd - clipStart);
    prog.appendChild(scrub);
    prog.appendChild(timeEl);

    var errEl = document.createElement("div");
    errEl.className = "l-err hidden";

    var audio = document.createElement("audio");
    audio.preload = opts.preloadActive ? "auto" : "none";
    audio.setAttribute("playsinline", "");
    var MAX_CLIP_SEC = 180;
    var loadedStart = null;
    var loadedEnd = null;
    var baseOffset = 0;
    var usingFull = false;
    var clipUnavailable = false;
    var srcSet = false;

    function buildAudioUrl(fromSec, toSec, forceFull) {
      var base = COMPANION_URL + "/listening-audio?path=" + encodeURIComponent(opts.audioPath || "");
      if (forceFull || !isFinite(fromSec) || !isFinite(toSec) || (toSec - fromSec) > MAX_CLIP_SEC) return base;
      var s = Math.max(0, fromSec);
      var e = Math.max(s + 0.5, toSec);
      return base + "&start=" + s.toFixed(2) + "&end=" + e.toFixed(2) + "&strict=1";
    }
    function ensureSrc(fromSec, toSec, forceFull) {
      if (!forceFull && !clipUnavailable && (toSec - fromSec) <= MAX_CLIP_SEC) {
        if (srcSet && !usingFull && loadedStart !== null && loadedEnd !== null && fromSec >= loadedStart && toSec <= loadedEnd) {
          return false;
        }
        var ps = Math.max(0, fromSec - 0.4);
        var pe = toSec + 0.5;
        loadedStart = ps;
        loadedEnd = pe;
        baseOffset = ps;
        usingFull = false;
        srcSet = true;
        audio.src = buildAudioUrl(ps, pe, false);
        return true;
      }
      if (srcSet && usingFull) return false;
      loadedStart = null;
      loadedEnd = null;
      baseOffset = 0;
      usingFull = true;
      srcSet = true;
      audio.src = buildAudioUrl(0, 0, true);
      return true;
    }
    if (opts.preloadActive && (clipEnd - clipStart) <= MAX_CLIP_SEC) {
      ensureSrc(clipStart, clipEnd, false);
    }

    box.appendChild(meta);
    box.appendChild(controls);
    box.appendChild(prog);
    box.appendChild(errEl);
    container.appendChild(box);

    function emitTel() {
      replayEl.textContent = replays > 0 ? ("Đã nghe " + replays + " lần") : "Chưa nghe";
      if (opts.onTelemetry) opts.onTelemetry({ replayCount: replays, playbackRate: speed });
    }
    function updateTime(sec) {
      var dur = Math.max(0.5, activeEnd - activeStart);
      var rel = Math.max(0, Math.min(dur, sec - activeStart));
      scrub.max = String(dur);
      scrub.value = String(rel);
      timeEl.textContent = formatSec(rel) + " / " + formatSec(dur);
      if (opts.onTimeUpdate) opts.onTimeUpdate(sec);
    }
    function stopTimer() {
      if (timer) { clearInterval(timer); timer = null; }
    }
    function pauseSelf() {
      if (disposed) return;
      audio.pause();
      setPlaying(false);
    }
    function setPlaying(next) {
      playing = next;
      playBtn.textContent = next ? "⏸ Dừng" : "▶ Nghe";
      if (next) {
        if (state.activeAudioStopper && state.activeAudioStopper !== pauseSelf) {
          state.activeAudioStopper();
        }
        state.activeAudioStopper = pauseSelf;
      } else {
        if (state.activeAudioStopper === pauseSelf) state.activeAudioStopper = null;
        stopTimer();
      }
    }
    function seek(sec) {
      var target = Math.max(0, sec);
      var local = Math.max(0, target - baseOffset);
      if (audio.readyState >= 1) {
        try { audio.currentTime = local; } catch (e) {}
      }
      updateTime(target);
    }
    function setSpeed(val) {
      speed = val;
      try { audio.playbackRate = val; } catch (e) {}
      speedBtns.forEach(function (item) {
        item.el.classList.toggle("active", item.val === val);
      });
      emitTel();
    }
    function monitor() {
      if (disposed || !playing) return;
      var now = audio.currentTime + baseOffset;
      updateTime(now);
      if (now >= activeEnd + 0.06) {
        if (loop) {
          replays++;
          emitTel();
          seek(activeStart);
        } else {
          audio.pause();
          seek(activeStart);
          setPlaying(false);
        }
      }
    }
    function startPlay(fromSec, toSec, count) {
      if (disposed) return;
      activeStart = Math.max(0, fromSec);
      activeEnd = Math.max(activeStart + 0.3, toSec);
      rangeEl.textContent = formatSec(activeStart) + " – " + formatSec(activeEnd);
      errEl.classList.add("hidden");
      if (count) { replays++; emitTel(); }
      var changed = ensureSrc(Math.min(clipStart, activeStart), Math.max(clipEnd, activeEnd), false);
      try { audio.playbackRate = speed; } catch (e) {}
      var localStart = Math.max(0, activeStart - baseOffset);
      if (changed || audio.readyState < 1) {
        pendingSeek = activeStart;
        audio.muted = localStart > 0.15;
      } else {
        pendingSeek = null;
        audio.muted = false;
        seek(activeStart);
      }
      var p = audio.play();
      setPlaying(true);
      stopTimer();
      timer = setInterval(monitor, 60);
      if (p && typeof p.catch === "function") {
        p.catch(function () {
          if (!disposed) {
            audio.muted = false;
            setPlaying(false);
            errEl.textContent = "Không phát được âm thanh. Chạm thử lại.";
            errEl.classList.remove("hidden");
          }
        });
      }
    }

    audio.addEventListener("loadedmetadata", function () {
      if (disposed) return;
      try { audio.playbackRate = speed; } catch (e) {}
      if (pendingSeek !== null) {
        var target = pendingSeek;
        pendingSeek = null;
        seek(target);
        if (Math.max(0, target - baseOffset) <= 0.15) audio.muted = false;
      } else {
        seek(activeStart);
        audio.muted = false;
      }
    });
    audio.addEventListener("seeked", function () {
      if (!disposed && audio.muted) audio.muted = false;
    });
    audio.addEventListener("timeupdate", monitor);
    audio.addEventListener("ended", function () {
      if (disposed) return;
      if (loop) {
        replays++;
        emitTel();
        seek(activeStart);
        var p = audio.play();
        if (p && p.catch) p.catch(function () { setPlaying(false); });
      } else {
        seek(activeStart);
        setPlaying(false);
      }
    });
    audio.addEventListener("error", function () {
      if (disposed || !srcSet) return;
      if (!playing) {
        // Silent fallback when a background preload fails (e.g. ffmpeg unavailable on host);
        // do NOT download full file or show an error until the learner actually taps Play.
        audio.preload = "none";
        audio.muted = false;
        srcSet = false;
        loadedStart = null;
        loadedEnd = null;
        if (!usingFull) clipUnavailable = true;
        try { audio.removeAttribute("src"); audio.load(); } catch (e) {}
        return;
      }
      if (!usingFull) {
        clipUnavailable = true;
        ensureSrc(clipStart, clipEnd, true);
        pendingSeek = activeStart;
        audio.muted = activeStart > 0.15;
        try { audio.playbackRate = speed; } catch (e) {}
        var rp = audio.play();
        if (rp && rp.catch) rp.catch(function () {
          if (!disposed) {
            audio.muted = false;
            setPlaying(false);
            errEl.textContent = "Không tải được audio. Kiểm tra kết nối hoặc file nguồn trên máy tính.";
            errEl.classList.remove("hidden");
          }
        });
        return;
      }
      audio.muted = false;
      setPlaying(false);
      errEl.textContent = "Không tải được audio. Kiểm tra kết nối hoặc file nguồn trên máy tính.";
      errEl.classList.remove("hidden");
    });

    playBtn.addEventListener("click", function () {
      if (disposed) return;
      if (playing) { audio.pause(); setPlaying(false); return; }
      var nowOrig = srcSet ? (audio.currentTime + baseOffset) : activeStart;
      var fresh = !srcSet || nowOrig <= activeStart + 0.15 || nowOrig >= activeEnd - 0.15;
      if (fresh) {
        startPlay(clipStart, clipEnd, true);
      } else {
        try { audio.playbackRate = speed; } catch (e) {}
        var p = audio.play();
        setPlaying(true);
        stopTimer();
        timer = setInterval(monitor, 60);
        if (p && p.catch) p.catch(function () { setPlaying(false); });
      }
    });
    backBtn.addEventListener("click", function () {
      if (disposed) return;
      var nowOrig = srcSet ? (audio.currentTime + baseOffset) : activeStart;
      var nextPos = Math.max(activeStart, nowOrig - 2);
      if (!playing || !srcSet) startPlay(nextPos, activeEnd, true);
      else seek(nextPos);
    });
    loopBtn.addEventListener("click", function () {
      loop = !loop;
      loopBtn.classList.toggle("active", loop);
    });
    scrub.addEventListener("input", function () {
      var rel = Number(scrub.value);
      if (isFinite(rel)) seek(activeStart + rel);
    });

    return {
      playRange: function (fromSec, toSec, spd) {
        if (typeof spd === "number" && isFinite(spd)) setSpeed(spd);
        startPlay(fromSec, toSec, true);
      },
      pause: function () { pauseSelf(); },
      dispose: function () {
        if (disposed) return;
        disposed = true;
        stopTimer();
        if (state.activeAudioStopper === pauseSelf) state.activeAudioStopper = null;
        try { audio.pause(); audio.removeAttribute("src"); audio.load(); } catch (e) {}
        box.remove();
      }
    };
  }

  function renderMobileListeningResultCard(container, info) {
    var card = document.createElement("div");
    card.className = "l-card";
    card.style.marginTop = "6px";
    card.style.marginBottom = "0";

    var tags = document.createElement("div");
    tags.className = "l-tags";
    var modePill = document.createElement("span");
    modePill.className = "l-pill mode";
    modePill.textContent = info.mode === "gap-fill" ? "Điền từ" : (info.mode === "dictation" ? "Nghe chép" : "Nghe hiểu");
    tags.appendChild(modePill);

    var grade = info.grade || null;
    if (grade && grade.status) {
      var pct = typeof grade.accuracy === "number" ? (grade.accuracy + "% · ") : "";
      var badge = document.createElement("span");
      badge.className = "l-pill " + (grade.status === "passed" ? "ok" : (grade.status === "partial" ? "warn" : "err"));
      badge.textContent = grade.status === "passed" ? (pct + "Chính xác") : (grade.status === "partial" ? (pct + "Gần đúng") : (pct + "Cần nghe lại"));
      tags.appendChild(badge);
    }
    card.appendChild(tags);

    var playerWrap = document.createElement("div");
    card.appendChild(playerWrap);
    var cueRows = [];
    var player = createMobileListeningPlayer(playerWrap, {
      audioPath: info.audioPath,
      trackTitle: info.trackTitle,
      startSec: info.startSec,
      endSec: info.endSec,
      onTimeUpdate: function (sec) {
        cueRows.forEach(function (row) {
          row.el.classList.toggle("is-playing", sec >= row.startSec - 0.05 && sec <= row.endSec + 0.05);
        });
      }
    });
    state.listeningPlayers.push(player);

    var quick = document.createElement("div");
    quick.className = "l-controls";
    var slowBtn = document.createElement("button");
    slowBtn.type = "button";
    slowBtn.className = "l-btn";
    slowBtn.textContent = "🐢 Chậm 0.75×";
    slowBtn.addEventListener("click", function () { player.playRange(info.startSec, info.endSec, 0.75); });
    quick.appendChild(slowBtn);
    if (typeof info.evidenceStartSec === "number" && typeof info.evidenceEndSec === "number" && info.evidenceEndSec > info.evidenceStartSec) {
      var evBtn = document.createElement("button");
      evBtn.type = "button";
      evBtn.className = "l-btn active";
      evBtn.textContent = "🎯 Đoạn đáp án";
      evBtn.addEventListener("click", function () { player.playRange(info.evidenceStartSec, info.evidenceEndSec, 0.85); });
      quick.appendChild(evBtn);
    }
    card.appendChild(quick);

    if (grade) {
      var diff = document.createElement("div");
      diff.className = "l-diff";
      if (grade.mode === "dictation" && Array.isArray(grade.tokens)) {
        grade.tokens.forEach(function (tok) {
          var span = document.createElement("span");
          if (tok.kind === "match") {
            span.className = "l-tok ok";
            span.textContent = tok.expected || tok.actual || "";
          } else if (tok.kind === "substituted") {
            span.className = "l-tok sub";
            span.innerHTML = "<del>" + escapeHtml(tok.actual || "") + "</del> <strong>" + escapeHtml(tok.expected || "") + "</strong>";
          } else if (tok.kind === "missed") {
            span.className = "l-tok miss";
            span.textContent = tok.expected || "";
          } else {
            span.className = "l-tok ins";
            span.innerHTML = "<del>" + escapeHtml(tok.actual || "") + "</del>";
          }
          diff.appendChild(span);
        });
      } else if (grade.mode === "gap-fill" && Array.isArray(grade.blankResults) && info.gapTemplate) {
        var parts = info.gapTemplate.split("___");
        parts.forEach(function (seg, idx) {
          if (seg) diff.appendChild(document.createTextNode(seg));
          if (idx < parts.length - 1) {
            var res = grade.blankResults[idx];
            var chip = document.createElement("span");
            if (res && res.correct) {
              chip.className = "l-tok ok";
              chip.textContent = res.actual || res.expected || "";
            } else if (res) {
              chip.className = "l-tok sub";
              chip.innerHTML = res.actual
                ? ("<del>" + escapeHtml(res.actual) + "</del> → <strong>" + escapeHtml(res.expected || "") + "</strong>")
                : ("[thiếu: " + escapeHtml(res.expected || "") + "]");
            }
            diff.appendChild(chip);
          }
        });
      } else if (grade.mode === "comprehension") {
        var line = document.createElement("div");
        line.textContent = grade.submittedText || info.submittedText || "";
        diff.appendChild(line);
        if (grade.expectedAnswer && grade.status !== "passed") {
          var exp = document.createElement("div");
          exp.style.color = "var(--success)";
          exp.style.fontWeight = "600";
          exp.textContent = "Đáp án đúng: " + grade.expectedAnswer;
          diff.appendChild(exp);
        }
      }
      if (grade.summary) {
        var sum = document.createElement("div");
        sum.className = "muted";
        sum.style.fontSize = "11px";
        sum.style.marginTop = "4px";
        sum.textContent = grade.summary;
        diff.appendChild(sum);
      }
      card.appendChild(diff);
    }

    var tr = document.createElement("details");
    tr.className = "l-transcript";
    tr.open = true;
    var summary = document.createElement("summary");
    summary.textContent = "Lời thoại gốc (chạm từng câu để nghe lại)";
    tr.appendChild(summary);
    if (Array.isArray(info.cues) && info.cues.length) {
      var list = document.createElement("div");
      list.className = "l-cues";
      info.cues.forEach(function (cue) {
        var btn = document.createElement("button");
        btn.type = "button";
        var isEv = typeof info.evidenceStartSec === "number" && typeof info.evidenceEndSec === "number" &&
          cue.endSec > info.evidenceStartSec && cue.startSec < info.evidenceEndSec;
        btn.className = "l-cue" + (isEv ? " is-ev" : "");
        btn.innerHTML = "<span class='l-cue-time'>" + formatSec(cue.startSec) + "</span><span>" + escapeHtml(cue.speaker ? (cue.speaker + ": " + cue.text) : cue.text) + "</span>";
        btn.addEventListener("click", function () { player.playRange(cue.startSec, cue.endSec); });
        cueRows.push({ el: btn, startSec: cue.startSec, endSec: cue.endSec });
        list.appendChild(btn);
      });
      tr.appendChild(list);
    } else {
      var p = document.createElement("p");
      p.style.margin = "6px 0 0";
      p.style.fontSize = "13px";
      p.textContent = info.transcript;
      tr.appendChild(p);
    }
    card.appendChild(tr);
    container.appendChild(card);
  }

  function renderMobilePendingListening(pl) {
    var wrap = byId("reader-listening-wrap");
    if (!pl) {
      if (state.pendingListeningPlayer) {
        state.pendingListeningPlayer.dispose();
        state.pendingListeningPlayer = null;
      }
      state.pendingListeningSig = "";
      wrap.classList.add("hidden");
      wrap.innerHTML = "";
      return;
    }
    var sig = pl.kind + ":" + pl.id + ":" + (pl.occurrence ? pl.occurrence.toolCallId : "");
    wrap.classList.remove("hidden");
    if (state.pendingListeningSig === sig && wrap.children.length > 0) return;

    if (state.pendingListeningPlayer) {
      state.pendingListeningPlayer.dispose();
      state.pendingListeningPlayer = null;
    }
    state.pendingListeningSig = sig;
    wrap.innerHTML = "";

    var ans = { replayCount: 0, playbackRate: 1, usedHint: false, blanks: [], text: "", choiceIndex: -1 };
    var tags = document.createElement("div");
    tags.className = "l-tags";
    var kindPill = document.createElement("span");
    kindPill.className = "l-pill mode";
    kindPill.textContent = "LISTENING · " + (pl.mode === "gap-fill" ? "Điền từ" : (pl.mode === "dictation" ? "Nghe chép" : "Nghe hiểu"));
    tags.appendChild(kindPill);
    (pl.focusPoints || []).forEach(function (fp) {
      var fpEl = document.createElement("span");
      fpEl.className = "l-pill";
      fpEl.textContent = fp;
      tags.appendChild(fpEl);
    });
    wrap.appendChild(tags);

    if (pl.prompt) {
      var promptEl = document.createElement("div");
      promptEl.className = "rich";
      promptEl.style.fontSize = "14px";
      promptEl.innerHTML = renderRichMath(pl.prompt);
      wrap.appendChild(promptEl);
    }

    var playerWrap = document.createElement("div");
    wrap.appendChild(playerWrap);
    state.pendingListeningPlayer = createMobileListeningPlayer(playerWrap, {
      audioPath: pl.audioPath,
      trackTitle: pl.trackTitle,
      startSec: pl.startSec,
      endSec: pl.endSec,
      preloadActive: true,
      onTelemetry: function (tel) {
        ans.replayCount = Math.max(ans.replayCount, tel.replayCount || 0);
        ans.playbackRate = tel.playbackRate || 1;
      }
    });

    var submitBtn = document.createElement("button");
    submitBtn.type = "button";
    submitBtn.className = "btn btn-primary btn-block";
    submitBtn.textContent = "Submit answer";
    submitBtn.disabled = true;

    function syncSubmit() {
      if (pl.mode === "gap-fill") {
        submitBtn.disabled = !ans.blanks.some(function (b) { return (b || "").trim().length > 0; });
      } else if (pl.mode === "comprehension" && pl.choices && pl.choices.length) {
        submitBtn.disabled = ans.choiceIndex < 0;
      } else {
        submitBtn.disabled = !(ans.text || "").trim();
      }
    }

    var hintShown = false;
    if (pl.mode === "gap-fill" && pl.gapTemplate && pl.blankCount) {
      var blankInputs = [];
      for (var bi = 0; bi < pl.blankCount; bi++) ans.blanks.push("");
      var hintRow = document.createElement("div");
      hintRow.className = "l-hint-row";
      var hintBtn = document.createElement("button");
      hintBtn.type = "button";
      hintBtn.className = "l-link";
      hintBtn.textContent = "💡 Gợi ý chữ đầu";
      hintRow.appendChild(hintBtn);
      wrap.appendChild(hintRow);

      var gapBox = document.createElement("div");
      gapBox.className = "l-gap-box";
      var parts = pl.gapTemplate.split("___");
      parts.forEach(function (seg, idx) {
        if (seg) gapBox.appendChild(document.createTextNode(seg));
        if (idx < parts.length - 1) {
          var inp = document.createElement("input");
          inp.type = "text";
          inp.className = "l-gap-input";
          inp.autocomplete = "off";
          inp.setAttribute("autocapitalize", "off");
          inp.setAttribute("spellcheck", "false");
          inp.style.width = ((pl.blankLengths && pl.blankLengths[idx]) || 10) + "ch";
          inp.placeholder = "(" + (idx + 1) + ")";
          (function (i) {
            inp.addEventListener("input", function () {
              ans.blanks[i] = inp.value;
              syncSubmit();
            });
          })(idx);
          blankInputs.push(inp);
          gapBox.appendChild(inp);
        }
      });
      hintBtn.addEventListener("click", function () {
        hintShown = !hintShown;
        if (hintShown) ans.usedHint = true;
        hintBtn.textContent = hintShown ? "Ẩn gợi ý chữ đầu" : "💡 Gợi ý chữ đầu";
        blankInputs.forEach(function (inp, i) {
          inp.placeholder = (hintShown && pl.blankHints && pl.blankHints[i]) ? pl.blankHints[i] : ("(" + (i + 1) + ")");
        });
      });
      wrap.appendChild(gapBox);
    } else if (pl.mode === "comprehension" && pl.choices && pl.choices.length) {
      var letters = ["A", "B", "C", "D", "E", "F"];
      var choiceWrap = document.createElement("div");
      var btns = [];
      pl.choices.forEach(function (choiceText, idx) {
        var b = document.createElement("button");
        b.type = "button";
        b.className = "q-opt";
        b.innerHTML = "<span class='mono' style='font-weight:700'>" + (letters[idx] || (idx + 1)) + ".</span><span>" + escapeHtml(choiceText) + "</span>";
        b.addEventListener("click", function () {
          ans.choiceIndex = idx;
          btns.forEach(function (node, j) { node.classList.toggle("selected", j === idx); });
          syncSubmit();
        });
        btns.push(b);
        choiceWrap.appendChild(b);
      });
      wrap.appendChild(choiceWrap);
    } else {
      if (pl.mode === "dictation" && pl.hintText) {
        var dHintRow = document.createElement("div");
        dHintRow.className = "l-hint-row";
        var dHintBtn = document.createElement("button");
        dHintBtn.type = "button";
        dHintBtn.className = "l-link";
        dHintBtn.textContent = "💡 Gợi ý chữ đầu";
        var dHintBox = document.createElement("div");
        dHintBox.className = "l-hint-box hidden";
        dHintBox.textContent = pl.hintText;
        dHintBtn.addEventListener("click", function () {
          hintShown = !hintShown;
          if (hintShown) ans.usedHint = true;
          dHintBox.classList.toggle("hidden", !hintShown);
          dHintBtn.textContent = hintShown ? "Ẩn gợi ý chữ đầu" : "💡 Gợi ý chữ đầu";
        });
        dHintRow.appendChild(dHintBtn);
        wrap.appendChild(dHintRow);
        wrap.appendChild(dHintBox);
      }
      var ta = document.createElement("textarea");
      ta.className = "l-textarea";
      ta.setAttribute("autocapitalize", "off");
      ta.setAttribute("spellcheck", "false");
      ta.placeholder = pl.mode === "dictation"
        ? "Nghe rồi gõ lại nguyên văn những gì bạn nghe được..."
        : "Nghe rồi nhập câu trả lời của bạn...";
      ta.addEventListener("input", function () {
        ans.text = ta.value;
        syncSubmit();
      });
      wrap.appendChild(ta);
    }

    submitBtn.addEventListener("click", function () {
      if (submitBtn.disabled) return;
      if (state.pendingListeningPlayer) state.pendingListeningPlayer.pause();
      var cleanAns = {
        replayCount: ans.replayCount,
        playbackRate: ans.playbackRate,
        usedHint: ans.usedHint
      };
      if (pl.mode === "gap-fill") cleanAns.blanks = ans.blanks;
      else if (pl.mode === "comprehension" && pl.choices && pl.choices.length) cleanAns.choiceIndex = ans.choiceIndex;
      else cleanAns.text = (ans.text || "").trim();

      sendMobileSessionAction({
        listeningSubmission: {
          kind: pl.kind,
          id: pl.id,
          occurrence: pl.occurrence,
          answer: cleanAns
        }
      }, submitBtn);
    });
    wrap.appendChild(submitBtn);
  }

  function renderSessionDetail(detail) {
    state.activeSession = detail;
    state.selectedOptions = [];
    byId("exam-home").classList.add("hidden");
    byId("session-reader").classList.remove("hidden");
    byId("reader-title").textContent = detail.title || "Lesson";
    byId("reader-voice").classList.toggle("hidden", !!detail.oralExam);
    byId("reader-voice").dataset.chatId = detail.id || "";
    byId("reader-voice").dataset.title = detail.title || "";
    byId("reader-mode-badge").textContent = (detail.mode || "teach").toUpperCase();
    byId("reader-notes").value = detail.notes || "";
    byId("reader-busy").classList.toggle("hidden", !detail.busy);

    var msgBox = byId("reader-messages");
    var msgs = detail.messages || [];
    var sig = (detail.id || "") + "::" + msgs.map(function (m) {
      return (m.id || "") + ":" + (m.role || "") + ":" + (m.text || "").length + ":" + (m.listening ? "L" : "");
    }).join("|");
    if (msgBox.dataset.sig !== sig || !msgBox.children.length) {
      stopMobileListeningPlayers(state.listeningPlayers);
      msgBox.dataset.sig = sig;
      msgBox.innerHTML = "";
      if (!msgs.length) {
        msgBox.innerHTML = "<div class='muted' style='font-size:12px'>Starting lesson...</div>";
      } else {
        msgs.forEach(function (m) {
          var el = document.createElement("div");
          el.className = "msg " + (m.role === "user" ? "user" : "assistant");
          if (m.listening) {
            el.innerHTML = "<div class='msg-role'>Listening</div>";
            renderMobileListeningResultCard(el, m.listening);
          } else {
            el.innerHTML = "<div class='msg-role'>" + (m.role === "user" ? "You" : "Tutor") + "</div><div class='rich'>" + renderRichMath(m.text) + "</div>";
          }
          msgBox.appendChild(el);
        });
        msgBox.scrollTop = msgBox.scrollHeight;
      }
    }

    renderMobilePendingListening(detail.pendingListening || null);
    var nextBtn = byId("reader-next-problem");
    if (nextBtn) {
      nextBtn.classList.toggle("hidden", !detail.nextProblemReady);
      nextBtn.disabled = !!detail.busy;
    }

    var pendingWrap = byId("reader-pending-wrap");
    var pq = detail.pendingQuestion;
    var promptFallback = detail.pendingQuestionPrompt;
    var submitOptsBtn = byId("reader-submit-opts");
    var dontKnowBtn = byId("reader-dont-know");
    var optsContainer = byId("reader-pending-options");
    optsContainer.innerHTML = "";

    if (detail.pendingListening) {
      pendingWrap.classList.add("hidden");
    } else if (pq) {
      pendingWrap.classList.remove("hidden");
      byId("reader-pending-kind").textContent = pq.tool === "quiz" || pq.kind === "quiz" ? "Check Question" : (pq.kind === "explain" ? "Explain in Your Words" : "Question");
      byId("reader-pending-text").innerHTML = renderRichMath(pq.question || promptFallback || "");
      if (pq.options && pq.options.length > 0) {
        submitOptsBtn.classList.remove("hidden");
        dontKnowBtn.classList.toggle("hidden", pq.kind !== "quiz");
        pq.options.forEach(function (opt, idx) {
          var b = document.createElement("button");
          b.type = "button";
          b.className = "q-opt";
          b.innerHTML = "<span class='mono' style='font-weight:700'>" + (idx + 1) + ".</span><span>" + renderRichMath(opt.label) + "</span>";
          b.addEventListener("click", function () {
            if (pq.multiSelect) {
              var pos = state.selectedOptions.indexOf(opt.value);
              if (pos >= 0) state.selectedOptions.splice(pos, 1);
              else state.selectedOptions.push(opt.value);
            } else {
              state.selectedOptions = [opt.value];
            }
            optsContainer.querySelectorAll(".q-opt").forEach(function (node, j) {
              node.classList.toggle("selected", state.selectedOptions.indexOf(pq.options[j].value) >= 0);
            });
          });
          optsContainer.appendChild(b);
        });
      } else {
        submitOptsBtn.classList.add("hidden");
        dontKnowBtn.classList.add("hidden");
      }
    } else if (promptFallback) {
      pendingWrap.classList.remove("hidden");
      byId("reader-pending-kind").textContent = "Active Prompt";
      byId("reader-pending-text").innerHTML = renderRichMath(promptFallback);
      submitOptsBtn.classList.add("hidden");
      dontKnowBtn.classList.add("hidden");
    } else {
      pendingWrap.classList.add("hidden");
    }
  }

  function openSessionReader(chatId) {
    activateTab("exam");
    if (!state.activeSession || state.activeSession.id !== chatId) {
      state.readerAttachments = [];
      renderAttachmentChips("reader");
    }
    ensureReadingAssetsLoaded(true);
    byId("reader-status").textContent = "Loading lesson...";
    return fetchJson(COMPANION_URL + "/session?chatId=" + encodeURIComponent(chatId), {}, 25000)
      .then(function (detail) {
        clearLiveStream();
        renderSessionDetail(detail);
        byId("reader-status").textContent = detail.busy ? "Tutor đang phản hồi (live)..." : "Đã đồng bộ";
        sendPresence("exam");
        connectSessionEvents(chatId);
      })
      .catch(function (err) {
        byId("reader-status").textContent = "Failed to load: " + err.message;
        showErrorBox("companion-error", "Failed to load lesson: " + err.message, function () { openSessionReader(chatId); });
      });
  }

  function sendMobileSessionAction(payload, btn) {
    if (!state.activeSession) return;
    if (btn) btn.disabled = true;
    byId("reader-status").textContent = "Đang gửi...";
    connectSessionEvents(state.activeSession.id);
    fetchJson(COMPANION_URL + "/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(Object.assign({ chatId: state.activeSession.id }, payload))
    }, 30000)
      .then(function (res) {
        if (res && res.session) renderSessionDetail(res.session);
        if (payload.replyText !== undefined) byId("reader-reply").value = "";
        if (payload.attachmentPaths && payload.attachmentPaths.length) {
          state.readerAttachments = [];
          renderAttachmentChips("reader");
        }
        if (res && (res.triggeredAiTurn || (res.session && res.session.busy))) {
          byId("reader-status").textContent = "Tutor đang phản hồi (live)...";
          if (!state.eventSource || state.eventSource.readyState === 2) {
            schedulePoll(state.activeSession.id, 70);
          }
        } else if (payload.note !== undefined && !payload.replyText && !payload.selectedValues && !payload.dontKnow && !(payload.attachmentPaths && payload.attachmentPaths.length) && !payload.nextProblem && !payload.listeningSubmission) {
          byId("reader-status").textContent = "Notes saved to desktop.";
        } else {
          state.companionDirty = true;
          byId("reader-status").textContent = "Đã đồng bộ";
        }
      })
      .catch(function (err) {
        byId("reader-status").textContent = "Failed: " + err.message;
      })
      .finally(function () {
        if (btn) btn.disabled = false;
      });
  }

  function startNewSession(opts) {
    var btn = opts.btn;
    if (btn) btn.disabled = true;
    byId("exam-readiness").textContent = "Starting...";
    fetchJson(COMPANION_URL + "/new-session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: opts.mode || state.newSessionMode,
        prompt: opts.prompt || "",
        attachmentPaths: (opts.attachmentPaths && opts.attachmentPaths.length) ? opts.attachmentPaths : undefined,
        drill: !!opts.drill
      })
    }, 30000)
      .then(function (res) {
        byId("new-session-prompt").value = "";
        if (opts.attachmentPaths && opts.attachmentPaths.length) {
          state.newAttachments = [];
          renderAttachmentChips("new");
        }
        if (res && res.session) {
          clearLiveStream();
          renderSessionDetail(res.session);
          connectSessionEvents(res.session.id);
          if (res.triggeredAiTurn || res.session.busy) {
            byId("reader-status").textContent = "Tutor đang soạn bài mở đầu (live)...";
          }
          state.companionDirty = true;
        }
      })
      .catch(function (err) {
        showErrorBox("companion-error", "Could not start lesson: " + err.message, loadCompanionState);
      })
      .finally(function () {
        if (btn) btn.disabled = false;
      });
  }

  byId("fc-reveal").addEventListener("click", function () {
    state.revealed = true;
    byId("fc-answer-wrap").classList.remove("hidden");
    byId("fc-rates").classList.remove("hidden");
    byId("fc-reveal").classList.add("hidden");
  });

  document.querySelectorAll("[data-rating]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      if (state.ratingInFlight) return;
      var card = state.dueCards[state.cardIndex];
      if (!card) return;
      var rating = Number(btn.getAttribute("data-rating"));
      state.ratingInFlight = true;
      var rateSeq = ++state.companionSeq;
      showErrorBox("cards-error", "", loadCompanionState);
      byId("cards-stats").textContent = "Saving rating...";
      document.querySelectorAll("[data-rating]").forEach(function (b) { b.disabled = true; });
      fetchJson(COMPANION_URL + "/rate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ propositionId: card.propositionId, cueId: card.cueId, rating: rating })
      }, 25000)
        .then(function (res) {
          if (!res || res.ok !== true || !res.state) {
            throw new Error("Desktop did not confirm flashcard rating");
          }
          if (rateSeq !== state.companionSeq) return;
          state.dueCards = res.state.dueCards || [];
          state.totalDue = res.state.totalDue || 0;
          state.totalTracked = res.state.totalTracked || 0;
          state.examPrep = res.state.examPrep || state.examPrep;
          state.planner = res.state.planner || state.planner;
          state.recentSessions = res.state.recentSessions || state.recentSessions;
          state.cardIndex = 0;
          if (state.dueCards.length > 1 && state.dueCards[0] && state.dueCards[0].propositionId === card.propositionId) {
            state.cardIndex = 1;
          }
          renderCards({ forceCollapse: true });
          renderExamAndSessions();
        })
        .catch(function (err) {
          byId("cards-stats").textContent = "Due now: " + state.totalDue + " · Tracked cards: " + state.totalTracked;
          showErrorBox("cards-error", "Rating failed: " + (err && err.message ? err.message : "offline"), loadCompanionState);
        })
        .finally(function () {
          state.ratingInFlight = false;
          document.querySelectorAll("[data-rating]").forEach(function (b) { b.disabled = false; });
        });
    });
  });

  document.querySelectorAll("[data-mode]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      updateExamPrep({ mode: btn.getAttribute("data-mode") });
    });
  });

  document.querySelectorAll("[data-pace]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      updateExamPrep({ pace: btn.getAttribute("data-pace") });
    });
  });

  document.querySelectorAll("[data-new-mode]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      state.newSessionMode = btn.getAttribute("data-new-mode") || "teach";
      document.querySelectorAll("[data-new-mode]").forEach(function (b) {
        b.classList.toggle("active", b === btn);
      });
    });
  });

  byId("btn-start-session").addEventListener("click", function () {
    if (hasUploadingAttachments("new")) {
      showErrorBox("companion-error", "Please wait for attachments to finish uploading.", function () { showErrorBox("companion-error", ""); });
      return;
    }
    var prompt = byId("new-session-prompt").value.trim();
    var paths = readyAttachmentPaths("new");
    if (!prompt && !paths.length) {
      byId("new-session-prompt").focus();
      return;
    }
    startNewSession({
      mode: state.newSessionMode,
      prompt: prompt,
      attachmentPaths: paths,
      drill: false,
      btn: byId("btn-start-session")
    });
  });

  byId("btn-drill-weak").addEventListener("click", function () {
    startNewSession({ mode: "practice", drill: true, btn: byId("btn-drill-weak") });
  });

  byId("reader-back").addEventListener("click", function () {
    disconnectSessionEvents();
    stopPolling();
    stopMobileListeningPlayers(state.listeningPlayers);
    renderMobilePendingListening(null);
    state.activeSession = null;
    state.readerAttachments = [];
    renderAttachmentChips("reader");
    byId("session-reader").classList.add("hidden");
    byId("exam-home").classList.remove("hidden");
    loadCompanionState();
  });

  byId("reader-toggle-notes").addEventListener("click", function () {
    byId("reader-notes-box").classList.toggle("hidden");
  });

  byId("reader-save-note").addEventListener("click", function () {
    sendMobileSessionAction({ note: byId("reader-notes").value }, byId("reader-save-note"));
  });

  byId("reader-next-problem").addEventListener("click", function () {
    var nextBtn = byId("reader-next-problem");
    if (!state.activeSession || !state.activeSession.nextProblemReady || nextBtn.disabled) return;
    sendMobileSessionAction({ nextProblem: true }, nextBtn);
  });

  byId("reader-send-reply").addEventListener("click", function () {
    if (hasUploadingAttachments("reader")) {
      byId("reader-status").textContent = "Waiting for attachment upload to finish...";
      return;
    }
    var txt = byId("reader-reply").value.trim();
    var paths = readyAttachmentPaths("reader");
    if (!txt && !state.selectedOptions.length && !paths.length) return;
    sendMobileSessionAction({
      replyText: txt || undefined,
      attachmentPaths: paths.length ? paths : undefined,
      selectedValues: state.selectedOptions.length ? state.selectedOptions : undefined
    }, byId("reader-send-reply"));
  });

  byId("reader-submit-opts").addEventListener("click", function () {
    if (!state.selectedOptions.length || hasUploadingAttachments("reader")) return;
    var paths = readyAttachmentPaths("reader");
    sendMobileSessionAction({
      selectedValues: state.selectedOptions,
      replyText: byId("reader-reply").value.trim() || undefined,
      attachmentPaths: paths.length ? paths : undefined
    }, byId("reader-submit-opts"));
  });

  byId("reader-dont-know").addEventListener("click", function () {
    if (hasUploadingAttachments("reader")) return;
    var paths = readyAttachmentPaths("reader");
    sendMobileSessionAction({
      dontKnow: true,
      replyText: byId("reader-reply").value.trim() || undefined,
      attachmentPaths: paths.length ? paths : undefined
    }, byId("reader-dont-know"));
  });

  byId("cards-refresh").addEventListener("click", loadCompanionState);
  byId("plan-refresh").addEventListener("click", loadCompanionState);
  byId("log-refresh").addEventListener("click", loadCompanionState);
  byId("exam-refresh").addEventListener("click", loadCompanionState);

  Array.prototype.slice.call(document.querySelectorAll("#mob-intensity-strip [data-intensity]")).forEach(function (btn) {
    btn.addEventListener("click", function () {
      var pl = state.planner;
      var mode = btn.getAttribute("data-intensity");
      if (!pl || !mode) return;
      checkInMobilePlanner({ date: pl.date, intensity: mode }, "Mode: " + mode);
    });
  });

  byId("mob-meals-ok").addEventListener("click", function () {
    var pl = state.planner;
    if (!pl) return;
    var nextVal = !(pl.todayLog && pl.todayLog.mealsOk);
    checkInMobilePlanner({ date: pl.date, mealsOk: nextVal }, nextVal ? "Meals OK ✓" : "Meals unchecked");
  });
  byId("mob-hobby-ok").addEventListener("click", function () {
    var pl = state.planner;
    if (!pl) return;
    var nextVal = !(pl.todayLog && pl.todayLog.hobbyDone);
    checkInMobilePlanner({ date: pl.date, hobbyDone: nextVal }, nextVal ? "Hobby ✓" : "Hobby unchecked");
  });
  byId("mob-sleep-ok").addEventListener("click", function () {
    var pl = state.planner;
    if (!pl) return;
    var nextVal = !(pl.todayLog && pl.todayLog.sleepOnTarget);
    checkInMobilePlanner({ date: pl.date, sleepOnTarget: nextVal }, nextVal ? "Sleep on target ✓" : "Updated");
  });
  byId("mob-woke-early").addEventListener("click", function () {
    var pl = state.planner;
    if (!pl) return;
    var nextVal = !(pl.todayLog && pl.todayLog.wokeEarlyUnintended);
    checkInMobilePlanner({ date: pl.date, wokeEarlyUnintended: nextVal }, "Wake flag saved");
  });

  var mobBedtime = byId("mob-bedtime");
  if (mobBedtime) {
    mobBedtime.addEventListener("change", function () {
      var pl = state.planner;
      if (!pl || !mobBedtime.value) return;
      checkInMobilePlanner({ date: pl.date, actualBedtime: mobBedtime.value }, "Bedtime saved");
    });
  }
  var mobWaketime = byId("mob-waketime");
  if (mobWaketime) {
    mobWaketime.addEventListener("change", function () {
      var pl = state.planner;
      if (!pl || !mobWaketime.value) return;
      checkInMobilePlanner({ date: pl.date, actualWakeTime: mobWaketime.value }, "Wake time saved");
    });
  }
  Array.prototype.slice.call(document.querySelectorAll("#mob-energy-strip [data-energy]")).forEach(function (btn) {
    btn.addEventListener("click", function () {
      var pl = state.planner;
      var score = Number(btn.getAttribute("data-energy"));
      if (!pl || !score) return;
      checkInMobilePlanner({ date: pl.date, energyScore: score }, "Energy " + score + "/5");
    });
  });
  Array.prototype.slice.call(document.querySelectorAll("#mob-sleep-quality-strip [data-sleepq]")).forEach(function (btn) {
    btn.addEventListener("click", function () {
      var pl = state.planner;
      var q = Number(btn.getAttribute("data-sleepq"));
      if (!pl || !q) return;
      checkInMobilePlanner({ date: pl.date, sleepQuality: q }, "Sleep quality " + q + "/5");
    });
  });
  byId("mob-note-save").addEventListener("click", function () {
    var pl = state.planner;
    var noteEl = byId("mob-daily-note");
    if (!pl || !noteEl) return;
    checkInMobilePlanner({ date: pl.date, note: noteEl.value.trim() }, "Daily note saved");
  });
  byId("mob-task-log-btn").addEventListener("click", function () {
    var pl = state.planner;
    var subjEl = byId("mob-task-subject");
    var minEl = byId("mob-task-min");
    var titleEl = byId("mob-task-title");
    if (!pl || !subjEl || !minEl) return;
    var subj = (subjEl.value || "General Study").trim();
    var mins = Math.max(1, Math.min(600, Math.round(Number(minEl.value) || 30)));
    var taskNote = titleEl ? titleEl.value.trim() : "";
    checkInMobilePlanner({
      date: pl.date,
      addStudyMin: { subject: subj, minutes: mins },
      taskNote: taskNote || undefined
    }, "+" + mins + "m " + subj).then(function () {
      if (titleEl) titleEl.value = "";
    });
  });
  var mobResetSeconds = 0;
  var mobResetHandle = null;
  function updateMobResetButton() {
    var btn = byId("mob-reset-timer-btn");
    if (!btn) return;
    if (mobResetSeconds <= 0) {
      btn.textContent = "Start 10m Reset";
      return;
    }
    var mm = Math.floor(mobResetSeconds / 60);
    var ss = mobResetSeconds % 60;
    btn.textContent = "Reset " + mm + ":" + (ss < 10 ? "0" + ss : ss) + " · Stop";
  }
  function stopMobResetTimer() {
    if (mobResetHandle) {
      clearInterval(mobResetHandle);
      mobResetHandle = null;
    }
    mobResetSeconds = 0;
    updateMobResetButton();
  }
  var mobResetBtn = byId("mob-reset-timer-btn");
  if (mobResetBtn) {
    mobResetBtn.addEventListener("click", function () {
      if (mobResetSeconds > 0) {
        stopMobResetTimer();
        return;
      }
      mobResetSeconds = 600;
      updateMobResetButton();
      mobResetHandle = setInterval(function () {
        mobResetSeconds = mobResetSeconds <= 1 ? 0 : mobResetSeconds - 1;
        if (mobResetSeconds <= 0) {
          stopMobResetTimer();
        } else {
          updateMobResetButton();
        }
      }, 1000);
    });
  }
  var mobWaveBtn = byId("mob-wave-surfed-btn");
  if (mobWaveBtn) {
    mobWaveBtn.addEventListener("click", function () {
      var pl = state.planner;
      if (!pl) return;
      stopMobResetTimer();
      checkInMobilePlanner({ date: pl.date, incrementUrgesSurfed: true }, "Wave surfed ✓");
    });
  }
  var mobFoodBtn = byId("mob-food-coma-btn");
  if (mobFoodBtn) {
    mobFoodBtn.addEventListener("click", function () {
      var pl = state.planner;
      if (!pl) return;
      var nextVal = !(pl.todayLog && pl.todayLog.foodComaHitToday);
      checkInMobilePlanner({ date: pl.date, foodComaHitToday: nextVal }, nextVal ? "Evening dip logged" : "Cleared");
    });
  }
  Array.prototype.slice.call(document.querySelectorAll("#mob-trigger-strip [data-trigger]")).forEach(function (btn) {
    btn.addEventListener("click", function () {
      var pl = state.planner;
      var tr = btn.getAttribute("data-trigger");
      if (!pl || !tr) return;
      var cur = (pl.todayLog && pl.todayLog.urgeTriggerWindows) ? pl.todayLog.urgeTriggerWindows.slice() : [];
      var idx = cur.indexOf(tr);
      if (idx >= 0) cur.splice(idx, 1);
      else cur.push(tr);
      checkInMobilePlanner({ date: pl.date, urgeTriggerWindows: cur }, "Trigger updated");
    });
  });

  var mobDraftBtn = byId("mob-journal-draft-btn");
  if (mobDraftBtn) {
    mobDraftBtn.addEventListener("click", function () {
      var pl = state.planner;
      var journalEl = byId("mob-journal-text");
      if (!pl || !journalEl || !pl.autoDraftLines) return;
      var curLines = (journalEl.value || "").replace(/\\r\\n/g, "\\n").split("\\n").map(function (s) { return s.trim(); }).filter(Boolean);
      var newLines = String(pl.autoDraftLines).replace(/\\r\\n/g, "\\n").split("\\n").map(function (s) { return s.trim(); }).filter(Boolean);
      var added = [];
      newLines.forEach(function (nl) {
        var dup = curLines.some(function (cl) { return cl === nl; });
        if (!dup) added.push(nl);
      });
      if (added.length > 0) {
        var cur = journalEl.value.trim();
        journalEl.value = cur ? cur + "\\n" + added.join("\\n") : added.join("\\n");
      }
      journalEl.focus();
    });
  }

  var mobVoiceBtn = byId("mob-journal-voice-btn");
  var SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  var mobSpeech = null;
  if (mobVoiceBtn && SpeechRec) {
    mobVoiceBtn.classList.remove("hidden");
    mobVoiceBtn.addEventListener("click", function () {
      var journalEl = byId("mob-journal-text");
      if (!journalEl) return;
      if (mobSpeech) {
        try { mobSpeech.stop(); } catch (_err) {}
        return;
      }
      try {
        var rec = new SpeechRec();
        mobSpeech = rec;
        rec.lang = "vi-VN";
        rec.continuous = true;
        rec.interimResults = false;
        mobVoiceBtn.classList.add("active");
        mobVoiceBtn.textContent = "Listening... Tap to Stop";
        rec.onresult = function (ev) {
          var txt = "";
          for (var i = ev.resultIndex; i < ev.results.length; i++) {
            if (ev.results[i].isFinal && ev.results[i][0] && ev.results[i][0].transcript) {
              txt += (txt ? " " : "") + ev.results[i][0].transcript.trim();
            }
          }
          if (txt) {
            var cur = journalEl.value.trim();
            journalEl.value = cur ? cur + "\\n" + txt : txt;
          }
        };
        rec.onerror = function () {
          mobSpeech = null;
          mobVoiceBtn.classList.remove("active");
          mobVoiceBtn.innerHTML = "&#127908; Voice";
        };
        rec.onend = function () {
          mobSpeech = null;
          mobVoiceBtn.classList.remove("active");
          mobVoiceBtn.innerHTML = "&#127908; Voice";
        };
        rec.start();
      } catch (_err2) {
        mobSpeech = null;
        mobVoiceBtn.classList.remove("active");
        mobVoiceBtn.innerHTML = "&#127908; Voice";
      }
    });
  }

  var mobAiBtn = byId("mob-journal-ai-btn");
  if (mobAiBtn) {
    mobAiBtn.addEventListener("click", function () {
      var pl = state.planner;
      var journalEl = byId("mob-journal-text");
      if (!pl || !journalEl) return;
      mobAiBtn.disabled = true;
      mobAiBtn.textContent = "AI Formatting...";
      checkInMobilePlanner({
        date: pl.date,
        journalText: journalEl.value.trim(),
        evaluateJournal: true,
        evaluateMode: "llm"
      }, "AI formatted & scored").finally(function () {
        mobAiBtn.disabled = false;
        mobAiBtn.textContent = "Save & AI Format";
      });
    });
  }

  byId("mob-journal-audit-btn").addEventListener("click", function () {
    var pl = state.planner;
    var journalEl = byId("mob-journal-text");
    if (!pl || !journalEl) return;
    var btn = byId("mob-journal-audit-btn");
    btn.disabled = true;
    btn.textContent = "Scoring...";
    checkInMobilePlanner({
      date: pl.date,
      journalText: journalEl.value.trim(),
      evaluateJournal: true
    }, "24h Log scored").finally(function () {
      btn.disabled = false;
      btn.textContent = "Save & Score 24h Log (0 tokens)";
    });
  });

  var cam = byId("cam");
  var lib = byId("lib");
  var hd = byId("hd");
  var list = byId("upload-list");
  var pending = [];
  var inFlight = 0;

  function formatBytes(bytes) {
    if (!bytes || bytes < 1024) return (bytes || 0) + " B";
    if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + " KB";
    return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  }

  function addRow(name) {
    var row = document.createElement("div");
    row.className = "item";
    row.innerHTML = "<div class='status-line'><span class='name'></span><span class='state muted mono' style='font-size:11px'>Preparing...</span></div>";
    row.querySelector(".name").textContent = name || "Photo";
    list.prepend(row);
    return { row: row, stateEl: row.querySelector(".state") };
  }

  function normalizeImage(file) {
    var highDetail = Boolean(hd && hd.checked);
    var maxDim = highDetail ? 2400 : 1600;
    var quality = highDetail ? 0.88 : 0.78;
    var pBitmap = (typeof createImageBitmap === "function")
      ? createImageBitmap(file, { imageOrientation: "from-image" }).catch(function () { return createImageBitmap(file); }).catch(function () { return null; })
      : Promise.resolve(null);

    return pBitmap.then(function (bitmap) {
      var width = bitmap ? bitmap.width : 0;
      var height = bitmap ? bitmap.height : 0;
      var pSource = bitmap
        ? Promise.resolve({ source: bitmap, closeBitmap: true })
        : new Promise(function (resolve) {
            var objUrl = URL.createObjectURL(file);
            var img = new Image();
            img.onload = function () {
              width = img.naturalWidth || 0;
              height = img.naturalHeight || 0;
              URL.revokeObjectURL(objUrl);
              resolve({ source: img, closeBitmap: false });
            };
            img.onerror = function () {
              URL.revokeObjectURL(objUrl);
              resolve(null);
            };
            img.src = objUrl;
          });

      return pSource.then(function (loaded) {
        if (!loaded || !width || !height) return file;
        var scale = Math.max(width, height) > maxDim ? maxDim / Math.max(width, height) : 1;
        var w = Math.max(1, Math.round(width * scale));
        var h = Math.max(1, Math.round(height * scale));
        var canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        var ctx = canvas.getContext("2d");
        if (!ctx) {
          if (loaded.closeBitmap && typeof loaded.source.close === "function") loaded.source.close();
          return file;
        }
        ctx.drawImage(loaded.source, 0, 0, w, h);
        if (loaded.closeBitmap && typeof loaded.source.close === "function") loaded.source.close();
        return new Promise(function (resolve) {
          canvas.toBlob(function (blob) { resolve(blob || file); }, "image/jpeg", quality);
        });
      });
    });
  }

  function sendBinaryUpload(url, payload, onProgress) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open("POST", url, true);
      xhr.timeout = 60000;
      xhr.setRequestHeader("Content-Type", payload.type || "application/octet-stream");
      xhr.upload.onprogress = function (ev) {
        if (ev.lengthComputable && ev.total > 0) {
          onProgress(Math.min(99, Math.round((ev.loaded / ev.total) * 100)));
        }
      };
      xhr.onload = function () {
        var json = {};
        try { json = JSON.parse(xhr.responseText || "{}"); } catch (e) {}
        if (xhr.status >= 200 && xhr.status < 300) resolve(json);
        else reject(new Error(json.error || ("HTTP " + xhr.status)));
      };
      xhr.onerror = function () { reject(new Error("Network error")); };
      xhr.ontimeout = function () { reject(new Error("Upload timed out")); };
      xhr.send(payload);
    });
  }

  function attachmentBucket(scope) {
    return scope === "new" ? state.newAttachments : state.readerAttachments;
  }

  function readyAttachmentPaths(scope) {
    return attachmentBucket(scope).filter(function (a) { return !!a.path && !a.error; }).map(function (a) { return a.path; });
  }

  function hasUploadingAttachments(scope) {
    return attachmentBucket(scope).some(function (a) { return !!a.uploading; });
  }

  function isImageAttachment(file) {
    var mime = (file && file.type ? file.type : "").toLowerCase();
    var name = file && file.name ? file.name : "";
    return mime.indexOf("image/") === 0 || /\\.(png|jpe?g|webp|gif|bmp|heic|heif)$/i.test(name);
  }

  function renderAttachmentChips(scope) {
    var strip = byId(scope === "new" ? "new-attachments" : "reader-attachments");
    if (!strip) return;
    var items = attachmentBucket(scope);
    strip.innerHTML = "";
    strip.classList.toggle("hidden", items.length === 0);
    items.forEach(function (item) {
      var chip = document.createElement("span");
      chip.className = "attach-chip" + (item.uploading ? " uploading" : item.error ? " error" : "");
      var label = item.name || "attachment";
      if (item.uploading && item.stateText) label += " · " + item.stateText;
      else if (item.error) label += " (" + item.error + ")";
      chip.innerHTML = "<span class='attach-chip-name'></span><button type='button' class='attach-chip-x' aria-label='Remove'>&times;</button>";
      chip.querySelector(".attach-chip-name").textContent = label;
      chip.querySelector(".attach-chip-x").addEventListener("click", function () {
        var bucket = attachmentBucket(scope);
        var idx = bucket.indexOf(item);
        if (idx >= 0) {
          bucket.splice(idx, 1);
          renderAttachmentChips(scope);
        }
      });
      strip.appendChild(chip);
    });
  }

  function uploadChatAttachment(scope, file) {
    var bucket = attachmentBucket(scope);
    var item = { id: ++state.attachmentSeq, name: file.name || "attachment", path: null, uploading: true, error: null, stateText: "Preparing..." };
    bucket.push(item);
    renderAttachmentChips(scope);

    var prep = isImageAttachment(file) ? normalizeImage(file) : Promise.resolve(file);
    prep.then(function (payload) {
      var sizeLabel = formatBytes(payload.size);
      item.stateText = sizeLabel;
      renderAttachmentChips(scope);
      var url = COMPANION_URL + "/upload?name=" + encodeURIComponent(file.name || "attachment") + "&mime=" + encodeURIComponent(payload.type || file.type || "application/octet-stream");
      return sendBinaryUpload(url, payload, function (pct) {
        item.stateText = pct + "%";
        renderAttachmentChips(scope);
      });
    }).then(function (json) {
      item.uploading = false;
      item.path = json && json.path ? json.path : null;
      if (!item.path) item.error = "Missing path";
      renderAttachmentChips(scope);
    }).catch(function (err) {
      item.uploading = false;
      item.error = err && err.message ? err.message : "Failed";
      renderAttachmentChips(scope);
    });
  }

  function handleChatAttachSelect(scope, input) {
    var files = Array.from(input.files || []);
    input.value = "";
    for (var i = 0; i < files.length; i++) {
      uploadChatAttachment(scope, files[i]);
    }
  }

  function readInitialCaptureParam() {
    try {
      var q = window.location.search || "";
      if (!q || q.indexOf("capture=") < 0) return null;
      var m = /[?&]capture=([^&]+)/.exec(q);
      return m && m[1] ? decodeURIComponent(m[1]) : null;
    } catch (e) {
      return null;
    }
  }

  function findSelectedCapture() {
    var list = state.openCaptures || [];
    if (state.selectedCaptureId) {
      for (var i = 0; i < list.length; i++) {
        if (list[i].captureId === state.selectedCaptureId) return list[i];
      }
    }
    if (list.length === 1) return list[0];
    return null;
  }

  function renderCaptureUI() {
    var banner = byId("capture-live-banner");
    var statusCard = byId("capture-status-card");
    var emptyCard = byId("capture-empty-card");
    var controls = byId("capture-controls");
    var itemsList = byId("capture-items-list");
    var hint = byId("capture-hint");
    var list = state.openCaptures || [];
    var active = findSelectedCapture();

    if (active && state.selectedCaptureId !== active.captureId) {
      state.selectedCaptureId = active.captureId;
    }

    // Banner visible on ANY tab when desktop calls camera (except when already on that exact Photo tab with 1 capture).
    if (banner) {
      banner.innerHTML = "";
      if (list.length === 0 || (state.activeTab === "photo" && list.length === 1)) {
        banner.className = "hidden";
      } else {
        banner.className = "cap-banner";
        for (var bi = 0; bi < list.length; bi++) {
          (function (cap) {
            var row = document.createElement("div");
            row.className = "cap-banner-row";
            var info = document.createElement("div");
            info.style.minWidth = "0";
            info.style.flex = "1";
            var title = document.createElement("div");
            title.className = "cap-banner-title";
            title.textContent = (active && active.captureId === cap.captureId ? "● " : "") + "Chờ ảnh: " + cap.label;
            var sub = document.createElement("div");
            sub.className = "cap-banner-sub";
            sub.textContent = cap.deviceLabel + (cap.items && cap.items.length ? (" · " + cap.items.length + " ảnh") : "");
            info.appendChild(title);
            info.appendChild(sub);
            var btn = document.createElement("button");
            btn.type = "button";
            btn.className = (active && active.captureId === cap.captureId) ? "btn btn-sm btn-primary" : "btn btn-sm";
            btn.textContent = (state.activeTab === "photo" && active && active.captureId === cap.captureId) ? "Đang chọn" : "Chụp ngay";
            btn.addEventListener("click", function () {
              state.selectedCaptureId = cap.captureId;
              state.captureDoneNotice = null;
              activateTab("photo");
              renderCaptureUI();
              try { byId("cam").click(); } catch (e) {}
            });
            row.appendChild(info);
            row.appendChild(btn);
            banner.appendChild(row);
          })(list[bi]);
        }
      }
    }

    if (active) {
      statusCard.className = "cap-active-card";
      statusCard.innerHTML = "";
      var h = document.createElement("div");
      h.style.fontWeight = "700";
      h.style.fontSize = "13px";
      h.style.display = "flex";
      h.style.alignItems = "center";
      h.style.gap = "6px";
      h.innerHTML = '<svg class="cap-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/></svg>';
      var hText = document.createElement("span");
      hText.textContent = "Đang chụp cho: " + active.label;
      h.appendChild(hText);
      var meta = document.createElement("div");
      meta.className = "muted";
      meta.style.fontSize = "11.5px";
      meta.style.marginTop = "2px";
      meta.textContent = active.deviceLabel + " · " + ((active.items && active.items.length) || 0) + " ảnh trong nháp";
      statusCard.appendChild(h);
      statusCard.appendChild(meta);
      emptyCard.className = "hidden";
      controls.className = "";
      if (hint) hint.textContent = "Ảnh sẽ hiện ngay thành thumbnail trong đúng ô đang mở trên máy tính (gửi bài xong tự đóng sạch).";
      itemsList.innerHTML = "";
      var items = active.items || [];
      for (var ii = 0; ii < items.length; ii++) {
        (function (item) {
          var card = document.createElement("div");
          card.className = "cap-item";
          var nameWrap = document.createElement("div");
          nameWrap.style.minWidth = "0";
          nameWrap.style.flex = "1";
          var nm = document.createElement("div");
          nm.className = "mono";
          nm.style.overflow = "hidden";
          nm.style.textOverflow = "ellipsis";
          nm.style.whiteSpace = "nowrap";
          nm.textContent = item.filename;
          var sz = document.createElement("div");
          sz.className = "muted mono";
          sz.style.fontSize = "11px";
          sz.textContent = "Đã lên máy tính · " + formatBytes(item.size);
          nameWrap.appendChild(nm);
          nameWrap.appendChild(sz);

          var actions = document.createElement("div");
          actions.className = "cap-item-actions";
          var replaceBtn = document.createElement("button");
          replaceBtn.type = "button";
          replaceBtn.className = "btn btn-sm";
          replaceBtn.textContent = "Chụp thay";
          replaceBtn.addEventListener("click", function () {
            state.replaceItemId = item.id;
            try { byId("cam").click(); } catch (e) {}
          });
          var undoBtn = document.createElement("button");
          undoBtn.type = "button";
          undoBtn.className = "btn btn-sm btn-ghost";
          undoBtn.textContent = "Thu hồi";
          undoBtn.style.color = "var(--error)";
          undoBtn.addEventListener("click", function () {
            undoBtn.disabled = true;
            fetch(COMPANION_URL + "/captures/" + encodeURIComponent(active.captureId) + "/items/" + encodeURIComponent(item.id), {
              method: "DELETE"
            }).then(function (r) { return r.json(); }).then(function (json) {
              if (json && json.capture) {
                applyCaptureUpdate(json.capture);
              }
            }).catch(function () {
              undoBtn.disabled = false;
            });
          });
          actions.appendChild(replaceBtn);
          actions.appendChild(undoBtn);
          card.appendChild(nameWrap);
          card.appendChild(actions);
          itemsList.appendChild(card);
        })(items[ii]);
      }
    } else {
      itemsList.innerHTML = "";
      if (state.captureDoneNotice) {
        statusCard.className = "cap-active-card is-done";
        statusCard.innerHTML = "";
        var dt = document.createElement("div");
        dt.style.fontWeight = "700";
        dt.style.fontSize = "13px";
        dt.textContent = state.captureDoneNotice;
        statusCard.appendChild(dt);
      } else {
        statusCard.className = "hidden";
      }
      if (list.length > 1) {
        emptyCard.className = "hidden";
        controls.className = "hidden";
      } else {
        emptyCard.className = "";
        controls.className = "hidden";
      }
    }
  }

  function applyCaptureUpdate(updated) {
    if (!updated) return;
    var list = state.openCaptures || [];
    var next = [];
    var found = false;
    for (var i = 0; i < list.length; i++) {
      if (list[i].captureId === updated.captureId) {
        found = true;
        if (updated.state === "open") next.push(updated);
      } else {
        next.push(list[i]);
      }
    }
    if (!found && updated.state === "open") next.unshift(updated);
    state.openCaptures = next;
    if (updated.state !== "open" && state.selectedCaptureId === updated.captureId) {
      state.selectedCaptureId = null;
      state.replaceItemId = null;
      state.captureDoneNotice = updated.state === "submitted"
        ? "✓ Đã nộp bài — sẵn sàng cho câu tiếp theo."
        : "Đã đóng lượt chụp.";
    }
    renderCaptureUI();
  }

  function applyCaptureListPayload(payload) {
    if (!payload) return;
    var incoming = Array.isArray(payload.captures) ? payload.captures : [];
    state.openCaptures = incoming;
    if (payload.watched && payload.watched.state && payload.watched.state !== "open") {
      if (state.lockedCaptureId === payload.watched.captureId || state.selectedCaptureId === payload.watched.captureId) {
        state.captureDoneNotice = payload.watched.state === "submitted"
          ? "✓ Đã nộp bài — sẵn sàng cho câu tiếp theo."
          : "Đã đóng lượt chụp.";
        state.selectedCaptureId = null;
        state.replaceItemId = null;
      }
    }
    if (state.selectedCaptureId) {
      var stillOpen = false;
      for (var i = 0; i < incoming.length; i++) {
        if (incoming[i].captureId === state.selectedCaptureId) stillOpen = true;
      }
      if (!stillOpen) {
        state.selectedCaptureId = null;
        state.replaceItemId = null;
      }
    }
    if (!state.selectedCaptureId && state.lockedCaptureId) {
      for (var j = 0; j < incoming.length; j++) {
        if (incoming[j].captureId === state.lockedCaptureId) {
          state.selectedCaptureId = state.lockedCaptureId;
          state.captureDoneNotice = null;
          break;
        }
      }
    }
    if (incoming.length > 0 && state.selectedCaptureId) {
      state.captureDoneNotice = null;
    }
    renderCaptureUI();
  }

  function startCaptureStream() {
    var watchId = state.lockedCaptureId || "";
    try {
      fetch(COMPANION_URL + "/captures", { cache: "no-store" })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (json) { if (json) applyCaptureListPayload(json); })
        .catch(function () {});
    } catch (e) {}

    if (typeof EventSource === "undefined") {
      setInterval(function () {
        fetch(COMPANION_URL + "/captures", { cache: "no-store" })
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (json) { if (json) applyCaptureListPayload(json); })
          .catch(function () {});
      }, 2000);
      return;
    }
    try {
      var url = COMPANION_URL + "/captures/stream" + (watchId ? ("?captureId=" + encodeURIComponent(watchId)) : "");
      var es = new EventSource(url);
      state.captureEventSource = es;
      es.onmessage = function (ev) {
        try {
          var parsed = JSON.parse(ev.data);
          applyCaptureListPayload(parsed);
        } catch (e) {}
      };
      es.onerror = function () {};
      window.addEventListener("pagehide", function () {
        try { es.close(); } catch (e) {}
      });
    } catch (e) {}
  }

  function uploadOne(file, entry, captureTargetId, replaceItemId) {
    return normalizeImage(file)
      .then(function (payload) {
        var sizeLabel = formatBytes(payload.size);
        var t0 = Date.now();
        entry.stateEl.textContent = "Uploading " + sizeLabel + "...";
        entry.stateEl.className = "state muted mono";
        var targetUrl = captureTargetId
          ? (COMPANION_URL + "/captures/" + encodeURIComponent(captureTargetId) + "/upload?name=" + encodeURIComponent(file.name || "photo.jpg") + "&mime=" + encodeURIComponent(payload.type || "image/jpeg") + (replaceItemId ? ("&replace=" + encodeURIComponent(replaceItemId)) : ""))
          : UPLOAD_URL;
        return sendBinaryUpload(targetUrl, payload, function (pct) {
          entry.stateEl.textContent = pct >= 99
            ? ("Saving " + sizeLabel + "...")
            : ("Uploading " + sizeLabel + " · " + pct + "%");
        }).then(function (json) {
          var sec = Math.max(0.1, (Date.now() - t0) / 1000).toFixed(1);
          entry.stateEl.className = "state ok mono";
          entry.stateEl.textContent = captureTargetId
            ? ((replaceItemId ? "Đã thay ảnh (" : "Đã lên nháp (") + sizeLabel + " · " + sec + "s)")
            : ("Sent (" + sizeLabel + " · " + sec + "s)");
          if (json && json.capture) {
            applyCaptureUpdate(json.capture);
            try {
              if (entry.row && entry.row.parentNode) entry.row.parentNode.removeChild(entry.row);
            } catch (e) {}
          }
        });
      })
      .catch(function (err) {
        entry.stateEl.className = "state err mono";
        entry.stateEl.textContent = err && err.message ? err.message : "Failed";
      });
  }

  function drainQueue() {
    while (inFlight < CONCURRENCY && pending.length > 0) {
      var job = pending.shift();
      inFlight++;
      uploadOne(job.file, job.entry, job.captureId, job.replaceItemId).finally(function () {
        inFlight--;
        drainQueue();
      });
    }
  }

  function handleSelect(input) {
    var files = Array.from(input.files || []);
    input.value = "";
    var active = findSelectedCapture();
    var targetCaptureId = active ? active.captureId : null;
    var replaceId = state.replaceItemId;
    state.replaceItemId = null;
    for (var i = 0; i < files.length; i++) {
      pending.push({
        file: files[i],
        entry: addRow(files[i].name),
        captureId: targetCaptureId,
        replaceItemId: (i === 0 ? replaceId : null)
      });
    }
    drainQueue();
  }

  var goChatBtn = byId("cap-go-chat");
  if (goChatBtn) {
    goChatBtn.addEventListener("click", function () { activateTab("exam"); });
  }

  cam.addEventListener("change", function () { handleSelect(cam); });
  lib.addEventListener("change", function () { handleSelect(lib); });
  byId("new-cam").addEventListener("change", function () { handleChatAttachSelect("new", byId("new-cam")); });
  byId("new-file").addEventListener("change", function () { handleChatAttachSelect("new", byId("new-file")); });
  byId("reader-cam").addEventListener("change", function () { handleChatAttachSelect("reader", byId("reader-cam")); });
  byId("reader-file").addEventListener("change", function () { handleChatAttachSelect("reader", byId("reader-file")); });

  byId("reader-voice").addEventListener("click", function () {
    if (voiceLoaded) return;
    byId("reader-status").textContent = "Đang tải học bằng giọng nói...";
    ensureVoiceLoaded(function () {
      byId("reader-voice").click();
    });
  });

  function sendPresence(overrideTab) {
    try {
      if (document.visibilityState === "hidden") return;
      var tab = overrideTab || state.activeTab || "photo";
      var body = {
        tab: tab,
        visible: true,
        chatId: (tab === "exam" && state.activeSession && state.activeSession.id) ? state.activeSession.id : null,
        chatTitle: (tab === "exam" && state.activeSession && state.activeSession.title) ? state.activeSession.title : null
      };
      fetch(COMPANION_URL + "/presence", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        keepalive: true
      }).catch(function () {});
    } catch (e) {}
  }

  function sendPresenceLeave(leaveState) {
    try {
      var payload = JSON.stringify({ visible: false, state: leaveState === "offline" ? "offline" : "idle" });
      if (navigator.sendBeacon) {
        var blob = new Blob([payload], { type: "application/json" });
        if (navigator.sendBeacon(COMPANION_URL + "/presence", blob)) return;
      }
      fetch(COMPANION_URL + "/presence", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
        keepalive: true
      }).catch(function () {});
    } catch (e) {}
  }

  function startPresenceStream() {
    try {
      if (typeof EventSource === "undefined") return;
      var es = new EventSource(COMPANION_URL + "/presence-stream");
      es.onerror = function () {};
      window.addEventListener("pagehide", function () {
        try { es.close(); } catch (e) {}
      });
    } catch (e) {}
  }

  if (INITIAL_COMPANION_STATE) {
    applyCompanionState(INITIAL_COMPANION_STATE);
  } else {
    loadCompanionState(false);
  }
  state.lockedCaptureId = readInitialCaptureParam();
  if (state.lockedCaptureId) {
    state.selectedCaptureId = state.lockedCaptureId;
  }
  renderCaptureUI();
  startCaptureStream();
  startPresenceStream();
  sendPresence(state.activeTab || "photo");
  setInterval(function () { sendPresence(); }, 10000);
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState !== "hidden") sendPresence();
    else sendPresenceLeave("idle");
  });
  window.addEventListener("pagehide", function () { sendPresenceLeave("offline"); });
  window.addEventListener("beforeunload", function () { sendPresenceLeave("offline"); });
})();
</script>
</body>
</html>`;
}
