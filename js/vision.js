/**
 * Gọi trực tiếp AI Vision (Google Gemini / OpenAI / Custom OpenAI-compatible) từ trình duyệt iPhone.
 * Tự động phát hiện model Gemini khả dụng khi model mặc định trả về 404 (không còn tồn tại/đổi tên).
 */

const SINGLE_QUESTION_PROMPT = `OCR chính xác tiếng Việt có dấu từ ảnh chụp màn hình PC.
Trích xuất NGUYÊN VĂN TẤT CẢ các câu hỏi trắc nghiệm hiển thị đầy đủ/rõ ràng trong ảnh (tối đa 4 câu, theo thứ tự từ trên xuống dưới) kèm số thứ tự câu gốc vào "number" (ví dụ "24", "25") và các phương án A/B/C/D tương ứng nếu thấy.
Bỏ qua câu bị cắt cụt quá nhiều ở mép ảnh, bỏ giao diện trình duyệt và bóng lóa. Không tự trả lời.
Trả về DUY NHẤT JSON:
{"items":[{"number":"24","question":"Nội dung câu hỏi","options":{"A":"...","B":"...","C":"...","D":"..."}}]}
Nếu không thấy phương án của câu nào thì "options":{}. Nếu không đọc được câu nào thì {"items":[]}.`;

const MULTI_QUESTION_PROMPT = `Bạn là hệ thống OCR chính xác cao chuyên đọc đề thi trắc nghiệm từ ảnh chụp màn hình máy tính (kể cả ảnh có sọc, hơi nghiêng hoặc dính khung laptop) và trang PDF.
Hãy trích xuất NGUYÊN VĂN TẤT CẢ các câu hỏi trắc nghiệm xuất hiện đầy đủ/đọc được trong ảnh theo thứ tự từ trên xuống dưới.
Quy tắc bắt buộc:
- Giữ nguyên tiếng Việt có dấu, đơn vị số (220kV, 500kV, MUP 5, 0,5-1,7m...) chuẩn xác.
- Bỏ qua thanh địa chỉ trình duyệt, bàn phím máy tính, thanh câu hỏi bên phải (01 02 07...) và câu bị cắt cụt không đọc được nội dung chính.
- Đọc đầy đủ cả các phương án đang bị tô màu nền (highlight xanh/vàng).
- Ghi số thứ tự gốc của câu vào trường "number" (ví dụ "24", "25") nếu thấy trên màn hình, không thấy thì để "".
- KHÔNG tự trả lời hay suy đoán. Trả về DUY NHẤT JSON hợp lệ:
{
  "items": [
    {
      "number": "24",
      "question": "Nội dung câu hỏi",
      "options": {
        "A": "Nội dung A",
        "B": "Nội dung B",
        "C": "Nội dung C",
        "D": "Nội dung D"
      }
    }
  ]
}
Nếu không có câu hỏi nào, trả về {"items": []}.`;

function extractJsonObject(rawText) {
  let text = String(rawText || '').trim();
  if (text.startsWith('```')) {
    text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  }
  try {
    return JSON.parse(text);
  } catch {
    const m = text.match(/\{[\s\S]*\}/);
    if (m) return JSON.parse(m[0]);
    throw new Error(`AI trả về dữ liệu không phải JSON hợp lệ: ${text.slice(0, 150)}`);
  }
}

function normalizeOptionsDict(rawOpts) {
  if (!rawOpts || typeof rawOpts !== 'object') return {};
  const cleaned = {};
  for (const [k, v] of Object.entries(rawOpts)) {
    const key = String(k).trim().toUpperCase().slice(0, 1);
    const val = String(v || '').trim();
    if ('ABCDEF'.includes(key) && val) {
      cleaned[key] = val;
    }
  }
  return cleaned;
}

const MODEL_CACHE_TTL_MS = 10 * 60 * 1000;
const modelCacheByKey = new Map();

/**
 * Truy vấn danh sách model Gemini thực tế hỗ trợ generateContent từ API Key của người dùng.
 * Sắp xếp ưu tiên các model Flash nhanh & mới nhất cho OCR ảnh (có cache 10 phút).
 */
