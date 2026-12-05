/**
 * 강의 정리·공부자료·예상문제 생성 파이프라인
 *
 * 정리본:  용어집(강의자료) → 녹취를 구간으로 나눠 교정 (3개씩 동시에, 앞 구간 끝을 맥락으로)
 * 공부자료: 개념 지도(출제 비중) → 9구역 공부자료
 * 예상문제: 개념 지도 → 출제 계획(코드) → 생성 → 규칙 검사(코드) → 독립 풀이 → 기준표 검토
 *          → 실패한 문제만 수정 (최대 2회) → 정답 위치 균형 맞추기
 */
import { useLectures, type Busy } from "./store";
import { useStore } from "../store";
import { callJson, callText, type LlmRequest } from "../llm";
import type { Material } from "../types";
import type { Bloom, Concept, Lecture, Question, QuestionType } from "./types";
import { fmtTime } from "./types";
import {
  CONCEPTS_INSTRUCTION,
  GLOSSARY_INSTRUCTION,
  LECTURE_SYSTEM,
  cleanInstruction,
  generateInstruction,
  judgeInstruction,
  packInstruction,
  repairInstruction,
  solveInstruction,
} from "../../shared/lecturePrompts";

const CHUNK_CHARS = 2500;
const CONCURRENCY = 3;

/* ---------------- 공통 ---------------- */

function lecture(id: string): Lecture {
  const l = useLectures.getState().lectures.find((x) => x.id === id);
  if (!l) throw new Error("강의를 찾을 수 없습니다.");
  return l;
}

function materialsFor(l: Lecture): Material[] {
  return useStore.getState().materials.filter((m) => m.notebookId === l.notebookId && m.enabled && m.status === "ready");
}

const settings = () => useStore.getState().settings;
const busy = (id: string, b: Busy | undefined) => useLectures.getState().setBusy(id, b);

function req(l: Lecture, context: string, instruction: string, effort: LlmRequest["effort"], extra: Partial<LlmRequest> = {}): LlmRequest {
  return { system: LECTURE_SYSTEM, context, materials: materialsFor(l), instruction, effort, ...extra };
}

async function pool<T, R>(items: T[], n: number, fn: (t: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    }),
  );
  return out;
}

/** 녹취 + 학생 표시 + 인식 끊김을 시간순 줄로 */
export function transcriptLines(l: Lecture): string[] {
  type Ev = { t: number; line: string };
  const evs: Ev[] = [
    ...l.segments.map((s) => ({ t: s.t, line: `[${fmtTime(s.t)}] ${s.text}` })),
    ...l.marks.map((m) => ({ t: m.t, line: `[${fmtTime(m.t)}] ${m.kind === "important" ? "★ (학생이 '중요' 표시)" : "❓ (학생이 '이해 안 됨' 표시)"}` })),
    ...l.gaps.map((g) => ({ t: g.t, line: `[${fmtTime(g.t)}] (인식 끊김)` })),
  ];
  return evs.sort((a, b) => a.t - b.t).map((e) => e.line);
}

function chunkLines(lines: string[], size: number): string[] {
  const chunks: string[] = [];
  let cur = "";
  for (const line of lines) {
    if (cur && cur.length + line.length > size) {
      chunks.push(cur);
      cur = "";
    }
    cur += (cur ? "\n" : "") + line;
  }
  if (cur) chunks.push(cur);
  return chunks;
}

function studyContext(l: Lecture) {
  const marks = l.marks.map((m) => `${m.kind === "important" ? "★ 중요" : "❓ 이해 안 됨"} [${fmtTime(m.t)}]`).join(", ");
  const body = l.cleaned?.data ?? transcriptLines(l).join("\n");
  return `# 강의 정리본 — ${l.title} (${new Date(l.createdAt).toLocaleDateString("ko-KR")}, ${fmtTime(l.durationSec)})\n${body}\n\n# 학생이 녹음 중 누른 표시\n${marks || "(없음)"}`;
}

/* ---------------- 0~1. 정리본 ---------------- */

