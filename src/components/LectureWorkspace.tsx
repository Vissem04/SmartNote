import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  BookOpen,
  Check,
  ClipboardPaste,
  Copy,
  Download,
  Flag,
  HelpCircle,
  Loader2,
  Mic,
  Plus,
  RefreshCw,
  ShieldCheck,
  Square,
  Star,
  Trash2,
  X,
} from "lucide-react";
import { useStore, activeNotebook } from "../store";
import { useLectures } from "../lecture/store";
import type { Lecture, Question } from "../lecture/types";
import { fmtTime } from "../lecture/types";
import { detectEngine, keepScreenOn, type SttEngine } from "../lecture/stt";
import { ensureGlossary, runClean, runPack, runQuiz, transcriptLines } from "../lecture/pipeline";
import { Markdown } from "./Markdown";
import { saveFile } from "../fileSave";

type Tab = "record" | "clean" | "pack" | "quiz";

export function LectureWorkspace() {
  const nb = useStore(activeNotebook);
  const all = useLectures((s) => s.lectures);
  const activeId = useLectures((s) => s.activeId);
  const lectures = useMemo(() => all.filter((l) => l.notebookId === nb?.id), [all, nb?.id]);
  const lec = lectures.find((l) => l.id === activeId) ?? lectures[0];
  const [tab, setTab] = useState<Tab>("record");
  const [importing, setImporting] = useState(false);
  const st = useLectures.getState;

  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && !importing && st().setOpen(false);
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [importing, st]);

  const newLecture = () => {
    if (!nb) return;
    st().create(nb.id);
    setTab("record");
  };

  return (
    <div className="lecture-ws">
      <header className="lw-head">
        <button className="btn soft" onClick={() => st().setOpen(false)}>
          <ArrowLeft size={16} /> 노트로
        </button>
        <div className="lw-title">
          <Mic size={17} /> 강의 녹음 · <span>{nb?.title}</span>
        </div>
        <span className="spacer" />
      </header>

      <div className="lw-body">
        <aside className="lw-list">
          <button className="btn primary-accent block" onClick={newLecture}>
            <Plus size={16} /> 새 강의 녹음
          </button>
          <button className="btn soft block" onClick={() => setImporting(true)}>
            <ClipboardPaste size={15} /> 녹취 붙여넣기
          </button>
          <div className="lw-items">
            {lectures.length === 0 && <div className="empty-hint">아직 녹음한 강의가 없습니다.</div>}
            {lectures.map((l) => (
              <button key={l.id} className={`lw-item ${l.id === lec?.id ? "active" : ""}`} onClick={() => st().setActive(l.id)}>
                <b>{l.title}</b>
                <span>
                  {fmtTime(l.durationSec)} · {l.segments.length}문장
                  {l.pack ? " · 공부자료" : ""}
                  {l.quiz ? ` · 문제 ${l.quiz.data.questions.length}` : ""}
                </span>
              </button>
            ))}
          </div>
        </aside>

        <main className="lw-main">
          {!lec ? (
            <div className="lw-empty">
              <Mic size={34} />
              <h2>강의를 녹음하고 시험공부 자료를 만들어 보세요</h2>
              <ol>
                <li>강의를 들으며 녹음하면 말이 글자로 기록됩니다. 교수님이 강조할 때 ★중요를 눌러 두세요.</li>
                <li>강의자료(노트의 📚 강의자료)를 참고해 잘못 들린 용어를 바로잡은 정리본을 만듭니다.</li>
                <li>정리본으로 초심자용 공부자료와 검증된 예상문제를 만듭니다.</li>
              </ol>
              <button className="btn primary-accent" onClick={newLecture}>
                <Plus size={16} /> 새 강의 녹음
              </button>
            </div>
          ) : (
            <LectureView key={lec.id} lec={lec} tab={tab} setTab={setTab} />
          )}
        </main>
      </div>

      {importing && nb && (
        <ImportDialog
          onClose={() => setImporting(false)}
          onImport={(title, text) => {
            const l = st().create(nb.id, title || undefined);
            const segs = parseTranscript(text);
            st().update(l.id, (x) => ({ ...x, segments: segs, durationSec: segs.length ? segs[segs.length - 1].t + 10 : 0, engine: "붙여넣기" }));
            setImporting(false);
            setTab("record");
          }}
        />
      )}
    </div>
  );
}

/* ---------------- 강의 하나 ---------------- */

