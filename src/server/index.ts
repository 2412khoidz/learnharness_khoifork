/**
 * THE SERVER-SIDE SURFACE — the only src module (besides the core barrel)
 * that app/ may import. Route handlers and server components come through
 * here; nothing under app/ touches src/store or src/agent directly.
 */

export * from "./chat-handler.ts";
export * from "./events-stream.ts";
export * from "./chats.ts";
export { projectNativePoseMessages } from "./antigravity-pose.ts";
export * from "./graph.ts";
export * from "./graph-fsrs.ts";
export * from "./exam-prep.ts";
export * from "./mistakes.ts";
export * from "./recall-scan.ts";
export { confirmRecallFsrs, recallFsrsReviewData, undoRecallFsrsBatch, suggestRecallMappings, suggestRecallMappingsSafely } from "./recall-fsrs.ts";
export { recallOverrideInfo, saveRecallOverride, type RecallOverride } from "./recall-overrides.ts";
export { approveRecallGroups, recallGroupPreview, suggestRecallGroups, saveRecallGroupsDraft } from "./recall-groups.ts";
export { recallAuditActivity, recallAuditPreview, recallAudits, startRecallAudit, resumeRecallAudit, pauseRecallAudit, applyRecallAudit, undoRecallAudit } from "./recall-audit.ts";
export * from "./planner.ts";
export { applyCapacityCalibration, CapacityCalibrationConflict, previewCapacityCalibration, undoCapacityCalibration } from "./planner-capacity-calibration.ts";
export { runCapacityExperiments } from "./planner-capacity-experiments.ts";
export { readMistakes, writeMistakes, updateMistakes } from "../store/mistakes.ts";
export { AnalysisUnavailable } from "./mistake-analysis.ts";
export * from "./backup.ts";
export * from "./listening-audio.ts";
export * from "./session-notes-bridge.ts";
export * from "./epub-import.ts";
export * from "./phone-companion.ts";
export * from "./source-organization.ts";
export * from "./source-deletion.ts";
export { NotesImportError } from "../agent/subagents/extraction.ts";
export { convertPdf } from "../agent/subagents/pdf-ops.ts";
export { joinPages } from "../agent/subagents/pdf-markdown.ts";
export * from "./commit-positions.ts";
export * from "./jobs.ts";
export { prepareSubmissionImages, prepareSubmissionImageChannels } from "./submission-images.ts";
export * from "./stores.ts";
export { refreshWorkerRequestAdmission } from "../agent/worker-request-admission.ts";
export { readRenderSettings, writeRenderSettings } from "../store/render-settings.ts";
// The settings record + prompt overrides (settings-storage wave, 2026-09-19).
// The *Record aliases keep the app/api/settings routes explicit about which
// seam they touch (the raw record, not the chat-section convenience view).
export {
	readSettings as readSettingsRecord,
	readSettingsSnapshot,
	writeSettings as writeSettingsRecord,
	settingsStore,
} from "../store/settings.ts";
export { promptOverrides } from "../store/prompt-overrides.ts";
export { themeStore } from "../store/themes.ts";
export { readThemeBoot, type ThemeBoot } from "./theme-boot.ts";
export { isValidSegmentPath } from "../core/prompt-segments.ts";
// The canonical segment discovery/resolution lives in the agent layer
// (composition is an agent concern); the barrel re-exports it for the
// routes — server→agent is the lawful direction (chat-handler precedent).
export { effectivePromptSegments, allSegmentPaths, readPromptOverride } from "../agent/prompt-segments.ts";

