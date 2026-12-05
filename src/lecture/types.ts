/** 강의 녹음 → 정리본 → 공부자료 → 예상문제 */

/** 인식된 문장 조각. t = 녹음 시작부터 초 */
export interface Segment {
  t: number;
  text: string;
}

/** 녹음 중 누른 표시: 중요(★) / 이해 안 됨(?) */
export interface Mark {
  t: number;
  kind: "important" | "confused";
}

/** 음성인식이 끊겼다 다시 시작된 구간 (그 사이 말은 빠졌을 수 있음) */
export interface Gap {
  t: number;
  sec: number;
}

export type QuestionType = "mcq" | "short" | "calc" | "explain";
export type Bloom = "remember" | "understand" | "apply" | "analyze";
export type Difficulty = "기초" | "표준" | "도전";

export interface Question {
  id: string;
  type: QuestionType;
  concept: string;
  bloom: Bloom;
  difficulty: Difficulty;
  stem: string;
  /** 객관식 보기 (4개) */
  options?: string[];
  /** 객관식 정답 번호 (0부터) */
  answerIndex?: number;
  /** 주관식·계산·서술 모범답안 */
  answer?: string;
  /** 정답 해설 */
  explanation: string;
  /** 보기별 해설 (왜 맞고 왜 틀린지) — 오답은 어떤 오해에서 나온 보기인지 */
  optionNotes?: string[];
  /** 근거: [p.3], [12:30] 등 */
  sources: string[];
  /** 검증 결과 */
  verified: boolean;
  /** 검증·수정 이력 (예: "독립 풀이와 정답 불일치 → 수정") */
  checks?: string[];
  /** 학생이 '문제 오류'로 신고 */
  reported?: boolean;
}

export interface Concept {
  name: string;
  /** 출제 가능성 점수 (강조 발언·반복·시간·예제·슬라이드) */
  score: number;
  evidence: string[];
  misconceptions: string[];
  prerequisites: string[];
}

export interface StageResult<T> {
  data: T;
  createdAt: number;
}

export interface Lecture {
  id: string;
  notebookId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  durationSec: number;
  /** 사용한 음성인식 방식 (기록용) */
  engine?: string;
  segments: Segment[];
  marks: Mark[];
  gaps: Gap[];
  /** 강의자료에서 뽑은 용어집 (정리본 교정에 사용) */
  glossary?: StageResult<string[]>;
  /** 정리본 (마크다운, 문단마다 [mm:ss]) */
  cleaned?: StageResult<string>;
  concepts?: StageResult<Concept[]>;
  /** 공부자료 (마크다운) */
  pack?: StageResult<string>;
  quiz?: StageResult<{ questions: Question[]; generated: number; dropped: number; repaired: number }>;
}

export const fmtTime = (sec: number) => {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return (h ? `${h}:${String(m).padStart(2, "0")}` : `${m}`) + `:${String(r).padStart(2, "0")}`;
};
