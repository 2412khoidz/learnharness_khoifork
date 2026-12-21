import type {
  PluginBadgeProps,
  PluginFrontendContext,
  PluginProblemEditorHandle,
  PluginProblemEditorProps,
  PluginQuestionAnswerState,
  PluginQuestionEditorHandle,
  PluginQuestionEditorProps,
  PluginQuestionEditorKey,
} from "learnharness-plugin-api";
import { createListeningAudioPlayer } from "./audio-player.ts";
import { isListeningAnswerReady, type ListeningAnswer, type ListeningCueItem, type ListeningPayload } from "./contract.ts";
import { makeFirstLetterHint, type ListeningGradeResult } from "./grader.ts";
import { formatTimestamp } from "./vtt.ts";

type RecordedOutcome = { result: unknown } | { error: string };

const MODE_LABELS: Record<ListeningPayload["mode"], string> = {
  dictation: "Nghe chép",
  "gap-fill": "Điền từ",
  comprehension: "Nghe hiểu",
};

function readGradeResult(outcome: RecordedOutcome | undefined): ListeningGradeResult | null {
  if (!outcome || !("result" in outcome) || !outcome.result || typeof outcome.result !== "object") return null;
  const candidate = outcome.result as Partial<ListeningGradeResult>;
  if (typeof candidate.status !== "string" || typeof candidate.mode !== "string") return null;
  return candidate as ListeningGradeResult;
}

export function formatListeningBadge(outcome: Readonly<RecordedOutcome>): PluginBadgeProps | undefined {
  const grade = readGradeResult(outcome);
  if (!grade) return { text: "Đã nộp" };
  const pct = typeof grade.accuracy === "number" ? `${grade.accuracy}% · ` : "";
  if (grade.status === "passed") return { text: `${pct}Chính xác`, color: "var(--lh-success)" };
  if (grade.status === "partial") return { text: `${pct}Gần đúng`, color: "var(--lh-warning, #d97706)" };
  if (grade.status === "failed") return { text: `${pct}Cần nghe lại`, color: "var(--lh-error)" };
  return { text: "Đã nộp" };
}

function readAnswerState(state: PluginQuestionAnswerState): ListeningAnswer {
  if (state.status === "empty" || !state.value || typeof state.value !== "object" || Array.isArray(state.value)) {
    return {};
  }
  return { ...(state.value as ListeningAnswer) };
}

