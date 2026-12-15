import test from "node:test";
import assert from "node:assert/strict";
import { prepareTexSource } from "../src/tex-source.ts";

const body = String.raw`\begin{document}\begin{tikzpicture}\node {$F_{\text{applied}}$};\end{tikzpicture}\end{document}`;
const amsmath = String.raw`\usepackage{amsmath}`;

test("compilation supplies amsmath after authored packages, preserving original source and package options", () => {
  for (const preamble of ["", String.raw`\usepackage{tikz}`, String.raw`\usepackage[fleqn]{amsmath}`, String.raw`\usepackage{tikz,amsmath}`, String.raw`\usepackage{mathtools}`]) {
    const source = preamble + "\n" + body;
    assert.equal(prepareTexSource(source), preamble + "\n" + amsmath + body);
    assert.equal(source, preamble + "\n" + body);
  }
});

test("redundant standalone/article class and legacy style declarations are blanked only in the compilation preamble", () => {
  for (const declaration of [String.raw`\documentclass{standalone}`, String.raw`\documentclass[12pt]{article}`, String.raw`\documentclass{article}[2020/01/01]`, String.raw`\documentstyle[tikz]{article}`,
    "\\documentclass % wrapper\n [key={]}] % options\r\n {standalone}"]) {
    const source = declaration + "\n" + body;
    assert.equal(prepareTexSource(source), declaration.replace(/[^\r\n]/g, " ") + "\n" + amsmath + body);
    assert.equal(prepareTexSource(source).split(/\r\n|[\r\n]/).length, source.split(/\r\n|[\r\n]/).length);
  }
  const source = String.raw`\documentclass{standalone}\documentstyle{article}` + body;
  assert.equal(prepareTexSource(source), " ".repeat(source.length - body.length) + amsmath + body);
});

test("comments, escaped commands, grouped macro bodies and the actual document body are not rewritten", () => {
  const preamble = String.raw`% \documentclass{article} \begin{document}
\newcommand{\sample}{\documentclass{book}\begin{document}}
\newcommand{\example}[1][\documentclass{book}\begin{document}]{#1}
\renewcommand*\documentclass[1]{#1}
\\documentclass{report}
\usepackage{tikz} % \documentstyle{article}
`;
  const document = String.raw`\begin{document}\verb|\documentclass{article}|\end{document}`;
  assert.equal(prepareTexSource(preamble + document), preamble + amsmath + document);
  const commented = "% no document\n% \\begin{document}\n";
  assert.equal(prepareTexSource(commented), commented);
  const escapedPercent = String.raw`\%` + body;
  assert.equal(prepareTexSource(escapedPercent), String.raw`\%` + amsmath + body);
});

test("malformed declarations and token-changing primitives are left for honest TeX diagnostics", () => {
  for (const source of [String.raw`\documentclass[12pt{article}` + body, String.raw`\documentclass{article` + body,
    String.raw`\catcode` + body, String.raw`\def\wrapper{\documentclass{article}}` + body,
    String.raw`\let\wrapper\documentclass{article}` + body, String.raw`\string\documentclass{article}` + body,
    String.raw`\begin{verbatim}\documentclass{article}` + body, "{" + body]) {
    assert.equal(prepareTexSource(source), source);
  }
});

test("Vietnamese and math Unicode symbols normalize for OT1 TeX while keeping lines and comments intact", () => {
  const source = [
    "% Đỉnh dễ sót",
    String.raw`\usepackage{tikz}`,
    String.raw`\begin{document}`,
    String.raw`\begin{tikzpicture}`,
    String.raw`\node at (8,6) {$\mathbf{(8,6)}$ (dễ sót)};`,
    String.raw`\node at (0,0) {Đỉnh khả thi · x₁ ≤ 14, α → ∞, 2²};`,
    String.raw`\end{tikzpicture}`,
    String.raw`\end{document}`,
  ].join("\n");
  const prepared = prepareTexSource(source);
  assert.equal(prepared.split("\n").length, source.split("\n").length);
  assert.ok(prepared.startsWith("% Đỉnh dễ sót\n"));
  assert.ok(prepared.includes("(de sot)"));
  assert.ok(prepared.includes("Dinh kha thi"));
  assert.ok(prepared.includes(String.raw`\ensuremath{\le}`));
  assert.ok(prepared.includes(String.raw`\ensuremath{\alpha}`));
  assert.ok(prepared.includes(String.raw`\ensuremath{\to}`));
  assert.ok(prepared.includes(String.raw`\ensuremath{\infty}`));
  assert.ok(prepared.includes(String.raw`\ensuremath{_1}`));
  assert.ok(prepared.includes(String.raw`\ensuremath{^2}`));
});

test("compiles the linear-programming TikZ diagram containing Vietnamese and Unicode labels to SVG", async () => {
  const source = String.raw`\usepackage{tikz}
\usepackage{amsmath}
\begin{document}
\begin{tikzpicture}[xscale=0.36, yscale=0.46, >=stealth]
  % Feasible region
  \fill[blue!12] (0,0) -- (14,0) -- (14,2) -- (8,6) -- (0,8) -- cycle;
  % Axes
  \draw[->] (-0.8,0) -- (19.5,0) node[right] {$x_1$};
  \draw[->] (0,-0.8) -- (0,11.5) node[above] {$x_2$};
  % Constraint lines
  \draw[thick, blue!70!black] (0,8) -- (18,3.5) node[right, font=\footnotesize] {$x_1+4x_2=32$};
  \draw[thick, teal!75!black] (2,10) -- (17,0) node[below, font=\footnotesize] {$2x_1+3x_2=34$};
  \draw[thick, orange!85!black] (14,0) -- (14,10.2) node[above, font=\footnotesize] {$x_1=14$};
  % Polygon boundary
  \draw[very thick, blue!80!black] (0,0) -- (14,0) -- (14,2) -- (8,6) -- (0,8) -- cycle;
  % Vertices
  \foreach \x/\y/\pos/\lbl in {
    0/0/below left/{$(0,0)$},
    14/0/below/{$(14,0)$},
    14/2/right/{$(14,2)$},
    0/8/left/{$(0,8)$}
  }{
    \fill[blue!80!black] (\x,\y) circle (4.5pt);
    \node[\pos, font=\footnotesize] at (\x,\y) {\lbl};
  }
  % Highlight missed vertex (8,6)
  \fill[red!80!black] (8,6) circle (5.5pt);
  \node[above right, red!80!black, font=\footnotesize] at (8,6) {$\mathbf{(8,6)}$ (dễ sót)};
\end{tikzpicture}
\end{document}`;
  const tikz = (await import("isomorphic-tikzjax")) as unknown as {
    NodeResourceLoader: new () => unknown;
    tex(src: string, options: { showConsole: boolean }, loader: unknown): Promise<Uint8Array>;
    dvi2svg(dvi: Uint8Array, options: { disableSanitize: boolean; embedFontCss: boolean }): Promise<string>;
  };
  const loader = new tikz.NodeResourceLoader();
  const dvi = await tikz.tex(prepareTexSource(source), { showConsole: false }, loader);
  const svg = await tikz.dvi2svg(dvi, { disableSanitize: true, embedFontCss: false });
  assert.ok(svg.includes("<svg"));
  assert.ok(svg.length > 500);
});
