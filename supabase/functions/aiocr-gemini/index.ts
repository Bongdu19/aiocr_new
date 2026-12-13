/**
 * Supabase Edge Function: aiocr-gemini
 *
 * 신용장 무역서류 AI-OCR 2차 심사(llm_assistant.js) 전용 Gemini API 보안 프록시.
 * - 기존 bong 앱의 super-api 함수와 독립적으로 동작합니다.
 * - Supabase Edge Functions Secrets의 GEMINI_API_KEY를 읽어 서버 측에서만 Gemini API를 호출합니다.
 * - Origin/CORS, 허용 모델, 요청 바디/프롬프트 크기 제한을 적용합니다.
 * - GET ?ping=1 헬스체크를 지원합니다.
 */

const ALLOWED_EXACT_ORIGINS = new Set<string>([
  "https://bongdu19.github.io",
]);

const LOCALHOST_ORIGIN_REGEX = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i;

const ALLOWED_MODELS = new Set<string>([
  "gemini-3.5-flash-lite",
  "gemini-flash-latest",
  "gemini-3.5-flash",
  "gemini-3.8-flash",
]);

const DEFAULT_MODEL = "gemini-3.5-flash-lite";
const MAX_BODY_BYTES = 1_500_000; // 약 1.5MB
const MAX_PROMPT_CHARS = 1_200_000;
const MAX_OUTPUT_TOKENS_LIMIT = 8192;

function isAllowedOrigin(origin: string | null): boolean {
  if (!origin) return false;
  if (ALLOWED_EXACT_ORIGINS.has(origin)) return true;
  return LOCALHOST_ORIGIN_REGEX.test(origin);
}

function buildCorsHeaders(origin: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type, apikey, authorization, x-client-info",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
  if (origin && isAllowedOrigin(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

function jsonResponse(
  payload: unknown,
  status: number,
  origin: string | null,
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...buildCorsHeaders(origin),
    },
  });
}