function createEditorImpl(
  container: HTMLElement,
  payload: ListeningPayload,
  initialAnswer: ListeningAnswer,
  initialActive: boolean,
  signal: AbortSignal,
  publishState: (state: PluginQuestionAnswerState) => void,
) {
  const doc = container.ownerDocument;
  const root = doc.createElement("div");
  root.className = "lh-listening-card";

  // Header chips: mode + focus points
  const headerBar = doc.createElement("div");
  headerBar.className = "lh-listening-card__tags";
  const modePill = doc.createElement("span");
  modePill.className = "lh-listening-pill lh-listening-pill--mode";
  modePill.textContent = MODE_LABELS[payload.mode] ?? payload.mode;
  headerBar.append(modePill);
  if (payload.focusPoints && payload.focusPoints.length > 0) {
    for (const point of payload.focusPoints.slice(0, 3)) {
      const tag = doc.createElement("span");
      tag.className = "lh-listening-pill";
      tag.textContent = point;
      headerBar.append(tag);
    }
  }
  root.append(headerBar);

  let currentAnswer: ListeningAnswer = {
    ...initialAnswer,
    replayCount: initialAnswer.replayCount ?? 0,
    playbackRate: initialAnswer.playbackRate ?? 1,
    usedHint: initialAnswer.usedHint ?? false,
  };
  let active = initialActive;
  let disposed = false;

  const emit = () => {
    if (disposed) return;
    const ready = isListeningAnswerReady(payload, currentAnswer);
    publishState(ready ? { status: "ready", value: { ...currentAnswer } } : { status: "unready", value: { ...currentAnswer } });
  };

  const playerHost = doc.createElement("div");
  root.append(playerHost);
  const player = createListeningAudioPlayer(playerHost, {
    audioPath: payload.audioPath,
    trackTitle: payload.trackTitle,
    startSec: payload.startSec,
    endSec: payload.endSec,
    preloadActive: true,
    signal,
    onTelemetry(telemetry) {
      currentAnswer = {
        ...currentAnswer,
        replayCount: Math.max(currentAnswer.replayCount ?? 0, telemetry.replayCount),
        playbackRate: telemetry.playbackRate,
      };
      emit();
    },
  });

  const answerHost = doc.createElement("div");
  answerHost.className = "lh-listening-answer";
  root.append(answerHost);
  container.append(root);

  let focusTarget: HTMLElement | null = null;
  let textareaEl: HTMLTextAreaElement | null = null;
  const blankInputs: HTMLInputElement[] = [];
  const choiceButtons: HTMLButtonElement[] = [];
  let hintVisible = Boolean(currentAnswer.usedHint);

  const syncDisabled = () => {
    if (textareaEl) textareaEl.disabled = !active;
    for (const input of blankInputs) input.disabled = !active;
    for (const btn of choiceButtons) btn.disabled = !active;
  };

  if (payload.mode === "gap-fill" && payload.gapTemplate && payload.expectedBlanks) {
    const hintRow = doc.createElement("div");
    hintRow.className = "lh-listening-hint-row";
    const hintBtn = doc.createElement("button");
    hintBtn.type = "button";
    hintBtn.className = "lh-listening-link-btn";
    hintBtn.textContent = hintVisible ? "Ẩn gợi ý chữ đầu" : "💡 Gợi ý chữ đầu";
    hintRow.append(hintBtn);
    answerHost.append(hintRow);

    const templateBox = doc.createElement("div");
    templateBox.className = "lh-listening-gap-box";
    const parts = payload.gapTemplate.split("___");
    const blanks = Array.isArray(currentAnswer.blanks)
      ? [...currentAnswer.blanks]
      : new Array<string>(payload.expectedBlanks.length).fill("");
    while (blanks.length < payload.expectedBlanks.length) blanks.push("");
    currentAnswer.blanks = blanks;

    const applyHintPlaceholders = () => {
      blankInputs.forEach((input, idx) => {
        const expected = payload.expectedBlanks?.[idx] ?? "";
        input.placeholder = hintVisible ? makeFirstLetterHint(expected) : `(${idx + 1})`;
      });
      hintBtn.textContent = hintVisible ? "Ẩn gợi ý chữ đầu" : "💡 Gợi ý chữ đầu";
    };

    parts.forEach((segment, idx) => {
      if (segment) {
        const span = doc.createElement("span");
        span.textContent = segment;
        templateBox.append(span);
      }
      if (idx < parts.length - 1) {
        const input = doc.createElement("input");
        input.type = "text";
        input.className = "lh-listening-gap-input";
        input.autocomplete = "off";
        input.spellcheck = false;
        input.value = blanks[idx] ?? "";
        const expectedLen = (payload.expectedBlanks?.[idx] ?? "").length;
        input.style.width = `${Math.max(7, Math.min(24, expectedLen + 3))}ch`;
        input.setAttribute("aria-label", `Blank ${idx + 1}`);
        input.addEventListener("input", () => {
          const nextBlanks = [...(currentAnswer.blanks ?? [])];
          nextBlanks[idx] = input.value;
          currentAnswer = { ...currentAnswer, blanks: nextBlanks };
          emit();
        });
        blankInputs.push(input);
        templateBox.append(input);
      }
    });

    hintBtn.addEventListener("click", () => {
      hintVisible = !hintVisible;
      if (hintVisible) currentAnswer = { ...currentAnswer, usedHint: true };
      applyHintPlaceholders();
      emit();
    });
    applyHintPlaceholders();
    answerHost.append(templateBox);
    focusTarget = blankInputs[0] ?? null;
  } else if (payload.mode === "comprehension" && Array.isArray(payload.choices) && payload.choices.length > 0) {
    const list = doc.createElement("div");
    list.className = "lh-listening-choices";
    list.setAttribute("role", "radiogroup");
    const letters = ["A", "B", "C", "D", "E", "F"];
    payload.choices.forEach((choiceText, idx) => {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = currentAnswer.choiceIndex === idx ? "lh-listening-choice is-selected" : "lh-listening-choice";
      btn.setAttribute("role", "radio");
      btn.setAttribute("aria-checked", currentAnswer.choiceIndex === idx ? "true" : "false");

      const keyBadge = doc.createElement("span");
      keyBadge.className = "lh-listening-choice__key";
      keyBadge.textContent = letters[idx] ?? String(idx + 1);
      const label = doc.createElement("span");
      label.className = "lh-listening-choice__text";
      label.textContent = choiceText;
      btn.append(keyBadge, label);

      btn.addEventListener("click", () => {
        if (!active) return;
        currentAnswer = { ...currentAnswer, choiceIndex: idx };
        choiceButtons.forEach((b, i) => {
          b.classList.toggle("is-selected", i === idx);
          b.setAttribute("aria-checked", i === idx ? "true" : "false");
        });
        emit();
      });
      choiceButtons.push(btn);
      list.append(btn);
    });
    answerHost.append(list);
    focusTarget = choiceButtons[0] ?? null;
  } else {
    // Dictation or open-ended comprehension
    if (payload.mode === "dictation") {
      const hintRow = doc.createElement("div");
      hintRow.className = "lh-listening-hint-row";
      const hintBtn = doc.createElement("button");
      hintBtn.type = "button";
      hintBtn.className = "lh-listening-link-btn";
      hintBtn.textContent = hintVisible ? "Ẩn gợi ý chữ đầu" : "💡 Gợi ý chữ đầu";
      const hintText = doc.createElement("div");
      hintText.className = "lh-listening-hint-box";
      hintText.textContent = makeFirstLetterHint(payload.transcript);
      hintText.hidden = !hintVisible;
      hintBtn.addEventListener("click", () => {
        hintVisible = !hintVisible;
        if (hintVisible) currentAnswer = { ...currentAnswer, usedHint: true };
        hintText.hidden = !hintVisible;
        hintBtn.textContent = hintVisible ? "Ẩn gợi ý chữ đầu" : "💡 Gợi ý chữ đầu";
        emit();
      });
      hintRow.append(hintBtn);
      answerHost.append(hintRow, hintText);
    }

    const textarea = doc.createElement("textarea");
    textarea.className = "lh-listening-textarea";
    textarea.rows = payload.mode === "dictation" ? 3 : 2;
    textarea.spellcheck = false;
    textarea.value = currentAnswer.text ?? "";
    textarea.placeholder = payload.mode === "dictation"
      ? "Nghe đoạn audio ở trên rồi gõ lại nguyên văn những gì bạn nghe được..."
      : "Nghe đoạn audio ở trên rồi nhập câu trả lời của bạn...";
    textarea.setAttribute("aria-label", payload.mode === "dictation" ? "Dictation answer" : "Listening comprehension answer");
    textarea.addEventListener("input", () => {
      currentAnswer = { ...currentAnswer, text: textarea.value };
      emit();
    });
    textareaEl = textarea;
    answerHost.append(textarea);
    focusTarget = textarea;
  }

  syncDisabled();

  return {
    updateState(nextState: PluginQuestionAnswerState, nextActive: boolean) {
      if (disposed) return;
      active = nextActive;
      syncDisabled();
      const parsed = readAnswerState(nextState);
      if (textareaEl && typeof parsed.text === "string" && parsed.text !== textareaEl.value) {
        textareaEl.value = parsed.text;
        currentAnswer = { ...currentAnswer, text: parsed.text };
      }
      if (blankInputs.length && Array.isArray(parsed.blanks)) {
        blankInputs.forEach((input, idx) => {
          const val = parsed.blanks?.[idx] ?? "";
          if (val !== input.value) input.value = val;
        });
        currentAnswer = { ...currentAnswer, blanks: [...parsed.blanks] };
      }
      if (choiceButtons.length && typeof parsed.choiceIndex === "number" && parsed.choiceIndex !== currentAnswer.choiceIndex) {
        currentAnswer = { ...currentAnswer, choiceIndex: parsed.choiceIndex };
        choiceButtons.forEach((b, i) => {
          b.classList.toggle("is-selected", i === parsed.choiceIndex);
          b.setAttribute("aria-checked", i === parsed.choiceIndex ? "true" : "false");
        });
      }
    },
    focus() {
      focusTarget?.focus();
    },
    handleKeyDown(key: PluginQuestionEditorKey): "handled" | "pass" {
      if (key === "Enter" && blankInputs.length > 0) {
        const focusedIdx = blankInputs.findIndex(el => el === doc.activeElement);
        if (focusedIdx >= 0 && focusedIdx < blankInputs.length - 1) {
          blankInputs[focusedIdx + 1]?.focus();
          return "handled";
        }
      }
      return "pass";
    },
    appendTranscript(text: string) {
      if (!textareaEl || !text.trim()) return;
      const joined = textareaEl.value.trim() ? `${textareaEl.value.trim()} ${text.trim()}` : text.trim();
      textareaEl.value = joined;
      currentAnswer = { ...currentAnswer, text: joined };
      emit();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      player.dispose();
      root.remove();
    },
  };
}

