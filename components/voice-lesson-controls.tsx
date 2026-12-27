"use client";

import { useEffect, useRef, useState } from "react";
import { AudioLinesIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { MenuShell } from "@/components/menu-shell";
import type { VoiceLessonLanguage, VoiceLessonMode } from "@/src/core";
import { VoiceLessonSession, type LessonFrame, type SpokenTurn, type VoiceLessonView } from "./voice-lesson-session";

const statuses = {
	connecting: "Đang mở mic…",
	listening: "Đang nghe",
	processing: "Đang xử lý…",
	"preparing-speech": "Đang chuẩn bị giọng đọc…",
	speaking: "Gia sư đang nói…",
	done: "Đã kết thúc",
	error: "Đã dừng",
};

type VoiceSubmit = (mode: VoiceLessonMode, turn: SpokenTurn, frame: LessonFrame, signal: AbortSignal) => Promise<LessonFrame>;

interface VoicePreset {
	mode: VoiceLessonMode;
	language: VoiceLessonLanguage;
	manualTurn?: boolean;
}

export function VoiceLessonControls({ disabled, frame, submit, onActiveChange }: {
	disabled: boolean;
	frame: () => LessonFrame;
	submit: VoiceSubmit;
	onActiveChange: (active: boolean) => void;
}) {
	const [view, setView] = useState<VoiceLessonView>();
	const [preset, setPreset] = useState<VoicePreset>();
	const [open, setOpen] = useState(false);
	const anchor = useRef<HTMLButtonElement>(null);
	const active = useRef<VoiceLessonSession | null>(null);
	const current = useRef({ frame, submit, onActiveChange });
	current.current = { frame, submit, onActiveChange };
	useEffect(() => () => active.current?.dispose(), []);

	function stop() {
		active.current?.dispose();
		active.current = null;
		current.current.onActiveChange(false);
		setView(undefined);
		setPreset(undefined);
	}

	function start(nextPreset: VoicePreset) {
		if (disabled || active.current) return;
		setOpen(false);
		const lesson = new VoiceLessonSession(
			nextPreset.mode,
			() => current.current.frame(),
			(turn, snapshot, signal) => current.current.submit(nextPreset.mode, turn, snapshot, signal),
			next => {
				if (active.current !== lesson) return;
				setView(next);
				if (next.phase === "error") {
					active.current = null;
					current.current.onActiveChange(false);
				}
			},
			undefined,
			false,
			undefined,
			{ language: nextPreset.language, manualTurn: nextPreset.manualTurn },
		);
		active.current = lesson;
		setPreset(nextPreset);
		current.current.onActiveChange(true);
		void lesson.start();
	}

	return <div className="lh-no-drag flex shrink-0 items-center gap-1" lang="vi">
		{view && view.phase !== "error" ? <>
			<span role="status" className="max-w-52 truncate text-xs text-muted-foreground">
				{view.phase === "listening" && view.liveCaption ? view.liveCaption : statuses[view.phase]}
			</span>
			{view.phase === "listening" && (
				<Button type="button" size="sm" variant="secondary" onClick={() => active.current?.finishTurn()}>
					Nói xong
				</Button>
			)}
			<Button type="button" size="sm" variant="outline" onClick={stop}>Dừng học</Button>
		</> : <>
			<Button ref={anchor} type="button" size="sm" variant="outline" disabled={disabled} aria-label="Học bằng giọng nói"
				aria-expanded={open && !disabled} onClick={() => setOpen(value => !value)}>
				<AudioLinesIcon className="size-4" /> <span className="hidden sm:inline">Học bằng giọng nói</span>
			</Button>
			{open && !disabled && <MenuShell anchorRef={anchor} testid="voice-lesson-menu" preferredSide="down" align="right"
				onClose={reason => { setOpen(false); if (reason === "escape") anchor.current?.focus(); return "closed"; }}
				menuClass="flex min-w-72 flex-col gap-1 rounded-lg border bg-popover p-1.5 shadow-xl">
				<div className="px-2 pt-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
					Học đúng luồng phiên (Agent chấm &amp; ra bài)
				</div>
				<Button type="button" variant="ghost" className="justify-start text-left" onClick={() => start({ mode: "session", language: "vi" })}>
					Model của phiên + giọng Gemini (Tiếng Việt)
				</Button>
				<Button type="button" variant="ghost" className="justify-start text-left" onClick={() => start({ mode: "session", language: "en", manualTurn: true })}>
					Model của phiên + giọng Gemini (English)
				</Button>
				<div className="my-1 border-t border-border" />
				<div className="px-2 pt-0.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
					Trò chuyện nhanh theo bài đang mở (Gemini Live)
				</div>
				<Button type="button" variant="ghost" className="justify-start text-left" onClick={() => start({ mode: "gemini", language: "bilingual", manualTurn: true })}>
					Gia sư Live song ngữ (Luyện nói &amp; sửa phát âm)
				</Button>
				<Button type="button" variant="ghost" className="justify-start text-left" onClick={() => start({ mode: "gemini", language: "vi" })}>
					Gia sư Live trực tiếp (Tiếng Việt)
				</Button>
			</MenuShell>}
			{view?.error && <span role="alert" className="max-w-52 text-xs text-destructive">{view.error}</span>}
			{view?.error && preset && <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={() => start(preset)}>Thử lại</Button>}
		</>}
	</div>;
}
