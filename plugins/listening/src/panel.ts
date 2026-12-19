import type { PluginFrontendContext } from "learnharness-plugin-api";
import { createListeningAudioPlayer, type ListeningAudioPlayerHandle } from "./audio-player.ts";
import type { ListeningTrackSummary, LoadedListeningTrack } from "./library.ts";
import type { ListeningProgress } from "./storage.ts";
import { formatTimestamp } from "./vtt.ts";

interface LibraryResponse {
  configuredDirs: string[];
  dirsUsed: string[];
  units: string[];
  tracks: ListeningTrackSummary[];
  totalMatched: number;
}

export function mountListeningPanel(
  container: HTMLElement,
  ctx: PluginFrontendContext,
  signal: AbortSignal,
): () => void {
  if (signal.aborted) return () => {};
  const doc = container.ownerDocument;
  const root = doc.createElement("div");
  root.className = "lh-listening-panel";

  const header = doc.createElement("div");
  header.className = "lh-listening-panel__header";

  const tabBar = doc.createElement("div");
  tabBar.className = "lh-listening-tabs";
  const tabLib = doc.createElement("button");
  tabLib.type = "button";
  tabLib.className = "lh-listening-tab is-active";
  tabLib.textContent = "Kho audio";
  const tabProg = doc.createElement("button");
  tabProg.type = "button";
  tabProg.className = "lh-listening-tab";
  tabProg.textContent = "Tiến độ & Lỗi nghe";
  tabBar.append(tabLib, tabProg);
  header.append(tabBar);
  root.append(header);

  const libView = doc.createElement("div");
  libView.className = "lh-listening-panel__body";
  const progView = doc.createElement("div");
  progView.className = "lh-listening-panel__body";
  progView.hidden = true;
  root.append(libView, progView);
  container.append(root);

  let activePlayer: ListeningAudioPlayerHandle | null = null;
  let disposed = false;
  let allTracks: ListeningTrackSummary[] = [];
  let selectedUnit = "";
  let searchQuery = "";
  let transcriptVisible = false;

  const disposePlayer = () => {
    activePlayer?.dispose();
    activePlayer = null;
  };

  // Library View Elements
  const filterRow = doc.createElement("div");
  filterRow.className = "lh-listening-panel__filters";
  const unitSelect = doc.createElement("select");
  unitSelect.className = "lh-listening-select";
  unitSelect.setAttribute("aria-label", "Chọn Unit");
  const searchInput = doc.createElement("input");
  searchInput.type = "search";
  searchInput.className = "lh-listening-search";
  searchInput.placeholder = "Tìm bài nghe (vd: 11-01)...";
  filterRow.append(unitSelect, searchInput);

  const dirBox = doc.createElement("details");
  dirBox.className = "lh-listening-panel__dirs";
  const dirSummary = doc.createElement("summary");
  dirSummary.textContent = "Thư mục nguồn audio";
  const dirInput = doc.createElement("input");
  dirInput.type = "text";
  dirInput.className = "lh-listening-search";
  dirInput.placeholder = "Đường dẫn thư mục chứa file MP3 + VTT...";
  const dirSave = doc.createElement("button");
  dirSave.type = "button";
  dirSave.className = "lh-listening-btn lh-listening-btn--primary";
  dirSave.textContent = "Lưu thư mục";
  const dirStatus = doc.createElement("div");
  dirStatus.className = "lh-listening-panel__status";
  const dirForm = doc.createElement("div");
  dirForm.className = "lh-listening-panel__dir-form";
  dirForm.append(dirInput, dirSave);
  dirBox.append(dirSummary, dirForm, dirStatus);

  const playerSlot = doc.createElement("div");
  playerSlot.className = "lh-listening-panel__player";
  const trackListEl = doc.createElement("div");
  trackListEl.className = "lh-listening-panel__tracks";
  libView.append(filterRow, dirBox, playerSlot, trackListEl);

  const renderTrackList = () => {
    trackListEl.replaceChildren();
    const terms = searchQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const filtered = allTracks.filter(t => {
      if (selectedUnit && t.unit !== selectedUnit) return false;
      if (terms.length > 0) {
        const hay = `${t.unit} ${t.title} ${t.fileName}`.toLowerCase();
        if (!terms.every(term => hay.includes(term))) return false;
      }
      return true;
    });
    if (!filtered.length) {
      const empty = doc.createElement("p");
      empty.className = "lh-listening-panel__empty";
      empty.textContent = "Chưa tìm thấy bài nghe phù hợp. Mở 'Thư mục nguồn audio' để chọn thư mục MP3 + VTT.";
      trackListEl.append(empty);
      return;
    }
    for (const track of filtered.slice(0, 120)) {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "lh-listening-track-item";
      const name = doc.createElement("span");
      name.className = "lh-listening-track-item__title";
      name.textContent = track.title;
      const badge = doc.createElement("span");
      badge.className = "lh-listening-track-item__meta";
      badge.textContent = `${track.hasCaptions ? "VTT" : "MP3"} · ${Math.max(1, Math.round(track.sizeBytes / 1024))} KB`;
      btn.append(name, badge);
      btn.addEventListener("click", () => {
        void openTrack(track.audioPath);
      });
      trackListEl.append(btn);
    }
  };

  const openTrack = async (audioPath: string) => {
    if (disposed) return;
    disposePlayer();
    playerSlot.replaceChildren();
    const loading = doc.createElement("p");
    loading.className = "lh-listening-panel__status";
    loading.textContent = "Đang mở bài nghe...";
    playerSlot.append(loading);
    try {
      const loaded = await ctx.call<LoadedListeningTrack>("load-track", { pathOrQuery: audioPath });
      if (disposed) return;
      playerSlot.replaceChildren();

      const cueRows: Array<{ el: HTMLButtonElement; startSec: number; endSec: number }> = [];
      const endSec = loaded.durationEstimateSec > 0 ? loaded.durationEstimateSec : 180;
      activePlayer = createListeningAudioPlayer(playerSlot, {
        audioPath: loaded.audioPath,
        trackTitle: loaded.title,
        startSec: 0,
        endSec,
        compact: true,
        signal,
        onTimeUpdate(sec) {
          for (const row of cueRows) {
            row.el.classList.toggle("is-playing", sec >= row.startSec - 0.05 && sec <= row.endSec + 0.05);
          }
        },
      });

      if (loaded.segments.length > 0) {
        const toggleRow = doc.createElement("div");
        toggleRow.className = "lh-listening-hint-row";
        const toggleBtn = doc.createElement("button");
        toggleBtn.type = "button";
        toggleBtn.className = "lh-listening-link-btn";
        toggleBtn.textContent = transcriptVisible ? "Ẩn lời thoại" : "Hiện lời thoại đồng bộ";
        toggleRow.append(toggleBtn);

        const segList = doc.createElement("div");
        segList.className = "lh-listening-cue-list lh-listening-panel__cues";
        segList.hidden = !transcriptVisible;
        for (const seg of loaded.segments) {
          const btn = doc.createElement("button");
          btn.type = "button";
          btn.className = "lh-listening-cue";
          const ts = doc.createElement("span");
          ts.className = "lh-listening-cue__time";
          ts.textContent = formatTimestamp(seg.startSec);
          const body = doc.createElement("span");
          body.className = "lh-listening-cue__text";
          body.textContent = seg.speaker ? `${seg.speaker}: ${seg.text}` : seg.text;
          btn.append(ts, body);
          btn.addEventListener("click", () => {
            activePlayer?.playRange(seg.startSec, seg.endSec);
          });
          cueRows.push({ el: btn, startSec: seg.startSec, endSec: seg.endSec });
          segList.append(btn);
        }

        toggleBtn.addEventListener("click", () => {
          transcriptVisible = !transcriptVisible;
          segList.hidden = !transcriptVisible;
          toggleBtn.textContent = transcriptVisible ? "Ẩn lời thoại" : "Hiện lời thoại đồng bộ";
        });
        playerSlot.append(toggleRow, segList);
      }
    } catch (error) {
      if (disposed) return;
      playerSlot.replaceChildren();
      const err = doc.createElement("p");
      err.className = "lh-listening-player__error";
      err.textContent = error instanceof Error ? error.message : "Không thể mở bài nghe.";
      playerSlot.append(err);
    }
  };

  const applyLibrary = (data: LibraryResponse) => {
    if (disposed) return;
    allTracks = data.tracks;
    dirInput.value = data.configuredDirs[0] ?? data.dirsUsed[0] ?? "";
    dirStatus.textContent = data.dirsUsed.length
      ? `Đang dùng: ${data.dirsUsed.join(" · ")} (${data.totalMatched} bài)`
      : "Chưa tìm thấy thư mục audio.";

    unitSelect.replaceChildren();
    const allOpt = doc.createElement("option");
    allOpt.value = "";
    allOpt.textContent = `Tất cả (${data.tracks.length} bài)`;
    unitSelect.append(allOpt);
    for (const unit of data.units) {
      const opt = doc.createElement("option");
      opt.value = unit;
      opt.textContent = unit;
      unitSelect.append(opt);
    }
    unitSelect.value = selectedUnit;
    renderTrackList();
  };

  const loadLibrary = async () => {
    try {
      const data = await ctx.call<LibraryResponse>("get-library", { limit: 300 });
      applyLibrary(data);
    } catch {
      if (!disposed) dirStatus.textContent = "Không tải được danh sách bài nghe.";
    }
  };

  const loadProgress = async () => {
    progView.replaceChildren();
    const loading = doc.createElement("p");
    loading.className = "lh-listening-panel__status";
    loading.textContent = "Đang tải thống kê...";
    progView.append(loading);
    try {
      const progress = await ctx.call<ListeningProgress>("get-progress", {});
      if (disposed) return;
      progView.replaceChildren();

      const stats = doc.createElement("div");
      stats.className = "lh-listening-stats-grid";
      const makeStat = (label: string, value: string) => {
        const box = doc.createElement("div");
        box.className = "lh-listening-stat";
        const valEl = doc.createElement("div");
        valEl.className = "lh-listening-stat__value";
        valEl.textContent = value;
        const lblEl = doc.createElement("div");
        lblEl.className = "lh-listening-stat__label";
        lblEl.textContent = label;
        box.append(valEl, lblEl);
        return box;
      };
      stats.append(
        makeStat("Số lượt nghe", String(progress.totalAttempts)),
        makeStat("Đạt chuẩn", String(progress.passedAttempts)),
        makeStat("Độ chính xác TB", progress.averageAccuracy !== null ? `${progress.averageAccuracy}%` : "—"),
      );
      progView.append(stats);

      const weakTitle = doc.createElement("div");
      weakTitle.className = "lh-listening-section-label";
      weakTitle.textContent = "Từ hay nghe thiếu / nghe nhầm";
      progView.append(weakTitle);

      if (!progress.weakWords.length) {
        const empty = doc.createElement("p");
        empty.className = "lh-listening-panel__empty";
        empty.textContent = "Chưa có dữ liệu lỗi nghe. Hoàn thành vài câu Listening trong chat để hệ thống thống kê tự động.";
        progView.append(empty);
      } else {
        const list = doc.createElement("div");
        list.className = "lh-listening-weak-list";
        for (const item of progress.weakWords.slice(0, 25)) {
          const row = doc.createElement("div");
          row.className = "lh-listening-weak-row";
          const word = doc.createElement("strong");
          word.textContent = item.word;
          const detail = doc.createElement("span");
          detail.className = "lh-listening-track-item__meta";
          detail.textContent = `${item.misses} lần${item.lastHeardAs ? ` · nhầm thành "${item.lastHeardAs}"` : ""}`;
          row.append(word, detail);
          list.append(row);
        }
        progView.append(list);
      }
    } catch {
      if (!disposed) {
        progView.replaceChildren();
        const err = doc.createElement("p");
        err.className = "lh-listening-player__error";
        err.textContent = "Không tải được tiến độ nghe.";
        progView.append(err);
      }
    }
  };

  unitSelect.addEventListener("change", () => {
    selectedUnit = unitSelect.value;
    renderTrackList();
  });
  searchInput.addEventListener("input", () => {
    searchQuery = searchInput.value;
    renderTrackList();
  });
  dirSave.addEventListener("click", () => {
    const val = dirInput.value.trim();
    void ctx.call<LibraryResponse>("set-library-dirs", { libraryDirs: val ? [val] : [] }).then(applyLibrary).catch(() => {
      if (!disposed) dirStatus.textContent = "Lưu thư mục thất bại.";
    });
  });

  tabLib.addEventListener("click", () => {
    tabLib.classList.add("is-active");
    tabProg.classList.remove("is-active");
    libView.hidden = false;
    progView.hidden = true;
  });
  tabProg.addEventListener("click", () => {
    tabProg.classList.add("is-active");
    tabLib.classList.remove("is-active");
    libView.hidden = true;
    progView.hidden = false;
    void loadProgress();
  });

  void loadLibrary();

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    signal.removeEventListener("abort", dispose);
    disposePlayer();
    root.remove();
  };
  signal.addEventListener("abort", dispose, { once: true });
  return dispose;
}
