/**
 * Gọi trực tiếp AI Vision (Google Gemini / OpenAI / Custom OpenAI-compatible) từ trình duyệt iPhone.
 * Tự động phát hiện model Gemini khả dụng khi model mặc định trả về 404 (không còn tồn tại/đổi tên).
 */

const SINGLE_QUESTION_PROMPT = `Bạn là hệ thống OCR chính xác cao chuyên đọc câu hỏi trắc nghiệm chụp từ màn hình máy tính.
Hãy đọc ảnh đã cung cấp và trích xuất ĐÚNG NGUYÊN VĂN câu hỏi chính nổi bật nhất (ưu tiên câu hỏi đầy đủ đầu tiên nằm ở nửa trên/giữa khung hình nếu ảnh dính nhiều câu) và các phương án lựa chọn (A, B, C, D...) thuộc câu đó nếu có hiển thị.
Quy tắc bắt buộc:
- Giữ nguyên tiếng Việt có dấu chính xác, KHÔNG tự suy đoán hay tự trả lời câu hỏi.
- Bỏ qua thanh địa chỉ trình duyệt, nút bấm giao diện, bóng lóa hoặc chữ rìa không liên quan.
- Trả về DUY NHẤT một JSON hợp lệ theo đúng cấu trúc:
{
  "question": "Nội dung câu hỏi đọc được từ màn hình",
  "options": {
    "A": "Nội dung phương án A (nếu thấy)",
    "B": "Nội dung phương án B (nếu thấy)",
    "C": "Nội dung phương án C (nếu thấy)",
    "D": "Nội dung phương án D (nếu thấy)"
  }
}
Nếu ảnh không hiển thị A/B/C/D, để "options": {}.
Nếu không đọc được câu hỏi nào, trả về {"question": "", "options": {}}.`;

const MULTI_QUESTION_PROMPT = `Bạn là hệ thống OCR chính xác cao chuyên đọc đề thi trắc nghiệm từ ảnh chụp hoặc trang PDF.
Hãy trích xuất TẤT CẢ các câu hỏi trắc nghiệm xuất hiện trong ảnh này theo thứ tự từ trên xuống dưới.
Giữ nguyên tiếng Việt có dấu chuẩn xác, KHÔNG tự giải thích hay bịa thêm nội dung.
Trả về DUY NHẤT một JSON hợp lệ theo đúng cấu trúc:
{
  "items": [
    {
      "question": "Nội dung câu hỏi 1",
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

/**
 * Truy vấn danh sách model Gemini thực tế hỗ trợ generateContent từ API Key của người dùng.
 * Sắp xếp ưu tiên các model Flash nhanh & mới nhất cho OCR ảnh.
 */
export async function listAvailableGeminiModels(apiKey) {
  const key = String(apiKey || '').trim();
  if (!key) throw new Error('Chưa nhập Gemini API Key.');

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
    if (n.includes('flash-lite') || n.includes('lite')) sc -= 15;
    if (n.includes('pro')) sc += 200;
    if (n.includes('latest')) sc += 60;
    if (n.includes('preview') || n.includes('exp')) sc -= 20;
    if (n.includes('thinking') || n.includes('image-generation')) sc -= 150;
    // Ưu tiên phiên bản số lớn hơn (ví dụ 3.0 > 2.5 > 2.0 > 1.5)
    const ver = n.match(/gemini-(\d+(?:\.\d+)?)/);
    if (ver) sc += parseFloat(ver[1]) * 100;
    return sc;
  };

  return models.sort((a, b) => scoreModel(b) - scoreModel(a));
}

async function callGeminiOnce(base64Jpeg, apiKey, modelName, prompt, timeoutMs = 12000) {
  const cleanModel = String(modelName || '').replace(/^models\//, '').trim();
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cleanModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;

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
                  mime_type: 'image/jpeg',
                  data: base64Jpeg,
                },
              },
            ],
          },
        ],
        generationConfig: {
          temperature: 0.0,
          responseMimeType: 'application/json',
        },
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

async function callGeminiVisionWithAutoFallback(base64Jpeg, apiKey, requestedModel, prompt) {
  const initialModel = String(requestedModel || 'gemini-flash-latest').replace(/^models\//, '').trim();
  try {
    const raw = await callGeminiOnce(base64Jpeg, apiKey, initialModel, prompt, 12000);
    return { raw, resolvedModel: initialModel, switched: false };
  } catch (err) {
    // Tự động chuyển sang model khả dụng khác khi bị 404 (không tồn tại), 503 (quá tải), 429 (rate limit), hoặc 504 (timeout)
    const shouldFallback =
      err.status === 404 ||
      err.status === 503 ||
      err.status === 429 ||
      err.status === 504 ||
      /not found|no longer available|deprecated|overloaded|high demand|not supported/i.test(err.message || '');
    if (!shouldFallback) throw err;

    let available = [];
    try {
      available = await listAvailableGeminiModels(apiKey);
    } catch {
      available = ['gemini-flash-latest', 'gemini-2.5-flash-lite', 'gemini-2.0-flash', 'gemini-2.0-flash-lite'];
    }
    const candidates = available.filter((m) => m !== initialModel).slice(0, 4);
    if (!candidates.length) throw err;

    let lastErr = err;
    for (const candidate of candidates) {
      try {
        const raw = await callGeminiOnce(base64Jpeg, apiKey, candidate, prompt, 12000);
        // Chỉ lưu đổi model cố định khi model cũ bị 404 (không tồn tại); nếu 503 tạm thời vẫn trả kết quả ngay
        return { raw, resolvedModel: candidate, switched: err.status === 404 };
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

export async function extractFromImageVision(base64Jpeg, config = {}, multi = false) {
  const provider = (config.provider || 'gemini').trim().toLowerCase();
  const apiKey = (config.apiKey || '').trim();

  if (!apiKey) {
    throw new Error('Chưa nhập API Key. Hãy bấm biểu tượng ⚙️ để dán Gemini API Key (khuyên dùng) hoặc OpenAI API Key.');
  }

  const prompt = multi ? MULTI_QUESTION_PROMPT : SINGLE_QUESTION_PROMPT;
  let raw;
  let engine;
  let resolvedModel = config.model || '';
  let modelSwitched = false;

  if (provider === 'gemini') {
    const res = await callGeminiVisionWithAutoFallback(base64Jpeg, apiKey, config.model, prompt);
    raw = res.raw;
    resolvedModel = res.resolvedModel;
    modelSwitched = res.switched;
    engine = `Gemini Vision (${resolvedModel})`;
  } else {
    const model = config.model || 'gpt-4o-mini';
    raw = await callOpenAIVision(base64Jpeg, apiKey, model, prompt, config.baseUrl);
    resolvedModel = model;
    engine = `OpenAI Vision (${model})`;
  }

  if (multi) {
    const list = Array.isArray(raw.items) ? raw.items : raw.question ? [raw] : [];
    const items = list
      .filter((it) => it && typeof it === 'object' && String(it.question || '').trim())
      .map((it) => ({
        question: String(it.question).trim(),
        options: normalizeOptionsDict(it.options),
      }));
    return { engine, items, resolvedModel, modelSwitched };
  }

  return {
    engine,
    question: String(raw.question || '').trim(),
    options: normalizeOptionsDict(raw.options),
    resolvedModel,
    modelSwitched,
  };
}