function LectureView({ lec, tab, setTab }: { lec: Lecture; tab: Tab; setTab: (t: Tab) => void }) {
  const busy = useLectures((s) => s.busy[lec.id]);
  const materials = useStore((s) => s.materials.filter((m) => m.notebookId === lec.notebookId && m.enabled && m.status === "ready").length);
  const toast = useStore((s) => s.toast);
  const upd = (fn: (l: Lecture) => Lecture) => useLectures.getState().update(lec.id, fn);

  const run = async (what: "clean" | "pack" | "quiz", n = 12) => {
    try {
      if (what === "clean") await runClean(lec.id);
      else if (what === "pack") await runPack(lec.id);
      else await runQuiz(lec.id, n);
      setTab(what);
      toast(what === "clean" ? "정리본을 만들었습니다." : what === "pack" ? "공부자료를 만들었습니다." : "예상문제를 만들었습니다.", "success");
    } catch (e) {
      toast((e as Error).message, "error");
    }
  };

  return (
    <div className="lw-lecture">
      <div className="lw-lec-head">
        <input className="lw-name" value={lec.title} onChange={(e) => upd((l) => ({ ...l, title: e.target.value }))} aria-label="강의 제목" />
        <span className="lw-meta">
          {new Date(lec.createdAt).toLocaleDateString("ko-KR")} · {fmtTime(lec.durationSec)} · 강의자료 {materials}개 참고
        </span>
        <button
          className="icon-btn danger"
          title="강의 삭제"
          onClick={() => {
            useLectures.getState().remove(lec.id);
            toast("강의를 삭제했습니다.", "info");
          }}
        >
          <Trash2 size={16} />
        </button>
      </div>

      <nav className="lw-tabs">
        {(
          [
            ["record", "녹음·녹취", true],
            ["clean", "정리본", !!lec.cleaned],
            ["pack", "공부자료", !!lec.pack],
            ["quiz", "예상문제", !!lec.quiz],
          ] as const
        ).map(([id, label, has]) => (
          <button key={id} className={`lw-tab ${tab === id ? "active" : ""}`} onClick={() => setTab(id)}>
            {label}
            {has && id !== "record" && <Check size={13} />}
          </button>
        ))}
      </nav>

      {busy && (
        <div className="lw-busy">
          <Loader2 size={15} className="spin" />
          <span>{busy.message}</span>
          {busy.progress != null && (
            <span className="bar">
              <i style={{ width: `${Math.round(busy.progress * 100)}%` }} />
            </span>
          )}
        </div>
      )}

      <div className="lw-panel">
        {tab === "record" && <RecordPanel lec={lec} onNext={() => run("clean")} busy={!!busy} />}
        {tab === "clean" && (
          <StagePanel
            has={!!lec.cleaned}
            busy={!!busy}
            title="정리본"
            desc="음성인식 녹취를 강의자료의 용어로 바로잡고, 띄어쓰기·문장부호를 정리합니다. 내용을 보태지 않으며, 확실하지 않은 부분은 ⟦? ⟧ 로 표시합니다."
            action="정리본 만들기"
            onRun={() => run("clean")}
          >
            {lec.cleaned && <CleanView lec={lec} />}
          </StagePanel>
        )}
        {tab === "pack" && (
          <StagePanel
            has={!!lec.pack}
            busy={!!busy}
            title="공부자료"
            desc="핵심 한 장 → 용어 → 시험 출제 포인트 → 개념 설명 → 풀이 예제 → 흔한 오해 → 비교표 → 스스로 설명하기 → 플래시카드·복습 일정 순서로, 스스로 떠올려 보며 공부하도록 구성합니다."
            action="공부자료 만들기"
            onRun={() => run("pack")}
          >
            {lec.pack && <PackView lec={lec} />}
          </StagePanel>
        )}
        {tab === "quiz" && <QuizPanel lec={lec} busy={!!busy} onRun={(n) => run("quiz", n)} />}
      </div>
    </div>
  );
}

function StagePanel(p: { has: boolean; busy: boolean; title: string; desc: string; action: string; onRun: () => void; children?: React.ReactNode }) {
  return (
    <div className="stage-panel">
      <div className="stage-bar">
        <p>{p.desc}</p>
        <button className={`btn ${p.has ? "soft" : "primary-accent"}`} disabled={p.busy} onClick={p.onRun}>
          {p.has ? <RefreshCw size={15} /> : <ShieldCheck size={15} />}
          {p.has ? "다시 만들기" : p.action}
        </button>
      </div>
      {p.children}
    </div>
  );
}

