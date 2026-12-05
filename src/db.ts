import { createStore, get, set, del } from "idb-keyval";
import type { Material, Notebook, Page } from "./types";

const store = createStore("smartnote", "kv");

export interface Meta {
  notebooks: Notebook[];
  pages: Omit<Page, "objects">[];
  materials: Material[];
  activeNotebookId: string | null;
  activePageId: string | null;
}

export async function loadAll(): Promise<{ meta: Meta | undefined; pages: Record<string, Page> }> {
  const meta = await get<Meta>("meta", store);
  const pages: Record<string, Page> = {};
  if (meta) {
    await Promise.all(
      meta.pages.map(async (p) => {
        const objects = (await get(`objs:${p.id}`, store)) ?? [];
        pages[p.id] = { ...p, objects };
      }),
    );
  }
  return { meta, pages };
}

export async function saveMeta(meta: Meta) {
  await set("meta", meta, store);
}

export async function savePageObjects(page: Page) {
  await set(`objs:${page.id}`, page.objects, store);
}

export async function deletePageObjects(pageId: string) {
  await del(`objs:${pageId}`, store);
}

/* ---------------- 강의 녹음 ---------------- */
import type { Lecture } from "./lecture/types";

export async function loadLectures(): Promise<Lecture[]> {
  const ids = (await get<string[]>("lectures:index", store)) ?? [];
  const items = await Promise.all(ids.map((id) => get<Lecture>(`lecture:${id}`, store)));
  return items.filter((x): x is Lecture => !!x);
}

export async function saveLecture(l: Lecture, allIds: string[]) {
  await set(`lecture:${l.id}`, l, store);
  await set("lectures:index", allIds, store);
}

export async function removeLecture(id: string, allIds: string[]) {
  await del(`lecture:${id}`, store);
  await set("lectures:index", allIds, store);
}