// The auth/keys composition (auth-keys wave, 2026-09-19): the curated
// key catalog + the env-reflecting store behind GET/PUT/DELETE /api/keys.
// Importing this module runs the idempotent boot fill-gap — every consumer
// keeps its plain process.env reads (that seam is the point).
export * from "./keys.ts";
export * from "./search.ts";
export { authStore, AuthStorageError } from "../store/auth.ts";
export * from "./settings-body.ts";
export { batchTranscriptionPost } from "./batch-stt.ts";
export { customSttKeyGet, customSttKeyMutation, clearCustomSttKey } from "./custom-stt-key.ts";
export { localSttStatusResponse, localSttDownloadResponse, localSttRemoveResponse, transcribeParakeet } from "./local-stt/http.ts";
export { fileAccessConfigurationError } from "./file-access.ts";
export * from "./turn-liveness.ts";
export * from "./turn-runs.ts";
export * from "./dismissal-park.ts";
export * from "./compaction.ts";
export { sideChats, createSideChatService, type SideChatService, type SideChatDeps, type SideStreamEvent } from "./side-chat.ts";
export { runPiTurn, piTurnResponse, type PiTurnHandle, type PiTurnSpec } from "./pi/ui-stream.ts";
export * from "./observability.ts";
export { abortPluginWorkerActivity } from "./plugin-worker-activity.ts";
export * from "./model-catalog.ts";
export * from "./oral-exam-inference.ts";
export * from "./speaking-decks.ts";
export { refreshModelCatalog } from "./remote-model-catalog.ts";
export { subscriptionControlsResponse, subscriptionBrowserResponse } from "./web-subscription-http.ts";
export { sessionCost } from "./pricing.ts";
export { initializePlugins, getPluginHost, getPluginAgentContributions, getPluginQuestionTypeResolver, pluginTransport, communityPluginCatalog } from "./plugins.ts";
export { createPluginDocumentRoute } from "./plugin-transport.ts";
export { pluginProblemAvailabilityOf, type ProblemTypeResolver } from "./plugin-problems.ts";
export { pluginQuestionAvailabilityOf, reconcilePluginQuestionCompatibility, preparePluginQuestionDismissal, type QuestionTypeResolver } from "./plugin-questions.ts";
export { claudeCodeInstallationResponse } from "./claude-code.ts";
export { antigravityInstallationResponse } from "./antigravity.ts";
// The custom endpoint module (registers into piModels() + probes for models).
// No import side effects; the boot sync lives in stores.ts.
export * from "./custom-provider.ts";
export { customProviderGet, customProviderMutation } from "./custom-provider-http.ts";
export { CustomBodyLimitError, readBoundedJson } from "./custom-provider-body.ts";
export { prepareCoachAttachments, readCoachAttachment } from "./coach-attachments.ts";
export {
	AttachmentError,
	MAX_ATTACHMENT_FILE_BYTES,
	MAX_ATTACHMENT_IMAGE_BYTES,
	saveAttachmentFile,
	saveAttachmentImage,
	type SaveAttachmentFileOptions,
	type SaveAttachmentOptions,
} from "./attachments.ts";
export {
	closePhoneUploadSession,
	createPhoneUploadSession,
	extractLatestLhrUrl,
	handleActivePhoneCompanionRequest,
	handleAuthenticatedMobileCompanionRequest,
	pollPhoneUploadSession,
	rankLanAddresses,
	registerNamedTunnelProvider,
	stopPhoneUploadTunnel,
	warmPhoneUploadTunnel,
	type CreatePhoneSessionOptions,
	type NamedTunnelProvider,
	type PhoneTunnelSpawner,
	type TunnelSpawnerCallbacks,
} from "./phone-upload.ts";
export {
	addPhoneCaptureItem,
	closePhoneCapture,
	createPhoneCapture,
	getPhoneCapture,
	getPhoneCaptureItemFile,
	listOpenPhoneCaptures,
	PHONE_CAPTURE_TTL_MS,
	removePhoneCaptureItem,
	subscribePhoneCapture,
	subscribePhoneCaptureList,
} from "./phone-capture.ts";
export {
	closeWebShareSession,
	getWebShareConfigSummary,
	getWebShareStatus,
	saveWebShareConfig,
	startWebShareSession,
	type StartWebShareOptions,
	type WebShareConfigPatch,
	type WebShareConfigSummary,
} from "./web-share.ts";
export {
	attemptWebShareLogin,
	getWebShareAuthSummary,
	isWebSharePasswordLoginActive,
	revokeAllWebShareAuthSessions,
	revokeWebShareAuthSession,
	revokeWebShareAuthToken,
	setWebShareAuthEnabled,
	updateWebShareAuthAccount,
	verifyWebShareAuthToken,
	WEB_AUTH_COOKIE,
	type PublicAuthAccount,
	type PublicAuthSession,
	type WebShareAuthSummary,
} from "./web-share-auth.ts";
export {
	attachRemotePresenceStream,
	clearRemotePresenceHistory,
	flushRemotePresenceSync,
	getActivePresenceStreamCount,
	getDefaultRemotePresencePath,
	getRemotePresenceSnapshot,
	inferMobileTabActivity,
	inferWebActivity,
	PRESENCE_ACTIVE_WINDOW_MS,
	PRESENCE_IDLE_WINDOW_MS,
	recordRemotePresence,
	setRemotePresenceLeaveState,
	setRemotePresenceNotify,
	subscribeRemotePresence,
	type PresenceBeatInput,
	type PresenceStatus,
	type PresenceSurface,
	type PublicPresenceAccount,
	type PublicPresenceDay,
	type PublicPresenceSession,
	type RemotePresenceSnapshot,
} from "./remote-presence.ts";

export * from "./recall-review-progress.ts";

export * from "./recall-group-jobs.ts";

export * from "./recall-answer.ts";