function clampNumber(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

Deno.serve(async (req: Request): Promise<Response> => {
  const url = new URL(req.url);
  const origin = req.headers.get("origin");
  const originAllowed = isAllowedOrigin(origin);

  // 1. CORS Preflight (OPTIONS)
  if (req.method === "OPTIONS") {
    if (origin && !originAllowed) {
      return jsonResponse(
        { error: { message: "허용되지 않은 Origin입니다." } },
        403,
        null,
      );
    }
    return new Response(null, {
      status: 204,
      headers: buildCorsHeaders(origin),
    });
  }

  // 2. 헬스체크 (GET ?ping=1)
  if (req.method === "GET") {
    if (origin && !originAllowed) {
      return jsonResponse(
        { error: { message: "허용되지 않은 Origin입니다." } },
        403,
        null,
      );
    }
    if (url.searchParams.get("ping") === "1") {
      const hasApiKey = Boolean(Deno.env.get("GEMINI_API_KEY")?.trim());
      return jsonResponse(
        {
          ok: true,
          service: "aiocr-gemini",
          hasApiKey,
          allowedModels: Array.from(ALLOWED_MODELS),
          maxBodyBytes: MAX_BODY_BYTES,
          timestamp: new Date().toISOString(),
        },
        200,
        origin,
      );
    }
    return jsonResponse(
      { error: { message: "지원하지 않는 GET 요청입니다. (?ping=1 사용)" } },
      400,
      origin,
    );
  }

  // 3. POST 메서드 및 Origin 검증
  if (req.method !== "POST") {
    return jsonResponse(
      { error: { message: "POST 요청만 허용됩니다." } },
      405,
      origin,
    );
  }

  if (!originAllowed) {
    return jsonResponse(
      {
        error: {
          message: "허용되지 않은 Origin에서의 요청입니다. (https://bongdu19.github.io 또는 localhost만 허용)",
        },
      },
      403,
      null,
    );
  }

  // 4. 서버 Secret 확인
  const geminiApiKey = Deno.env.get("GEMINI_API_KEY")?.trim();
  if (!geminiApiKey) {
    return jsonResponse(
      {
        error: {
          message: "서버에 GEMINI_API_KEY Secret이 설정되지 않았습니다.",
        },
      },
      500,
      origin,
    );
  }

  // 5. 요청 크기 제한 검사 (Content-Length 사전 검사 + 실제 바디 크기 검사)
  const contentLengthHeader = req.headers.get("content-length");
  if (contentLengthHeader) {
    const declaredBytes = Number(contentLengthHeader);
    if (Number.isFinite(declaredBytes) && declaredBytes > MAX_BODY_BYTES) {
      return jsonResponse(
        {
          error: {
            message: `요청 크기가 허용 한도(${Math.round(MAX_BODY_BYTES / 1024)}KB)를 초과했습니다.`,
          },
        },
        413,
        origin,
      );
    }
  }

  let rawBody = "";
  try {
    rawBody = await req.text();
  } catch {
    return jsonResponse(
      { error: { message: "요청 본문을 읽을 수 없습니다." } },
      400,
      origin,
    );
  }

  const actualBytes = new TextEncoder().encode(rawBody).length;
  if (actualBytes > MAX_BODY_BYTES) {
    return jsonResponse(
      {
        error: {
          message: `요청 크기가 허용 한도(${Math.round(MAX_BODY_BYTES / 1024)}KB)를 초과했습니다.`,
        },
      },
      413,
      origin,
    );
  }

  let body: {
    prompt?: unknown;
    model?: unknown;
    generationConfig?: {
      temperature?: unknown;
      topP?: unknown;
      maxOutputTokens?: unknown;
    };
  };
  try {
    body = JSON.parse(rawBody);
  } catch {
    return jsonResponse(
      { error: { message: "올바른 JSON 요청 형식이 아닙니다." } },
      400,
      origin,
    );
  }

  // 6. 프롬프트 및 모델 화이트리스트 검증
  const promptText = typeof body?.prompt === "string" ? body.prompt.trim() : "";
  if (!promptText) {
    return jsonResponse(
      { error: { message: "prompt 필드가 비어 있습니다." } },
      400,
      origin,
    );
  }
  if (promptText.length > MAX_PROMPT_CHARS) {
    return jsonResponse(
      {
        error: {
          message: `프롬프트 길이가 허용 한도(${MAX_PROMPT_CHARS.toLocaleString()}자)를 초과했습니다.`,
        },
      },
      413,
      origin,
    );
  }

  const requestedModel =
    typeof body?.model === "string" && body.model.trim()
      ? body.model.trim()
      : DEFAULT_MODEL;

  if (!ALLOWED_MODELS.has(requestedModel)) {
    return jsonResponse(
      {
        error: {
          message: `허용되지 않은 모델입니다: ${requestedModel} (허용: ${Array.from(ALLOWED_MODELS).join(", ")})`,
        },
      },
      400,
      origin,
    );
  }

  const genCfg = body?.generationConfig ?? {};
  const temperature = clampNumber(genCfg.temperature, 0.2, 0, 2);
  const topP = clampNumber(genCfg.topP, 0.95, 0, 1);
  const maxOutputTokens = Math.floor(
    clampNumber(genCfg.maxOutputTokens, 8192, 1, MAX_OUTPUT_TOKENS_LIMIT),
  );

  // 7. Google Gemini API 서버 측 호출 (API 키는 헤더로만 전달)
  const geminiEndpoint =
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(requestedModel)}:generateContent`;

  const geminiRequestBody = {
    contents: [
      {
        role: "user",
        parts: [{ text: promptText }],
      },
    ],
    generationConfig: {
      temperature,
      topP,
      maxOutputTokens,
    },
  };

  let upstreamRes: Response;
  try {
    upstreamRes = await fetch(geminiEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": geminiApiKey,
      },
      body: JSON.stringify(geminiRequestBody),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return jsonResponse(
      { error: { message: `Gemini API 네트워크 호출 실패: ${msg}` } },
      502,
      origin,
    );
  }

  if (!upstreamRes.ok) {
    let upstreamMessage = `HTTP 오류 ${upstreamRes.status}`;
    try {
      const errJson = await upstreamRes.json();
      if (errJson?.error?.message) {
        upstreamMessage = String(errJson.error.message);
      } else if (errJson?.message) {
        upstreamMessage = String(errJson.message);
      }
    } catch {
      try {
        const txt = await upstreamRes.text();
        if (txt) upstreamMessage = txt.slice(0, 400);
      } catch {
        // ignore
      }
    }
    return jsonResponse(
      {
        error: {
          message: upstreamMessage,
          upstreamStatus: upstreamRes.status,
        },
      },
      upstreamRes.status,
      origin,
    );
  }

  let result: {
    candidates?: Array<{
      content?: {
        parts?: Array<{ text?: string }>;
      };
    }>;
    usageMetadata?: unknown;
  };
  try {
    result = await upstreamRes.json();
  } catch {
    return jsonResponse(
      { error: { message: "Gemini API 응답 JSON 파싱에 실패했습니다." } },
      502,
      origin,
    );
  }

  const candidate = result?.candidates?.[0];
  const parts = candidate?.content?.parts ?? [];
  let fullText = "";
  for (const part of parts) {
    if (typeof part?.text === "string") {
      fullText += part.text;
    }
  }

  if (!fullText) {
    return jsonResponse(
      { error: { message: "Gemini로부터 유효한 텍스트 응답을 받지 못했습니다." } },
      502,
      origin,
    );
  }

  // 8. 기존 프론트엔드 callGeminiApi() 반환 형식({ text, model, usage }) 그대로 응답
  return jsonResponse(
    {
      text: fullText,
      model: requestedModel,
      usage: result.usageMetadata ?? null,
    },
    200,
    origin,
  );
});
