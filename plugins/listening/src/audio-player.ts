import { formatTimestamp } from "./vtt.ts";

export interface PlaybackTelemetry {
  replayCount: number;
  playbackRate: number;
}

export interface ListeningAudioPlayerHandle {
  playRange(fromSec: number, toSec: number, speed?: number): void;
  pause(): void;
  getTelemetry(): PlaybackTelemetry;
  dispose(): void;
}

const SPEEDS = [0.75, 0.85, 1, 1.25] as const;
const MAX_CLIP_SECONDS = 180;
let activePlayerPause: (() => void) | null = null;

export function buildListeningAudioUrl(audioPath: string, clip?: { start: number; end: number }): string {
  const base = `/api/listening/audio?path=${encodeURIComponent(audioPath)}`;
  if (!clip || !Number.isFinite(clip.start) || !Number.isFinite(clip.end)) return base;
  const start = Math.max(0, clip.start);
  const end = Math.max(start + 0.5, clip.end);
  if (end - start > MAX_CLIP_SECONDS) return base;
  return `${base}&start=${start.toFixed(2)}&end=${end.toFixed(2)}&strict=1`;
}

/**
 * HTML5 <audio> clip player clamped to [startSec, endSec].
 * Designed for low-latency playback on both Electron desktop and older browsers
 * over Web Share (Firefox on macOS / Mac Pro 2013).
 */
