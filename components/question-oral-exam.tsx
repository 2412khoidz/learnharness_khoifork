"use client";

import { useEffect, useRef, useState } from "react";
import { MicIcon } from "lucide-react";
import type { OralQuestionAnswer, OralQuestionSource } from "@/src/core";
import { Button } from "@/components/ui/button";
import { Hint } from "@/components/ui/hint";
import { OralExamSession, type OralExamView } from "./oral-exam-session";

export function QuestionOralExam({ source, disabled, onAnswer }: {
	source: () => OralQuestionSource;
	disabled: boolean;
	onAnswer: (answer: OralQuestionAnswer) => void;
}) {
	const session = useRef<OralExamSession | null>(null);
	const [view, setView] = useState<OralExamView>();
	useEffect(() => () => session.current?.dispose(), []);

	function stop() {
		session.current?.dispose();
		session.current = null;
		setView(undefined);
	}

	function start() {
		if (disabled || (session.current && view?.stage !== "done" && view?.stage !== "error")) return;
		session.current?.dispose();
		const attempt = new OralExamSession("", setView, { source: source(), onAnswer });
		session.current = attempt;
		void attempt.start();
	}

	if (!view || view.stage === "done") {
		return <span className="flex items-center gap-1.5">
			<Hint label="Ôn vấn đáp từ đây">
				<Button type="button" size="icon-sm" variant="ghost" aria-label="Ôn vấn đáp từ đây" disabled={disabled} onClick={start}>
					<MicIcon className="size-4" />
				</Button>
			</Hint>
			{view?.questionEndedBy === "learner" && <span role="status" className="text-xs text-muted-foreground">Đã dừng sớm. Chưa có câu trả lời để chấm.</span>}
		</span>;
	}

	if (view.stage === "error") return (
		<span lang="vi" className="flex flex-wrap items-center gap-1">
			<span role="alert" className="text-xs text-destructive">{view.error}</span>
			{view.canSubmitPartial && <Button type="button" size="sm" variant="outline" onClick={() => session.current?.endQuestionEarly()}>Kết thúc sớm và chấm phần đã làm</Button>}
			<Button type="button" size="sm" variant="ghost" onClick={start}>Thử lại</Button>
		</span>
	);

	const answering = view.questionStep === "answering";
	const status = view.questionEndedBy === "learner" ? "Bạn đã kết thúc sớm. Đang nộp phần đã trả lời…"
		: view.questionStep === "closing" ? "Giám khảo đã chốt bài. Đang nộp…"
		: view.questionPaused ? "Đã tạm dừng mic."
		: view.questionStep === "reading" ? "Giám khảo đang đọc câu gốc…"
		: view.questionStep === "processing" ? view.speaking ? "Giám khảo đang hỏi xoáy…" : "Đang xử lý lời bạn nói…"
		: answering ? view.followUpNumber ? `Đang nghe câu trả lời hỏi xoáy ${view.followUpNumber}` : "Đang nghe câu trả lời"
		: "Đang kết nối Gemini Live…";
	return (
		<span lang="vi" className="flex flex-wrap items-center gap-1.5">
			<span role="status" className="text-xs text-muted-foreground">{status}</span>
			{answering && !view.questionEndedBy && <>
				{!view.questionPaused && <Button type="button" size="sm" variant="secondary" onClick={() => session.current?.finish()}>Nói xong</Button>}
				<Button type="button" size="sm" variant="ghost" onClick={() => session.current?.toggleQuestionPause()}>
					{view.questionPaused ? "Tiếp tục" : "Tạm dừng"}
				</Button>
			</>}
			{!view.questionEndedBy && (answering || view.questionStep === "processing") && (
				<Button type="button" size="sm" variant="outline" onClick={() => session.current?.endQuestionEarly()}>Kết thúc sớm</Button>
			)}
			{!view.questionEndedBy && view.questionStep !== "closing" && <Button type="button" size="sm" variant="ghost" onClick={stop}>Hủy</Button>}
		</span>
	);
}