/* ---------------- 녹음 ---------------- */

function RecordPanel({ lec, onNext, busy }: { lec: Lecture; onNext: () => void; busy: boolean }) {
  const [engine, setEngine] = useState<SttEngine | null | "loading">("loading");
  const [recording, setRecording] = useState(false);
  const [partial, setPartial] = useState("");
  const [now, setNow] = useState(lec.durationSec);
  const [stopNote, setStopNote] = useState<string | null>(null);
  const base = useRef({ startedAt: 0, offset: 0, phraseAt: -1 });
  const listRef = useRef<HTMLDivElement>(null);
  const toast = useStore((s) => s.toast);
  const upd = (fn: (l: Lecture) => Lecture) => useLectures.getState().update(lec.id, fn);

  useEffect(() => {
    detectEngine().then(setEngine);
    // 강의자료 용어를 미리 모아 두면 정리본 교정과 (지원하는) 브라우저 인식에 쓰임
    ensureGlossary(lec.id).catch(() => {});
  }, [lec.id]);

  const elapsed = () => base.current.offset + (Date.now() - base.current.startedAt) / 1000;

  useEffect(() => {
    if (!recording) return;
    const t = setInterval(() => setNow(elapsed()), 500);
    return () => clearInterval(t);
  }, [recording]);

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
  }, [lec.segments.length, partial]);

  useEffect(
    () => () => {
      // 화면을 떠나면 정지
      if (typeof engine === "object" && engine) engine.stop().catch(() => {});
      keepScreenOn(false);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [engine],
  );

  const start = () => {
    if (!engine || engine === "loading") return;
    setStopNote(null);
    base.current = { startedAt: Date.now(), offset: lec.durationSec, phraseAt: -1 };
    // 반드시 클릭 처리 안에서 바로 시작 (claude.ai 받아쓰기 조건)
    const p = engine.start(
      {
        onPartial: (text) => {
          if (text && base.current.phraseAt < 0) base.current.phraseAt = elapsed();
          setPartial(text);
        },
        onFinal: (text) => {
          const clean = text.trim();
          if (!clean) return;
          const t = base.current.phraseAt >= 0 ? base.current.phraseAt : elapsed();
          base.current.phraseAt = -1;
          upd((l) => ({ ...l, segments: [...l.segments, { t: Math.round(t * 10) / 10, text: clean }], durationSec: Math.max(l.durationSec, Math.round(elapsed())) }));
        },
        onGap: () => upd((l) => ({ ...l, gaps: [...l.gaps, { t: Math.round(elapsed()), sec: 0 }] })),
        onEnd: (reason, message) => {
          setRecording(false);
          setPartial("");
          keepScreenOn(false);
          upd((l) => ({ ...l, durationSec: Math.max(l.durationSec, Math.round(elapsed())) }));
          if (reason !== "stopped") setStopNote(message ?? "받아쓰기가 멈췄습니다.");
        },
      },
      { phrases: lec.glossary?.data },
    );
    setRecording(true);
    keepScreenOn(true);
    upd((l) => ({ ...l, engine: engine.label }));
    p.catch((e: Error) => {
      setRecording(false);
      keepScreenOn(false);
      toast(e.message, "error");
    });
  };

  const stop = async () => {
    if (engine && engine !== "loading") await engine.stop();
    setRecording(false);
    keepScreenOn(false);
  };

  const mark = (kind: "important" | "confused") => {
    const t = recording ? elapsed() : lec.durationSec;
    upd((l) => ({ ...l, marks: [...l.marks, { t: Math.round(t), kind }] }));
  };

  const lines = transcriptLines(lec);

  return (
    <div className="rec">
      <div className="rec-controls">
        {recording ? (
          <button className="rec-btn on" onClick={stop}>
            <Square size={22} fill="currentColor" />
            <span>정지</span>
          </button>
        ) : (
          <button className="rec-btn" onClick={start} disabled={!engine || engine === "loading"}>
            <Mic size={24} />
            <span>{lec.segments.length ? "이어서 받아쓰기" : "녹음 시작"}</span>
          </button>
        )}
        <div className="rec-time">
          <b>{fmtTime(recording ? now : lec.durationSec)}</b>
          <span>{recording ? "듣는 중" : lec.segments.length ? `${lec.segments.length}문장 기록됨` : "대기"}</span>
        </div>
        <div className="rec-marks">
          <button className="mark-btn" onClick={() => mark("important")} title="교수님이 강조할 때 눌러 두면 시험 출제 포인트에 반영됩니다">
            <Star size={20} /> 중요
          </button>
          <button className="mark-btn" onClick={() => mark("confused")} title="이해가 안 된 부분을 표시하면 공부자료에서 더 쉽게 풀어 줍니다">
            <HelpCircle size={20} /> 이해 안 됨
          </button>
        </div>
      </div>

      <div className="rec-engine">
        {engine === "loading" ? (
          "음성인식 확인 중…"
        ) : engine ? (
          <>
            <b>{engine.label}</b>
            {engine.notes.map((n) => (
              <span key={n}>· {n}</span>
            ))}
            {lec.glossary?.data.length ? <span>· 강의자료 용어 {lec.glossary.data.length}개 준비됨</span> : null}
          </>
        ) : (
          <>
            <b>이 화면에서는 음성인식을 쓸 수 없습니다.</b>
            <span>· 크롬 브라우저나 태블릿 앱에서 녹음하거나, 다른 앱의 녹취를 '녹취 붙여넣기'로 가져오세요.</span>
          </>
        )}
      </div>

      {stopNote && (
        <div className="rec-alert">
          {stopNote}
          <button className="btn primary-accent" onClick={start}>
            <Mic size={15} /> 이어서 받아쓰기
          </button>
        </div>
      )}

      <div className="rec-transcript" ref={listRef}>
        {lines.length === 0 && !partial && <div className="empty-hint">녹음을 시작하면 강의 내용이 여기에 기록됩니다.</div>}
        {lines.map((line, i) => {
          const m = /^\[([^\]]+)\] (.*)$/.exec(line);
          const kind = m?.[2].startsWith("★") ? "mark imp" : m?.[2].startsWith("❓") ? "mark conf" : m?.[2].startsWith("(인식 끊김)") ? "gap" : "";
          return (
            <p key={i} className={kind}>
              <time>{m?.[1]}</time>
              {m?.[2]}
            </p>
          );
        })}
        {partial && (
          <p className="partial">
            <time>{fmtTime(now)}</time>
            {partial}
          </p>
        )}
      </div>

      {!recording && lec.segments.length > 0 && (
        <div className="rec-next">
          <span>녹음을 마쳤다면 강의자료로 용어를 바로잡은 정리본을 만드세요.</span>
          <button className="btn primary-accent" disabled={busy} onClick={onNext}>
            <ShieldCheck size={15} /> 정리본 만들기
          </button>
        </div>
      )}
    </div>
  );
}

