/**
 * Gọi trực tiếp AI Vision (Google Gemini / OpenAI / Custom OpenAI-compatible) từ trình duyệt iPhone.
 * API Key được lưu cục bộ trên máy của người dùng, không gửi qua máy chủ trung gian.
 */

const SINGLE_QUESTION_PROMPT = `Bạn là hệ thống OCR chính xác cao chuyên đọc câu hỏi trắc nghiệm chụp từ màn hình máy tính.
Hãy đọc ảnh đã cung cấp và trích xuất ĐÚNG NGUYÊN VĂN câu hỏi chính nổi bật nhất và các phương án lựa chọn (A, B, C, D...) nếu có hiển thị.
Quy tắc bắt buộc:
- Giữ nguyên tiếng Việt có dấu chính xác, KHÔNG tự suy đoán hay tự trả lời câu hỏi.
- Bỏ qua thanh địa chỉ trình duyệt, nút bấm giao diện (Tiếp theo, Nộp bài, đồng hồ), bóng lóa hoặc chữ rìa không liên quan.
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

async function callGeminiVision(base64Jpeg, apiKey, model, prompt) {
  const modelName = (model || 'gemini-2.5-flash').trim();
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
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

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`Lỗi Gemini API (${resp.status}): ${errText.slice(0, 220)}`);
  }

  const data = await resp.json();
  const parts = data?.candidates?.[0]?.content?.parts || [];
  const text = parts.map((p) => p.text || '').join('');
  if (!text) throw new Error('Gemini API không trả về nội dung nhận diện.');
  return extractJsonObject(text);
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

  if (provider === 'gemini') {
    const model = config.model || 'gemini-2.5-flash';
    raw = await callGeminiVision(base64Jpeg, apiKey, model, prompt);
    engine = `Gemini Vision (${model})`;
  } else {
    const model = config.model || 'gpt-4o-mini';
    raw = await callOpenAIVision(base64Jpeg, apiKey, model, prompt, config.baseUrl);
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
    return { engine, items };
  }

  return {
    engine,
    question: String(raw.question || '').trim(),
    options: normalizeOptionsDict(raw.options),
  };
}
