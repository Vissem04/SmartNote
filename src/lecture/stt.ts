/**
 * 음성인식(받아쓰기) 엔진 — 실행 환경별로 하나를 고른다.
 * - artifact: claude.ai 링크 안 → 플랫폼 받아쓰기 (한 번에 최대 60분, 화면이 꺼지면 멈춤)
 * - native:   안드로이드 앱 → 기기 음성인식 (Android 13+ 에서는 쉼이 있어도 계속 듣는 세션)
 * - web:      크롬 등 브라우저 → Web Speech API (끊기면 자동 재시작, 그 사이 구간은 기록)
 * 어느 엔진도 소리 파일은 남기지 않는다 (안드로이드는 인식과 녹음을 동시에 할 수 없음).
 */
import { isArtifact, isNative } from "../runtime";

export interface SttHandlers {
  /** 확정된 문장 조각 (순서대로) */
  onFinal(text: string): void;
  /** 지금 말하는 중인 추정 문장 (매번 교체) */
  onPartial(text: string): void;
  /** 인식이 끊겼다가 자동으로 다시 시작됨 (그 사이 말은 빠졌을 수 있음) */
  onGap(): void;
  /** 더 이상 듣지 않음. reason이 "stopped"가 아니면 사용자가 다시 시작해야 함 */
  onEnd(reason: string, message?: string): void;
}

export interface SttEngine {
  id: "artifact" | "native" | "web";
  /** 화면에 보이는 이름 */
  label: string;
  /** 주의 사항 */
  notes: string[];
  /** 반드시 사용자의 클릭에서 바로 호출 (claude.ai 받아쓰기는 그렇게 해야만 시작됨) */
  start(h: SttHandlers, opts: { phrases?: string[] }): Promise<void>;
  stop(): Promise<void>;
}

const LANG = "ko-KR";

/* ---------------- claude.ai 받아쓰기 ---------------- */
interface DictationNS {
  start(o?: { language?: string }): Promise<void>;
  stop(): Promise<void>;
  onPartial(h: (e: { text: string }) => void): () => void;
  onFinal(h: (e: { text: string }) => void): () => void;
  onState(h: (e: { state: string; reason?: string }) => void): () => void;
}

function artifactEngine(d: DictationNS): SttEngine {
  let unsubs: (() => void)[] = [];
  const cleanup = () => {
    unsubs.forEach((u) => u());
    unsubs = [];
  };
  return {
    id: "artifact",
    label: "claude.ai 받아쓰기",
    notes: ["한 번에 최대 60분까지 받아쓰고, 그 뒤에는 '이어서 받아쓰기'를 눌러야 합니다.", "화면이 꺼지거나 다른 앱으로 넘어가면 멈춥니다."],
    start(h) {
      cleanup();
      // 클릭 직후 동기적으로 start()를 불러야 하므로 await 전에 호출
      const p = d.start({ language: "ko" });
      unsubs.push(d.onFinal(({ text }) => h.onFinal(text)));
      unsubs.push(d.onPartial(({ text }) => h.onPartial(text)));
      unsubs.push(
        d.onState(({ state, reason }) => {
          if (state === "idle") {
            cleanup();
            h.onEnd(reason ?? "stopped", endMessage(reason));
          }
        }),
      );
      return p.catch((e: { code?: string }) => {
        cleanup();
        throw new Error(endMessage(e?.code) ?? "받아쓰기를 시작하지 못했습니다.");
      });
    },
    async stop() {
      await d.stop().catch(() => {});
    },
  };
}