/* ---------------- 정리본 / 공부자료 ---------------- */

function CleanView({ lec }: { lec: Lecture }) {
  const [raw, setRaw] = useState(false);
  const uncertain = (lec.cleaned!.data.match(/⟦\?/g) ?? []).length;
  // ⟦? … ⟧ 를 눈에 띄게
  const md = lec.cleaned!.data.replace(/⟦\?\s*([^⟧]*)⟧/g, '<mark title="음성인식이 불확실한 부분">$1 (?)</mark>');
  return (
    <div className="doc">
      <div className="doc-tools">
        <span>
          확인 필요 {uncertain}곳 · {new Date(lec.cleaned!.createdAt).toLocaleString("ko-KR")}
        </span>
        <span className="spacer" />
        <button className={`chip ${raw ? "on" : ""}`} onClick={() => setRaw(!raw)}>
          {raw ? "정리본 보기" : "원문 녹취 보기"}
        </button>
        <DocActions text={lec.cleaned!.data} name={`${lec.title}-정리본.md`} />
      </div>
      {raw ? <pre className="raw">{transcriptLines(lec).join("\n")}</pre> : <Markdown>{md}</Markdown>}
    </div>
  );
}

function PackView({ lec }: { lec: Lecture }) {
  return (
    <div className="doc">
      <div className="doc-tools">
        <span>{new Date(lec.pack!.createdAt).toLocaleString("ko-KR")}</span>
        <span className="spacer" />
        <DocActions text={lec.pack!.data} name={`${lec.title}-공부자료.md`} />
      </div>
      <Markdown className="pack">{lec.pack!.data}</Markdown>
    </div>
  );
}

