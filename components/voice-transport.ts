export interface VoiceTransport {
	request(path: string, init?: RequestInit): Promise<Response>;
	workletUrl: string;
}

export const desktopVoiceTransport: VoiceTransport = {
	request: (path, init) => fetch(path, init),
	workletUrl: "/worklets/pcm-capture.js",
};