function endMessage(reason?: string): string | undefined {
  switch (reason) {
    case "time_limit":
      return "60분이 지나 받아쓰기가 멈췄습니다. '이어서 받아쓰기'를 누르세요.";
    case "hidden":
      return "화면이 꺼지거나 다른 화면으로 넘어가 받아쓰기가 멈췄습니다.";
    case "viewer_stopped":
      return "받아쓰기를 멈췄습니다.";
    case "not_granted":
      return "마이크 또는 받아쓰기 사용이 허용되지 않았습니다.";
    case "dismissed":
      return "받아쓰기 허용 창이 닫혔습니다. 다시 눌러 허용해 주세요.";
    case "unavailable":
      return "이 계정이나 화면에서는 받아쓰기를 쓸 수 없습니다. 태블릿 크롬 브라우저에서 열어 보세요.";
    case "rate_limited":
      return "다른 곳에서 받아쓰기를 쓰고 있습니다. 잠시 후 다시 시도하세요.";
    case "upstream_error":
      return "마이크나 받아쓰기 서비스에 문제가 생겼습니다.";
    default:
      return undefined;
  }
}

/* ---------------- 안드로이드 앱: 기기 음성인식 ---------------- */
async function nativeEngine(): Promise<SttEngine | null> {
  const { SpeechRecognition } = await import("@capgo/capacitor-speech-recognition");
  const avail = await SpeechRecognition.available().catch(() => ({ available: false }));
  if (!avail.available) return null;

  let wanted = false;
  let handles: { remove(): Promise<void> }[] = [];
  let committed = ""; // 이번 세션에서 확정되어 넘긴 누적 문장
  let lastPartial = "";
  let h: SttHandlers | null = null;

  const startSession = () =>
    SpeechRecognition.start({
      language: LANG,
      partialResults: true,
      popup: false,
      // Android 13+: 쉼이 있어도 10분 동안 계속 듣고, 끝나면 아래에서 다시 시작
      keepListeningMs: 10 * 60 * 1000,
      muteRecognizerBeep: true,
    });

  const flushPartial = () => {
    if (lastPartial.trim()) h?.onFinal(lastPartial.trim());
    lastPartial = "";
    h?.onPartial("");
  };

  return {
    id: "native",
    label: "태블릿 음성인식",
    notes: ["강의 중에는 화면을 켜 두세요.", "안드로이드 12 이하에서는 말이 멈출 때마다 다시 시작되며, 그 사이 몇 초가 빠질 수 있습니다."],
    async start(handlers) {
      h = handlers;
      const perm = await SpeechRecognition.requestPermissions();
      if (perm.speechRecognition !== "granted") throw new Error("마이크 권한이 필요합니다. 설정에서 SmartNote의 마이크를 허용하세요.");
      wanted = true;
      committed = "";
      lastPartial = "";
      const fail = (msg: string) => {
        wanted = false;
        h?.onEnd("error", msg);
      };
      handles = [
        await SpeechRecognition.addListener("partialResults", (e) => {
          const acc = (e.accumulated ?? "").trim();
          // 새 세션이면 누적이 처음부터 다시 시작
          if (!acc.startsWith(committed)) committed = "";
          if (acc.length > committed.length) {
            const add = acc.slice(committed.length).trim();
            committed = acc;
            if (add) h?.onFinal(add);
            lastPartial = "";
          }
          if (e.matches?.length) {
            lastPartial = e.matches[0];
            h?.onPartial(lastPartial);
          }
        }),
        await SpeechRecognition.addListener("listeningState", (e) => {
          if (e.state !== "stopped" && e.status !== "stopped") return;
          flushPartial();
          committed = "";
          if (!wanted) return;
          // 세션이 끝났지만 아직 녹음 중 → 다시 시작 (그 사이 구간 기록)
          h?.onGap();
          setTimeout(() => {
            if (wanted) startSession().catch((err) => fail(String(err?.message ?? err)));
          }, 400);
        }),
        await SpeechRecognition.addListener("error", (e) => {
          // 조용해서 생긴 오류는 재시작으로 처리, 권한 오류는 중단
          if (/permission|insufficient/i.test(e.code + e.message)) fail("마이크 권한이 없습니다.");
        }),
      ];
      await startSession().catch((err) => {
        wanted = false;
        throw new Error(`음성인식을 시작하지 못했습니다: ${err?.message ?? err}`);
      });
    },
    async stop() {
      wanted = false;
      await SpeechRecognition.stop().catch(() => {});
      flushPartial();
      await Promise.all(handles.map((x) => x.remove().catch(() => {})));
      handles = [];
      h?.onEnd("stopped");
    },
  };
}