function DocActions({ text, name }: { text: string; name: string }) {
  const toast = useStore((s) => s.toast);
  return (
    <>
      <button
        className="icon-btn sm"
        title="복사"
        onClick={() =>
          navigator.clipboard
            .writeText(text)
            .then(() => toast("복사했습니다.", "success"))
            .catch(() => toast("복사할 수 없는 환경입니다. 글을 직접 선택해 복사하세요.", "info"))
        }
      >
        <Copy size={14} />
      </button>
      <button className="icon-btn sm" title="파일로 저장(.md)" onClick={() => saveFile(new Blob([text], { type: "text/markdown" }), name).catch((e: Error) => toast(e.message, "error"))}>
        <Download size={14} />
      </button>
    </>
  );
}

/* ---------------- 예상문제 ---------------- */

function QuizPanel({ lec, busy, onRun }: { lec: Lecture; busy: boolean; onRun: (n: number) => void }) {
  const [n, setN] = useState(12);
  const quiz = lec.quiz?.data;
  const [answers, setAnswers] = useState<Record<string, number | string | undefined>>({});
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const mcq = quiz?.questions.filter((q) => q.type === "mcq") ?? [];
  const graded = mcq.filter((q) => typeof answers[q.id] === "number");
  const correct = graded.filter((q) => answers[q.id] === q.answerIndex).length;

  const report = (q: Question) =>
    useLectures.getState().update(lec.id, (l) =>
      l.quiz ? { ...l, quiz: { ...l.quiz, data: { ...l.quiz.data, questions: l.quiz.data.questions.map((x) => (x.id === q.id ? { ...x, reported: !x.reported } : x)) } } } : l,
    );

  return (
    <div className="stage-panel">
      <div className="stage-bar">
        <p>
          출제 비중(교수님 강조·★·반복·수업 예제)에 따라 문제를 배분하고, 정답을 모르는 상태로 다시 풀어 보는 검증과 품질 기준표 검토를 통과한 문제만 남깁니다. 걸린 문제는 최대 2번 고치고, 그래도 안 되면 뺍니다.
        </p>
        <div className="quiz-run">
          <select value={n} onChange={(e) => setN(Number(e.target.value))} aria-label="문제 수">
            {[8, 12, 20].map((x) => (
              <option key={x} value={x}>
                {x}문제
              </option>
            ))}
          </select>
          <button className={`btn ${quiz ? "soft" : "primary-accent"}`} disabled={busy} onClick={() => onRun(n)}>
            {quiz ? <RefreshCw size={15} /> : <ShieldCheck size={15} />}
            {quiz ? "다시 만들기" : "예상문제 만들기"}
          </button>
        </div>
      </div>

      {quiz && (
        <>
          <div className="quiz-stats">
            <span>
              <ShieldCheck size={14} /> 검증 통과 <b>{quiz.questions.length}</b>
            </span>
            <span>생성 {quiz.generated}</span>
            <span>수정 {quiz.repaired}</span>
            <span>제외 {quiz.dropped}</span>
            {graded.length > 0 && (
              <span className="score">
                객관식 {correct}/{graded.length} 맞음
              </span>
            )}
          </div>
          <div className="quiz-list">
            {quiz.questions.map((q, i) => (
              <QuestionCard
                key={q.id}
                q={q}
                no={i + 1}
                answer={answers[q.id]}
                revealed={!!revealed[q.id]}
                onAnswer={(a) => setAnswers({ ...answers, [q.id]: a })}
                onReveal={() => setRevealed({ ...revealed, [q.id]: true })}
                onReport={() => report(q)}
              />
            ))}
          </div>
        </>
      )}
    </div>
  );
}

const TYPE_LABEL = { mcq: "객관식", short: "단답형", calc: "계산", explain: "서술형" } as const;
const BLOOM_LABEL = { remember: "기억", understand: "이해", apply: "적용", analyze: "분석" } as const;

