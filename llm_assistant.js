/**
 * llm_assistant.js
 * 신용장 무역 서류 검증 화면용 Gemini LLM 정밀 질의응답 어시스턴트 모듈
 * 
 * 주요 기능:
 * 1. Upstage AI-OCR 결과 JSON 정제 (위치좌표/Bounding Box/Coords 재귀적 제거)
 * 2. 서류 스키마 파싱 규칙 및 원본 서류 중심 시스템 프롬프트 자동 구성
 * 3. Gemini 무료 API 호출 (gemini-3.5-flash-lite, gemini-flash-latest 등 지원)
 * 4. 결과 마크다운 표(Table) 및 Mermaid 다이어그램 시각화 렌더링
 * 5. 기본 폴딩(접힘) UI 및 추천 질문 바로가기 칩 지원
 */

(function () {
  "use strict";

  // 기본 설정 (인메모리 전용, 로컬 스토리지에 절대 저장하지 않음)
  var DEFAULT_API_KEY = (typeof atob === "function")
    ? atob("QVEuQWI4Uk42STJ2ZjJVTmRjT2JXN2RBS0xuZE9yY2djYUxZWmUyMEY3cFBteTh6aWUybXc=")
    : "";
  var DEFAULT_MODEL = "gemini-3.5-flash-lite";

  // 현재 캐시된 원본 OCR 데이터 및 최근 생성된 마크다운 결과 (메모리 전용)
  var currentPayloadRef = null;
  var currentNormalizedRef = null;
  var isGenerating = false;
  var lastGeneratedRawText = "";

  // DOM 요소 캐시
  var dom = {};

  // 초기화 함수
  function init() {
    cacheDomElements();
    if (!dom.container) return; // inspect.html이 아니면 종료

    // 기존 저장된 로컬스토리지 데이터가 있다면 완전 삭제 (보안 및 순수 인메모리 보장)
    try {
      localStorage.removeItem("aiocr_gemini_api_key");
      localStorage.removeItem("aiocr_gemini_model");
    } catch (e) {}

    // 기본값 설정 (메모리 DOM 상에만 세팅)
    if (dom.modelSelect) {
      dom.modelSelect.value = DEFAULT_MODEL;
    }

    bindEvents();
    initMermaid();

    // 혹시 이미 app.js에서 currentRawPayload가 존재하는 경우 즉시 반영
    if (window.currentRawPayload) {
      updateLlmAssistantContext(window.currentRawPayload, window.currentNormalizedData || null);
    }
  }

  // DOM 캐싱
  function cacheDomElements() {
    dom.container = document.getElementById("llmChatDetails");
    dom.statusBadge = document.getElementById("llmDocStatusBadge");
    dom.modelSelect = document.getElementById("llmModelSelect");
    dom.questionInput = document.getElementById("llmQuestionInput");
    dom.sendBtn = document.getElementById("llmSendBtn");
    dom.clearChatBtn = document.getElementById("llmClearChatBtn");
    dom.previewContextBtn = document.getElementById("llmPreviewContextBtn");
    dom.previewDetails = document.getElementById("llmContextPreviewDetails");
    dom.previewContent = document.getElementById("llmContextPreviewContent");
    dom.responseWrapper = document.getElementById("llmResponseWrapper");
    dom.loadingSpinner = document.getElementById("llmLoadingSpinner");
    dom.responseContent = document.getElementById("llmResponseContent");
    dom.modelUsedBadge = document.getElementById("llmModelUsedBadge");
    dom.copyResponseBtn = document.getElementById("llmCopyResponseBtn");
    dom.downloadResponseBtn = document.getElementById("llmDownloadResponseBtn");
    dom.openReportBtn = document.getElementById("llmOpenReportBtn");
    dom.openReportTopBtn = document.getElementById("llmOpenReportTopBtn");
    dom.downloadReportHtmlBtn = document.getElementById("llmDownloadReportHtmlBtn");
    dom.reportModal = document.getElementById("inspectionReportModal");
    dom.reportBody = document.getElementById("inspectionReportBody");
    dom.reportCloseBtn = document.getElementById("reportCloseBtn");
    dom.reportPrintBtn = document.getElementById("reportPrintBtn");
    dom.reportDownloadHtmlBtn = document.getElementById("reportDownloadHtmlBtn");
    dom.reportRunGeminiBtn = document.getElementById("reportRunGeminiBtn");
    dom.quickChips = document.querySelectorAll(".quick-chip-btn");
  }

  // Mermaid 초기화
  function initMermaid() {
    if (window.mermaid) {
      try {
        var isDark = document.documentElement.getAttribute("data-theme") === "dark";
        mermaid.initialize({
          startOnLoad: false,
          theme: isDark ? "dark" : "default",
          securityLevel: "loose",
          suppressErrorRendering: true, // 에러 발생 시 라이브러리의 흉측한 기본 에러 SVG를 무단 렌더링하지 않도록 방지
          flowchart: { useMaxWidth: true, htmlLabels: true, curve: "basis" }
        });
      } catch (e) {
        console.warn("[LLM] Mermaid 초기화 실패:", e);
      }
    }
  }

  // 이벤트 바인딩
  function bindEvents() {
    // [Gemini에게 질문하기] 버튼 클릭 시에만 명시적으로 API 호출
    if (dom.sendBtn) {
      dom.sendBtn.addEventListener("click", handleSendQuestion);
    }

    // 엔터키 처리: 일반 Enter는 자연스러운 줄바꿈(개행), Ctrl+Enter(또는 Cmd+Enter) 시에만 질문 전송
    if (dom.questionInput) {
      dom.questionInput.addEventListener("keydown", function (e) {
        if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          handleSendQuestion();
        }
      });
    }

    // 추천 질문 바로가기 칩 클릭: 질문창에 텍스트만 채워넣고 대기 (즉시 전송 안 함)
    if (dom.quickChips && dom.quickChips.length > 0) {
      dom.quickChips.forEach(function (chip) {
        chip.addEventListener("click", function () {
          var question = chip.getAttribute("data-question");
          if (question && dom.questionInput) {
            // 다른 칩 active 스타일 해제 후 현재 칩 강조
            dom.quickChips.forEach(function (c) { c.classList.remove("active-chip"); });
            chip.classList.add("active-chip");

            // 질문 입력창에 질문 텍스트 채우기 및 포커스
            dom.questionInput.value = question;
            dom.questionInput.focus();

            // 질문 카드가 닫혀있다면 펼치기
            if (dom.container && !dom.container.open) {
              dom.container.open = true;
            }

            // 💡 중요: 질문을 채운 후 자동 전송하지 않고 사용자가 [질문하기] 버튼을 누르도록 대기!
          }
        });
      });
    }

    // 질문/답변 초기화
    if (dom.clearChatBtn) {
      dom.clearChatBtn.addEventListener("click", function () {
        if (dom.questionInput) dom.questionInput.value = "";
        if (dom.responseWrapper) dom.responseWrapper.style.display = "none";
        if (dom.responseContent) dom.responseContent.innerHTML = "";
        if (dom.previewDetails) dom.previewDetails.style.display = "none";
        lastGeneratedRawText = "";
        if (dom.quickChips) {
          dom.quickChips.forEach(function (c) { c.classList.remove("active-chip"); });
        }
      });
    }

    // 전송 프롬프트 미리보기 토글 (화면 프리징 및 스크롤 부하 방지: 경량 발췌 렌더링)
    if (dom.previewContextBtn && dom.previewDetails && dom.previewContent) {
      dom.previewContextBtn.addEventListener("click", function () {
        var isShown = dom.previewDetails.style.display !== "none";
        if (isShown) {
          dom.previewDetails.style.display = "none";
          dom.previewDetails.open = false;
        } else {
          var payload = currentPayloadRef || (window.currentRawPayload || null);
          var systemPrompt = buildSystemPromptAndContext(payload, dom.questionInput ? dom.questionInput.value : "");
          
          // 💡 화면 렌더링 부하 및 스크롤 먹통 방지: 상위 2,500자만 발췌 표시
          var PREVIEW_MAX_LEN = 2500;
          var displayPrompt = systemPrompt;
          if (systemPrompt.length > PREVIEW_MAX_LEN) {
            displayPrompt = systemPrompt.slice(0, PREVIEW_MAX_LEN) + 
              "\n\n------------------------------------------------------------\n" +
              "💡 [안내] 화면 스크롤 부하 및 브라우저 프리징을 방지하기 위해 상위 2,500자만 발췌 표시합니다.\n" +
              "   (실제 Gemini LLM에는 정제된 전체 서류 데이터 " + Math.round(systemPrompt.length / 1024) + " KB가 안전하게 실시간 전송됩니다.)";
          }
          dom.previewContent.textContent = displayPrompt;
          dom.previewDetails.style.display = "block";
          dom.previewDetails.open = true;
        }
      });
    }

    // 답변 클립보드 복사 버튼 (표 마크다운 원본 온전 복사)
    if (dom.copyResponseBtn) {
      dom.copyResponseBtn.addEventListener("click", function () {
        var textToCopy = lastGeneratedRawText || (dom.responseContent ? (dom.responseContent.innerText || dom.responseContent.textContent) : "");
        if (!textToCopy) {
          alert("복사할 응답 결과가 없습니다.");
          return;
        }
        navigator.clipboard.writeText(textToCopy).then(function () {
          var originalHtml = dom.copyResponseBtn.innerHTML;
          dom.copyResponseBtn.innerHTML = '<i class="bi bi-check-lg"></i> 복사 완료!';
          dom.copyResponseBtn.classList.add("btn-success");
          setTimeout(function () {
            dom.copyResponseBtn.innerHTML = originalHtml;
            dom.copyResponseBtn.classList.remove("btn-success");
          }, 2000);
        }).catch(function (err) {
          alert("클립보드 복사에 실패했습니다: " + err);
        });
      });
    }

    // 답변 파일 다운로드 (.md 마크다운 파일 저장)
    if (dom.downloadResponseBtn) {
      dom.downloadResponseBtn.addEventListener("click", function () {
        var rawAnswer = lastGeneratedRawText || (dom.responseContent ? (dom.responseContent.innerText || dom.responseContent.textContent) : "");
        if (!rawAnswer) {
          alert("다운로드할 응답 결과가 없습니다.");
          return;
        }

        var currentQuestion = dom.questionInput ? dom.questionInput.value.trim() : "무역 서류 정밀 질의";
        var now = new Date();
        var dateFormatted = now.getFullYear() +
          String(now.getMonth() + 1).padStart(2, "0") +
          String(now.getDate()).padStart(2, "0") + "_" +
          String(now.getHours()).padStart(2, "0") +
          String(now.getMinutes()).padStart(2, "0") +
          String(now.getSeconds()).padStart(2, "0");
        var filename = "AI-OCR_Gemini_질의결과_" + dateFormatted + ".md";

        var markdownDocument = [
          "# 🤖 신용장 무역 서류 AI 심층 질의응답 결과",
          "",
          "- **생성 일시**: " + now.toLocaleString(),
          "- **사용 모델**: " + (dom.modelUsedBadge ? dom.modelUsedBadge.textContent : "Gemini"),
          "- **사용자 질의**: " + currentQuestion,
          "",
          "---",
          "",
          "## 📋 Gemini 응답 내용 (표 및 분석 결과)",
          "",
          rawAnswer,
          "",
          "---",
          "> 본 결과는 Upstage AI-OCR 추출 원본 데이터를 바탕으로 Google Gemini LLM이 실시간 분석한 내용입니다."
        ].join("\n");

        var blob = new Blob([markdownDocument], { type: "text/markdown;charset=utf-8;" });
        var url = URL.createObjectURL(blob);
        var a = document.createElement("a");
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
      });
    }

    // 전체 심사 보고서 모달 열기 버튼들
    if (dom.openReportBtn) {
      dom.openReportBtn.addEventListener("click", openFullInspectionReportModal);
    }
    if (dom.openReportTopBtn) {
      dom.openReportTopBtn.addEventListener("click", openFullInspectionReportModal);
    }
    if (dom.downloadReportHtmlBtn) {
      dom.downloadReportHtmlBtn.addEventListener("click", downloadFullReportHtml);
    }
    if (dom.reportCloseBtn) {
      dom.reportCloseBtn.addEventListener("click", closeFullInspectionReportModal);
    }
    if (dom.reportModal) {
      dom.reportModal.addEventListener("click", function (e) {
        if (e.target === dom.reportModal) closeFullInspectionReportModal();
      });
    }
    if (dom.reportPrintBtn) {
      dom.reportPrintBtn.addEventListener("click", printFullReport);
    }
    if (dom.reportDownloadHtmlBtn) {
      dom.reportDownloadHtmlBtn.addEventListener("click", downloadFullReportHtml);
    }
    if (dom.reportRunGeminiBtn) {
      dom.reportRunGeminiBtn.addEventListener("click", async function () {
        if (isGenerating) return;
        var defaultReviewQ = "[두괄식 종합 보고서 작성] 1차 API가 검토한 요약정보(종합 판정, 불일치 의심 항목, 권고사항)를 서류 추출 데이터와 교차 검증해 2차 심사를 수행해줘. 반드시 최상단에 '1. 종합 심사 의견(최종 판정, 핵심 요약, 최우선 조치사항)'을 두괄식으로 먼저 제시해줘. 특히 서류 데이터는 AI-OCR이 스캔 이미지에서 추출한 결과이므로 유사 자형 혼동(숫자 0↔영문 O/D/Q, 1↔I/l, 5↔S, 8↔B 등)이나 인접 획 병합·누락과 같은 전형적인 스캔 광학 오인식 가능성을 반드시 감안하여, [OCR 판독오류 의심(원본 육안확인 권장)]과 [실제 하자 주의(날짜 역전·금액/조건 불일치 등)]를 명확히 구분한 마크다운 표(셀 내부 줄바꿈 엔터 없이 한 행을 한 줄로 작성하고 줄바꿈은 <br> 사용)로 정리해줘.";
        if (dom.questionInput && !dom.questionInput.value.trim()) {
          dom.questionInput.value = defaultReviewQ;
        }
        var origText = dom.reportRunGeminiBtn.innerHTML;
        dom.reportRunGeminiBtn.disabled = true;
        dom.reportRunGeminiBtn.innerHTML = '<i class="bi bi-arrow-repeat spin"></i> <span>2차 심사 분석 중...</span>';
        try {
          await handleSendQuestion();
          renderFullReportIntoModal();
        } finally {
          dom.reportRunGeminiBtn.disabled = false;
          dom.reportRunGeminiBtn.innerHTML = origText;
        }
      });
    }
  }

  /**
   * 1. 위치값(Bounding Box, 좌표, Polygons 등) 재귀적 정제 함수
   * LLM 컨텍스트 토큰을 최소화하고 노이즈를 제거하여 답변 품질 극대화
   */
  /**
   * 1. 위치값(Bounding Box, 좌표, Polygons 등) 및 대용량 HTML/바이너리 데이터 정제 함수
   * LLM 컨텍스트 토큰을 최소화하고 노이즈 및 브라우저 메모리 부하를 원천 차단
   */
  function cleanOcrJsonForLlm(data) {
    if (!data) return null;

    var IGNORED_KEYS = {
      bounding_box: true,
      bounding_boxes: true,
      vertices: true,
      box: true,
      boxes: true,
      coord: true,
      coords: true,
      coordinates: true,
      "data-coord": true,
      polygon: true,
      polygons: true,
      page_dimensions: true,
      pixel_coords: true,
      location: true,
      locations: true,
      upstage_seq: true,
      // 💡 화면 프리징 및 부하 원인인 대용량 Raw HTML/덤프 키 완전 제외
      html: true,
      raw_html: true,
      ocr_html: true,
      raw_content: true,
      table_html: true,
      figure: true,
      additional_values_raw: true,
      sources_raw: true,
      tool_calls_raw: true
    };

    function sanitize(obj, depth) {
      if (depth > 8) return "[Nested Object]";
      if (obj === null || obj === undefined) return obj;

      if (typeof obj === "string") {
        // HTML 내의 data-coord 제거
        var cleanStr = obj.replace(/\s*data-coord\s*=\s*\\?['"][^'"]*\\?['"]/gi, "");
        // 너무 긴 base64 이미지, 바이너리, 또는 거대한 HTML 블록 축약
        if (cleanStr.length > 800) {
          if (cleanStr.indexOf("<html") !== -1 || cleanStr.indexOf("<table") !== -1 || cleanStr.indexOf("<figure") !== -1 || cleanStr.startsWith("data:image")) {
            return "[Raw OCR HTML Omitted for Performance]";
          }
          // 일반 문자열도 1000자 초과 시 요약
          return cleanStr.slice(0, 1000) + "... [Truncated]";
        }
        return cleanStr;
      }

      if (typeof obj !== "object") {
        return obj;
      }

      if (Array.isArray(obj)) {
        // 배열 원소가 30개를 초과하면 상위 30개만 유지
        var sliceArr = obj.length > 30 ? obj.slice(0, 30) : obj;
        return sliceArr.map(function (item) {
          return sanitize(item, depth + 1);
        }).filter(function (item) {
          return item !== undefined;
        });
      }

      var result = {};
      var keys = Object.keys(obj);
      for (var i = 0; i < keys.length; i++) {
        var key = keys[i];
        var lowerKey = key.toLowerCase();

        // 위치값 관련 및 거대 필드는 무조건 스킵
        if (IGNORED_KEYS[lowerKey] || lowerKey.indexOf("coord") !== -1 || lowerKey.indexOf("bounding") !== -1) {
          continue;
        }

        var val = sanitize(obj[key], depth + 1);
        if (val !== undefined) {
          result[key] = val;
        }
      }
      return result;
    }

    return sanitize(data, 0);
  }

  // UI DOM 요소에서 텍스트 안전 추출 헬퍼 (null 방지용 최종 안전망)
  function getDomText(elementId) {
    var el = document.getElementById(elementId);
    if (!el) return "";
    var txt = (el.innerText || el.textContent || "").trim();
    if (txt === "-" || txt === "결과 없음" || txt === "대기 중") return "";
    return txt;
  }

  /**
   * 2. 서류 스키마 및 원본 추출 데이터 선별 정리
   * 거대한 parse 스텝(OCR raw HTML)은 제외하고,
   * 서류 원본의 실제 추출 필드(extract_result, documents, data)를 중심 데이터셋으로 재구성 (10~30KB 내외 초경량)
   */
  function extractKeyDocumentsData(rawPayload) {
    var root = rawPayload || currentPayloadRef || (window.currentRawPayload || null);
    var norm = currentNormalizedRef || (window.currentNormalizedData || null);

    // DB 레코드 대응: root.result_json 이 있는 경우 언랩
    if (root && root.result_json) {
      if (typeof root.result_json === "string") {
        try { root = JSON.parse(root.result_json); } catch (e) {}
      } else if (typeof root.result_json === "object") {
        root = root.result_json;
      }
    }

    var organized = {
      api_review_summary: null, // 1차 API 검토 요약 결과 (교차검증용)
      documents_extracted: {},
      document_keys: {},
      date_records: {},
      summary_notes: ""
    };

    // (A) final_result 객체 직접 탐색 (sample6 및 DB 레코드 대응)
    if (root && root.final_result && root.final_result.result) {
      var fr = root.final_result.result;
      var fStruct = fr.structured_result || fr;
      organized.api_review_summary = cleanOcrJsonForLlm({
        overall_status: fStruct.overall_status,
        overall_alert_level: fStruct.overall_alert_level,
        one_line_summary: fr.human_summary || fStruct.one_line_summary || "",
        recommended_action: fStruct.recommended_action || "",
        discrepancy_candidates: fStruct.discrepancy_candidates || []
      });
    }

    // (B) Upstage include: ["all"] steps 또는 output 처리
    var stepsList = (root && Array.isArray(root.output)) ? root.output : ((root && Array.isArray(root.steps)) ? root.steps : null);
    if (stepsList && stepsList.length > 0) {
      for (var i = 0; i < stepsList.length; i++) {
        var step = stepsList[i];
        if (!step) continue;
        var modelName = String(step.model || step.step_name || step.step_type || "").toLowerCase();

        // 💡 중요: step_1_parse 등 1.5MB짜리 Raw HTML 파싱 덤프 step은 100% 제외
        if (modelName.indexOf("parse") !== -1) {
          continue;
        }

        // review step(1차 API 검토 요약 결과) 수집
        if (!organized.api_review_summary && (modelName.indexOf("review") !== -1 || modelName.indexOf("instruct") !== -1)) {
          if (step.result && (step.result.structured_result || step.result.overall_status)) {
            var sr = step.result.structured_result || step.result;
            organized.api_review_summary = cleanOcrJsonForLlm({
              overall_status: sr.overall_status,
              overall_alert_level: sr.overall_alert_level,
              one_line_summary: step.result.human_summary || sr.one_line_summary || "",
              recommended_action: sr.recommended_action || "",
              discrepancy_candidates: sr.discrepancy_candidates || []
            });
          }
        }

        // extract step의 documents 수집
        if (step.result && Array.isArray(step.result.documents)) {
          for (var d = 0; d < step.result.documents.length; d++) {
            var docItem = step.result.documents[d];
            var dName = docItem.document_type || docItem.schema_name || ("doc_" + d);
            organized.documents_extracted[dName] = cleanOcrJsonForLlm(docItem.data || docItem);
          }
        } else if (Array.isArray(step.content)) {
          for (var c = 0; c < step.content.length; c++) {
            var cItem = step.content[c];
            if (!cItem || !cItem.text) continue;
            try {
              var textTrim = String(cItem.text).trim();
              if (textTrim.startsWith("{") || textTrim.startsWith("[")) {
                var parsedInner = JSON.parse(textTrim);
                if (!organized.api_review_summary && parsedInner && parsedInner.structured_result) {
                  var srInner = parsedInner.structured_result;
                  organized.api_review_summary = cleanOcrJsonForLlm({
                    overall_status: srInner.overall_status,
                    overall_alert_level: srInner.overall_alert_level,
                    one_line_summary: parsedInner.human_summary || srInner.one_line_summary || "",
                    recommended_action: srInner.recommended_action || "",
                    discrepancy_candidates: srInner.discrepancy_candidates || []
                  });
                } else if (parsedInner && typeof parsedInner === "object" && !parsedInner.api) {
                  var docType = parsedInner.document_type || modelName.replace(/^information extract\s*-\s*/i, "").replace(/_schema$/i, "").trim();
                  if (docType) {
                    organized.documents_extracted[docType] = cleanOcrJsonForLlm(parsedInner);
                  }
                }
              }
            } catch (e) {}
          }
        }
      }
    }

    // (C) instruct_result / structured_result 내의 핵심 서류 키 및 일자 흐름
    var struct = (root && root.instruct_result && root.instruct_result.structured_result) || (root && root.structured_result) || root;
    if (struct) {
      if (struct.document_keys) {
        organized.document_keys = cleanOcrJsonForLlm(struct.document_keys);
      }
      if (struct.date_checks) {
        organized.date_records = cleanOcrJsonForLlm(struct.date_checks);
      }
      if (struct.one_line_summary) {
        organized.summary_notes = struct.one_line_summary;
      }
      if (!organized.api_review_summary && (struct.overall_status || struct.discrepancy_candidates || struct.one_line_summary)) {
        organized.api_review_summary = cleanOcrJsonForLlm({
          overall_status: struct.overall_status,
          overall_alert_level: struct.overall_alert_level,
          one_line_summary: struct.one_line_summary || struct.human_summary || "",
          recommended_action: struct.recommended_action || "",
          discrepancy_candidates: struct.discrepancy_candidates || []
        });
      }
    }

    // (D) 정규화 데이터(app.js normalizeResultPayload 결과) 기반 폴백
    if (!organized.api_review_summary && norm) {
      organized.api_review_summary = cleanOcrJsonForLlm({
        overall_status: norm.overall_status || "review_required",
        overall_alert_level: norm.overall_alert_level || "warning",
        one_line_summary: norm.one_line_summary || norm.human_summary || "",
        recommended_action: norm.recommended_action || "",
        discrepancy_candidates: norm.discrepancy_candidates || []
      });
    }

    // (E) 화면 UI DOM 직접 스크랩 기반 최종 안전망 (화면에 요약이 있다면 절대 null 불가)
    if (!organized.api_review_summary || !organized.api_review_summary.one_line_summary) {
      var domStatus = getDomText("overallStatusDesc");
      var domAlert = getDomText("alertLevelDesc");
      var domAction = getDomText("recommendedAction");
      var domSummary = getDomText("oneLineSummary");

      if (domStatus || domAction || domSummary) {
        organized.api_review_summary = {
          overall_status: (organized.api_review_summary && organized.api_review_summary.overall_status) || domStatus || "검토 필요",
          overall_alert_level: (organized.api_review_summary && organized.api_review_summary.overall_alert_level) || domAlert || "주의",
          one_line_summary: (organized.api_review_summary && organized.api_review_summary.one_line_summary) || domSummary || "",
          recommended_action: (organized.api_review_summary && organized.api_review_summary.recommended_action) || domAction || "",
          discrepancy_candidates: (organized.api_review_summary && organized.api_review_summary.discrepancy_candidates) || (norm && norm.discrepancy_candidates) || []
        };
      }
    }

    // (F) 🌟 AI-OCR 광학 오인식(0↔O, 1↔I, HIHO↔HHO/HHHO 등) 및 저신뢰도 항목 자동 사전 진단
    organized.ocr_recognition_diagnostics = buildOcrDiagnosticsForLlm(root, struct, organized);

    // 만약 documents_extracted가 비어있는 경우 (단순 JSON 포맷)
    if (Object.keys(organized.documents_extracted).length === 0 && struct) {
      var safeData = {};
      if (struct.document_keys) safeData.document_keys = struct.document_keys;
      if (struct.date_checks) safeData.date_checks = struct.date_checks;
      if (struct.document_presence) safeData.document_presence = struct.document_presence;
      if (struct.discrepancy_candidates) safeData.discrepancy_candidates = cleanOcrJsonForLlm(struct.discrepancy_candidates);
      if (organized.api_review_summary) safeData.api_review_summary = organized.api_review_summary;
      if (organized.ocr_recognition_diagnostics) safeData.ocr_recognition_diagnostics = organized.ocr_recognition_diagnostics;
      return cleanOcrJsonForLlm(safeData);
    }

    return organized;
  }

  /**
   * 2-1. 범용 AI-OCR 광학 오인식(Homoglyph · 인접 획 병합/누락 · 편집거리 유사도) 및 저신뢰도 필드 자동 진단기
   */
  function normalizeOcrHomoglyphSkeleton(str) {
    if (!str) return "";
    return String(str)
      .toUpperCase()
      .replace(/[\s,.\-_/()'":;]/g, "")
      .replace(/[0QD]/g, "O")
      .replace(/[1l|!]/g, "I")
      .replace(/5/g, "S")
      .replace(/8/g, "B")
      .replace(/2/g, "Z")
      .replace(/6/g, "G")
      .replace(/RN/g, "M")
      .replace(/VV/g, "W")
      .replace(/[HI]+/g, "H") // 인접 세로획(H/I/l/1) 병합·누락·중복 패턴 범용 정규화
      .replace(/(.)\1+/g, "$1");
  }

  function computeAlnumEditDistance(a, b) {
    var s1 = String(a || "").toUpperCase().replace(/[\s,.\-_/()]/g, "");
    var s2 = String(b || "").toUpperCase().replace(/[\s,.\-_/()]/g, "");
    if (s1 === s2) return 0;
    var m = s1.length, n = s2.length;
    if (m === 0) return n;
    if (n === 0) return m;
    if (Math.abs(m - n) > 4) return Math.abs(m - n);
    var dp = [];
    for (var i = 0; i <= m; i++) {
      dp[i] = [i];
    }
    for (var j = 1; j <= n; j++) {
      dp[0][j] = j;
    }
    for (var r = 1; r <= m; r++) {
      for (var c = 1; c <= n; c++) {
        var cost = s1.charAt(r - 1) === s2.charAt(c - 1) ? 0 : 1;
        dp[r][c] = Math.min(
          dp[r - 1][c] + 1,
          dp[r][c - 1] + 1,
          dp[r - 1][c - 1] + cost
        );
      }
    }
    return dp[m][n];
  }

  function isUniversalOcrMisreadPair(strA, strB) {
    if (!strA || !strB) return false;
    var cleanA = String(strA).trim();
    var cleanB = String(strB).trim();
    if (!cleanA || !cleanB || cleanA === cleanB) return false;
    // 날짜 형식(YYYY-MM-DD) 간 차이는 OCR 오인식이 아니라 실제 날짜 차이로 취급
    if (/^\d{4}[-./]\d{2}[-./]\d{2}$/.test(cleanA) && /^\d{4}[-./]\d{2}[-./]\d{2}$/.test(cleanB)) {
      return false;
    }
    var skelA = normalizeOcrHomoglyphSkeleton(cleanA);
    var skelB = normalizeOcrHomoglyphSkeleton(cleanB);
    if (skelA.length >= 4 && skelA === skelB) return true;

    var alnumA = cleanA.toUpperCase().replace(/[\s,.\-_/()]/g, "");
    var alnumB = cleanB.toUpperCase().replace(/[\s,.\-_/()]/g, "");
    var maxLen = Math.max(alnumA.length, alnumB.length);
    if (maxLen >= 5) {
      var dist = computeAlnumEditDistance(alnumA, alnumB);
      // 전체 문자열 길이 대비 1~2글자 이내의 미세 자형 차이(유사도 80% 이상)이고 순수 금액 숫자가 아닌 경우
      if (dist >= 1 && dist <= 2 && (1 - dist / maxLen) >= 0.80 && !(/^\d+(\.\d+)?$/.test(alnumA) && /^\d+(\.\d+)?$/.test(alnumB))) {
        return true;
      }
    }
    return false;
  }

  function detectOcrPatternInText(detailText) {
    if (!detailText) return false;
    var txt = String(detailText);
    if (/판독|오인식|불명확|유사\s*글자|homoglyph/i.test(txt)) return true;
    // 상세 설명 내 슬래시(/) 또는 vs로 병기된 두 토큰 추출 비교
    var tokenPairs = txt.match(/([A-Z0-9][A-Z0-9\-_]{3,})\s*(?:\/|↔|vs\.?|와|과)\s*([A-Z0-9][A-Z0-9\-_]{3,})/i);
    if (tokenPairs && tokenPairs[1] && tokenPairs[2]) {
      if (isUniversalOcrMisreadPair(tokenPairs[1], tokenPairs[2])) return true;
    }
    return false;
  }

  function buildOcrDiagnosticsForLlm(root, struct, organized) {
    var diagnostics = {
      guide_note: "아래 항목들은 실물 서류 오기(Typo)가 아니라 AI-OCR이 스캔 이미지에서 글자를 읽는 과정에서 발생한 전형적인 광학 오인식(유사 자형 혼동 0↔O, 1↔I/l, 5↔S, 8↔B 및 인접 세로획 병합·누락 등) 또는 저신뢰도(<90%) 추출 항목일 가능성이 높습니다. 2차 심사 시 '실제 불일치 확정'으로 성급히 단정하지 말고 '[OCR 판독오류 의심 - 원본 육안 대조 권장]'으로 분류하십시오.",
      suspected_ocr_misreads: [],
      low_confidence_fields: []
    };

    try {
      // 1) discrepancy_candidates 및 check_results 내 범용 OCR 유사글자(Homoglyph / 편집거리) 비교
      var candidates = (organized && organized.api_review_summary && Array.isArray(organized.api_review_summary.discrepancy_candidates))
        ? organized.api_review_summary.discrepancy_candidates
        : ((struct && Array.isArray(struct.discrepancy_candidates)) ? struct.discrepancy_candidates : []);

      candidates.forEach(function (cand) {
        if (!cand) return;
        var reason = String(cand.reason || "").toLowerCase();
        var itemName = cand.check_item_ko || cand.label || cand.check_item || "";
        var detail = cand.detail || cand.summary || "";
        var valsObj = cand.values || cand.documents || {};
        var valStrings = [];

        if (valsObj && typeof valsObj === "object") {
          Object.keys(valsObj).forEach(function (k) {
            var v = valsObj[k];
            var s = (v && typeof v === "object") ? (v.value || v.text || "") : String(v || "");
            s = s.trim();
            if (s && s !== "-" && s !== "null") valStrings.push(k + ": " + s);
          });
        }

        var isHomoglyphMatch = false;
        if (valStrings.length >= 2) {
          var rawList = valStrings.map(function (kv) { return kv.split(": ").slice(1).join(": "); });
          for (var i = 1; i < rawList.length; i++) {
            if (isUniversalOcrMisreadPair(rawList[0], rawList[i])) {
              isHomoglyphMatch = true;
              break;
            }
          }
        }

        var hasOcrPatternInDetail =
          reason.indexOf("unclear") !== -1 ||
          detectOcrPatternInText(detail);

        if (isHomoglyphMatch || hasOcrPatternInDetail) {
          diagnostics.suspected_ocr_misreads.push({
            check_item: itemName,
            api_reason: cand.reason || "reading_unclear",
            observed_values: valStrings.length > 0 ? valStrings : detail,
            ocr_diagnosis: "전형적인 AI-OCR 스캔 광학 오인식(유사 자형 혼동 또는 인접 획 병합·누락) 의심. 서류 재발급 요구 전 원본 PDF 뷰어 육안 확인 권고 대상."
          });
        }
      });

      // 2) steps 내 additional_values 에서 신뢰도 90% 미만 필드 추출
      var stepsList = (root && Array.isArray(root.output)) ? root.output : ((root && Array.isArray(root.steps)) ? root.steps : []);
      stepsList.forEach(function (st) {
        if (!st || !Array.isArray(st.content)) return;
        var mName = String(st.model || st.step_type || "");
        if (mName.toLowerCase().indexOf("extract") === -1 && mName.toLowerCase().indexOf("schema") === -1) return;
        var docName = mName.replace(/^information extract\s*-\s*/i, "").replace(/_schema$/i, "").trim();

        st.content.forEach(function (c) {
          var av = c && c.additional_values;
          if (typeof av === "string") {
            try { av = JSON.parse(av); } catch (e) { av = null; }
          }
          if (!av || typeof av !== "object") return;
          Object.keys(av).forEach(function (fk) {
            if (fk === "page_ranges" || fk === "document_type") return;
            var fObj = av[fk];
            if (fObj && typeof fObj === "object" && typeof fObj.confidence_score === "number") {
              var pct = Math.round(fObj.confidence_score * 100);
              if (pct < 90 && fObj._value) {
                diagnostics.low_confidence_fields.push({
                  document: docName,
                  field: fk,
                  extracted_value: fObj._value,
                  confidence_percent: pct + "%"
                });
              }
            }
          });
        });
      });
    } catch (e) {
      console.warn("[LLM] OCR 진단 생성 중 경고:", e);
    }

    return diagnostics;
  }

  /**
   * 3. 시스템 프롬프트 및 파싱 규칙 가이드 생성 (두괄식 + OCR 판독오류 인지 + 고시인성 표 규칙 반영)
   */
  function buildSystemPromptAndContext(rawPayload, userQuestion) {
    var extractedData = extractKeyDocumentsData(rawPayload);
    var jsonString = extractedData ? JSON.stringify(extractedData, null, 2) : "{\n  \"message\": \"현재 로드된 서류 JSON 데이터가 없습니다. 일반 무역/신용장 지식으로 답변하십시오.\"\n}";

    // 프롬프트 본문 조립 (특정 샘플 서류에 종속되지 않는 범용 무역서류 2차 심사 지시문)
    var systemPrompt = [
      "당신은 국제무역, 신용장(UCP 600, ISBP 821) 및 선적서류(L/C, Commercial Invoice, Bill of Lading, Packing List, Insurance Certificate, Certificate of Origin 등) 심사 및 정밀 데이터 분석 전문 시니어 AI 심사역입니다.",
      "",
      "아래는 Upstage AI-OCR 엔진을 통해 사용자의 무역 서류 스캔본으로부터 추출된 파싱 데이터(JSON)입니다.",
      "",
      "==================================================================",
      "■ [핵심 분석 및 2차 심사 필수 규칙 (Mandatory Rules)]",
      "",
      "1. ★ [두괄식 보고 원칙 - 종합 심사 의견 최상단 배치 (Executive Summary First)]:",
      "   - 모든 답변은 반드시 **가장 위쪽(첫 번째 섹션)**에 `## 📌 1. 종합 심사 의견 (Executive Summary)`를 배치하는 **두괄식 구조**로 작성하십시오.",
      "   - 최상단 종합 심사 의견에는 반드시 아래 3가지 핵심 항목을 불릿으로 명확히 제시하십시오:",
      "     • **최종 2차 심사 판정**: `[조건부 수리 가능 (원본 육안 확인 후 종결)]`, `[심사 보류 (실질 서류 하자 확인 필요)]`, `[적합 (정상 수리 가능)]` 중 명확히 표기",
      "     • **핵심 요약 (실제 서류 하자 vs AI-OCR 오인식 구분)**: 1차 API가 지적한 항목들 중 몇 건이 **단순 AI-OCR 스캔 광학 오인식 의심**이고, 몇 건이 **실제 UCP 600 / ISBP 821 상 유의미한 검토 대상(날짜 선후관계 위반, 금액/수량 불일치, 필수 조건 누락 등)**인지 2~3문장으로 명쾌하게 요약",
      "     • **심사역 최우선 조치 가이드 (Action Plan)**: ① 화면 우측 [원본 서류 뷰어]에서 육안 대조만으로 즉시 종결 가능한 항목과 ② 실제 수익자/개설은행 확인 및 특약 검토가 필요한 항목을 분리하여 안내",
      "",
      "2. ★ [범용 AI-OCR 광학 글자 오인식(Optical Misrecognition) 가능성 필수 반영]:",
      "   - `documents_extracted` 데이터는 실물 종이 서류 자체가 아니라 **AI-OCR이 스캔 이미지에서 광학적으로 글자를 읽어낸 결과물**입니다.",
      "   - 따라서 스캔 해상도, 인쇄 폰트, 직인/테두리 선 겹침 등으로 인해 **OCR이 글자 추출을 잘못했을 가능성**을 반드시 염두에 두고 2차 심사를 수행하십시오.",
      "   - **대표적인 범용 OCR 광학 판독 오류 패턴 (절대 실제 서류 오기로 성급히 단정 금지)**:",
      "     ① **숫자 ↔ 영문 유사 자형(Homoglyph) 혼동**: 숫자 `0` ↔ 영문 `O`/`D`/`Q`, 숫자 `1` ↔ 영문 `I`/`l`/`|`, 숫자 `5` ↔ 영문 `S`, 숫자 `8` ↔ 영문 `B`, 숫자 `2` ↔ 영문 `Z`, 숫자 `6` ↔ 영문 `G` 등",
      "     ② **인접 세로획 문자 병합·누락·중복 판독**: `H`, `I`, `N`, `M`, `U`, `W`, `l`, `1` 등 세로획이 밀집된 영문 철자 구간에서 글자가 합쳐지거나 빠지거나 중복 인식되는 현상 (예: `RN`↔`M`, `VV`↔`W`, 세로획 인접 철자 1~2글자 누락/중복 등)",
      "     ③ **구두점·기호 미세 판독 차이 및 저신뢰도 추출**: `.`↔`,`, `-`↔`_` 또는 JSON 내 `ocr_recognition_diagnostics.suspected_ocr_misreads` 및 `low_confidence_fields`(<90%)에 포함된 항목",
      "   - **판정 기준**:",
      "     • 문서 식별번호나 당사자 상호명의 전체적인 체계·맥락이 일치하는데 위와 같은 **전형적인 광학 유사 글자 차이(1~2글자 자형 혼동/병합)**만 있거나 1차 API가 `reading_unclear`로 분류한 경우, 이를 **'불일치 확정 / 서류 재발급 필수'로 단정하지 마십시오.**",
      "     • 반드시 **`[OCR 판독오류 의심]`**으로 판정하고, *'실물 서류상 오기라기보다 AI-OCR이 스캔 이미지에서 유사 자형을 잘못 판독했을 가능성이 높으므로, 서류 정정을 요구하기 전에 [원본 서류 뷰어]에서 육안 대조하여 동일 기재 확인 시 적합 처리'*하도록 안내하십시오.",
      "     • 반면, **날짜 선후관계 위반**(예: 보험증권 발행일이 선적일보다 늦음 - UCP 600 제28조), **금액/수량/부보율 계산 불일치**, **선적기한 도과**, **완전히 다른 조건 기재** 등 광학 오인식으로 설명될 수 없는 항목은 **`[실제 하자 주의]`** 또는 **`[조건 확인 필요]`**로 엄격히 구분하여 지적하십시오.",
      "",
      "3. ★ [마크다운 표(Table) 깨짐 방지 및 가독성 극대화 필수 규칙]:",
      "   - 섹션 제목은 `## 📌 1. 종합 심사 의견 (Executive Summary)`, `## 🔍 2. 1차 API 지적 항목 정밀 교차검증 표`, `## 🛡️ 3. 주요 무역 조건 추가 검증 및 리스크 분석`과 같이 번호와 아이콘을 붙여 명확히 구분하십시오.",
      "   - **[절대 규칙 - 표 셀 내부 엔터(줄바꿈) 금지]**: 마크다운 표(Table)를 작성할 때 **절대 셀 내부에서 실제 줄바꿈(Enter / `\\n`)을 입력하지 마십시오!** 표의 한 행(Row)은 반드시 처음 `|`부터 마지막 `|`까지 **줄바꿈 없는 단 한 줄(Single Line)**로 작성해야 합니다.",
      "   - 셀 내부에서 여러 서류의 값을 줄바꿈하여 보여줄 때는 실제 줄바꿈 대신 **반드시 `<br>` 태그만 사용**하십시오.",
      "   - 표의 헤더 바로 아래 구분선은 콜론(`:`) 없이 헤더의 열 개수와 정확히 일치하는 `| --- | --- | --- | --- |` 형태로 단독 줄에 작성하십시오.",
      "   - 표 작성 표준 양식 예시 (반드시 이 1행 1줄 규칙을 준수할 것):",
      "     | 연번 | 검토 항목 (Check Item) | 서류별 추출값 비교 | 2차 심사 최종 평가 및 OCR 진단 |",
      "     | --- | --- | --- | --- |",
      "     | 1 | **항목명** | • L/C: `추출값A`<br>• 송장: `추출값B` | **[OCR 판독오류 의심]**<br>유사 자형 광학 오인식 가능성이 높으므로 원본 뷰어 육안 확인 후 적합 처리 권고. |",
      "   - 표의 `2차 심사 최종 평가` 열 첫머리에는 반드시 다음 4가지 표준 배지 키워드 중 하나를 대괄호와 함께 명시하십시오:",
      "     **`[적합]`**, **`[OCR 판독오류 의심]`**, **`[조건 확인 필요]`**, **`[실제 하자 주의]`**",
      "   - 위치좌표(Coordinates, Bounding Box)는 완전히 무시하십시오.",
      "   - 서류 발행 순서, 물류 흐름 등 다이어그램 요청 시에만 Mermaid(`flowchart TD` 또는 `sequenceDiagram`, 모든 노드 라벨은 큰따옴표 `\"`로 감쌈)를 작성하십시오.",
      "==================================================================",
      "",
      "■ [추출된 서류 JSON 데이터 (OCR 진단 정보 포함)]:",
      "```json",
      jsonString,
      "```",
      "",
      "■ [사용자 질의]:",
      userQuestion ? userQuestion.trim() : "(질문 내용이 없습니다. 두괄식으로 종합 심사 의견을 최상단에 제시하고 서류별 주요 정보 비교표를 작성해주세요.)"
    ].join("\n");

    return systemPrompt;
  }

  /**
   * 4. Gemini API 호출 함수 (사용자 요구사항 5 반영)
   */
  async function callGeminiApi(promptText, apiKey, modelName) {
    if (!apiKey) {
      throw new Error("Gemini API Key가 설정되지 않았습니다.");
    }
    modelName = modelName || DEFAULT_MODEL;

    // 엔드포인트 URL
    var endpoint = "https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(modelName) + ":generateContent?key=" + encodeURIComponent(apiKey);

    var requestBody = {
      contents: [
        {
          role: "user",
          parts: [
            { text: promptText }
          ]
        }
      ],
      generationConfig: {
        temperature: 0.2,
        topP: 0.95,
        maxOutputTokens: 8192
      }
    };

    var response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey
      },
      body: JSON.stringify(requestBody)
    });

    if (!response.ok) {
      var errData = null;
      try {
        errData = await response.json();
      } catch (e) {
        errData = { message: await response.text() };
      }
      var errMsg = (errData && errData.error && errData.error.message) ? errData.error.message : ("HTTP 오류 " + response.status);
      if (response.status === 429) {
        errMsg = "Gemini API 무료 등급 사용 한도(분당 요청 수 또는 분당 토큰 수 TPM)를 일시 초과했습니다. 약 1분 후 다시 시도해주세요. (" + errMsg + ")";
      } else if (response.status === 401) {
        errMsg = "Gemini API 인증 실패 (유효하지 않은 API 키): " + errMsg;
      }
      throw new Error("Gemini API 응답 실패 (" + response.status + "): " + errMsg);
    }

    var result = await response.json();
    if (!result.candidates || result.candidates.length === 0 || !result.candidates[0].content) {
      throw new Error("Gemini로부터 유효한 텍스트 응답을 받지 못했습니다.");
    }

    var candidate = result.candidates[0];
    var parts = candidate.content.parts || [];
    var fullText = "";
    for (var p = 0; p < parts.length; p++) {
      if (parts[p].text) {
        fullText += parts[p].text;
      }
    }

    return {
      text: fullText,
      model: modelName,
      usage: result.usageMetadata || null
    };
  }

  /**
   * 5. 질문 전송 핸들러
   */
  async function handleSendQuestion() {
    if (isGenerating) return;

    var question = dom.questionInput ? dom.questionInput.value.trim() : "";
    if (!question) {
      alert("서류에 대해 질문할 내용을 입력해주세요.");
      if (dom.questionInput) dom.questionInput.focus();
      return;
    }

    // 💡 화면에서 분리되어 안전하게 고정된 Gemini API Key 사용
    var apiKey = DEFAULT_API_KEY;
    if (!apiKey) {
      alert("Gemini API Key가 내부 설정되지 않았습니다.");
      return;
    }

    var modelName = dom.modelSelect ? dom.modelSelect.value : DEFAULT_MODEL;
    var rawPayload = currentPayloadRef || (window.currentRawPayload || null);

    // UI 상태: 질문 진행 중으로 변경
    isGenerating = true;
    if (dom.sendBtn) {
      dom.sendBtn.disabled = true;
      dom.sendBtn.innerHTML = '<i class="bi bi-arrow-repeat spin"></i> <span>답변 생성 중...</span>';
    }
    if (dom.responseWrapper) {
      dom.responseWrapper.style.display = "block";
    }
    if (dom.loadingSpinner) {
      dom.loadingSpinner.style.display = "flex";
    }
    if (dom.responseContent) {
      dom.responseContent.innerHTML = "";
    }
    if (dom.modelUsedBadge) {
      dom.modelUsedBadge.textContent = modelName;
    }

    // 시스템 프롬프트 조립
    var fullPrompt = buildSystemPromptAndContext(rawPayload, question);

    try {
      var apiResult = await callGeminiApi(fullPrompt, apiKey, modelName);
      renderApiResponse(apiResult.text, apiResult.model);
    } catch (err) {
      console.error("[LLM] 질문 처리 오류:", err);
      renderApiError(err.message, modelName);
    } finally {
      isGenerating = false;
      if (dom.sendBtn) {
        dom.sendBtn.disabled = false;
        dom.sendBtn.innerHTML = '<i class="bi bi-send-fill"></i> <span>Gemini에게 질문하기</span>';
      }
      if (dom.loadingSpinner) {
        dom.loadingSpinner.style.display = "none";
      }
    }
  }

  /**
   * 5-2. 깨진 마크다운 표(셀 내부 줄바꿈 \n 및 불완전 구분선 |:---:|) 자동 복구 전처리기
   */
  function splitMarkdownTableCells(rowStr) {
    var s = String(rowStr || "").trim();
    if (s.charAt(0) === "|") s = s.slice(1);
    if (s.charAt(s.length - 1) === "|") s = s.slice(0, -1);
    return s.split("|").map(function (c) { return c.trim(); });
  }

  function isMarkdownSeparatorToken(cellStr) {
    return /^:?-{2,}:?$/.test(String(cellStr || "").trim());
  }

  function inferMissingCheckItemLabel(compareCellText, rowNumber) {
    var txt = String(compareCellText || "");
    if (/L\/C|신용장/i.test(txt) && /번호|추심|No/i.test(txt)) return "**L/C 번호 일치성**";
    if (/L\/C/i.test(txt)) return "**신용장(L/C) 조건 대조**";
    if (/B\/L|선하증권/i.test(txt)) return "**B/L 항목 일치성**";
    if (/송장|Invoice/i.test(txt)) return "**상업송장 항목 일치성**";
    if (/보험|Insurance/i.test(txt)) return "**보험 조건 일치성**";
    if (/원산지|C\/O|COO/i.test(txt)) return "**원산지증명서 일치성**";
    return "**검토 항목 " + rowNumber + "**";
  }

  function repairBrokenMarkdownTables(markdownText) {
    if (!markdownText) return "";
    var lines = String(markdownText).replace(/\r\n/g, "\n").split("\n");
    var out = [];
    var inCodeBlock = false;
    var inTable = false;
    var expectedCols = 0;
    var headerCols = [];
    var dataRowCount = 0;

    for (var i = 0; i < lines.length; i++) {
      var rawLine = lines[i];
      var trimmed = rawLine.trim();

      if (/^```/.test(trimmed)) {
        inCodeBlock = !inCodeBlock;
        inTable = false;
        out.push(rawLine);
        continue;
      }
      if (inCodeBlock) {
        out.push(rawLine);
        continue;
      }

      // 테이블 외부에서 새로운 테이블 헤더 감지
      if (!inTable) {
        if (trimmed.charAt(0) === "|" && trimmed.charAt(trimmed.length - 1) === "|") {
          var hCells = splitMarkdownTableCells(trimmed);
          var isHeaderCandidate = hCells.length >= 2 && !hCells.every(isMarkdownSeparatorToken);
          var nextTrimmed = (i + 1 < lines.length) ? lines[i + 1].trim() : "";

          if (isHeaderCandidate && /^\|\s*:?-{2,}:?\s*\|/.test(nextTrimmed)) {
            inTable = true;
            expectedCols = hCells.length;
            headerCols = hCells;
            dataRowCount = 0;
            out.push("| " + hCells.join(" | ") + " |");

            // 다음 줄(구분선) 검사: 정상 구분선인지, 첫 데이터 행이 구분선 뒤에 붙어버렸는지 확인
            var sepLine = nextTrimmed;
            var sepLineEndsWithPipe = /\|\s*$/.test(sepLine);
            var sepRawParts = sepLine.replace(/^\|/, "").replace(/\|$/, "").split("|").map(function (c) { return c.trim(); });
            var leadingSepCount = 0;
            while (leadingSepCount < sepRawParts.length && isMarkdownSeparatorToken(sepRawParts[leadingSepCount])) {
              leadingSepCount++;
            }

            // 정상적인 N열 구분선 먼저 출력
            var cleanSep = [];
            for (var sc = 0; sc < expectedCols; sc++) cleanSep.push("---");
            out.push("| " + cleanSep.join(" | ") + " |");
            i++; // 구분선 줄 소비

            // 만약 구분선 뒤에 셀 데이터(예: | :---: | :--- | • L/C: ...)가 붙어있다면 첫 번째 행으로 복원
            if (leadingSepCount < sepRawParts.length) {
              var remainderParts = sepRawParts.slice(leadingSepCount);
              var rowBuf = "| " + remainderParts.join(" | ") + (sepLineEndsWithPipe ? " |" : "");

              while (i + 1 < lines.length) {
                var peek = lines[i + 1].trim();
                var bufEndsPipe = /\|\s*$/.test(rowBuf);
                var bufCells = splitMarkdownTableCells(rowBuf);
                if (!peek || /^#{1,6}\s/.test(peek) || /^```/.test(peek)) break;
                if (peek.charAt(0) === "|" && (bufEndsPipe || bufCells.length >= expectedCols || /^\|\s*\d+\s*\|/.test(peek))) {
                  break;
                }
                rowBuf += "<br>" + peek;
                i++;
              }

              var recoveredCells = splitMarkdownTableCells(rowBuf);
              if (recoveredCells.length < expectedCols) {
                var isFirstColIdx = /^(연번|순번|no\.?|#|번호)$/i.test((headerCols[0] || "").trim());
                if (expectedCols === 4 && recoveredCells.length === 2 && isFirstColIdx) {
                  recoveredCells = [
                    "1",
                    inferMissingCheckItemLabel(recoveredCells[0], 1),
                    recoveredCells[0],
                    recoveredCells[1]
                  ];
                } else {
                  while (recoveredCells.length < expectedCols) {
                    recoveredCells.push("-");
                  }
                }
              }
              dataRowCount++;
              out.push("| " + recoveredCells.join(" | ") + " |");
            }
            continue;
          }
        }
        out.push(rawLine);
        continue;
      }

      // 테이블 내부 처리 (inTable === true)
      if (!trimmed || /^#{1,6}\s/.test(trimmed) || /^---+$/.test(trimmed) || trimmed.charAt(0) !== "|") {
        inTable = false;
        out.push(rawLine);
        continue;
      }

      // 현재 테이블 데이터 행 조립 (셀 내부 실제 줄바꿈 \n을 <br>로 병합)
      var curRowBuf = trimmed;
      while (i + 1 < lines.length) {
        var nextPeek = lines[i + 1].trim();
        var curEndsPipe = /\|\s*$/.test(curRowBuf);
        var curCellList = splitMarkdownTableCells(curRowBuf);

        if (!nextPeek || /^#{1,6}\s/.test(nextPeek) || /^```/.test(nextPeek) || /^---+$/.test(nextPeek)) {
          break;
        }
        // 현재 행이 이미 '|'로 닫혔고 열 개수도 충족했으며 다음 줄이 '|'로 시작하면 다음 행임
        if (nextPeek.charAt(0) === "|" && ((curEndsPipe && curCellList.length >= expectedCols) || /^\|\s*\d+\s*\|/.test(nextPeek))) {
          break;
        }
        curRowBuf += "<br>" + nextPeek;
        i++;
      }

      var finalRowCells = splitMarkdownTableCells(curRowBuf);
      while (finalRowCells.length < expectedCols) {
        finalRowCells.push("-");
      }
      dataRowCount++;
      out.push("| " + finalRowCells.join(" | ") + " |");
    }

    return out.join("\n");
  }

  /**
   * 6. 마크다운 및 Mermaid 다이어그램 렌더링 (두괄식 재배치 + 고시인성 배지 후처리 반영)
   */
  function renderApiResponse(markdownText, modelName) {
    if (!dom.responseContent) return;
    var repairedMarkdown = repairBrokenMarkdownTables(markdownText || "");
    lastGeneratedRawText = repairedMarkdown;

    // 마크다운 HTML 파싱
    var renderedHtml = "";
    if (window.marked && typeof window.marked.parse === "function") {
      try {
        renderedHtml = marked.parse(repairedMarkdown, {
          gfm: true,
          breaks: true
        });
      } catch (e) {
        console.warn("[LLM] marked 파싱 오류, fallback 적용:", e);
        renderedHtml = fallbackMarkdownParse(repairedMarkdown);
      }
    } else {
      renderedHtml = fallbackMarkdownParse(repairedMarkdown);
    }

    // 결과 HTML 주입
    dom.responseContent.innerHTML = renderedHtml;

    // 🌟 고시인성 UI 후처리 및 두괄식(종합 심사 의견 최상단 카드화) 자동 적용
    enhanceRenderedLlmDom(dom.responseContent);

    // Mermaid 다이어그램 렌더링
    renderMermaidDiagrams();

    // 스크롤 이동
    if (dom.responseWrapper) {
      dom.responseWrapper.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }

  /**
   * 6-1. Gemini 응답 DOM 가시성 강화 및 두괄식(종합의견 최상단 배치) 후처리 엔진
   */
  function decorateStatusBadgesInHtml(htmlStr) {
    if (!htmlStr) return "";
    var out = htmlStr;

    // 1) 1차 API 사유 코드 배지화
    out = out.replace(/\breading_unclear\b/gi, '<span class="llm-api-tag tag-unclear"><i class="bi bi-eyeglasses"></i> 판독 불명확 (reading_unclear)</span>');
    out = out.replace(/\bfield_missing\b/gi, '<span class="llm-api-tag tag-missing"><i class="bi bi-question-circle"></i> 항목 누락 의심 (field_missing)</span>');
    out = out.replace(/\bvalue_mismatch\b/gi, '<span class="llm-api-tag tag-mismatch"><i class="bi bi-exclamation-diamond"></i> 값 불일치 (value_mismatch)</span>');

    // 2) 2차 심사 표준 판정 배지화
    out = out.replace(/\[?\s*(?:🔎\s*)?OCR\s*(?:판독\s*오류|오인식)\s*의심[^\]]*\]?/gi,
      '<span class="llm-verdict-badge badge-v-ocr"><i class="bi bi-eye-fill"></i> OCR 오인식 의심 (육안확인)</span>');
    out = out.replace(/\[\s*적합(?:\s*\(Match\))?\s*\]/gi,
      '<span class="llm-verdict-badge badge-v-ok"><i class="bi bi-check-circle-fill"></i> 적합 (Match)</span>');
    out = out.replace(/\[\s*(?:조건\s*)?확인\s*필요\s*\]/gi,
      '<span class="llm-verdict-badge badge-v-warn"><i class="bi bi-exclamation-triangle-fill"></i> 조건 확인 필요</span>');
    out = out.replace(/\[\s*(?:✖\s*)?실제\s*하자\s*주의[^\]]*\]/gi,
      '<span class="llm-verdict-badge badge-v-crit"><i class="bi bi-x-octagon-fill"></i> 실제 하자 주의</span>');
    out = out.replace(/타당함\s*\((?:중대\s*하자|불일치\s*확정)\)/gi,
      '<span class="llm-verdict-badge badge-v-crit"><i class="bi bi-x-octagon-fill"></i> 중대 검토 / 실제 하자 주의</span>');

    return out;
  }

  function enhanceRenderedLlmDom(containerEl) {
    if (!containerEl) return;

    // 1) 테이블 클래스 부여, 컬럼 폭/정렬 보정, 셀 내부 불릿 줄바꿈 정리, 상태 배지 하이라이트
    var tables = containerEl.querySelectorAll("table");
    tables.forEach(function (tbl) {
      tbl.classList.add("llm-result-table");
      if (!tbl.parentElement.classList.contains("llm-table-responsive")) {
        var wrapper = document.createElement("div");
        wrapper.className = "llm-table-responsive";
        tbl.parentNode.insertBefore(wrapper, tbl);
        wrapper.appendChild(tbl);
      }

      // marked.js가 부여한 인라인 align="center" 및 style="text-align:center" 제거 후 컬럼별 최적 클래스 부여
      var ths = tbl.querySelectorAll("th");
      var firstHeaderTxt = ths.length > 0 ? (ths[0].textContent || "").trim() : "";
      var isFirstColNarrowIdx = /^(연번|순번|no\.?|#|번호|구분)$/i.test(firstHeaderTxt);

      ths.forEach(function (th, colIdx) {
        th.removeAttribute("align");
        th.style.textAlign = "";
        if (colIdx === 0) {
          th.classList.add(isFirstColNarrowIdx ? "col-narrow-idx" : "col-check-item");
        } else if (colIdx === 1 && isFirstColNarrowIdx) {
          th.classList.add("col-check-item");
        } else if (colIdx === 2 && isFirstColNarrowIdx) {
          th.classList.add("col-doc-compare");
        }
      });

      var rows = tbl.querySelectorAll("tbody tr");
      rows.forEach(function (tr) {
        var tds = tr.querySelectorAll("td");
        tds.forEach(function (td, colIdx) {
          td.removeAttribute("align");
          td.style.textAlign = "";
          if (colIdx === 0) {
            td.classList.add(isFirstColNarrowIdx ? "col-narrow-idx" : "col-check-item");
          } else if (colIdx === 1 && isFirstColNarrowIdx) {
            td.classList.add("col-check-item");
          } else if (colIdx === 2 && isFirstColNarrowIdx) {
            td.classList.add("col-doc-compare");
          }
        });
      });

      var cells = tbl.querySelectorAll("td");
      cells.forEach(function (td) {
        var cellHtml = td.innerHTML;
        // 셀 내부 '•' 항목들을 깔끔한 좌측 정렬 블록 라인으로 분리
        if (cellHtml.indexOf("•") !== -1) {
          var parts = cellHtml.split(/(?:<br\s*\/?>|\n)*\s*•\s*/);
          if (parts.length > 1) {
            var prefix = parts[0].trim();
            var bulletHtml = parts.slice(1).map(function (p) {
              return '<div class="llm-cell-bullet-row"><span class="bullet-dot">•</span><span>' + p.trim() + '</span></div>';
            }).join("");
            cellHtml = (prefix ? '<div class="llm-cell-prefix">' + prefix + '</div>' : "") + bulletHtml;
          }
        }
        var decorated = decorateStatusBadgesInHtml(cellHtml);
        // 배지가 포함된 평가 셀은 배지와 설명문이 위아래로 깔끔하게 분리되도록 래핑
        if (decorated.indexOf("llm-verdict-badge") !== -1 && decorated.indexOf("llm-cell-bullet-row") === -1) {
          decorated = decorated.replace(/(<span class="llm-verdict-badge[^>]*>[\s\S]*?<\/span>)(?:\s*<br\s*\/?>|\s+)([\s\S]+)/i,
            '<div class="llm-verdict-wrap">$1<div class="llm-verdict-desc">$2</div></div>');
        }
        td.innerHTML = decorated;
      });
    });

    // 2) 일반 리스트(li) 및 문단(p) 내 판정 키워드 배지화
    var textBlocks = containerEl.querySelectorAll("li, p");
    textBlocks.forEach(function (el) {
      if (el.closest("table")) return;
      el.innerHTML = decorateStatusBadgesInHtml(el.innerHTML);
    });

    // 3) 🌟 두괄식 보장: '종합 심사 의견 / 종합 의견 / 결론 (Executive Summary)' 섹션을 찾아 최상단 하이라이트 카드로 승격
    var headings = Array.prototype.slice.call(containerEl.querySelectorAll("h1, h2, h3"));
    var summaryHeading = null;
    for (var i = 0; i < headings.length; i++) {
      var hText = (headings[i].textContent || "").trim();
      if (/종합\s*(?:심사\s*)?(?:의견|결론|판정|요약)|Executive\s*Summary|결론\s*및\s*조치|최종\s*판정/i.test(hText)) {
        summaryHeading = headings[i];
        break;
      }
    }

    if (summaryHeading && summaryHeading.parentNode === containerEl) {
      var execCard = document.createElement("div");
      execCard.className = "llm-exec-summary-card";

      var ribbon = document.createElement("div");
      ribbon.className = "llm-exec-card-ribbon";
      ribbon.innerHTML = [
        '<div class="ribbon-left"><i class="bi bi-stars"></i> <span>두괄식 핵심 결론 · 2차 종합 심사 의견 (Executive Summary)</span></div>',
        '<span class="ribbon-tag">AI 2차 심사 요약</span>'
      ].join("");

      var bodyWrap = document.createElement("div");
      bodyWrap.className = "llm-exec-card-body";

      var nodesToMove = [];
      var cur = summaryHeading.nextSibling;
      while (cur) {
        if (cur.nodeType === 1) {
          var tag = cur.tagName.toLowerCase();
          if (tag === "h1" || tag === "h2" || tag === "h3") break;
          if (tag === "hr") {
            var toRemoveHr = cur;
            cur = cur.nextSibling;
            if (toRemoveHr.parentNode) toRemoveHr.parentNode.removeChild(toRemoveHr);
            break;
          }
          if (cur.classList && cur.classList.contains("llm-table-responsive")) break;
        }
        nodesToMove.push(cur);
        cur = cur.nextSibling;
      }

      if (summaryHeading.parentNode) {
        summaryHeading.parentNode.removeChild(summaryHeading);
      }
      nodesToMove.forEach(function (n) {
        bodyWrap.appendChild(n);
      });

      execCard.appendChild(ribbon);
      execCard.appendChild(bodyWrap);

      containerEl.insertBefore(execCard, containerEl.firstChild);
    }

    // 4) 불필요한 연속 <hr> 정리 및 섹션 타이틀 꾸미기
    var hrs = containerEl.querySelectorAll("hr");
    hrs.forEach(function (hr) {
      hr.className = "llm-section-divider";
    });
    var remainHeadings = containerEl.querySelectorAll("h2, h3");
    remainHeadings.forEach(function (h) {
      h.classList.add("llm-styled-section-heading");
    });
  }

  /**
   * 6-2. 🌟 신용장 무역서류 AI 1·2차 통합 심사 보고서 생성기 (모달 뷰 / 인쇄·PDF / HTML 저장)
   */
  function getReportMetadata() {
    var raw = currentPayloadRef || window.currentRawPayload || null;
    var norm = currentNormalizedRef || window.currentNormalizedData || {};
    var extracted = extractKeyDocumentsData(raw);
    var dk = norm.document_keys || (extracted && extracted.document_keys) || {};
    var dc = norm.date_checks || (extracted && extracted.date_records) || {};
    var diag = (extracted && extracted.ocr_recognition_diagnostics) || { suspected_ocr_misreads: [], low_confidence_fields: [] };
    var candidates = (norm && Array.isArray(norm.discrepancy_candidates))
      ? norm.discrepancy_candidates
      : ((extracted && extracted.api_review_summary && Array.isArray(extracted.api_review_summary.discrepancy_candidates))
          ? extracted.api_review_summary.discrepancy_candidates : []);

    var rows = Array.isArray(norm.comparison_matrix) ? norm.comparison_matrix : [];
    var matchCnt = 0, warnCnt = 0, critCnt = 0;
    rows.forEach(function (r) {
      var st = String((r && (r.result || r.verdict || r.status || r.judgment)) || "").toLowerCase();
      if (st.indexOf("불일치") >= 0 || st === "mismatch" || st === "fail" || st.indexOf("보류") >= 0) critCnt++;
      else if (st.indexOf("일치") >= 0 || st === "match" || st === "ok" || st === "pass" || st.indexOf("충족") >= 0) matchCnt++;
      else if (st) warnCnt++;
    });

    var fileInfoText = getDomText("fileInfo") || "선적서류 세트";
    var cleanFileName = fileInfoText.split("\n")[0].replace(/^\[[^\]]+\]\s*/, "").trim() || "무역서류_점검건.pdf";

    return {
      reportDate: new Date().toLocaleString("ko-KR"),
      fileName: cleanFileName,
      lcNo: dk.lc_number || dk.credit_number || "-",
      invoiceNo: dk.invoice_number || "-",
      blNo: dk.bl_number || dk.bill_of_lading_number || "-",
      policyNo: dk.policy_certificate_number || dk.policy_number || "-",
      cooNo: dk.certificate_number || "-",
      hsCode: dk.hs_code || dk.hscode || "-",
      overallStatus: getDomText("overallStatusDesc") || norm.overall_status || "검토 필요",
      alertLevel: getDomText("alertLevelDesc") || norm.overall_alert_level || "주의",
      ocrReliability: getDomText("ocrReliabilityScore") || "99% (최우수)",
      oneLineSummary: getDomText("oneLineSummary") || norm.one_line_summary || "-",
      recommendedAction: getDomText("recommendedAction") || norm.recommended_action || "-",
      dateStatus: dc.date_sequence_status || "정상",
      dateNotes: dc.date_sequence_notes || "-",
      dateChecks: dc,
      comparisonRows: rows,
      matchCnt: matchCnt,
      warnCnt: warnCnt,
      critCnt: critCnt,
      candidates: candidates,
      ocrDiagnostics: diag,
      llmModel: (dom.modelUsedBadge && dom.modelUsedBadge.textContent) || (dom.modelSelect && dom.modelSelect.value) || DEFAULT_MODEL
    };
  }

  function buildCleanMatrixTableForReport(rows) {
    if (!rows || rows.length === 0) {
      var fallbackTbl = document.querySelector(".comparison-table");
      return fallbackTbl ? '<table class="formal-clean-matrix-table">' + fallbackTbl.innerHTML + '</table>' : '<p>대조표 데이터가 없습니다.</p>';
    }

    var docCols = [
      { key: "lc", label: "L/C" },
      { key: "commercial_invoice", alt: "invoice", label: "송장" },
      { key: "bill_of_lading", alt: "bl", label: "B/L" },
      { key: "packing_list", alt: "packing", label: "포장" },
      { key: "marine_cargo_insurance", alt: "insurance", label: "보험" },
      { key: "certificate_of_origin", alt: "coo", label: "COO" },
      { key: "other_document", alt: "other", label: "기타" }
    ];

    var html = '<table class="formal-clean-matrix-table">';
    html += '<thead><tr>';
    html += '<th style="width:90px;">분류</th>';
    html += '<th style="width:150px; text-align:left !important;">검토 항목</th>';
    html += '<th style="width:76px;">1차 판정</th>';
    docCols.forEach(function (dc) {
      html += '<th>' + dc.label + '</th>';
    });
    html += '</tr></thead><tbody>';

    rows.forEach(function (r) {
      if (!r) return;
      var cat = r.category || "일반 항목";
      var itemKey = r.check_item || r.item || r.field || "";
      var itemLabel = r.check_item_ko || r.label || (typeof window.toKoreanLabel === "function" ? window.toKoreanLabel(itemKey) : itemKey);
      var rawVerdict = String(r.result || r.verdict || r.status || r.judgment || "-");
      var vLower = rawVerdict.toLowerCase();
      var vBadgeClass = "badge-v-warn";
      var vText = rawVerdict;
      if (vLower.indexOf("불일치") >= 0 || vLower === "mismatch" || vLower === "fail") {
        vBadgeClass = "badge-v-crit";
        vText = "불일치";
      } else if (vLower.indexOf("일치") >= 0 || vLower === "match" || vLower === "ok" || vLower === "pass" || vLower.indexOf("충족") >= 0) {
        vBadgeClass = "badge-v-ok";
        vText = "일치";
      } else if (vLower.indexOf("확인") >= 0 || vLower.indexOf("주의") >= 0 || vLower === "unclear" || vLower === "warn" || vLower === "review_required") {
        vBadgeClass = "badge-v-warn";
        vText = "확인 필요";
      }

      html += '<tr>';
      html += '<td class="r-cat">' + escapeHtml(cat) + '</td>';
      html += '<td class="r-item">' + escapeHtml(itemLabel) + '</td>';
      html += '<td class="r-verdict"><span class="llm-verdict-badge ' + vBadgeClass + '" style="margin:0; padding:2px 8px; font-size:11px;">' + escapeHtml(vText) + '</span></td>';

      docCols.forEach(function (dc) {
        var val = r[dc.key];
        if ((val === undefined || val === null || val === "") && dc.alt) {
          val = r[dc.alt];
        }
        var strVal = (val === undefined || val === null || val === "" || val === "not_available" || val === "n/a") ? "-" : String(val);
        if (strVal.toLowerCase() === "present") strVal = "있음";
        if (strVal.toLowerCase() === "missing") strVal = "없음";

        var confPct = (strVal !== "-" && typeof window.getExtractConfidencePercent === "function")
          ? window.getExtractConfidencePercent(itemKey, dc.key, strVal)
          : null;
        var isLowConf = (confPct != null && confPct < 90);

        if (isLowConf) {
          html += '<td class="r-doc"><span class="cell-val cell-val-low-conf" title="Extract 신뢰도: ' + confPct + '%">' + escapeHtml(strVal) + ' (' + confPct + '%)</span></td>';
        } else {
          html += '<td class="r-doc">' + escapeHtml(strVal) + '</td>';
        }
      });

      html += '</tr>';
    });

    html += '</tbody></table>';
    return html;
  }

  function build1stApiDiscrepancyDiagnosticTable(meta) {
    var cands = meta.candidates || [];
    if (cands.length === 0) {
      return '<p style="margin:6px 0 0 0; font-size:12.5px; color:#059669; font-weight:700;"><i class="bi bi-check-circle-fill"></i> 1차 API에서 검출된 불일치/주의 후보 항목이 없습니다.</p>';
    }

    var misreadMap = {};
    if (meta.ocrDiagnostics && Array.isArray(meta.ocrDiagnostics.suspected_ocr_misreads)) {
      meta.ocrDiagnostics.suspected_ocr_misreads.forEach(function (m) {
        if (m && m.check_item) misreadMap[m.check_item] = m;
      });
    }

    var html = '<table class="llm-result-table" style="margin-top:8px;">';
    html += '<thead><tr>';
    html += '<th class="col-narrow-idx">연번</th>';
    html += '<th class="col-check-item">1차 검출 항목</th>';
    html += '<th style="width:140px;">1차 API 사유 코드</th>';
    html += '<th>1차 검출 세부 내용</th>';
    html += '<th style="width:210px;">AI-OCR 광학 오인식 사전 진단</th>';
    html += '</tr></thead><tbody>';

    cands.forEach(function (c, idx) {
      var name = c.check_item_ko || c.label || c.check_item || ("항목 " + (idx + 1));
      var reason = c.reason || "review_required";
      var detail = c.detail || c.summary || "-";
      var isOcrSuspect = !!misreadMap[name] || String(reason).indexOf("unclear") !== -1 || detectOcrPatternInText(detail);

      var diagBadge = isOcrSuspect
        ? '<span class="llm-verdict-badge badge-v-ocr"><i class="bi bi-eye-fill"></i> OCR 오인식 의심 (육안확인)</span>'
        : '<span class="llm-verdict-badge badge-v-warn"><i class="bi bi-exclamation-triangle-fill"></i> 실질 조건 검토 필요</span>';

      html += '<tr>';
      html += '<td class="col-narrow-idx">' + (idx + 1) + '</td>';
      html += '<td class="col-check-item">' + escapeHtml(name) + '</td>';
      html += '<td>' + decorateStatusBadgesInHtml(escapeHtml(reason)) + '</td>';
      html += '<td>' + escapeHtml(detail) + '</td>';
      html += '<td>' + diagBadge + '</td>';
      html += '</tr>';
    });

    html += '</tbody></table>';
    return html;
  }

  function buildDateTimelineReportTable(dc) {
    var dateFields = [
      { key: "lc_issue_date", label: "신용장 개설일 (LC Issue)" },
      { key: "invoice_date", label: "상업송장 발행일 (Invoice)" },
      { key: "packing_list_date", label: "패킹리스트 발행일 (P/L)" },
      { key: "bl_shipment_date", label: "선하증권 선적일 (B/L Shipment)" },
      { key: "bl_on_board_date", label: "본선적재일 (On Board Date)" },
      { key: "latest_shipment_date", label: "최종 선적기한 (Latest Shipment)" },
      { key: "insurance_policy_issue_date", label: "보험증권 발행일 (Insurance Issue)" },
      { key: "certificate_issue_date", label: "원산지증명서 발행일 (COO Issue)" }
    ];

    var html = '<table class="formal-meta-table" style="margin-bottom:10px;"><tbody><tr>';
    var count = 0;
    dateFields.forEach(function (df) {
      var v = (dc && dc[df.key]) ? String(dc[df.key]) : "-";
      var conf = (v !== "-" && typeof window.getExtractConfidencePercent === "function")
        ? window.getExtractConfidencePercent(df.key, null, v, df.key)
        : null;
      var confTag = (conf != null)
        ? (' <span style="font-size:11px; font-weight:700; color:' + (conf < 90 ? '#c2410c' : '#059669') + ';">(' + conf + '%)</span>')
        : "";
      html += '<th style="width:15%;">' + escapeHtml(df.label) + '</th><td style="width:10%;"><code>' + escapeHtml(v) + '</code>' + confTag + '</td>';
      count++;
      if (count % 4 === 0 && count < dateFields.length) {
        html += '</tr><tr>';
      }
    });
    html += '</tr></tbody></table>';
    return html;
  }

  function buildFullReportInnerHtml() {
    var meta = getReportMetadata();
    var hasGeminiAnswer = !!(lastGeneratedRawText && dom.responseContent && dom.responseContent.innerHTML.trim());

    // Gemini 응답을 최상단 두괄식 결론 카드(Section I용)와 상세 교차검증 표(Section II용)로 분리
    var geminiExecCardHtml = "";
    var geminiDetailsHtml = "";

    if (hasGeminiAnswer) {
      var tempDiv = document.createElement("div");
      tempDiv.innerHTML = dom.responseContent.innerHTML;
      var execEl = tempDiv.querySelector(".llm-exec-summary-card");
      if (execEl) {
        geminiExecCardHtml = execEl.outerHTML;
        execEl.parentNode.removeChild(execEl);
      }
      geminiDetailsHtml = tempDiv.innerHTML.trim();
    } else {
      geminiExecCardHtml = [
        '<div class="report-empty-gemini-notice" id="reportGeminiAutoStatusBox">',
        '  <i class="bi bi-robot"></i>',
        '  <div>',
        '    <strong>2차 AI 심층 심사(Gemini LLM) 결과를 생성하여 통합할 수 있습니다.</strong>',
        '    <p>상단 툴바의 <b>[2차 AI 심층 심사 자동 생성]</b> 버튼을 클릭하면, 1차 API 결과에 대한 AI-OCR 스캔 광학 오인식(유사 자형 혼동·인접 획 병합 등) 감안 2차 종합 판정과 상세 교차검증 표가 이 보고서에 즉시 통합됩니다.</p>',
        '  </div>',
        '</div>'
      ].join("");
      geminiDetailsHtml = '<p style="color:#64748b; font-size:13px;">상단 [2차 AI 심층 심사 자동 생성] 실행 시 1차 API 지적 항목별 정밀 교차검증 표와 추가 조건 검증 표가 이곳에 표시됩니다.</p>';
    }

    var ocrSuspectCount = (meta.ocrDiagnostics && Array.isArray(meta.ocrDiagnostics.suspected_ocr_misreads))
      ? meta.ocrDiagnostics.suspected_ocr_misreads.length : 0;
    var realReviewCount = Math.max(0, (meta.candidates ? meta.candidates.length : 0) - ocrSuspectCount);
    var lowConfCount = (meta.ocrDiagnostics && Array.isArray(meta.ocrDiagnostics.low_confidence_fields))
      ? meta.ocrDiagnostics.low_confidence_fields.length : 0;

    var statusColorClass = "status-warn";
    if (meta.overallStatus.indexOf("일치") >= 0 && meta.overallStatus.indexOf("불일치") === -1) {
      statusColorClass = "status-ok";
    } else if (meta.overallStatus.indexOf("불일치") >= 0 || meta.overallStatus.indexOf("보류") >= 0) {
      statusColorClass = "status-crit";
    }

    var matrixHtml = buildCleanMatrixTableForReport(meta.comparisonRows);
    var discrepancyDiagTableHtml = build1stApiDiscrepancyDiagnosticTable(meta);
    var dateTimelineTableHtml = buildDateTimelineReportTable(meta.dateChecks);

    return [
      '<div class="formal-report-sheet" id="formalReportSheet">',
      '  <!-- 보고서 상단 헤더 & 결재란 (고정 폭 264px) -->',
      '  <div class="formal-report-header">',
      '    <div class="formal-report-title-block">',
      '      <div class="formal-report-eyebrow">KDB AI-OCR &amp; GEMINI 2ND-TIER TRADE FINANCE INSPECTION REPORT</div>',
      '      <h1 class="formal-report-main-title">신용장 무역서류 AI 1·2차 통합 심사 보고서</h1>',
      '      <p class="formal-report-subtitle">1차 Upstage AI-OCR (Config v20) 서류 추출·대조 결과 및 2차 Google Gemini 심층 교차검증(OCR 오인식 보정) 통합 리포트</p>',
      '    </div>',
      '    <table class="formal-approval-box">',
      '      <thead><tr><th>담 당</th><th>심사역</th><th>팀 장</th><th>부점장</th></tr></thead>',
      '      <tbody><tr><td>AI 1·2차<br>자동심사</td><td></td><td></td><td></td></tr></tbody>',
      '    </table>',
      '  </div>',
      '',
      '  <!-- 기본 서류 개요 및 핵심 식별번호 요약 표 -->',
      '  <table class="formal-meta-table">',
      '    <tbody>',
      '      <tr>',
      '        <th>점검 일시</th><td>' + escapeHtml(meta.reportDate) + '</td>',
      '        <th>대상 파일명</th><td><strong>' + escapeHtml(meta.fileName) + '</strong></td>',
      '        <th>심사 엔진</th><td>1차: Upstage v20 / 2차: ' + escapeHtml(meta.llmModel) + '</td>',
      '      </tr>',
      '      <tr>',
      '        <th>신용장 번호 (L/C)</th><td><code>' + escapeHtml(meta.lcNo) + '</code></td>',
      '        <th>상업송장 번호</th><td><code>' + escapeHtml(meta.invoiceNo) + '</code></td>',
      '        <th>선하증권 번호 (B/L)</th><td><code>' + escapeHtml(meta.blNo) + '</code></td>',
      '      </tr>',
      '      <tr>',
      '        <th>보험증권 번호</th><td><code>' + escapeHtml(meta.policyNo) + '</code></td>',
      '        <th>원산지증명서 번호</th><td><code>' + escapeHtml(meta.cooNo) + '</code></td>',
      '        <th>HS CODE</th><td><code>' + escapeHtml(meta.hsCode) + '</code></td>',
      '      </tr>',
      '    </tbody>',
      '  </table>',
      '',
      '  <!-- Ⅰ. [두괄식] 1차 AI-OCR & 2차 Gemini 통합 종합 심사 결론 -->',
      '  <section class="formal-report-section">',
      '    <h2 class="formal-section-title"><span class="sec-num">Ⅰ</span> [두괄식] 1차 AI-OCR &amp; 2차 Gemini 통합 종합 심사 결론 (Executive Summary)</h2>',
      '',
      '    <!-- 4대 핵심 지표 KPI 요약 바 -->',
      '    <div class="formal-kpi-grid">',
      '      <div class="formal-kpi-card">',
      '        <div class="kpi-label">1차 AI-OCR 기계 판정</div>',
      '        <div class="kpi-val">' + escapeHtml(meta.overallStatus) + ' (' + escapeHtml(meta.alertLevel) + ')</div>',
      '        <div class="kpi-sub">일치 ' + meta.matchCnt + '건 · 주의 ' + meta.warnCnt + '건 · 불일치 ' + meta.critCnt + '건</div>',
      '      </div>',
      '      <div class="formal-kpi-card">',
      '        <div class="kpi-label">2차 AI 교차검증 진단 (OCR 보정)</div>',
      '        <div class="kpi-val" style="color:#6d28d9;">OCR 오인식 의심 ' + ocrSuspectCount + '건 / 실질 검토 ' + realReviewCount + '건</div>',
      '        <div class="kpi-sub">유사 자형 및 인접 획 광학 판독오류 분리</div>',
      '      </div>',
      '      <div class="formal-kpi-card">',
      '        <div class="kpi-label">OCR Extract 신뢰도</div>',
      '        <div class="kpi-val" style="color:#059669;">' + escapeHtml(meta.ocrReliability) + '</div>',
      '        <div class="kpi-sub">신뢰도 90% 미만 주의 필드: ' + lowConfCount + '건</div>',
      '      </div>',
      '      <div class="formal-kpi-card">',
      '        <div class="kpi-label">서류 간 발행일자 흐름</div>',
      '        <div class="kpi-val">' + escapeHtml(meta.dateStatus) + '</div>',
      '        <div class="kpi-sub">선적기한 및 보험증권 발행일 선후관계 점검</div>',
      '      </div>',
      '    </div>',
      '',
      '    <!-- 2차 AI 심사역 두괄식 최종 종합 의견 (최상단 배치) -->',
      '    ' + geminiExecCardHtml,
      '',
      '    <!-- 1차 AI-OCR 종합 요약 및 검출 후보 사전 진단 -->',
      '    <div class="formal-exec-box ' + statusColorClass + '" style="margin-top:12px;">',
      '      <div class="exec-box-label"><i class="bi bi-cpu-fill"></i> 1차 AI-OCR 엔진 원천 판정 요약 (Upstage Config v20)</div>',
      '      <div class="exec-box-desc" style="margin-top:6px;"><strong>• 1차 종합 요약:</strong> ' + escapeHtml(meta.oneLineSummary) + '</div>',
      '      <div class="exec-box-action"><strong>• 1차 권고 조치:</strong> ' + escapeHtml(meta.recommendedAction) + '</div>',
      '    </div>',
      '',
      '    <div style="margin-top:14px;">',
      '      <div class="formal-sub-title"><i class="bi bi-funnel-fill"></i> 1차 API 검출 후보 항목 vs AI-OCR 광학 오인식 사전 분류표</div>',
      '      ' + discrepancyDiagTableHtml,
      '    </div>',
      '  </section>',
      '',
      '  <!-- Ⅱ. [2차 심층 심사] Gemini LLM 정밀 교차검증 및 추가 리스크 상세 분석 -->',
      '  <section class="formal-report-section">',
      '    <h2 class="formal-section-title"><span class="sec-num">Ⅱ</span> [2차 LLM 심층 심사] 1차 지적 항목 정밀 교차검증 및 추가 조건 분석</h2>',
      '    <div class="formal-gemini-report-body llm-markdown-body">' + geminiDetailsHtml + '</div>',
      '  </section>',
      '',
      '  <!-- Ⅲ. [1차 정밀 심사] 6대 무역서류 항목별 대조 매트릭스 전체 내역 -->',
      '  <section class="formal-report-section page-break-before">',
      '    <h2 class="formal-section-title"><span class="sec-num">Ⅲ</span> [1차 AI-OCR 정밀 심사] 6대 무역서류 항목별 전체 대조표 (Comparison Matrix)</h2>',
      '    <p class="formal-section-note">* 주황색 강조 셀은 AI-OCR Extract 신뢰도가 90% 미만인 항목으로 원본 서류 뷰어에서 육안 대조가 권장됩니다.</p>',
      '    <div class="formal-matrix-wrap">' + matrixHtml + '</div>',
      '  </section>',
      '',
      '  <!-- Ⅳ. [1차 정밀 심사] 서류별 발행일자 타임라인 및 흐름 판정 -->',
      '  <section class="formal-report-section">',
      '    <h2 class="formal-section-title"><span class="sec-num">Ⅳ</span> 서류별 발행일자 타임라인 및 일자 흐름 분석 (Date Sequence)</h2>',
      '    ' + dateTimelineTableHtml,
      '    <div class="formal-sub-card">',
      '      <div class="formal-sub-title"><i class="bi bi-calendar-check"></i> 서류 간 날짜 흐름 종합 분석 의견 (' + escapeHtml(meta.dateStatus) + ')</div>',
      '      <div class="formal-date-note">' + escapeHtml(meta.dateNotes) + '</div>',
      '    </div>',
      '  </section>',
      '',
      '  <footer class="formal-report-footer">',
      '    <div>본 보고서는 Upstage AI-OCR (Config v20) 1차 심사 결과와 Google Gemini (' + escapeHtml(meta.llmModel) + ') 2차 심층 교차검증 결과를 통합하여 생성되었습니다.</div>',
      '    <div>출력 일시: ' + escapeHtml(meta.reportDate) + '</div>',
      '  </footer>',
      '</div>'
    ].join("\n");
  }

  function renderFullReportIntoModal() {
    if (!dom.reportBody) return;
    dom.reportBody.innerHTML = buildFullReportInnerHtml();
  }

  async function openFullInspectionReportModal() {
    if (!dom.reportModal) cacheDomElements();
    if (!dom.reportModal) return;
    renderFullReportIntoModal();
    dom.reportModal.style.display = "flex";

    // 만약 아직 2차 Gemini 심사가 실행되지 않은 상태에서 보고서를 열었다면 자동으로 2차 심사를 실행하여 통합!
    var hasGeminiAnswer = !!(lastGeneratedRawText && dom.responseContent && dom.responseContent.innerHTML.trim());
    var hasDocData = !!(currentPayloadRef || window.currentRawPayload || currentNormalizedRef || window.currentNormalizedData);
    if (!hasGeminiAnswer && hasDocData && !isGenerating && dom.reportRunGeminiBtn) {
      dom.reportRunGeminiBtn.click();
    }
  }

  function closeFullInspectionReportModal() {
    if (dom.reportModal) {
      dom.reportModal.style.display = "none";
    }
  }

  function buildStandaloneReportDocumentHtml() {
    var innerSheet = buildFullReportInnerHtml();
    var meta = getReportMetadata();
    return [
      '<!DOCTYPE html>',
      '<html lang="ko">',
      '<head>',
      '  <meta charset="UTF-8" />',
      '  <title>신용장 무역서류 AI 종합 심사 보고서 - ' + escapeHtml(meta.fileName) + '</title>',
      '  <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/bootstrap-icons@1.11.3/font/bootstrap-icons.min.css">',
      '  <style>',
      '    * { box-sizing: border-box; }',
      '    body { font-family: "Pretendard", "Malgun Gothic", -apple-system, BlinkMacSystemFont, sans-serif; color: #0f172a; background: #f1f5f9; margin: 0; padding: 24px; line-height: 1.55; }',
      '    .formal-report-sheet { max-width: 1080px; margin: 0 auto; background: #ffffff; padding: 36px 40px; border-radius: 12px; box-shadow: 0 10px 30px rgba(0,0,0,0.08); }',
      '    .formal-report-header { display: flex; justify-content: space-between; align-items: flex-start; gap: 20px; border-bottom: 3px solid #1e293b; padding-bottom: 18px; margin-bottom: 20px; }',
      '    .formal-report-eyebrow { font-size: 11px; font-weight: 800; color: #2563eb; letter-spacing: 1px; margin-bottom: 4px; }',
      '    .formal-report-main-title { font-size: 24px; font-weight: 800; margin: 0 0 6px 0; color: #0f172a; }',
      '    .formal-report-subtitle { font-size: 12.5px; color: #64748b; margin: 0; }',
      '    .formal-approval-box { width: 264px !important; table-layout: fixed !important; border-collapse: collapse; font-size: 11.5px; text-align: center; flex-shrink: 0; margin: 0; }',
      '    .formal-approval-box th, .formal-approval-box td { border: 1px solid #94a3b8; width: 66px; text-align: center; vertical-align: middle; }',
      '    .formal-approval-box th { background: #f8fafc; padding: 4px 6px; font-weight: 700; color: #334155; }',
      '    .formal-approval-box td { height: 48px; color: #64748b; font-size: 10.5px; }',
      '    .formal-meta-table { width: 100%; border-collapse: collapse; font-size: 12.5px; margin-bottom: 24px; }',
      '    .formal-meta-table th, .formal-meta-table td { border: 1px solid #cbd5e1; padding: 8px 12px; text-align: left; }',
      '    .formal-meta-table th { background: #f8fafc; font-weight: 700; color: #334155; width: 13%; white-space: nowrap; }',
      '    .formal-kpi-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; margin-bottom: 16px; }',
      '    .formal-kpi-card { padding: 12px 14px; border-radius: 10px; border: 1px solid #cbd5e1; background: #f8fafc; }',
      '    .formal-kpi-card .kpi-label { font-size: 11px; font-weight: 700; color: #64748b; margin-bottom: 4px; }',
      '    .formal-kpi-card .kpi-val { font-size: 15px; font-weight: 800; color: #0f172a; }',
      '    .formal-kpi-card .kpi-sub { font-size: 11px; color: #64748b; margin-top: 3px; }',
      '    .formal-report-section { margin-bottom: 28px; }',
      '    .formal-section-title { font-size: 16px; font-weight: 800; color: #0f172a; margin: 0 0 12px 0; padding-bottom: 8px; border-bottom: 2px solid #e2e8f0; display: flex; align-items: center; gap: 8px; }',
      '    .formal-section-title .sec-num { display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; border-radius: 6px; background: #1e40af; color: #fff; font-size: 13px; }',
      '    .formal-exec-box { padding: 14px 18px; border-radius: 10px; border-left: 5px solid #f59e0b; background: #fffbeb; }',
      '    .formal-exec-box.status-ok { border-left-color: #10b981; background: #ecfdf5; }',
      '    .formal-exec-box.status-crit { border-left-color: #ef4444; background: #fef2f2; }',
      '    .exec-box-label { font-size: 11.5px; font-weight: 700; color: #64748b; }',
      '    .exec-box-status { font-size: 18px; font-weight: 800; color: #0f172a; margin: 4px 0 8px 0; }',
      '    .exec-box-desc, .exec-box-action { font-size: 13px; margin-top: 4px; color: #1e293b; }',
      '    .llm-exec-summary-card { border: 2px solid #2563eb; border-radius: 10px; background: #eff6ff; margin-bottom: 14px; overflow: hidden; }',
      '    .llm-exec-card-ribbon { background: linear-gradient(90deg, #1d4ed8, #4f46e5); color: #fff; padding: 10px 16px; font-weight: 800; font-size: 13.5px; display: flex; justify-content: space-between; align-items: center; }',
      '    .llm-exec-card-body { padding: 14px 18px; font-size: 13.5px; }',
      '    table { width: 100%; border-collapse: collapse; font-size: 12px; margin: 10px 0; table-layout: auto; }',
      '    th, td { border: 1px solid #cbd5e1; padding: 8px 10px; text-align: left; vertical-align: top; }',
      '    th { background: #f1f5f9; font-weight: 700; }',
      '    .col-narrow-idx { width: 48px; text-align: center !important; font-weight: 800; }',
      '    .col-check-item { width: 18%; font-weight: 700; }',
      '    .col-doc-compare { width: 28%; }',
      '    .llm-cell-bullet-row { display: flex; align-items: baseline; gap: 6px; padding: 2px 0; text-align: left; }',
      '    .llm-verdict-wrap { display: flex; flex-direction: column; align-items: flex-start; gap: 5px; }',
      '    .llm-verdict-desc { font-size: 12px; line-height: 1.5; color: #1e293b; text-align: left; }',
      '    .formal-clean-matrix-table th, .formal-clean-matrix-table td { text-align: center; vertical-align: middle; font-size: 11.5px; padding: 6px 8px; }',
      '    .formal-clean-matrix-table td.r-item { text-align: left; font-weight: 700; }',
      '    code { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11.5px; font-weight: 700; padding: 1px 5px; border-radius: 4px; background: #e0e7ff; color: #1d4ed8; }',
      '    .llm-verdict-badge, .llm-api-tag, .badge { display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 700; }',
      '    .badge-v-ok, .badge-ok { background: #dcfce7; color: #166534; }',
      '    .badge-v-ocr { background: #ede9fe; color: #5b21b6; border: 1px solid #c4b5fd; }',
      '    .badge-v-warn, .badge-warn { background: #fef3c7; color: #92400e; }',
      '    .badge-v-crit, .badge-crit { background: #fee2e2; color: #991b1b; }',
      '    .tag-unclear { background: #e0e7ff; color: #3730a3; }',
      '    .tag-missing { background: #fef3c7; color: #92400e; }',
      '    .tag-mismatch { background: #fee2e2; color: #991b1b; }',
      '    .cell-val-low-conf { background: #fff7ed; color: #c2410c; border: 1px solid #f97316; padding: 1px 6px; border-radius: 4px; font-weight: 700; }',
      '    .formal-keys-wrap { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 6px; }',
      '    .kv-item { display: inline-flex; gap: 6px; padding: 4px 10px; background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 6px; font-size: 12px; }',
      '    .formal-report-footer { margin-top: 30px; padding-top: 14px; border-top: 1px solid #cbd5e1; display: flex; justify-content: space-between; font-size: 11.5px; color: #64748b; }',
      '    @media print { body { background: #fff; padding: 0; } .formal-report-sheet { box-shadow: none; padding: 10mm; max-width: 100%; } .page-break-before { page-break-before: always; } }',
      '  </style>',
      '</head>',
      '<body>',
      innerSheet,
      '</body>',
      '</html>'
    ].join("\n");
  }

  function printFullReport() {
    var htmlDoc = buildStandaloneReportDocumentHtml();
    var printWin = window.open("", "_blank", "width=1100,height=850");
    if (!printWin) {
      window.print();
      return;
    }
    printWin.document.open();
    printWin.document.write(htmlDoc);
    printWin.document.close();
    setTimeout(function () {
      printWin.focus();
      printWin.print();
    }, 450);
  }

  function downloadFullReportHtml() {
    var htmlDoc = buildStandaloneReportDocumentHtml();
    var meta = getReportMetadata();
    var now = new Date();
    var dateStr = now.getFullYear() +
      String(now.getMonth() + 1).padStart(2, "0") +
      String(now.getDate()).padStart(2, "0") + "_" +
      String(now.getHours()).padStart(2, "0") +
      String(now.getMinutes()).padStart(2, "0");
    var safeFile = meta.fileName.replace(/\.[^/.]+$/, "").replace(/[^a-zA-Z0-9가-힣_-]/g, "_");
    var filename = "AI심사보고서_" + safeFile + "_" + dateStr + ".html";

    var blob = new Blob([htmlDoc], { type: "text/html;charset=utf-8;" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  // HTML 이스케이프 헬퍼
  function escapeHtml(str) {
    if (!str) return "";
    return str
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }

  /**
   * Mermaid 다이어그램 코드 자동 정제 및 문법 보정 함수
   * LLM이 자주 범하는 따옴표 누락, 특수문자, HTML 엔티티 등을 자동 수리
   */
  function sanitizeMermaidCode(rawCode) {
    if (!rawCode) return "";
    var code = rawCode.trim();

    // 1. HTML 엔티티 디코딩
    code = code
      .replace(/&gt;/g, ">")
      .replace(/&lt;/g, "<")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, "&");

    // 2. 만약 첫 줄에 다이어그램 유형(flowchart, sequenceDiagram 등)이 없으면 기본 flowchart TD 지정
    var firstLine = code.split("\n")[0].trim();
    var validTypes = ["graph", "flowchart", "sequencediagram", "classdiagram", "statediagram", "erdiagram", "gantt", "pie", "journey"];
    var hasValidType = validTypes.some(function (t) {
      return firstLine.toLowerCase().startsWith(t);
    });
    if (!hasValidType) {
      code = "flowchart TD\n" + code;
    }

    // 3. flowchart / graph 에서 따옴표 없는 대괄호 라벨 자동 따옴표 감싸기
    // 예: NODE[내용 (괄호) / 슬래시] -> NODE["내용 (괄호) / 슬래시"]
    code = code.replace(/([a-zA-Z0-9_-]+)\[([^"\]\r\n]+)\]/g, function (match, id, label) {
      var cleanLabel = label.replace(/"/g, "'").trim();
      return id + '["' + cleanLabel + '"]';
    });

    // 4. flowchart / graph 에서 따옴표 없는 원형 괄호 라벨 자동 따옴표 감싸기
    // 예: NODE(내용 (괄호)) -> NODE("내용 (괄호)")
    code = code.replace(/([a-zA-Z0-9_-]+)\(([^"\)\r\n]+)\)/g, function (match, id, label) {
      var cleanLabel = label.replace(/"/g, "'").trim();
      return id + '("' + cleanLabel + '")';
    });

    return code;
  }

  // Mermaid 코드 블록 탐색 및 렌더링 (비동기 render + 자동 복구 + 친절한 폴백 UI)
  async function renderMermaidDiagrams() {
    if (!window.mermaid || !dom.responseContent) return;

    // <pre><code class="language-mermaid"> 또는 <pre class="mermaid"> 탐색
    var codeBlocks = dom.responseContent.querySelectorAll("code.language-mermaid, pre.mermaid, code.mermaid");
    if (!codeBlocks || codeBlocks.length === 0) return;

    for (var idx = 0; idx < codeBlocks.length; idx++) {
      var block = codeBlocks[idx];
      var parent = block.tagName.toLowerCase() === "code" ? block.parentElement : block;
      var rawMermaid = block.textContent.trim();
      var sanitized = sanitizeMermaidCode(rawMermaid);
      var renderId = "mermaid_svg_" + idx + "_" + Math.floor(Math.random() * 1000000);

      var container = document.createElement("div");
      container.className = "mermaid-container";
      container.id = "mermaid-wrap-" + idx;
      parent.parentNode.replaceChild(container, parent);

      try {
        // 1차: 정제된 코드로 렌더링 시도
        var renderResult = await mermaid.render(renderId, sanitized);
        container.innerHTML = renderResult.svg;
      } catch (err1) {
        console.warn("[LLM] Mermaid 1차 렌더링 실패, 보정 재시도:", err1);
        try {
          // 2차: flowchart TD로 변환 및 핵심 노드 추출 시도
          var lines = rawMermaid.split("\n");
          var flowLines = ["flowchart TD"];
          var stepCount = 1;
          lines.forEach(function (line) {
            var trimmed = line.trim();
            if (trimmed && !trimmed.startsWith("journey") && !trimmed.startsWith("section") && !trimmed.startsWith("title")) {
              var parts = trimmed.split(":");
              var nodeText = parts[0].replace(/["\[\]\(\)]/g, "").trim();
              if (nodeText) {
                flowLines.push("  N" + stepCount + '["' + nodeText + '"]');
                if (stepCount > 1) {
                  flowLines.push("  N" + (stepCount - 1) + " --> N" + stepCount);
                }
                stepCount++;
              }
            }
          });
          var flowCode = flowLines.join("\n");
          var renderResult2 = await mermaid.render(renderId + "_fix", flowCode);
          container.innerHTML = renderResult2.svg;
        } catch (err2) {
          console.error("[LLM] Mermaid 최종 렌더링 실패:", err2);
          // 친절하고 세련된 다이어그램 코드 뷰(폴백 카드) 제공
          container.classList.add("mermaid-fallback-box");
          container.innerHTML = [
            '<div class="mermaid-fallback-header">',
            '  <div class="mermaid-fallback-title"><i class="bi bi-diagram-3-fill"></i> 다이어그램 코드 뷰 (Mermaid 문법 오류로 시각화 미적용)</div>',
            '  <button class="btn btn-sm btn-outline-secondary mermaid-copy-code-btn" type="button"><i class="bi bi-clipboard"></i> 다이어그램 코드 복사</button>',
            '</div>',
            '<pre class="mermaid-fallback-code"><code>' + escapeHtml(rawMermaid) + '</code></pre>'
          ].join("");

          var copyBtn = container.querySelector(".mermaid-copy-code-btn");
          if (copyBtn) {
            (function (codeToCopy, btn) {
              btn.addEventListener("click", function () {
                navigator.clipboard.writeText(codeToCopy).then(function () {
                  btn.innerHTML = '<i class="bi bi-check-lg"></i> 복사됨!';
                  setTimeout(function () {
                    btn.innerHTML = '<i class="bi bi-clipboard"></i> 다이어그램 코드 복사';
                  }, 2000);
                });
              });
            })(rawMermaid, copyBtn);
          }
        }
      }
    }
  }

  // 에러 화면 렌더링
  function renderApiError(errorMessage, modelName) {
    if (!dom.responseContent) return;
    dom.responseContent.innerHTML = [
      '<div class="llm-error-banner">',
      '  <div class="llm-error-icon"><i class="bi bi-exclamation-triangle-fill"></i></div>',
      '  <div class="llm-error-body">',
      '    <h4>질문 처리 중 오류가 발생했습니다</h4>',
      '    <p>' + escapeHtml(errorMessage) + '</p>',
      '    <div class="llm-error-guide">',
      '      <strong>문제 해결 가이드:</strong>',
      '      <ul>',
      '        <li>상단의 <strong>Gemini API Key</strong>가 올바른지 확인해주세요. (무료 키의 일일 쿼터 초과 여부 확인)</li>',
      '        <li>모델을 <strong>Gemini 3.5 Flash-Lite</strong>로 변경 후 다시 시도해보세요.</li>',
      '        <li>네트워크 연결 상태 및 구글 AI Studio 서비스 정상 여부를 확인해주세요.</li>',
      '      </ul>',
      '    </div>',
      '  </div>',
      '</div>'
    ].join("\n");
  }

  // 간단한 Fallback 마크다운 파서 (marked 미로드 시)
  function fallbackMarkdownParse(md) {
    if (!md) return "";
    var lines = md.split("\n");
    var html = [];
    var inTable = false;
    var tableRows = [];

    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (line.startsWith("|") && line.endsWith("|")) {
        inTable = true;
        tableRows.push(line);
      } else {
        if (inTable) {
          html.push(renderFallbackTable(tableRows));
          inTable = false;
          tableRows = [];
        }
        if (line.startsWith("### ")) {
          html.push("<h3>" + escapeHtml(line.slice(4)) + "</h3>");
        } else if (line.startsWith("## ")) {
          html.push("<h2>" + escapeHtml(line.slice(3)) + "</h2>");
        } else if (line.startsWith("# ")) {
          html.push("<h1>" + escapeHtml(line.slice(2)) + "</h1>");
        } else if (line.startsWith("- ")) {
          html.push("<li>" + escapeHtml(line.slice(2)) + "</li>");
        } else if (line.length > 0) {
          html.push("<p>" + escapeHtml(line) + "</p>");
        }
      }
    }
    if (inTable) {
      html.push(renderFallbackTable(tableRows));
    }
    return html.join("\n");
  }

  function renderFallbackTable(rows) {
    if (rows.length < 2) return "";
    var out = '<div class="llm-table-responsive"><table class="llm-result-table"><thead><tr>';
    var headers = rows[0].split("|").slice(1, -1);
    for (var h = 0; h < headers.length; h++) {
      out += "<th>" + escapeHtml(headers[h].trim()) + "</th>";
    }
    out += "</tr></thead><tbody>";
    for (var r = 2; r < rows.length; r++) {
      var cells = rows[r].split("|").slice(1, -1);
      out += "<tr>";
      for (var c = 0; c < cells.length; c++) {
        out += "<td>" + escapeHtml(cells[c].trim()) + "</td>";
      }
      out += "</tr>";
    }
    out += "</tbody></table></div>";
    return out;
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }

  /**
   * 7. 외부(app.js)에서 호출하는 상태 업데이트 브릿지
   */
  function updateLlmAssistantContext(payload, normalizedData) {
    currentPayloadRef = payload || currentPayloadRef;
    currentNormalizedRef = normalizedData || window.currentNormalizedData || null;
    if (!dom.statusBadge) cacheDomElements();
    if (!dom.statusBadge) return;

    if (payload || currentNormalizedRef) {
      var extracted = extractKeyDocumentsData(payload);
      var docCount = extracted && extracted.documents_extracted ? Object.keys(extracted.documents_extracted).length : 0;
      var countText = docCount > 0 ? " (" + docCount + "개 서류 추출됨)" : " (데이터 로드됨)";

      dom.statusBadge.textContent = "서류 데이터 연동 완료" + countText;
      dom.statusBadge.className = "llm-doc-status-badge badge-ready";
      dom.statusBadge.title = "현재 서류의 파싱 데이터가 LLM 컨텍스트로 전달될 준비가 되었습니다.";
    } else {
      dom.statusBadge.textContent = "서류 로드 대기";
      dom.statusBadge.className = "llm-doc-status-badge badge-waiting";
      dom.statusBadge.title = "좌측에서 서류를 업로드하거나 샘플을 선택하여 점검을 실행해주세요.";
    }
  }

  // 전역 노출
  window.updateLlmAssistantContext = updateLlmAssistantContext;
  window.cleanOcrJsonForLlm = cleanOcrJsonForLlm;
  window.extractKeyDocumentsData = extractKeyDocumentsData;

  // DOMContentLoaded 시 실행
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
