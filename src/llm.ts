/**
 * 실행 환경과 무관한 텍스트 생성 호출 (강의 정리·공부자료·예상문제에 사용).
 * - 서버 모드: /api/complete (강의자료는 Files API 문서로 첨부)
 * - 링크(아티팩트): sample() — 프롬프트 256KiB 한도에 맞춰 자료를 줄임
 * - 안드로이드 앱: 기기에서 Anthropic SDK 직접 호출
 * 모든 단계가 같은 system + context 로 시작하므로 앞부분이 캐시되어 반복 호출이 빠르고 저렴하다.
 */
import type { Material, Settings } from "./types";
import { getSample, isArtifact, isNative, sampleErrorMessage } from "./runtime";
import { packMaterials } from "./materials";

export type Effort = "low" | "medium" | "high";

export interface LlmRequest {
  /** 모든 단계 공통의 고정 지시 */
  system: string;
  /** 단계 사이에 공유되는 큰 맥락 (정리본 등) — 캐시 대상 */
  context: string;
  /** 노트에 첨부된 강의자료 */
  materials: Material[];
  /** 이번 단계의 지시 */
  instruction: string;
  effort: Effort;
  maxTokens?: number;
  onText?(textSoFar: string): void;
  signal?: AbortSignal;
}

const MODEL = "claude-opus-5-5";
const ARTIFACT_PROMPT_LIMIT = 240_000; // bytes (플랫폼 한도 256KiB에 여유)

function materialsText(materials: Material[], budget: number) {
  const items = materials.filter((m) => m.localText).map((m) => ({ name: m.name, text: m.localText! }));
  return packMaterials(items, budget);
}

const bytes = (s: string) => new TextEncoder().encode(s).length;

function contextBlock(req: LlmRequest, matBudget: number) {
  const mats = materialsText(req.materials, matBudget);
  return [
    mats.text ? `# 강의자료\n${mats.text}${mats.truncated ? "\n(일부 자료는 길어서 앞부분만 포함)" : ""}` : "# 강의자료\n(첨부된 강의자료 없음)",
    `\n\n${req.context}`,
  ].join("");
}

export async function callText(req: LlmRequest, settings: Settings): Promise<string> {
  if (isArtifact) return viaSample(req);
  if (isNative) return viaDirect(req, settings);
  return viaServer(req, settings);
}

/** JSON 응답을 받아 파싱 (코드펜스·앞뒤 문장 허용). 실패하면 한 번 다시 요청 */
export async function callJson<T>(req: LlmRequest, settings: Settings): Promise<T> {
  const ask = (r: LlmRequest) => callText({ ...r, onText: undefined }, settings);
  const first = await ask(req);
  try {
    return parseJson<T>(first);
  } catch {
    const second = await ask({
      ...req,
      instruction: `${req.instruction}\n\n주의: 이전 응답이 올바른 JSON이 아니었습니다. 설명 없이 JSON 하나만 출력하세요.`,
    });
    return parseJson<T>(second);
  }
}

export function parseJson<T>(text: string): T {
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const body = fence ? fence[1] : text;
  try {
    return JSON.parse(body.trim()) as T;
  } catch {
    const start = body.search(/[[{]/);
    const end = Math.max(body.lastIndexOf("}"), body.lastIndexOf("]"));
    if (start < 0 || end <= start) throw new Error("응답 형식을 읽을 수 없습니다.");
    return JSON.parse(body.slice(start, end + 1)) as T;
  }
}

/* ---------------- 링크(아티팩트) ---------------- */
async function viaSample(req: LlmRequest): Promise<string> {
  const sample = await getSample();
  if (!sample) throw new Error("이 화면에서는 사용할 수 없습니다. claude.ai에서 열어 주세요.");
  // 프롬프트 크기 한도에 맞춰 강의자료 분량을 줄임
  let budget = 60_000;
  let prompt = "";
  for (;;) {
    prompt = `${req.system}\n\n${contextBlock(req, budget)}\n\n# 이번 작업\n${req.instruction}`;
    if (bytes(prompt) <= ARTIFACT_PROMPT_LIMIT || budget < 2_000) break;
    budget = Math.floor(budget * 0.7);
  }
  if (bytes(prompt) > ARTIFACT_PROMPT_LIMIT) throw new Error("강의 내용이 너무 길어 한 번에 처리할 수 없습니다.");
  try {
    const { text } = await sample(prompt, {
      modelTier: req.effort === "high" ? "complex" : "default",
      effort: req.effort,
      cache: false,
      signal: req.signal,
      onText: req.onText ? ({ text }: { text: string }) => req.onText!(text) : undefined,
    });
    return text;
  } catch (e) {
    throw new Error(sampleErrorMessage(e));
  }
}

/* ---------------- 안드로이드 앱 ---------------- */
async function viaDirect(req: LlmRequest, settings: Settings): Promise<string> {
  const { makeClient, errorMessage } = await import("./directApi");
  let SDK = null;
  try {
    const made = await makeClient(settings);
    SDK = made.SDK;
    const stream = made.client.beta.messages.stream(
      {
        model: MODEL,
        max_tokens: req.maxTokens ?? 32000,
        system: req.system,
        output_config: { effort: req.effort },
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: contextBlock(req, 140_000), cache_control: { type: "ephemeral" } },
              { type: "text", text: `# 이번 작업\n${req.instruction}` },
            ],
          },
        ],
      },
      { signal: req.signal },
    );
    let acc = "";
    stream.on("text", (d) => {
      acc += d;
      req.onText?.(acc);
    });
    const final = await stream.finalMessage();
    if (final.stop_reason === "refusal") throw new Error("이 내용은 처리할 수 없습니다.");
    return final.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
  } catch (err) {
    throw new Error(errorMessage(SDK, err));
  }
}

/* ---------------- 서버 모드 ---------------- */
async function viaServer(req: LlmRequest, settings: Settings): Promise<string> {
  const h: Record<string, string> = { "Content-Type": "application/json" };
  if (settings.apiKey.trim()) h["x-user-api-key"] = settings.apiKey.trim();
  let r: Response;
  try {
    r = await fetch("/api/complete", {
      method: "POST",
      headers: h,
      signal: req.signal,
      body: JSON.stringify({
        system: req.system,
        context: req.context,
        instruction: req.instruction,
        effort: req.effort,
        maxTokens: req.maxTokens,
        materials: req.materials.filter((m) => m.fileId).map((m) => ({ fileId: m.fileId, name: m.name, kind: m.kind })),
      }),
    });
  } catch {
    throw new Error("서버에 연결할 수 없습니다. `npm run dev`로 서버가 실행 중인지 확인하세요.");
  }
  if (!r.ok || !r.body) {
    const data = await r.json().catch(() => ({}));
    throw new Error(data.error ?? `요청 실패 (${r.status})`);
  }
  const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  let acc = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += value;
    let idx;
    while ((idx = buf.indexOf("\n\n")) >= 0) {
      const chunk = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const ev = /^event: (.*)$/m.exec(chunk)?.[1];
      const data = JSON.parse(/^data: (.*)$/m.exec(chunk)?.[1] ?? "{}");
      if (ev === "delta") {
        acc += data.text;
        req.onText?.(acc);
      } else if (ev === "error") throw new Error(data.message);
      else if (ev === "done") return acc;
    }
  }
  throw new Error("응답이 중간에 끊겼습니다. 다시 시도하세요.");
}