function QuestionCard(p: {
  q: Question;
  no: number;
  answer: number | string | undefined;
  revealed: boolean;
  onAnswer(a: number | string): void;
  onReveal(): void;
  onReport(): void;
}) {
  const { q } = p;
  const chosen = typeof p.answer === "number" ? p.answer : undefined;
  const done = q.type === "mcq" ? chosen !== undefined : p.revealed;
  return (
    <article className={`qcard ${q.reported ? "reported" : ""}`}>
      <header>
        <b>{p.no}</b>
        <span className="tag">{TYPE_LABEL[q.type]}</span>
        <span className="tag">{q.difficulty}</span>
        <span className="tag muted">{BLOOM_LABEL[q.bloom] ?? q.bloom}</span>
        <span className="concept">{q.concept}</span>
        <span className="spacer" />
        <button className={`icon-btn sm ${q.reported ? "on" : ""}`} title={q.reported ? "오류 신고 취소" : "문제 오류 신고"} onClick={p.onReport}>
          <Flag size={14} />
        </button>
      </header>
      <Markdown className="stem">{q.stem}</Markdown>

      {q.type === "mcq" && q.options ? (
        <ol className="opts">
          {q.options.map((o, i) => {
            const state = chosen === undefined ? "" : i === q.answerIndex ? "right" : i === chosen ? "wrong" : "";
            return (
              <li key={i}>
                <button className={`opt ${state}`} disabled={chosen !== undefined} onClick={() => p.onAnswer(i)}>
                  <span className="no">{i + 1}</span>
                  <Markdown>{o}</Markdown>
                  {state === "right" && <Check size={16} />}
                  {state === "wrong" && <X size={16} />}
                </button>
                {chosen !== undefined && q.optionNotes?.[i] && <div className="opt-note">{q.optionNotes[i]}</div>}
              </li>
            );
          })}
        </ol>
      ) : (
        <div className="free">
          <textarea placeholder="답을 직접 써 본 뒤 정답을 확인하세요" value={typeof p.answer === "string" ? p.answer : ""} onChange={(e) => p.onAnswer(e.target.value)} rows={3} />
          {!p.revealed && (
            <button className="btn soft" onClick={p.onReveal}>
              모범답안 보기
            </button>
          )}
          {p.revealed && q.answer && (
            <div className="model-answer">
              <b>모범답안</b>
              <Markdown>{q.answer}</Markdown>
            </div>
          )}
        </div>
      )}

      {done && (
        <div className="explain">
          <Markdown>{q.explanation}</Markdown>
          <footer>
            {q.sources.map((s) => (
              <span key={s} className="src">
                <BookOpen size={11} /> {s}
              </span>
            ))}
            {q.verified && (
              <span className="src verified" title={(q.checks ?? []).join(" · ")}>
                <ShieldCheck size={11} /> 검증됨
              </span>
            )}
          </footer>
        </div>
      )}
    </article>
  );
}

/* ---------------- 녹취 붙여넣기 ---------------- */

/** "[12:30] 내용" 또는 "12:30 내용" 형식이면 시각을 쓰고, 아니면 줄마다 10초씩 */
export function parseTranscript(text: string) {
  const out: { t: number; text: string }[] = [];
  let t = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^\[?(\d{1,2}):(\d{2})(?::(\d{2}))?\]?\s*(.*)$/.exec(line);
    if (m && m[4]) {
      t = m[3] ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : Number(m[1]) * 60 + Number(m[2]);
      out.push({ t, text: m[4] });
    } else {
      out.push({ t, text: line });
    }
    t += 10;
  }
  return out;
}

function ImportDialog({ onClose, onImport }: { onClose: () => void; onImport: (title: string, text: string) => void }) {
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  return (
    <div className="modal-backdrop" onPointerDown={onClose}>
      <div className="modal wide" onPointerDown={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <ClipboardPaste size={20} className="accent-ic" />
          <h2>녹취 붙여넣기</h2>
          <span className="spacer" />
          <button className="icon-btn" onClick={onClose}>
            <X size={18} />
          </button>
        </div>
        <p className="modal-desc">다른 녹음 앱(예: 클로바노트, 휴대폰 녹음기의 텍스트 변환)에서 만든 녹취를 붙여 넣거나 텍스트 파일을 여세요. "[12:30] 내용" 처럼 시각이 있으면 그대로 사용합니다.</p>
        <label className="field">
          <span>강의 제목</span>
          <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="예: 3주차 열역학 제2법칙" />
        </label>
        <label className="field">
          <span>녹취</span>
          <textarea className="import-text" value={text} onChange={(e) => setText(e.target.value)} rows={10} placeholder="[00:00] 오늘은 엔트로피에 대해 배워 보겠습니다…" />
        </label>
        <div className="convert-actions">
          <label className="btn soft">
            텍스트 파일 열기
            <input type="file" accept=".txt,.md,text/plain" hidden onChange={async (e) => setText(await (e.target.files?.[0]?.text() ?? Promise.resolve(text)))} />
          </label>
          <span className="spacer" />
          <button className="btn primary-accent" disabled={!text.trim()} onClick={() => onImport(title.trim(), text)}>
            가져오기
          </button>
        </div>
      </div>
    </div>
  );
}
