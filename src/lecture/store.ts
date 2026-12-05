import { create } from "zustand";
import type { Lecture } from "./types";
import { loadLectures, removeLecture, saveLecture } from "../db";
import { uid } from "../util";

export type Stage = "clean" | "pack" | "quiz";

export interface Busy {
  stage: Stage;
  /** 진행 안내 문구 (예: "정리 중 3/8 구간") */
  message: string;
  /** 0~1, 모르면 null */
  progress: number | null;
}

interface LectureState {
  loaded: boolean;
  lectures: Lecture[];
  open: boolean;
  activeId: string | null;
  busy: Record<string, Busy | undefined>;
  load(): Promise<void>;
  setOpen(v: boolean): void;
  setActive(id: string | null): void;
  create(notebookId: string, title?: string): Lecture;
  update(id: string, fn: (l: Lecture) => Lecture): void;
  remove(id: string): void;
  setBusy(id: string, b: Busy | undefined): void;
}

const dirty = new Set<string>();
let timer: ReturnType<typeof setTimeout> | undefined;

function scheduleSave(id: string) {
  dirty.add(id);
  // 녹음 중에는 문장이 계속 들어오므로 모아서 저장하되, 늦어도 1.2초 안에는 저장 (계속 미뤄지지 않게)
  if (!timer) timer = setTimeout(flush, 1200);
}

async function flush() {
  clearTimeout(timer);
  timer = undefined;
  {
    const s = useLectures.getState();
    const ids = s.lectures.map((l) => l.id);
    const pending = [...dirty];
    dirty.clear();
    for (const lid of pending) {
      const l = s.lectures.find((x) => x.id === lid);
      if (l) {
        try {
          await saveLecture(l, ids);
        } catch (e) {
          console.error("강의 저장 실패", e);
        }
      }
    }
  }
}

// 앱을 닫거나 다른 앱으로 넘어갈 때 바로 저장
if (typeof window !== "undefined") {
  const now = () => dirty.size && flush();
  window.addEventListener("pagehide", now);
  document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && now());
}

export const useLectures = create<LectureState>()((set, get) => ({
  loaded: false,
  lectures: [],
  open: false,
  activeId: null,
  busy: {},

  async load() {
    if (get().loaded) return;
    let lectures: Lecture[] = [];
    try {
      lectures = await loadLectures();
    } catch (e) {
      console.warn("강의 기록을 불러올 수 없습니다", e);
    }
    set({ loaded: true, lectures: lectures.sort((a, b) => b.createdAt - a.createdAt) });
  },

  setOpen(open) {
    set({ open });
  },

  setActive(activeId) {
    set({ activeId });
  },

  create(notebookId, title) {
    const now = Date.now();
    const d = new Date(now);
    const l: Lecture = {
      id: uid(),
      notebookId,
      title: title ?? `${d.getMonth() + 1}월 ${d.getDate()}일 강의`,
      createdAt: now,
      updatedAt: now,
      durationSec: 0,
      segments: [],
      marks: [],
      gaps: [],
    };
    set({ lectures: [l, ...get().lectures], activeId: l.id });
    scheduleSave(l.id);
    return l;
  },

  update(id, fn) {
    set({ lectures: get().lectures.map((l) => (l.id === id ? { ...fn(l), updatedAt: Date.now() } : l)) });
    scheduleSave(id);
  },

  remove(id) {
    const lectures = get().lectures.filter((l) => l.id !== id);
    set({ lectures, activeId: get().activeId === id ? null : get().activeId });
    removeLecture(
      id,
      lectures.map((l) => l.id),
    ).catch((e) => console.error(e));
  },

  setBusy(id, b) {
    set({ busy: { ...get().busy, [id]: b } });
  },
}));