export async function ensureGlossary(id: string): Promise<string[]> {
  const l = lecture(id);
  if (l.glossary) return l.glossary.data;
  const mats = materialsFor(l);
  if (!mats.length) return [];
  try {
    const terms = await callJson<string[]>(req(l, "", GLOSSARY_INSTRUCTION, "low"), settings());
    const data = Array.isArray(terms) ? terms.filter((t) => typeof t === "string").slice(0, 120) : [];
    useLectures.getState().update(id, (x) => ({ ...x, glossary: { data, createdAt: Date.now() } }));
    return data;
  } catch {
    return [];
  }
}

export async function runClean(id: string) {
  const l0 = lecture(id);
  const lines = transcriptLines(l0);
  if (!l0.segments.length) throw new Error("녹취 내용이 없습니다. 먼저 녹음하거나 녹취를 붙여 넣으세요.");
  busy(id, { stage: "clean", message: "강의자료에서 용어 모으는 중", progress: 0 });
  try {
    const glossary = await ensureGlossary(id);
    const l = lecture(id);
    const chunks = chunkLines(lines, CHUNK_CHARS);
    let done = 0;
    busy(id, { stage: "clean", message: `정리 중 0/${chunks.length} 구간`, progress: 0 });
    const parts = await pool(chunks, CONCURRENCY, async (chunk, i) => {
      const prevTail = i > 0 ? chunks[i - 1].slice(-400) : "";
      const text = await callText(req(l, "", cleanInstruction({ index: i, total: chunks.length, glossary, prevTail, chunk }), "medium", { maxTokens: 16000 }), settings());
      done++;
      busy(id, { stage: "clean", message: `정리 중 ${done}/${chunks.length} 구간`, progress: done / chunks.length });
      return text.trim();
    });
    useLectures.getState().update(id, (x) => ({ ...x, cleaned: { data: parts.join("\n\n"), createdAt: Date.now() }, concepts: undefined }));
  } finally {
    busy(id, undefined);
  }
}

/* ---------------- 2. 개념 지도 ---------------- */

async function ensureConcepts(id: string): Promise<Concept[]> {
  const l = lecture(id);
  if (l.concepts) return l.concepts.data;
  const out = await callJson<{ concepts: Concept[] }>(req(l, studyContext(l), CONCEPTS_INSTRUCTION, "high"), settings());
  const concepts = (out.concepts ?? [])
    .filter((c) => c && c.name)
    .map((c) => ({
      name: String(c.name),
      score: Math.max(0, Math.min(10, Number(c.score) || 0)),
      evidence: (c.evidence ?? []).map(String),
      misconceptions: (c.misconceptions ?? []).map(String),
      prerequisites: (c.prerequisites ?? []).map(String),
    }))
    .sort((a, b) => b.score - a.score);
  if (!concepts.length) throw new Error("핵심 개념을 찾지 못했습니다. 녹취가 너무 짧은지 확인하세요.");
  useLectures.getState().update(id, (x) => ({ ...x, concepts: { data: concepts, createdAt: Date.now() } }));
  return concepts;
}

/* ---------------- 3. 공부자료 ---------------- */

export async function runPack(id: string) {
  try {
    if (!lecture(id).cleaned) await runClean(id);
    busy(id, { stage: "pack", message: "핵심 개념과 출제 비중 정리 중", progress: null });
    const concepts = await ensureConcepts(id);
    const l = lecture(id);
    busy(id, { stage: "pack", message: "공부자료 쓰는 중", progress: null });
    const date = new Date(l.createdAt).toLocaleDateString("ko-KR");
    const md = await callText(
      req(l, studyContext(l), packInstruction(JSON.stringify(concepts, null, 1), date), "high", {
        onText: (t) => busy(id, { stage: "pack", message: `공부자료 쓰는 중 (${t.length.toLocaleString()}자)`, progress: null }),
      }),
      settings(),
    );
    useLectures.getState().update(id, (x) => ({ ...x, pack: { data: md.trim(), createdAt: Date.now() } }));
  } finally {
    busy(id, undefined);
  }
}

/* ---------------- 4. 예상문제 ---------------- */

interface PlanItem {
  id: string;
  concept: string;
  type: QuestionType;
  bloom: Bloom;
  difficulty: Question["difficulty"];
}