/* ---------------- 브라우저: Web Speech API ---------------- */
/* eslint-disable @typescript-eslint/no-explicit-any */
function webEngine(): SttEngine | null {
  const W = window as any;
  const Ctor = W.SpeechRecognition || W.webkitSpeechRecognition;
  if (!Ctor) return null;
  let rec: any = null;
  let wanted = false;
  let h: SttHandlers | null = null;

  const make = (phrases?: string[]) => {
    const r = new Ctor();
    r.lang = LANG;
    r.continuous = true;
    r.interimResults = true;
    // 지원하는 크롬에서는 강의자료 용어를 우선 인식하도록 힌트 제공
    try {
      if (phrases?.length && W.SpeechRecognitionPhrase && "phrases" in r) r.phrases = phrases.slice(0, 80).map((p: string) => new W.SpeechRecognitionPhrase(p, 5));
    } catch {
      /* 지원 안 함 */
    }
    r.onresult = (e: any) => {
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i];
        if (res.isFinal) h?.onFinal(res[0].transcript.trim());
        else interim += res[0].transcript;
      }
      h?.onPartial(interim);
    };
    r.onerror = (e: any) => {
      if (e.error === "not-allowed" || e.error === "service-not-allowed") {
        wanted = false;
        h?.onEnd("not_granted", "마이크 사용이 허용되지 않았습니다. 주소창의 마이크 권한을 확인하세요.");
      } else if (e.error === "network") {
        h?.onPartial("");
      }
    };
    r.onend = () => {
      h?.onPartial("");
      if (!wanted) return;
      // 크롬은 일정 시간이 지나면 스스로 멈춤 → 자동 재시작
      h?.onGap();
      setTimeout(() => {
        if (!wanted) return;
        try {
          rec = make(phrases);
          rec.start();
        } catch {
          setTimeout(() => wanted && rec?.start?.(), 1500);
        }
      }, 250);
    };
    return r;
  };

  return {
    id: "web",
    label: "브라우저 음성인식",
    notes: ["크롬은 음성을 구글 서버로 보내 인식하며, 인터넷 연결이 필요합니다.", "인식이 자동으로 다시 시작되는 몇 초 동안의 말은 빠질 수 있습니다.", "강의 중에는 화면을 켜 두세요."],
    async start(handlers, opts) {
      h = handlers;
      wanted = true;
      rec = make(opts.phrases);
      rec.start();
    },
    async stop() {
      wanted = false;
      try {
        rec?.stop();
      } catch {
        /* 이미 멈춤 */
      }
      h?.onEnd("stopped");
    },
  };
}

/** 이 환경에서 쓸 수 있는 음성인식 엔진 (없으면 null → 녹취 붙여넣기만 가능) */
export async function detectEngine(): Promise<SttEngine | null> {
  if (isArtifact) {
    const use = (window as any).claude?.use;
    const d = use ? await use.call((window as any).claude, "dictation").catch(() => null) : null;
    return d ? artifactEngine(d as DictationNS) : webEngine();
  }
  if (isNative) return nativeEngine().catch(() => null);
  return webEngine();
}

/* ---------------- 화면 꺼짐 방지 ---------------- */
let lock: { release(): Promise<void> } | null = null;
export async function keepScreenOn(on: boolean) {
  try {
    if (on && !lock) lock = await (navigator as any).wakeLock?.request("screen");
    if (!on && lock) {
      await lock.release();
      lock = null;
    }
  } catch {
    /* 지원 안 함 */
  }
}
