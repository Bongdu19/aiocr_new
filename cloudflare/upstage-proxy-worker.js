/**
 * Cloudflare Worker: Upstage AI-OCR 보안 프록시 (bong.gehunmin19.workers.dev)
 *
 * - 프론트엔드(GitHub Pages)에 Upstage API 키를 노출하지 않고,
 *   Cloudflare Worker Secret(UPSTAGE_API_KEY)을 서버 측에서 Authorization 헤더로 주입합니다.
 * - Origin/CORS를 https://bongdu19.github.io 및 localhost로 제한합니다.
 * - 허용된 Upstage API 경로(/v2/files, /v2/responses, /v2/responses/:id)만 프록시합니다.
 * - 대용량 PDF(multipart/form-data)를 메모리 복사 없이 스트리밍 패스스루합니다.
 * - GET ?ping=1 헬스체크를 지원합니다.
 *
 * [Cloudflare 대시보드 설정]
 * Workers & Pages -> (해당 Worker) -> Settings -> Variables and Secrets -> Add:
 *   Type: Secret
 *   Variable name: UPSTAGE_API_KEY
 *   Value: up_... (새로 발급한 Upstage API Key)
 */

const UPSTAGE_BASE_URL = "https://api.upstage.ai";

const ALLOWED_EXACT_ORIGINS = new Set([
  "https://bongdu19.github.io",
]);

const LOCALHOST_ORIGIN_REGEX = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i;

const MAX_FILE_UPLOAD_BYTES = 100 * 1024 * 1024; // 100MB
const MAX_JSON_BODY_BYTES = 1 * 1024 * 1024;     // 1MB

function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (ALLOWED_EXACT_ORIGINS.has(origin)) return true;
  return LOCALHOST_ORIGIN_REGEX.test(origin);
}

function buildCorsHeaders(origin) {
  const headers = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
  if (origin && isAllowedOrigin(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

function jsonResponse(payload, status, origin) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...buildCorsHeaders(origin),
    },
  });
}

function isAllowedUpstageRoute(method, pathname) {
  if (method === "POST" && pathname === "/v2/files") return true;
  if (method === "POST" && pathname === "/v2/responses") return true;
  if (method === "GET" && /^\/v2\/responses\/[A-Za-z0-9_-]+$/.test(pathname)) return true;
  return false;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");
    const originAllowed = isAllowedOrigin(origin);

    // 1. CORS Preflight (OPTIONS)
    if (request.method === "OPTIONS") {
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

    // 2. 헬스체크 (GET ?ping=1 또는 GET /ping)
    if (
      request.method === "GET" &&
      (url.searchParams.get("ping") === "1" || url.pathname === "/ping")
    ) {
      if (origin && !originAllowed) {
        return jsonResponse(
          { error: { message: "허용되지 않은 Origin입니다." } },
          403,
          null,
        );
      }
      const hasApiKey = Boolean(env && typeof env.UPSTAGE_API_KEY === "string" && env.UPSTAGE_API_KEY.trim());
      return jsonResponse(
        {
          ok: true,
          service: "upstage-proxy-worker",
          hasApiKey,
          allowedRoutes: [
            "POST /v2/files",
            "POST /v2/responses",
            "GET /v2/responses/:id",
          ],
          timestamp: new Date().toISOString(),
        },
        200,
        origin,
      );
    }

    // 3. Origin 검증 (실제 API 호출은 허용 Origin에서만 가능)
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

    // 4. 허용된 Upstage 경로 및 메서드 검증
    if (!isAllowedUpstageRoute(request.method, url.pathname)) {
      return jsonResponse(
        {
          error: {
            message: `허용되지 않은 Upstage 프록시 경로 또는 메서드입니다: ${request.method} ${url.pathname}`,
          },
        },
        403,
        origin,
      );
    }

    // 5. Content-Length 사전 검사
    const contentLengthHeader = request.headers.get("Content-Length");
    if (contentLengthHeader) {
      const declaredBytes = Number(contentLengthHeader);
      const maxAllowed = url.pathname === "/v2/files" ? MAX_FILE_UPLOAD_BYTES : MAX_JSON_BODY_BYTES;
      if (Number.isFinite(declaredBytes) && declaredBytes > maxAllowed) {
        return jsonResponse(
          {
            error: {
              message: `요청 크기가 허용 한도(${Math.round(maxAllowed / (1024 * 1024))}MB)를 초과했습니다.`,
            },
          },
          413,
          origin,
        );
      }
    }

    // 6. 인증 헤더 결정: 클라이언트가 명시적 키를 보낸 경우에만 우선, 기본은 Worker Secret 사용
    const clientAuth = (request.headers.get("Authorization") || "").trim();
    const secretKey = (env && typeof env.UPSTAGE_API_KEY === "string")
      ? env.UPSTAGE_API_KEY.trim()
      : "";

    let effectiveAuth = "";
    if (/^Bearer\s+up_[A-Za-z0-9_-]{8,}$/i.test(clientAuth)) {
      effectiveAuth = clientAuth;
    } else if (secretKey) {
      effectiveAuth = `Bearer ${secretKey}`;
    } else {
      return jsonResponse(
        {
          error: {
            message: "Cloudflare Worker에 UPSTAGE_API_KEY Secret이 설정되지 않았습니다.",
          },
        },
        500,
        origin,
      );
    }

    // 7. Upstage API로 요청 스트리밍 전달
    const upstreamUrl = `${UPSTAGE_BASE_URL}${url.pathname}${url.search}`;
    const upstreamHeaders = new Headers();
    upstreamHeaders.set("Authorization", effectiveAuth);

    const contentType = request.headers.get("Content-Type");
    if (contentType) {
      upstreamHeaders.set("Content-Type", contentType);
    }
    const accept = request.headers.get("Accept");
    if (accept) {
      upstreamHeaders.set("Accept", accept);
    }

    let upstreamRes;
    try {
      upstreamRes = await fetch(upstreamUrl, {
        method: request.method,
        headers: upstreamHeaders,
        body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return jsonResponse(
        { error: { message: `Upstage API 연결 실패: ${msg}` } },
        502,
        origin,
      );
    }

    // 8. 응답 헤더에 CORS 헤더 추가 후 그대로 반환
    const responseHeaders = new Headers(upstreamRes.headers);
    const cors = buildCorsHeaders(origin);
    for (const [k, v] of Object.entries(cors)) {
      responseHeaders.set(k, v);
    }
    responseHeaders.set("Cache-Control", "no-store");

    return new Response(upstreamRes.body, {
      status: upstreamRes.status,
      statusText: upstreamRes.statusText,
      headers: responseHeaders,
    });
  },
};