/** 출제 계획: 출제 비중에 비례해 문제 수 배분, 인지수준 30/40/30, 유형 50/20/15/15 */
export function makeBlueprint(concepts: Concept[], n: number): PlanItem[] {
  const weights = concepts.map((c) => Math.max(1, c.score));
  const total = weights.reduce((a, b) => a + b, 0);
  const raw = weights.map((w) => (w / total) * n);
  const counts = raw.map(Math.floor);
  let left = n - counts.reduce((a, b) => a + b, 0);
  raw.map((r, i) => [r - Math.floor(r), i] as const).sort((a, b) => b[0] - a[0]).forEach(([, i]) => {
    if (left-- > 0) counts[i]++;
  });
  const blooms: Bloom[] = ["understand", "remember", "apply", "understand", "remember", "analyze", "understand", "apply", "remember", "understand"];
  const types: QuestionType[] = ["mcq", "mcq", "short", "mcq", "calc", "mcq", "explain", "mcq", "short", "mcq", "calc", "explain", "mcq"];
  const diff = (b: Bloom): Question["difficulty"] => (b === "remember" ? "기초" : b === "analyze" ? "도전" : "표준");
  const plan: PlanItem[] = [];
  concepts.forEach((c, ci) => {
    for (let k = 0; k < counts[ci]; k++) {
      const i = plan.length;
      const bloom = blooms[i % blooms.length];
      plan.push({ id: `q${i + 1}`, concept: c.name, type: types[i % types.length], bloom, difficulty: diff(bloom) });
    }
  });
  return plan;
}

const ABSOLUTE = /(항상|절대|반드시|결코|모든 경우|전혀)/;
const BANNED_OPTION = /(모두 (옳|맞|정답)|정답 없음|위의 모든|보기 모두|해당 없음)/;

/** 코드 규칙 검사: 형식 오류·단서·금지 보기. 일부는 자동으로 고침 */
export function lint(q: Question): { q: Question; problems: string[] } {
  const problems: string[] = [];
  const fixed = { ...q };
  // 부정 표현은 굵게 (자동 수정)
  fixed.stem = fixed.stem.replace(/(?<!\*\*)(옳지 않은|틀린|아닌|없는|않은)(\s*것)(?!\*\*)/g, "**$1$2**");
  if (!fixed.stem?.trim()) problems.push("문제 문장이 비어 있음");
  if (!fixed.explanation?.trim()) problems.push("해설이 없음");
  if (!fixed.sources?.length) problems.push("근거(출처)가 없음");
  if (fixed.type === "mcq") {
    const o = fixed.options ?? [];
    if (o.length !== 4) problems.push(`보기가 4개가 아님 (${o.length}개)`);
    if (new Set(o.map((x) => x.trim())).size !== o.length) problems.push("같은 보기가 반복됨");
    const ai = fixed.answerIndex;
    if (typeof ai !== "number" || ai < 0 || ai >= o.length) problems.push("정답 번호가 올바르지 않음");
    else {
      const others = o.filter((_, i) => i !== ai);
      const avg = others.reduce((a, b) => a + b.length, 0) / Math.max(1, others.length);
      if (o[ai].length > 12 && o[ai].length > avg * 1.6) problems.push("정답 보기만 유난히 김 (답이 드러남)");
      const stemWords = new Set((fixed.stem.match(/[가-힣A-Za-z]{2,}/g) ?? []).map((w) => w.toLowerCase()));
      const keyOnly = (o[ai].match(/[가-힣A-Za-z]{2,}/g) ?? []).filter((w) => stemWords.has(w.toLowerCase()) && !others.some((x) => x.includes(w)));
      if (keyOnly.length >= 2) problems.push(`문제의 단어가 정답 보기에만 반복됨 (${keyOnly.slice(0, 3).join(", ")})`);
    }
    if (o.some((x) => BANNED_OPTION.test(x))) problems.push("'모두 정답/정답 없음' 형태의 보기 사용");
    if (o.some((x) => ABSOLUTE.test(x))) problems.push("보기에 단정어(항상·절대 등)가 있어 답이 드러날 수 있음");
    if ((fixed.optionNotes?.length ?? 0) !== o.length) problems.push("보기별 해설 수가 보기 수와 다름");
  } else if (!fixed.answer?.trim()) problems.push("모범답안이 없음");
  return { q: fixed, problems };
}

