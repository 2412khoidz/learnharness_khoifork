"use client";

import { useSyncExternalStore } from "react";

// The keyboard chain needs a synchronous answer; settings also subscribe
// so the language control locks from connecting until cleanup completes.
let active = false;
let oralMicrophone: symbol | null = null;
const listeners = new Set<() => void>();

export function isDictationActive(): boolean { return active; }
export function isOralMicrophoneReserved(): boolean { return oralMicrophone !== null; }

export function reserveOralMicrophone(): (() => void) | null {
	if (active || oralMicrophone !== null) return null;
	const lease = Symbol();
	oralMicrophone = lease;
	for (const listener of listeners) listener();
	return () => {
		if (oralMicrophone !== lease) return;
		oralMicrophone = null;
		for (const listener of listeners) listener();
	};
}

export function setDictationActive(next: boolean): void {
	if (active === next) return;
	active = next;
	for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => { listeners.delete(listener); };
}

export function useDictationActive(): boolean {
	return useSyncExternalStore(subscribe, isDictationActive, () => false);
}

export function useOralMicrophoneReserved(): boolean {
	return useSyncExternalStore(subscribe, isOralMicrophoneReserved, () => false);
}
