"use client";

import { createContext, useContext, type RefObject } from "react";
import type { UserSettings } from "@/src/core";

export interface SettingsWriteOrder {
	issued: number;
	acknowledged: number;
	disclosureSave?: Promise<void>;
	record?: UserSettings;
	fileAccessError?: string | null;
	pendingWrites: number;
	promptDeletion?: Promise<void>;
	listeners: Set<(record: UserSettings, fileAccessError: string | null) => void>;
}

export const DialogContext = createContext<{ open: (section?: string, row?: string) => void }>({ open: () => {} });
export const WriteOrderContext = createContext<RefObject<SettingsWriteOrder> | null>(null);

export function useSettingsDialog() {
	return useContext(DialogContext);
}