function bigrams(s: string) {
  const t = s.replace(/\s+/g, "");
  const set = new Set<string>();
  for (let i = 0; i < t.length - 1; i++) set.add(t.slice(i, i + 2));
  return set;
}
function similar(a: string, b: string) {
  const A = bigrams(a), B = bigrams(b);
  let inter = 0;
  A.forEach((x) => B.has(x) && inter++);
  return inter / Math.max(1, A.size + B.size - inter);
}

/** 정답 위치가 한쪽으로 쏠리지 않게 보기 순서를 돌림 */
export function balancePositions(qs: Question[]): Question[] {
  let k = 0;
  return qs.map((q) => {
    if (q.type !== "mcq" || !q.options || typeof q.answerIndex !== "number") return q;
    const target = k++ % q.options.length;
    const shift = (target - q.answerIndex + q.options.length) % q.options.length;
    const rot = <T,>(arr: T[]) => arr.map((_, i) => arr[(i - shift + arr.length) % arr.length]);
    return { ...q, options: rot(q.options), optionNotes: q.optionNotes ? rot(q.optionNotes) : undefined, answerIndex: target };
  });
}

function normalize(raw: unknown, plan?: PlanItem): Question | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const type = (["mcq", "short", "calc", "explain"].includes(String(r.type)) ? r.type : plan?.type ?? "short") as QuestionType;
  return {
    id: String(r.id ?? plan?.id ?? Math.random().toString(36).slice(2)),
    type,
    concept: String(r.concept ?? plan?.concept ?? ""),
    bloom: (r.bloom as Bloom) ?? plan?.bloom ?? "understand",
    difficulty: (r.difficulty as Question["difficulty"]) ?? plan?.difficulty ?? "표준",
    stem: String(r.stem ?? ""),
    options: Array.isArray(r.options) ? r.options.map(String) : undefined,
    answerIndex: typeof r.answerIndex === "number" ? r.answerIndex : undefined,
    answer: r.answer != null ? String(r.answer) : undefined,
    explanation: String(r.explanation ?? ""),
    optionNotes: Array.isArray(r.optionNotes) ? r.optionNotes.map(String) : undefined,
    sources: Array.isArray(r.sources) ? r.sources.map(String) : [],
    verified: false,
    checks: [],
  };
}

interface SolverOut {
  id: string;
  choice?: number;
  defensible?: number[];
  answer?: string;
  answerable?: boolean;
  note?: string;
}
interface JudgeOut {
  id: string;
  pass: boolean;
  failed?: number[];
  reason?: string;
}