export function mountListeningQuestionEditor(
  container: HTMLElement,
  props: PluginQuestionEditorProps<ListeningPayload>,
): PluginQuestionEditorHandle {
  const payload = props.input.payload;
  const ctrl = createEditorImpl(container, payload, readAnswerState(props.answer), props.active, props.signal, props.onChange);
  return {
    update(next) { ctrl.updateState(next.answer, next.active); },
    focus() { ctrl.focus(); },
    handleKeyDown(key) { return ctrl.handleKeyDown(key); },
    appendTranscript(text) { ctrl.appendTranscript(text); },
    dispose() { ctrl.dispose(); },
  };
}

export function mountListeningProblemEditor(
  container: HTMLElement,
  props: PluginProblemEditorProps<ListeningPayload>,
): PluginProblemEditorHandle {
  const payload = props.input.payload;
  const ctrl = createEditorImpl(container, payload, readAnswerState(props.submission), props.active, props.signal, props.onChange);
  return {
    update(next) { ctrl.updateState(next.submission, next.active); },
    focus() { ctrl.focus(); },
    handleKeyDown(key) { return ctrl.handleKeyDown(key); },
    appendTranscript(text) { ctrl.appendTranscript(text); },
    dispose() { ctrl.dispose(); },
  };
}

export function mountListeningAnsweredView(
  container: HTMLElement,
  ui: Pick<PluginFrontendContext["ui"], "mountMarkdown">,
  options: {
    questionMarkdown?: string;
    payload: ListeningPayload;
    answer: ListeningAnswer;
    outcome?: RecordedOutcome;
    loadCues?: (args: { audioPath: string; startSec: number; endSec: number }) => Promise<ListeningCueItem[]>;
    signal: AbortSignal;
  },
): () => void {
  if (options.signal.aborted) return () => {};
  const doc = container.ownerDocument;
  const root = doc.createElement("div");
  root.className = "lh-listening-answered";
  let mdHandle: { dispose(): void } | undefined;

  if (options.questionMarkdown) {
    const promptWrap = doc.createElement("div");
    promptWrap.className = "lh-listening-answered__prompt";
    root.append(promptWrap);
    mdHandle = ui.mountMarkdown(promptWrap, { text: options.questionMarkdown }, { signal: options.signal });
  }

  const playerWrap = doc.createElement("div");
  root.append(playerWrap);
  const cueRows: Array<{ el: HTMLButtonElement; startSec: number; endSec: number }> = [];

  const player = createListeningAudioPlayer(playerWrap, {
    audioPath: options.payload.audioPath,
    trackTitle: options.payload.trackTitle,
    startSec: options.payload.startSec,
    endSec: options.payload.endSec,
    compact: true,
    signal: options.signal,
    onTimeUpdate(sec) {
      for (const row of cueRows) {
        row.el.classList.toggle("is-playing", sec >= row.startSec - 0.05 && sec <= row.endSec + 0.05);
      }
    },
  });

  // Quick review buttons (slow 0.75x + evidence clip if provided)
  const quickBar = doc.createElement("div");
  quickBar.className = "lh-listening-quickbar";
  const slowBtn = doc.createElement("button");
  slowBtn.type = "button";
  slowBtn.className = "lh-listening-btn";
  slowBtn.textContent = "🐢 Nghe lại chậm 0.75×";
  slowBtn.addEventListener("click", () => {
    player.playRange(options.payload.startSec, options.payload.endSec, 0.75);
  });
  quickBar.append(slowBtn);

  if (
    typeof options.payload.evidenceStartSec === "number" &&
    typeof options.payload.evidenceEndSec === "number" &&
    options.payload.evidenceEndSec > options.payload.evidenceStartSec
  ) {
    const evBtn = doc.createElement("button");
    evBtn.type = "button";
    evBtn.className = "lh-listening-btn lh-listening-btn--accent";
    evBtn.textContent = `🎯 Nghe đoạn đáp án (${formatTimestamp(options.payload.evidenceStartSec)}–${formatTimestamp(options.payload.evidenceEndSec)})`;
    evBtn.addEventListener("click", () => {
      player.playRange(options.payload.evidenceStartSec!, options.payload.evidenceEndSec!, 0.85);
    });
    quickBar.append(evBtn);
  }
  root.append(quickBar);

  // Local grading visual diff
  const grade = readGradeResult(options.outcome);
  const diffBox = doc.createElement("div");
  diffBox.className = "lh-listening-diff";

  if (grade && grade.mode === "dictation" && Array.isArray(grade.tokens)) {
    const label = doc.createElement("div");
    label.className = "lh-listening-section-label";
    label.textContent = "Kết quả đối chiếu từng từ";
    diffBox.append(label);

    const flow = doc.createElement("div");
    flow.className = "lh-listening-diff__flow";
    for (const token of grade.tokens) {
      const span = doc.createElement("span");
      if (token.kind === "match") {
        span.className = "lh-listening-tok lh-listening-tok--ok";
        span.textContent = token.expected ?? token.actual ?? "";
      } else if (token.kind === "substituted") {
        span.className = "lh-listening-tok lh-listening-tok--sub";
        const wrong = doc.createElement("del");
        wrong.textContent = token.actual ?? "";
        const right = doc.createElement("strong");
        right.textContent = ` ${token.expected ?? ""}`;
        span.append(wrong, right);
      } else if (token.kind === "missed") {
        span.className = "lh-listening-tok lh-listening-tok--miss";
        span.textContent = token.expected ?? "";
        span.title = "Từ bị nghe thiếu";
      } else {
        span.className = "lh-listening-tok lh-listening-tok--ins";
        const extra = doc.createElement("del");
        extra.textContent = token.actual ?? "";
        span.append(extra);
        span.title = "Từ nghe thừa";
      }
      flow.append(span, doc.createTextNode(" "));
    }
    diffBox.append(flow);
  } else if (grade && grade.mode === "gap-fill" && Array.isArray(grade.blankResults) && options.payload.gapTemplate) {
    const label = doc.createElement("div");
    label.className = "lh-listening-section-label";
    label.textContent = "Kết quả điền từ";
    diffBox.append(label);

    const filled = doc.createElement("div");
    filled.className = "lh-listening-gap-result";
    const parts = options.payload.gapTemplate.split("___");
    parts.forEach((segment, idx) => {
      if (segment) filled.append(doc.createTextNode(segment));
      if (idx < parts.length - 1) {
        const res = grade.blankResults?.[idx];
        const chip = doc.createElement("span");
        if (res?.correct) {
          chip.className = "lh-listening-tok lh-listening-tok--ok";
          chip.textContent = res.actual || res.expected;
        } else if (res) {
          chip.className = "lh-listening-tok lh-listening-tok--sub";
          if (res.actual) {
            const del = doc.createElement("del");
            del.textContent = res.actual;
            const ok = doc.createElement("strong");
            ok.textContent = ` → ${res.expected}`;
            chip.append(del, ok);
          } else {
            chip.textContent = `[thiếu: ${res.expected}]`;
          }
        }
        filled.append(chip);
      }
    });
    diffBox.append(filled);
  } else if (grade && grade.mode === "comprehension") {
    const label = doc.createElement("div");
    label.className = "lh-listening-section-label";
    label.textContent = "Câu trả lời của bạn";
    const ansLine = doc.createElement("div");
    ansLine.className = "lh-listening-comp-answer";
    ansLine.textContent = grade.submittedText || options.answer.text || "(không có)";
    diffBox.append(label, ansLine);
    if (grade.expectedAnswer && grade.status !== "passed") {
      const expLine = doc.createElement("div");
      expLine.className = "lh-listening-comp-expected";
      expLine.textContent = `Đáp án đúng: ${grade.expectedAnswer}`;
      diffBox.append(expLine);
    }
  } else if (options.answer.text) {
    const ansLine = doc.createElement("div");
    ansLine.className = "lh-listening-comp-answer";
    ansLine.textContent = options.answer.text;
    diffBox.append(ansLine);
  }

  if (grade) {
    const meta = doc.createElement("div");
    meta.className = "lh-listening-diff__meta";
    meta.textContent = grade.summary;
    diffBox.append(meta);
  }
  root.append(diffBox);

  // Revealed Transcript section with clickable cues!
  const transcriptBox = doc.createElement("details");
  transcriptBox.className = "lh-listening-transcript";
  transcriptBox.open = true;
  const summary = doc.createElement("summary");
  summary.textContent = "Lời thoại gốc (bấm vào từng câu để nghe lại)";
  transcriptBox.append(summary);

  const renderCueList = (cues: readonly ListeningCueItem[]): HTMLElement => {
    cueRows.length = 0;
    const cueList = doc.createElement("div");
    cueList.className = "lh-listening-cue-list";
    for (const cue of cues) {
      const btn = doc.createElement("button");
      btn.type = "button";
      const isEvidence =
        typeof options.payload.evidenceStartSec === "number" &&
        typeof options.payload.evidenceEndSec === "number" &&
        cue.endSec > options.payload.evidenceStartSec &&
        cue.startSec < options.payload.evidenceEndSec;
      btn.className = isEvidence ? "lh-listening-cue is-evidence" : "lh-listening-cue";
      const ts = doc.createElement("span");
      ts.className = "lh-listening-cue__time";
      ts.textContent = formatTimestamp(cue.startSec);
      const body = doc.createElement("span");
      body.className = "lh-listening-cue__text";
      body.textContent = cue.speaker ? `${cue.speaker}: ${cue.text}` : cue.text;
      btn.append(ts, body);
      btn.addEventListener("click", () => {
        player.playRange(cue.startSec, cue.endSec);
      });
      cueRows.push({ el: btn, startSec: cue.startSec, endSec: cue.endSec });
      cueList.append(btn);
    }
    return cueList;
  };

  let disposed = false;
  const cues = options.payload.cues;
  if (Array.isArray(cues) && cues.length > 0) {
    transcriptBox.append(renderCueList(cues));
  } else {
    const p = doc.createElement("p");
    p.className = "lh-listening-transcript__plain";
    p.textContent = options.payload.transcript;
    transcriptBox.append(p);
    if (options.loadCues) {
      void options.loadCues({
        audioPath: options.payload.audioPath,
        startSec: options.payload.startSec,
        endSec: options.payload.endSec,
      }).then((loaded) => {
        if (disposed || options.signal.aborted || !Array.isArray(loaded) || loaded.length === 0) return;
        p.replaceWith(renderCueList(loaded));
      }).catch(() => {});
    }
  }
  root.append(transcriptBox);
  container.append(root);

  return () => {
    disposed = true;
    mdHandle?.dispose();
    player.dispose();
    root.remove();
  };
}
