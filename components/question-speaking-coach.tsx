"use client";

import { useEffect, useRef, useState } from "react";
import {
	CheckCircle2Icon,
	GraduationCapIcon,
	MicIcon,
	SendIcon,
	Volume2Icon,
	XIcon,
} from "lucide-react";
import { DICTATION_SAMPLE_RATE, type SpeakingCoachFeedback } from "@/src/core";
import { Button } from "@/components/ui/button";
import { Hint } from "@/components/ui/hint";
import { reserveOralMicrophone } from "./dictation-state";
import { OralExamAudio } from "./oral-exam-audio";
import { speakBrowserSample } from "./speaking-coach-session";

function decodeBase64Bytes(b64: string): Uint8Array {
	const raw = atob(b64);
	const out = new Uint8Array(raw.length);
	for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
	return out;
}

function concatUint8(chunks: Uint8Array[]): Uint8Array<ArrayBuffer> {
	let total = 0;
	for (const c of chunks) total += c.byteLength;
	const out = new Uint8Array(total);
	let offset = 0;
	for (const c of chunks) {
		out.set(c, offset);
		offset += c.byteLength;
	}
	return out;
}

function encodeWavBytes(pcm: Uint8Array, sampleRate: number): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(44 + pcm.byteLength);
	const view = new DataView(out.buffer);
	const ascii = (offset: number, text: string) => {
		for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
	};
	ascii(0, "RIFF");
	view.setUint32(4, 36 + pcm.byteLength, true);
	ascii(8, "WAVE");
	ascii(12, "fmt ");
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true);
	view.setUint16(22, 1, true);
	view.setUint32(24, sampleRate, true);
	view.setUint32(28, sampleRate * 2, true);
	view.setUint16(32, 2, true);
	view.setUint16(34, 16, true);
	ascii(36, "data");
	view.setUint32(40, pcm.byteLength, true);
	out.set(pcm, 44);
	return out;
}

function downsampleTo8k(pcm16: Uint8Array, sourceRate: number): { pcm: Uint8Array; sampleRate: number } {
	const factor = Math.max(1, Math.floor(sourceRate / 8_000));
	if (factor <= 1) return { pcm: pcm16, sampleRate: sourceRate };
	const totalSamples = Math.floor(pcm16.byteLength / 2);
	const outSamples = Math.floor(totalSamples / factor);
	if (!outSamples) return { pcm: pcm16, sampleRate: sourceRate };
	const src = new DataView(pcm16.buffer, pcm16.byteOffset, totalSamples * 2);
	const out = new Uint8Array(outSamples * 2);
	const dst = new DataView(out.buffer);
	for (let i = 0; i < outSamples; i++) {
		let sum = 0;
		for (let k = 0; k < factor; k++) sum += src.getInt16((i * factor + k) * 2, true);
		dst.setInt16(i * 2, Math.round(sum / factor), true);
	}
	return { pcm: out, sampleRate: Math.max(1, Math.round(sourceRate / factor)) };
}

function bytesToBase64(bytes: Uint8Array): string {
	let binary = "";
	const chunkSize = 0x8000;
	for (let i = 0; i < bytes.byteLength; i += chunkSize) {
		binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
	}
	return btoa(binary);
}

/**
 * Inline audio-native Speaking Coach for any Teaching or Practice text question.
 * Lets the learner practice speaking out loud, hear pronunciation + grammar fixes from real audio,
 * shadow the model sentence, and insert their spoken answer straight into the chat answer box.
 */