export async function runQuiz(id: string, count: number) {
  try {
    if (!lecture(id).cleaned) await runClean(id);
    const set = (message: string, progress: number | null) => busy(id, { stage: "quiz", message, progress });
    set("핵심 개념과 출제 비중 정리 중", 0.05);
    const concepts = await ensureConcepts(id);
    const l = lecture(id);
    const ctx = studyContext(l);
    const conceptsJson = JSON.stringify(concepts, null, 1);
    const plan = makeBlueprint(concepts, count);

    // 1) 생성 (10문제씩 나눠 동시에)
    set(`문제 ${plan.length}개 만드는 중`, 0.15);
    const batches: PlanItem[][] = [];
    for (let i = 0; i < plan.length; i += 10) batches.push(plan.slice(i, i + 10));
    const generated = (
      await pool(batches, 2, async (b) => {
        const text = b.map((p) => `${p.id} | 개념: ${p.concept} | 유형: ${p.type} | 인지수준: ${p.bloom} | 난이도: ${p.difficulty}`).join("\n");
        const out = await callJson<unknown[]>(req(l, ctx, generateInstruction(conceptsJson, text), "high", { maxTokens: 32000 }), settings());
        return (Array.isArray(out) ? out : []).map((r, i) => normalize(r, b[i])).filter((q): q is Question => !!q && !!q.stem);
      })
    ).flat();

    // 중복 제거
    const unique: Question[] = [];
    for (const q of generated) if (!unique.some((u) => similar(u.stem, q.stem) > 0.75)) unique.push(q);
    let dropped = generated.length - unique.length;
    let repaired = 0;

    let pending = unique;
    const passed: Question[] = [];
    for (let round = 0; round <= 2 && pending.length; round++) {
      const label = round === 0 ? "" : ` (수정 ${round}회차)`;
      // 2) 규칙 검사
      const linted = pending.map(lint);
      const problems = new Map<string, string[]>(linted.map(({ q, problems }) => [q.id, [...problems]]));
      const items = linted.map((x) => x.q);

      // 3) 독립 풀이 (정답을 보여 주지 않음)
      set(`정답을 모르는 상태로 다시 풀어 검증 중${label}`, 0.45 + round * 0.15);
      const blind = items.map((q) => ({ id: q.id, type: q.type, stem: q.stem, options: q.options }));
      const solved = await callJson<SolverOut[]>(req(l, ctx, solveInstruction(JSON.stringify(blind, null, 1)), "high"), settings()).catch(() => [] as SolverOut[]);
      const byId = new Map((Array.isArray(solved) ? solved : []).map((s) => [String(s.id), s]));
      for (const q of items) {
        const s = byId.get(q.id);
        const p = problems.get(q.id)!;
        if (!s) {
          p.push("독립 풀이 결과가 없음");
          continue;
        }
        if (s.answerable === false) p.push("강의자료·녹취만으로는 풀 수 없음");
        if (q.type === "mcq") {
          if (s.choice !== q.answerIndex) p.push(`독립 풀이는 ${Number(s.choice) + 1}번을 골라 정답(${(q.answerIndex ?? 0) + 1}번)과 다름`);
          if ((s.defensible?.length ?? 0) > 1) p.push(`정답이 될 수 있는 보기가 여럿 (${s.defensible!.map((d) => d + 1).join(", ")}번)`);
        }
        if (s.note) q.checks = [...(q.checks ?? []), `풀이 메모: ${s.note}`];
      }

      // 4) 기준표 검토 (정답·독립 풀이를 함께 보여 줌)
      set(`품질 기준표로 검토 중${label}`, 0.6 + round * 0.15);
      const forJudge = items.map((q) => ({ ...q, checks: undefined, verified: undefined, solver: byId.get(q.id) ?? null, ruleProblems: problems.get(q.id) }));
      const judged = await callJson<JudgeOut[]>(req(l, ctx, judgeInstruction(JSON.stringify(forJudge, null, 1)), "medium"), settings()).catch(() => [] as JudgeOut[]);
      const jById = new Map((Array.isArray(judged) ? judged : []).map((j) => [String(j.id), j]));
      for (const q of items) {
        const j = jById.get(q.id);
        if (j && !j.pass) problems.get(q.id)!.push(`기준 ${(j.failed ?? []).join(",")} 미충족: ${j.reason ?? ""}`);
      }

      const ok = items.filter((q) => !problems.get(q.id)!.length);
      const bad = items.filter((q) => problems.get(q.id)!.length);
      ok.forEach((q) => passed.push({ ...q, verified: true, checks: [...(q.checks ?? []), "독립 풀이 일치", "기준표 통과", ...(round ? [`${round}회 수정 후 통과`] : [])] }));
      if (!bad.length) break;
      if (round === 2) {
        dropped += bad.length;
        break;
      }
      // 5) 수정
      set(`검토에서 걸린 ${bad.length}문제 고치는 중`, 0.75 + round * 0.1);
      const toFix = bad.map((q) => ({ ...q, checks: undefined, verified: undefined, problems: problems.get(q.id) }));
      const fixedRaw = await callJson<unknown[]>(req(l, ctx, repairInstruction(JSON.stringify(toFix, null, 1)), "high", { maxTokens: 32000 }), settings()).catch(() => [] as unknown[]);
      const fixed = (Array.isArray(fixedRaw) ? fixedRaw : [])
        .map((r) => normalize(r))
        .filter((q): q is Question => !!q && bad.some((b) => b.id === q.id));
      repaired += fixed.length;
      dropped += bad.length - fixed.length;
      pending = fixed;
    }

    // 계획 순서대로 정렬 후 정답 위치 균형
    const order = new Map(plan.map((p, i) => [p.id, i]));
    const questions = balancePositions(passed.sort((a, b) => (order.get(a.id) ?? 99) - (order.get(b.id) ?? 99)));
    useLectures.getState().update(id, (x) => ({ ...x, quiz: { data: { questions, generated: generated.length, dropped, repaired }, createdAt: Date.now() } }));
  } finally {
    busy(id, undefined);
  }
}
