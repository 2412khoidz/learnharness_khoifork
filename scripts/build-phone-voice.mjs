import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
const result = await build({
	absWorkingDir: root,
	entryPoints: ["components/phone-voice.ts"],
	outfile: "public/phone-voice.js",
	bundle: true,
	minify: true,
	format: "iife",
	platform: "browser",
	target: ["safari16", "chrome109"],
	define: { "process.env.NODE_ENV": '"production"' },
	metafile: true,
	plugins: [{
		name: "tree-shake-node-crypto",
		setup(builder) {
			// The core barrel also exposes server-only coverage helpers.
			builder.onResolve({ filter: /^node:crypto$/ }, () => ({ path: "node:crypto", external: true, sideEffects: false }));
		},
	}],
});
if (Object.values(result.metafile.outputs).some(output => output.imports.some(item => item.external))) {
	throw new Error("The mobile voice browser bundle has unresolved runtime imports.");
}