export function createListeningAudioPlayer(
  container: HTMLElement,
  options: {
    audioPath: string;
    trackTitle: string;
    startSec: number;
    endSec: number;
    compact?: boolean;
    /** Preload the single active pending clip immediately for 0ms tap-to-play; historical cards stay preload="none". */
    preloadActive?: boolean;
    signal: AbortSignal;
    onTelemetry?: (telemetry: PlaybackTelemetry) => void;
    onTimeUpdate?: (currentSec: number) => void;
  },
): ListeningAudioPlayerHandle {
  const doc = container.ownerDocument;
  const win = doc.defaultView;
  const clipStart = Math.max(0, Number.isFinite(options.startSec) ? options.startSec : 0);
  const clipEnd = Math.max(clipStart + 0.5, Number.isFinite(options.endSec) ? options.endSec : clipStart + 10);

  let activeStart = clipStart;
  let activeEnd = clipEnd;
  let loopEnabled = false;
  let replayCount = 0;
  let playbackRate = 1;
  let playing = false;
  let disposed = false;
  let pendingSeekSec: number | null = null;
  let timerId: ReturnType<typeof setInterval> | null = null;

  const root = doc.createElement("div");
  root.className = options.compact ? "lh-listening-player lh-listening-player--compact" : "lh-listening-player";

  const topRow = doc.createElement("div");
  topRow.className = "lh-listening-player__meta";
  const titleEl = doc.createElement("span");
  titleEl.className = "lh-listening-player__title";
  titleEl.textContent = options.trackTitle;
  const rangeEl = doc.createElement("span");
  rangeEl.className = "lh-listening-player__range";
  rangeEl.textContent = `${formatTimestamp(clipStart)} – ${formatTimestamp(clipEnd)}`;
  const statsEl = doc.createElement("span");
  statsEl.className = "lh-listening-player__replays";
  statsEl.textContent = "Chưa nghe";
  topRow.append(titleEl, rangeEl, statsEl);

  const controls = doc.createElement("div");
  controls.className = "lh-listening-player__controls";

  const playBtn = doc.createElement("button");
  playBtn.type = "button";
  playBtn.className = "lh-listening-btn lh-listening-btn--primary";
  playBtn.setAttribute("aria-label", "Play audio clip");
  playBtn.textContent = "▶ Nghe";

  const backBtn = doc.createElement("button");
  backBtn.type = "button";
  backBtn.className = "lh-listening-btn";
  backBtn.setAttribute("aria-label", "Rewind 2 seconds");
  backBtn.textContent = "↺ -2s";

  const loopBtn = doc.createElement("button");
  loopBtn.type = "button";
  loopBtn.className = "lh-listening-btn";
  loopBtn.setAttribute("aria-pressed", "false");
  loopBtn.setAttribute("aria-label", "Loop clip");
  loopBtn.textContent = "Lặp";

  const speedGroup = doc.createElement("div");
  speedGroup.className = "lh-listening-player__speeds";
  const speedButtons = new Map<number, HTMLButtonElement>();
  for (const speed of SPEEDS) {
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = speed === 1 ? "lh-listening-speed is-active" : "lh-listening-speed";
    btn.textContent = `${speed}×`;
    btn.setAttribute("aria-pressed", speed === 1 ? "true" : "false");
    btn.addEventListener("click", () => {
      setSpeed(speed);
    });
    speedButtons.set(speed, btn);
    speedGroup.append(btn);
  }

  controls.append(playBtn, backBtn, loopBtn, speedGroup);

  const progressRow = doc.createElement("div");
  progressRow.className = "lh-listening-player__progress";
  const scrubber = doc.createElement("input");
  scrubber.type = "range";
  scrubber.className = "lh-listening-player__scrubber";
  scrubber.min = "0";
  scrubber.max = String(Math.max(0.5, clipEnd - clipStart));
  scrubber.step = "0.05";
  scrubber.value = "0";
  scrubber.setAttribute("aria-label", "Audio progress");
  const timeEl = doc.createElement("span");
  timeEl.className = "lh-listening-player__time";
  timeEl.textContent = `0:00 / ${formatTimestamp(clipEnd - clipStart)}`;
  progressRow.append(scrubber, timeEl);

  const errorEl = doc.createElement("div");
  errorEl.className = "lh-listening-player__error";
  errorEl.hidden = true;

  const audio = doc.createElement("audio");
  audio.preload = options.preloadActive ? "auto" : "none";
  audio.setAttribute("playsinline", "");
  // Lazy-load historical cards (preload="none"); eagerly buffer ONLY the single active pending clip.
  let loadedClipStart: number | null = null;
  let loadedClipEnd: number | null = null;
  let audioBaseOffset = 0;
  let usingFullFallback = false;
  let clipUnavailable = false;
  let srcAssigned = false;

  const ensureAudioSource = (fromSec: number, toSec: number, forceFull = false): boolean => {
    const wantClip = !forceFull && !clipUnavailable && (toSec - fromSec) <= MAX_CLIP_SECONDS;
    if (wantClip) {
      const covered =
        srcAssigned &&
        !usingFullFallback &&
        loadedClipStart !== null &&
        loadedClipEnd !== null &&
        fromSec >= loadedClipStart &&
        toSec <= loadedClipEnd;
      if (covered) return false;
      const padStart = Math.max(0, fromSec - 0.4);
      const padEnd = toSec + 0.5;
      loadedClipStart = padStart;
      loadedClipEnd = padEnd;
      audioBaseOffset = padStart;
      usingFullFallback = false;
      srcAssigned = true;
      audio.src = buildListeningAudioUrl(options.audioPath, { start: padStart, end: padEnd });
      return true;
    }
    if (srcAssigned && usingFullFallback) return false;
    loadedClipStart = null;
    loadedClipEnd = null;
    audioBaseOffset = 0;
    usingFullFallback = true;
    srcAssigned = true;
    audio.src = buildListeningAudioUrl(options.audioPath);
    return true;
  };

  if (options.preloadActive) {
    ensureAudioSource(clipStart, clipEnd, false);
  }

  root.append(topRow, controls, progressRow, errorEl);
  container.append(root);

  const emitTelemetry = () => {
    statsEl.textContent = replayCount > 0 ? `Đã nghe ${replayCount} lần` : "Chưa nghe";
    options.onTelemetry?.({ replayCount, playbackRate });
  };

  const updateUiForTime = (sec: number) => {
    const duration = Math.max(0.5, activeEnd - activeStart);
    const rel = Math.max(0, Math.min(duration, sec - activeStart));
    scrubber.max = String(duration);
    scrubber.value = String(rel);
    timeEl.textContent = `${formatTimestamp(rel)} / ${formatTimestamp(duration)}`;
    options.onTimeUpdate?.(sec);
  };

  const stopTimer = () => {
    if (timerId !== null) {
      clearInterval(timerId);
      timerId = null;
    }
  };

  const pauseSelf = () => {
    if (disposed) return;
    audio.pause();
    setPlayingState(false);
  };

  const setPlayingState = (next: boolean) => {
    playing = next;
    playBtn.textContent = next ? "⏸ Dừng" : "▶ Nghe";
    playBtn.setAttribute("aria-label", next ? "Pause audio clip" : "Play audio clip");
    if (next) {
      if (activePlayerPause && activePlayerPause !== pauseSelf) {
        activePlayerPause();
      }
      activePlayerPause = pauseSelf;
    } else {
      if (activePlayerPause === pauseSelf) activePlayerPause = null;
      stopTimer();
    }
  };

  const seekSafely = (origSec: number) => {
    const targetOrig = Math.max(0, origSec);
    const targetLocal = Math.max(0, targetOrig - audioBaseOffset);
    if (audio.readyState >= 1) {
      try { audio.currentTime = targetLocal; } catch { /* wait for metadata */ }
    }
    updateUiForTime(targetOrig);
  };

  const setSpeed = (speed: number) => {
    playbackRate = speed;
    try { audio.playbackRate = speed; } catch { /* ignore */ }
    for (const [val, btn] of speedButtons) {
      const active = val === speed;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    }
    emitTelemetry();
  };

  const monitorBounds = () => {
    if (disposed || !playing) return;
    const now = audio.currentTime + audioBaseOffset;
    updateUiForTime(now);
    if (now >= activeEnd + 0.06) {
      if (loopEnabled) {
        replayCount++;
        emitTelemetry();
        seekSafely(activeStart);
      } else {
        audio.pause();
        seekSafely(activeStart);
        setPlayingState(false);
      }
    }
  };

  const startPlayback = (fromSec: number, toSec: number, countReplay: boolean) => {
    if (disposed) return;
    activeStart = Math.max(0, fromSec);
    activeEnd = Math.max(activeStart + 0.3, toSec);
    rangeEl.textContent = `${formatTimestamp(activeStart)} – ${formatTimestamp(activeEnd)}`;
    errorEl.hidden = true;
    if (countReplay) {
      replayCount++;
      emitTelemetry();
    }
    const sourceChanged = ensureAudioSource(
      Math.min(clipStart, activeStart),
      Math.max(clipEnd, activeEnd),
    );
    try { audio.playbackRate = playbackRate; } catch { /* ignore */ }
    const localStart = Math.max(0, activeStart - audioBaseOffset);
    if (sourceChanged || audio.readyState < 1) {
      // iOS Safari requires audio.play() synchronously inside the tap gesture.
      // Mute briefly when starting past 0s so there is no stray blip before seek settles.
      pendingSeekSec = activeStart;
      audio.muted = localStart > 0.15;
    } else {
      pendingSeekSec = null;
      audio.muted = false;
      seekSafely(activeStart);
    }
    const playPromise = audio.play();
    setPlayingState(true);
    stopTimer();
    timerId = setInterval(monitorBounds, 60);
    if (playPromise && typeof playPromise.catch === "function") {
      void playPromise.catch(() => {
        if (!disposed) {
          audio.muted = false;
          setPlayingState(false);
          errorEl.textContent = "Không phát được file âm thanh. Bấm thử lại.";
          errorEl.hidden = false;
        }
      });
    }
  };

  audio.addEventListener("loadedmetadata", () => {
    if (disposed) return;
    try { audio.playbackRate = playbackRate; } catch { /* ignore */ }
    if (pendingSeekSec !== null) {
      const target = pendingSeekSec;
      pendingSeekSec = null;
      seekSafely(target);
      if (Math.max(0, target - audioBaseOffset) <= 0.15) audio.muted = false;
    } else {
      seekSafely(activeStart);
      audio.muted = false;
    }
  });

  audio.addEventListener("seeked", () => {
    if (disposed) return;
    if (audio.muted) audio.muted = false;
  });

  audio.addEventListener("timeupdate", () => {
    if (disposed) return;
    monitorBounds();
  });

  audio.addEventListener("ended", () => {
    if (disposed) return;
    if (loopEnabled) {
      replayCount++;
      emitTelemetry();
      seekSafely(activeStart);
      void audio.play().catch(() => setPlayingState(false));
    } else {
      seekSafely(activeStart);
      setPlayingState(false);
    }
  });

  audio.addEventListener("error", () => {
    if (disposed || !srcAssigned) return;
    if (!playing) {
      // Background preload failed (e.g., ffmpeg unavailable): defer full-file stream until user clicks Play.
      audio.preload = "none";
      audio.muted = false;
      srcAssigned = false;
      loadedClipStart = null;
      loadedClipEnd = null;
      if (!usingFullFallback) clipUnavailable = true;
      try {
        audio.removeAttribute("src");
        audio.load();
      } catch { /* ignore */ }
      return;
    }
    if (!usingFullFallback) {
      // Server returned 501 (e.g. ffmpeg unavailable); retry seamlessly with full-file stream.
      clipUnavailable = true;
      ensureAudioSource(clipStart, clipEnd, true);
      pendingSeekSec = activeStart;
      audio.muted = activeStart > 0.15;
      try { audio.playbackRate = playbackRate; } catch { /* ignore */ }
      void audio.play()?.catch(() => {
        if (!disposed) {
          audio.muted = false;
          setPlayingState(false);
          errorEl.textContent = "Không tải được audio từ máy chủ. Kiểm tra file nguồn hoặc kết nối Web Share.";
          errorEl.hidden = false;
        }
      });
      return;
    }
    audio.muted = false;
    setPlayingState(false);
    errorEl.textContent = "Không tải được audio từ máy chủ. Kiểm tra file nguồn hoặc kết nối Web Share.";
    errorEl.hidden = false;
  });

  playBtn.addEventListener("click", () => {
    if (disposed) return;
    if (playing) {
      audio.pause();
      setPlayingState(false);
      return;
    }
    const nowOrig = srcAssigned ? audio.currentTime + audioBaseOffset : activeStart;
    const resumeFrom = nowOrig > activeStart + 0.15 && nowOrig < activeEnd - 0.15
      ? nowOrig
      : activeStart;
    const isFreshStart = !srcAssigned || resumeFrom <= activeStart + 0.15;
    if (isFreshStart) {
      startPlayback(clipStart, clipEnd, true);
    } else {
      try { audio.playbackRate = playbackRate; } catch { /* ignore */ }
      const p = audio.play();
      setPlayingState(true);
      stopTimer();
      timerId = setInterval(monitorBounds, 60);
      if (p && typeof p.catch === "function") void p.catch(() => setPlayingState(false));
    }
  });

  backBtn.addEventListener("click", () => {
    if (disposed) return;
    const nowOrig = srcAssigned ? audio.currentTime + audioBaseOffset : activeStart;
    const nextPos = Math.max(activeStart, nowOrig - 2);
    if (!playing || !srcAssigned) {
      startPlayback(nextPos, activeEnd, true);
    } else {
      seekSafely(nextPos);
    }
  });

  loopBtn.addEventListener("click", () => {
    loopEnabled = !loopEnabled;
    loopBtn.classList.toggle("is-active", loopEnabled);
    loopBtn.setAttribute("aria-pressed", loopEnabled ? "true" : "false");
  });

  scrubber.addEventListener("input", () => {
    const rel = Number(scrubber.value);
    if (Number.isFinite(rel)) {
      seekSafely(activeStart + rel);
    }
  });

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    stopTimer();
    if (activePlayerPause === pauseSelf) activePlayerPause = null;
    options.signal.removeEventListener("abort", dispose);
    try {
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
    } catch { /* ignore */ }
    if (win) {
      root.remove();
    } else {
      root.remove();
    }
  };
  options.signal.addEventListener("abort", dispose, { once: true });

  return {
    playRange(fromSec: number, toSec: number, speed?: number) {
      if (typeof speed === "number" && Number.isFinite(speed)) {
        setSpeed(speed);
      }
      startPlayback(fromSec, toSec, true);
    },
    pause() {
      if (disposed) return;
      audio.pause();
      setPlayingState(false);
    },
    getTelemetry() {
      return { replayCount, playbackRate };
    },
    dispose,
  };
}
