"use client";

import { useEffect, useRef, useState } from "react";
import { AudioLinesIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { MenuShell } from "@/components/menu-shell";
import type { VoiceLessonMode } from "@/src/core";
import { VoiceLessonSession, type LessonFrame, type SpokenTurn, type VoiceLessonView } from "./voice-lesson-session";

const statuses = {
	connecting: "Đang mở mic…",
	listening: "Đang nghe",
	processing: "Đang xử lý…",
	"preparing-speech": "Đang chuẩn bị giọng đọc…",
	speaking: "AI đang nói…",
	done: "Đã kết thúc",
	error: "Đã dừng",
};

type VoiceSubmit = (mode: VoiceLessonMode, turn: SpokenTurn, frame: LessonFrame, signal: AbortSignal) => Promise<LessonFrame>;

export function VoiceLessonControls({ disabled, frame, submit, onActiveChange }: {
	disabled: boolean;
	frame: () => LessonFrame;
	submit: VoiceSubmit;
	onActiveChange: (active: boolean) => void;
}) {
	const [view, setView] = useState<VoiceLessonView>();
	const [mode, setMode] = useState<VoiceLessonMode>();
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
		setMode(undefined);
	}

	function start(choice: VoiceLessonMode) {
		if (disabled || active.current) return;
		setOpen(false);
		const lesson = new VoiceLessonSession(choice, () => current.current.frame(),
			(turn, snapshot, signal) => current.current.submit(choice, turn, snapshot, signal),
			next => {
				if (active.current !== lesson) return;
				setView(next);
				if (next.phase === "error") {
					active.current = null;
					current.current.onActiveChange(false);
				}
			},
		);
		active.current = lesson;
		setMode(choice);
		current.current.onActiveChange(true);
		void lesson.start();
	}

	return <div className="lh-no-drag flex shrink-0 items-center gap-1" lang="vi">
		{view && view.phase !== "error" ? <>
			<span role="status" className="text-xs text-muted-foreground">{statuses[view.phase]}</span>
			{view.phase === "listening" && <Button type="button" size="sm" variant="ghost" onClick={() => active.current?.finishTurn()}>Nói xong</Button>}
			<Button type="button" size="sm" variant="outline" onClick={stop}>Dừng học</Button>
		</> : <>
			<Button ref={anchor} type="button" size="sm" variant="outline" disabled={disabled} aria-label="Học bằng giọng nói"
				aria-expanded={open && !disabled} onClick={() => setOpen(value => !value)}>
				<AudioLinesIcon className="size-4" /> <span className="hidden sm:inline">Học bằng giọng nói</span>
			</Button>
			{open && !disabled && <MenuShell anchorRef={anchor} testid="voice-lesson-menu" preferredSide="down" align="right"
				onClose={reason => { setOpen(false); if (reason === "escape") anchor.current?.focus(); return "closed"; }}
				menuClass="flex flex-col gap-1 rounded-lg border bg-popover p-1.5 shadow-xl">
				<Button type="button" variant="ghost" onClick={() => start("session")}>Model của phiên + giọng Gemini</Button>
				<Button type="button" variant="ghost" onClick={() => start("gemini")}>Gemini 4 Live trực tiếp</Button>
			</MenuShell>}
			{view?.error && <span role="alert" className="max-w-52 text-xs text-destructive">{view.error}</span>}
			{view?.error && mode && <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={() => start(mode)}>Thử lại</Button>}
		</>}
	</div>;
}