export async function listAvailableGeminiModels(apiKey, forceRefresh = false) {
  const key = String(apiKey || '').trim();
  if (!key) throw new Error('Chưa nhập Gemini API Key.');

  if (!forceRefresh) {
    const cached = modelCacheByKey.get(key);
    if (cached && Date.now() - cached.ts < MODEL_CACHE_TTL_MS) {
      return cached.models;
    }
  }

  const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key)}&pageSize=100`;
  const resp = await fetch(url);
  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`Không lấy được danh sách model Gemini (${resp.status}): ${errText.slice(0, 180)}`);
  }

  const data = await resp.json();
  const models = (data.models || [])
    .filter((m) => {
      const methods = m.supportedGenerationMethods || [];
      if (!methods.includes('generateContent')) return false;
      const name = String(m.name || '').toLowerCase();
      if (!name.includes('gemini')) return false;
      if (/(embedding|imagen|veo|tts|audio|live|aqa|robotics|computer-use)/.test(name)) return false;
      return true;
    })
    .map((m) => String(m.name).replace(/^models\//, ''));

  const scoreModel = (name) => {
    const n = name.toLowerCase();
    let sc = 0;
    if (n.includes('flash')) sc += 500;
    // Ưu tiên flash-lite (nhanh nhất cho OCR, không tốn thời gian thinking)
    if (n.includes('flash-lite') || n.includes('lite')) sc += 80;
    if (n.includes('pro')) sc += 120;
    if (n.includes('latest')) sc += 50;
    if (n.includes('preview') || n.includes('exp')) sc -= 30;
    if (n.includes('thinking') || n.includes('image-generation')) sc -= 180;
    const ver = n.match(/gemini-(\d+(?:\.\d+)?)/);
    if (ver) sc += parseFloat(ver[1]) * 100;
    return sc;
  };

  const sorted = models.sort((a, b) => scoreModel(b) - scoreModel(a));
  modelCacheByKey.set(key, { ts: Date.now(), models: sorted });
  return sorted;
}

async function callGeminiOnce(base64Data, apiKey, modelName, prompt, options = {}) {
  const cleanModel = String(modelName || '').replace(/^models\//, '').trim();
  const timeoutMs = options.timeoutMs || 10000;
  const minimalConfig = Boolean(options.minimalConfig);
  const mimeType = options.mimeType || 'image/jpeg';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cleanModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  // Giữ generationConfig tối giản, tương thích 100% mọi model Gemini (không gửi thinkingConfig tránh lỗi 400)
  const generationConfig = minimalConfig
    ? { temperature: 0.0 }
    : { temperature: 0.0, responseMimeType: 'application/json' };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let resp;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        contents: [
          {
            parts: [
              { text: prompt },
              {
                inline_data: {
                  mime_type: mimeType,
                  data: base64Data,
                },
              },
            ],
          },
        ],
        generationConfig,
      }),
    });
  } catch (netErr) {
    if (netErr && netErr.name === 'AbortError') {
      const e = new Error(`Model ${cleanModel} phản hồi quá chậm (> ${Math.round(timeoutMs / 1000)}s)`);
      e.status = 504;
      throw e;
    }
    throw netErr;
  } finally {
    clearTimeout(timer);
  }

  if (!resp.ok) {
    const errText = await resp.text();
    if (resp.status === 400 && !minimalConfig) {
      return callGeminiOnce(base64Data, apiKey, cleanModel, prompt, {
        ...options,
        minimalConfig: true,
      });
    }
    const err = new Error(`Lỗi Gemini API (${resp.status}): ${errText.slice(0, 220)}`);
    err.status = resp.status;
    err.rawBody = errText;
    throw err;
  }

  const data = await resp.json();
  const parts = data?.candidates?.[0]?.content?.parts || [];
  const text = parts.map((p) => p.text || '').join('');
  if (!text) throw new Error('Gemini API không trả về nội dung nhận diện.');
  return extractJsonObject(text);
}

async function callGeminiVisionWithAutoFallback(base64Data, apiKey, requestedModel, prompt, multi = false, mimeType = 'image/jpeg') {
  const initialModel = String(requestedModel || 'gemini-flash-lite-latest').replace(/^models\//, '').trim();
  const reqOpts = {
    timeoutMs: mimeType === 'application/pdf' ? 28000 : multi ? 18000 : 10000,
    mimeType,
  };
  try {
    const raw = await callGeminiOnce(base64Data, apiKey, initialModel, prompt, reqOpts);
    return { raw, resolvedModel: initialModel, switched: false };
  } catch (err) {
    // Tự động chuyển sang model khả dụng khác khi bị 404, 503, 429, 504 hoặc lỗi tham số model (400 không phải API key)
    const isBadKey = /api key|invalid_argument.*key|permission/i.test(err.message || '');
    const shouldFallback =
      !isBadKey &&
      (err.status === 404 ||
        err.status === 503 ||
        err.status === 429 ||
        err.status === 504 ||
        err.status === 400 ||
        /not found|no longer available|deprecated|overloaded|high demand|not supported/i.test(err.message || ''));
    if (!shouldFallback) throw err;

    let available = [];
    try {
      available = await listAvailableGeminiModels(apiKey);
    } catch {
      available = ['gemini-2.5-flash-lite', 'gemini-flash-lite-latest', 'gemini-2.0-flash-lite', 'gemini-flash-latest'];
    }
    const candidates = available.filter((m) => m !== initialModel).slice(0, 3);
    if (!candidates.length) throw err;

    let lastErr = err;
    for (const candidate of candidates) {
      try {
        const raw = await callGeminiOnce(base64Data, apiKey, candidate, prompt, reqOpts);
        return { raw, resolvedModel: candidate, switched: err.status === 404 || err.status === 400 };
      } catch (e2) {
        lastErr = e2;
      }
    }
    throw lastErr;
  }
}

async function callOpenAIVision(base64Jpeg, apiKey, model, prompt, baseUrl) {
  const endpoint = `${(baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '')}/chat/completions`;
  const modelName = (model || 'gpt-4o-mini').trim();

  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: modelName,
      temperature: 0.0,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            {
              type: 'image_url',
              image_url: {
                url: `data:image/jpeg;base64,${base64Jpeg}`,
                detail: 'high',
              },
            },
          ],
        },
      ],
    }),
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`Lỗi OpenAI API (${resp.status}): ${errText.slice(0, 220)}`);
  }

  const data = await resp.json();
  const text = data?.choices?.[0]?.message?.content || '';
  if (!text) throw new Error('OpenAI Vision API không trả về kết quả.');
  return extractJsonObject(text);
}

export async function extractFromImageVision(base64Data, config = {}, multi = false, mimeType = 'image/jpeg') {
  const provider = (config.provider || 'gemini').trim().toLowerCase();
  const apiKey = (config.apiKey || '').trim();

  if (!apiKey) {
    throw new Error('Chưa nhập API Key. Hãy bấm biểu tượng ⚙️ để dán Gemini API Key (khuyên dùng) hoặc OpenAI API Key.');
  }

  const tAi0 = performance.now();
  const prompt = multi ? MULTI_QUESTION_PROMPT : SINGLE_QUESTION_PROMPT;
  let raw;
  let engine;
  let resolvedModel = config.model || '';
  let modelSwitched = false;

  if (provider === 'gemini') {
    const res = await callGeminiVisionWithAutoFallback(base64Data, apiKey, config.model, prompt, multi, mimeType);
    raw = res.raw;
    resolvedModel = res.resolvedModel;
    modelSwitched = res.switched;
    engine = `Gemini Vision (${resolvedModel})`;
  } else {
    if (mimeType === 'application/pdf') {
      throw new Error('File PDF lỗi cấu trúc chỉ hỗ trợ đọc trực tiếp qua Google Gemini API.');
    }
    const model = config.model || 'gpt-4o-mini';
    raw = await callOpenAIVision(base64Data, apiKey, model, prompt, config.baseUrl);
    resolvedModel = model;
    engine = `OpenAI Vision (${model})`;
  }
  const aiMs = Math.round(performance.now() - tAi0);

function extractQuestionNumber(rawNum, rawQuestion) {
  const numStr = String(rawNum || '').trim();
  const mDirect = numStr.match(/\d{1,4}/);
  if (mDirect) return mDirect[0];
  const q = String(rawQuestion || '').trim();
  const mPrefix = q.match(/^(?:câu(?:\s*hỏi)?|question|bài|q|cau)\s*#?\s*(\d{1,4})\b/i)
    || q.match(/^(?:\[\s*(\d{1,4})\s*]|\(\s*(\d{1,4})\s*\)|(\d{1,4})\s*[.:)\-])/)
    || q.match(/^(\d{1,3})\s+(?=\p{Lu})/u);
  if (mPrefix) {
    return mPrefix[1] || mPrefix[2] || mPrefix[3] || '';
  }
  return '';
}

  const list = Array.isArray(raw.items) ? raw.items : raw.question ? [raw] : [];
  const items = list
    .filter((it) => it && typeof it === 'object' && String(it.question || '').trim())
    .map((it) => {
      const q = String(it.question).trim();
      return {
        number: extractQuestionNumber(it.number, q),
        question: q,
        options: normalizeOptionsDict(it.options),
      };
    });

  if (multi) {
    return { engine, items, resolvedModel, modelSwitched, aiMs };
  }

  return {
    engine,
    items,
    question: items[0] ? items[0].question : '',
    options: items[0] ? items[0].options : {},
    resolvedModel,
    modelSwitched,
    aiMs,
  };
}