export function QuestionSpeakingCoach({
	question,
	disabled,
	onInsertAnswer,
}: {
	question: string;
	disabled: boolean;
	onInsertAnswer: (text: string) => void;
}) {
	const [open, setOpen] = useState(false);
	const [phase, setPhase] = useState<"idle" | "recording" | "analyzing" | "feedback">("idle");
	const [elapsedSec, setElapsedSec] = useState(0);
	const [audioUrl, setAudioUrl] = useState<string>();
	const [feedback, setFeedback] = useState<SpeakingCoachFeedback>();
	const [error, setError] = useState<string>();

	const audioRef = useRef<OralExamAudio | null>(null);
	const releaseRef = useRef<(() => void) | null>(null);
	const chunksRef = useRef<Uint8Array[]>([]);
	const rateRef = useRef(DICTATION_SAMPLE_RATE);
	const timerRef = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
	const startMsRef = useRef(0);
	const abortRef = useRef<AbortController | null>(null);

	const cleanupMic = () => {
		clearInterval(timerRef.current);
		timerRef.current = undefined;
		audioRef.current?.close();
		audioRef.current = null;
		releaseRef.current?.();
		releaseRef.current = null;
	};

	useEffect(() => () => {
		abortRef.current?.abort();
		cleanupMic();
	}, []);

	async function startRecording() {
		if (disabled || phase === "recording" || phase === "analyzing") return;
		setOpen(true);
		setError(undefined);
		const lease = reserveOralMicrophone();
		if (!lease) {
			setError("Mic đang được dùng ở chế độ khác.");
			return;
		}
		releaseRef.current = lease;
		try {
			if (!navigator.mediaDevices?.getUserMedia || !globalThis.AudioWorkletNode) {
				throw new Error("Trình duyệt chưa hỗ trợ thu âm (cần HTTPS hoặc bản desktop).");
			}
			chunksRef.current = [];
			rateRef.current = DICTATION_SAMPLE_RATE;
			const audio = new OralExamAudio(DICTATION_SAMPLE_RATE);
			audioRef.current = audio;
			await audio.open((b64, rate) => {
				rateRef.current = rate || DICTATION_SAMPLE_RATE;
				chunksRef.current.push(decodeBase64Bytes(b64));
			});
			audio.mute(false);
			startMsRef.current = performance.now();
			setElapsedSec(0);
			setPhase("recording");
			timerRef.current = setInterval(() => {
				setElapsedSec(Math.floor((performance.now() - startMsRef.current) / 1_000));
			}, 250);
		} catch (err) {
			cleanupMic();
			setError(err instanceof Error ? err.message : "Không mở được mic.");
			setPhase(feedback ? "feedback" : "idle");
		}
	}

	async function submitRecording() {
		if (phase !== "recording") return;
		const pcm = concatUint8(chunksRef.current);
		const durationSec = Math.max(1, Math.round((performance.now() - startMsRef.current) / 1_000));
		cleanupMic();
		chunksRef.current = [];

		if (pcm.byteLength < 800) {
			setError("Đoạn nói quá ngắn. Hãy thử lại và nói rõ hơn nhé.");
			setPhase(feedback ? "feedback" : "idle");
			return;
		}

		if (audioUrl) {
			try { URL.revokeObjectURL(audioUrl); } catch {}
		}
		const fullWav = encodeWavBytes(pcm, rateRef.current);
		setAudioUrl(URL.createObjectURL(new Blob([fullWav], { type: "audio/wav" })));
		const compact = downsampleTo8k(pcm, rateRef.current);
		const audioBase64 = bytesToBase64(encodeWavBytes(compact.pcm, compact.sampleRate));

		setPhase("analyzing");
		setError(undefined);
		abortRef.current?.abort();
		const ctrl = new AbortController();
		abortRef.current = ctrl;

		try {
			const res = await fetch("/api/oral-exam/speaking-coach", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					topic: "In-chat Speaking Practice",
					language: "en",
					level: "A2",
					item: {
						kind: "chat-practice",
						label: "Luyện nói trong phiên học",
						prompt: question.slice(0, 600),
					},
					audioBase64,
					audioMimeType: "audio/wav",
					durationSec,
				}),
				signal: AbortSignal.any([ctrl.signal, AbortSignal.timeout(45_000)]),
			});
			const data = (await res.json().catch(() => null)) as { feedback?: SpeakingCoachFeedback; error?: string } | null;
			if (!res.ok || !data?.feedback) {
				throw new Error(data?.error || "Chưa phân tích được giọng nói.");
			}
			setFeedback(data.feedback);
			setPhase("feedback");
		} catch (err) {
			if (!ctrl.signal.aborted) {
				setError(err instanceof Error ? err.message : "Chưa phân tích được giọng nói.");
				setPhase(feedback ? "feedback" : "idle");
			}
		}
	}

	function closePanel() {
		abortRef.current?.abort();
		cleanupMic();
		setOpen(false);
		setPhase("idle");
	}

	function insertIntoAnswer() {
		if (!feedback) return;
		const lines = [feedback.heardTranscript || "(Đã tập nói qua âm thanh)"];
		if (feedback.pronunciationNotes.length) {
			lines.push(`[Ghi chú phát âm từ audio: ${feedback.pronunciationNotes.join("; ")}]`);
		}
		onInsertAnswer(lines.join("\n"));
		setOpen(false);
	}

	if (!open) {
		return (
			<Hint label="Tập nói tiếng Anh & sửa phát âm trực tiếp từ giọng nói">
				<Button
					type="button"
					size="xs"
					variant="ghost"
					disabled={disabled}
					onClick={() => void startRecording()}
					aria-label="Tập nói và sửa phát âm"
				>
					<GraduationCapIcon className="size-3.5" />
					<span className="hidden sm:inline">Tập nói</span>
				</Button>
			</Hint>
		);
	}

	return (
		<div lang="vi" className="mt-2 w-full rounded-lg border bg-card p-3 text-xs space-y-2">
			<div className="flex items-center justify-between gap-2">
				<span className="font-semibold text-foreground">
					Luyện nói & sửa phát âm từ audio
				</span>
				<Button type="button" size="icon-xs" variant="ghost" onClick={closePanel} aria-label="Đóng khung tập nói">
					<XIcon className="size-3.5" />
				</Button>
			</div>

			{phase === "recording" && (
				<div className="flex flex-wrap items-center gap-2">
					<span className="font-mono font-semibold text-primary">Đang thu: {elapsedSec}s</span>
					<Button type="button" size="xs" onClick={() => void submitRecording()}>
						<CheckCircle2Icon className="size-3.5" /> Nói xong — Sửa phát âm
					</Button>
					<Button type="button" size="xs" variant="ghost" onClick={closePanel}>Hủy</Button>
				</div>
			)}

			{phase === "analyzing" && (
				<p className="text-muted-foreground">Đang nghe bản ghi âm để chấm phát âm & ngữ pháp…</p>
			)}

			{error && <p role="alert" className="text-destructive">{error}</p>}

			{feedback && (
				<div className="space-y-2">
					<div className="flex flex-wrap items-center gap-2">
						<span className={`rounded-full border px-2 py-0.5 font-medium ${
							feedback.verdict === "great"
								? "border-success/40 bg-success/10 text-success"
								: feedback.verdict === "almost"
									? "border-warning/40 bg-warning/10 text-warning"
									: "border-destructive/40 bg-destructive/10 text-destructive"
						}`}>
							{feedback.scoreLabel}
						</span>
						{feedback.praiseVi && <span className="text-foreground">{feedback.praiseVi}</span>}
					</div>
					{audioUrl && <audio controls src={audioUrl} className="h-8 w-full" />}
					{feedback.heardTranscript && (
						<p className="text-muted-foreground">Nghe được: “{feedback.heardTranscript}”</p>
					)}
					{feedback.pronunciationNotes.length > 0 && (
						<ul className="list-disc space-y-0.5 pl-4 text-foreground">
							{feedback.pronunciationNotes.map((n, i) => <li key={i}>{n}</li>)}
						</ul>
					)}
					{feedback.grammarFixes.length > 0 && (
						<div className="space-y-1">
							{feedback.grammarFixes.map((f, i) => (
								<div key={i} className="rounded border bg-background px-2 py-1">
									<span className="text-muted-foreground line-through">{f.said}</span> → <span className="font-medium">{f.better}</span>
									{f.reason ? <span className="text-muted-foreground"> ({f.reason})</span> : null}
								</div>
							))}
						</div>
					)}
					{feedback.modelSentence && (
						<div className="flex flex-wrap items-center justify-between gap-2 rounded border border-primary/30 bg-primary/5 px-2.5 py-1.5">
							<span className="font-medium text-foreground">Mẫu: {feedback.modelSentence}</span>
							<Button
								type="button"
								size="xs"
								variant="ghost"
								onClick={() => void speakBrowserSample(feedback.modelSentence, "en", "slow", new AbortController().signal)}
							>
								<Volume2Icon className="size-3.5" /> Nghe mẫu
							</Button>
						</div>
					)}
					<div className="flex flex-wrap items-center gap-1.5 pt-0.5">
						<Button type="button" size="xs" variant="outline" onClick={() => void startRecording()}>
							<MicIcon className="size-3.5" /> Nói lại
						</Button>
						<Button type="button" size="xs" onClick={insertIntoAnswer}>
							<SendIcon className="size-3.5" /> Điền vào ô trả lời
						</Button>
					</div>
				</div>
			)}

			{phase === "idle" && !feedback && (
				<Button type="button" size="xs" onClick={() => void startRecording()}>
					<MicIcon className="size-3.5" /> Bắt đầu thu âm
				</Button>
			)}
		</div>
	);
}
