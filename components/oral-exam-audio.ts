const OUTPUT_RATE = 24_000;

export function encodePcm16(frame: Int16Array): string {
	const bytes = new Uint8Array(frame.buffer, frame.byteOffset, frame.byteLength);
	return btoa(String.fromCharCode(...bytes));
}

export class OralExamAudio {
	private readonly context: AudioContext;
	private stream?: MediaStream;
	private capture?: AudioWorkletNode;
	private sources = new Set<AudioBufferSourceNode>();
	private nextStart = 0;
	private closed = false;

	constructor(sampleRate = OUTPUT_RATE, private readonly workletUrl = "/worklets/pcm-capture.js") {
		this.context = new AudioContext({ sampleRate });
	}

	async open(onAudio: (data: string, rate: number) => void, onLevel?: (rms: number) => void) {
		await this.context.resume();
		if (this.closed) return;
		const stream = await navigator.mediaDevices.getUserMedia({
			audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
		});
		if (this.closed) {
			stream.getTracks().forEach(track => track.stop());
			return;
		}
		this.stream = stream;
		await this.context.audioWorklet.addModule(this.workletUrl);
		if (this.closed) return;
		this.capture = new AudioWorkletNode(this.context, "pcm-capture");
		this.capture.port.onmessage = ({ data }) => {
			if (data.type === "audio" && data.buffer instanceof Int16Array) {
				onAudio(encodePcm16(data.buffer), this.context.sampleRate);
			}
			if (data.type === "level" && typeof data.rms === "number") onLevel?.(data.rms);
		};
		this.context.createMediaStreamSource(stream).connect(this.capture);
		const silence = this.context.createGain();
		silence.gain.value = 0;
		this.capture.connect(silence).connect(this.context.destination);
	}

	mute(muted: boolean) {
		this.stream?.getAudioTracks().forEach(track => { track.enabled = !muted; });
	}

	play(encoded: string) {
		const bytes = atob(encoded);
		const length = Math.floor(bytes.length / 2);
		if (!length || this.closed) return;
		const buffer = this.context.createBuffer(1, length, OUTPUT_RATE);
		const samples = buffer.getChannelData(0);
		for (let index = 0; index < samples.length; index++) {
			const signed = (bytes.charCodeAt(index * 2) | bytes.charCodeAt(index * 2 + 1) << 8) << 16 >> 16;
			samples[index] = signed / 32768;
		}
		this.queue(buffer);
	}

	async playWave(bytes: ArrayBuffer) {
		await this.context.resume();
		const buffer = await this.context.decodeAudioData(bytes);
		if (!this.closed) this.queue(buffer);
	}

	private queue(buffer: AudioBuffer) {
		const source = this.context.createBufferSource();
		source.buffer = buffer;
		source.connect(this.context.destination);
		source.onended = () => {
			source.disconnect();
			this.sources.delete(source);
		};
		const start = Math.max(this.context.currentTime + 0.02, this.nextStart);
		source.start(start);
		this.nextStart = start + buffer.duration;
		this.sources.add(source);
	}

	stopPlayback() {
		for (const source of this.sources) {
			source.stop();
			source.disconnect();
		}
		this.sources.clear();
		this.nextStart = 0;
	}

	remainingPlaybackMs() {
		return Math.max(0, this.nextStart - this.context.currentTime) * 1000;
	}

	close() {
		if (this.closed) return;
		this.closed = true;
		this.stopPlayback();
		this.stream?.getTracks().forEach(track => track.stop());
		this.capture?.port.close();
		this.capture?.disconnect();
		void this.context.close().catch(() => {});
	}
}
