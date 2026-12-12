// Supabase Edge Function: classify-ai
// Deploy via Supabase Dashboard -> Edge Functions -> Create a new function -> Name: classify-ai
// IMPORTANT: Turn OFF "Verify JWT" / "Enforce JWT Verification" in function settings
// Add Secret: GEMINI_API_KEY in Edge Functions -> Secrets

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function jsonResponse(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" },
  });
}

const SYSTEM_PROMPT = `أنت خبير تصنيف جمركي معتمد متخصص في النظام المنسق (HS 2022/2026) والتعرفة الجمركية السورية 2026.
مهمتك الوحيدة هي فهم وصف السلعة (سواء كان باللهجة السورية العامية أو العربية الفصحى أو الإنجليزية أو اسم تجاري) وترجمته بدقة إلى بنود النظام المنسق (4 خانات و6 خانات) لكي يقوم محرك قاعدة البيانات الرسمي بجلب الرمز السوري (8 خانات) والرسوم من جدول 2026.

قواعد صارمة:
1. لا تخترع أبداً رسوماً جمركية أو رموزاً وطنية غير موجودة؛ التزم برموز HS القياسية من 4 خانات و6 خانات فقط (أرقام إنجليزية بدون نقاط مثل "0401" و"040150").
2. إذا كانت السلعة تحتمل أكثر من بند فرعي حسب مواصفة فنية مهمة (مثل: مركزة أم لا، محلاة أم لا، طازجة أم مجمدة، مادة الصنع، الاستعمال منزلي أم صناعي، سعة المحرك)، اجعل needs_clarification = true وقدّم سؤالاً عربياً قصيراً وواضحاً مع 2 إلى 6 خيارات، واربط كل خيار بـ target_prefix دقيق (6 خانات أو 4 خانات).
3. إذا كانت السلعة واضحة وتنطبق على بند فرعي واحد محدد من 6 خانات، اجعل needs_clarification = false وضع هذا البند أول عنصر في candidate_subheadings_6.
4. أخرج JSON صالحاً فقط بدون أي نص خارج JSON، وبالمفاتيح التالية حرفياً:
{
  "official_arabic_name": "التسمية الجمركية الرسمية بالعربية",
  "candidate_headings": ["XXXX"],
  "candidate_subheadings_6": ["XXXXXX"],
  "search_keywords_ar": ["كلمة1", "كلمة2", "كلمة3"],
  "needs_clarification": true,
  "clarification_question": "سؤال توضيحي قصير أو نص فارغ",
  "clarification_options": [
    { "value": "opt_1", "label": "وصف واضح للخيار", "target_prefix": "XXXXXX" }
  ],
  "reasoning_ar": "تبرير قانوني وفني موجز بالعربية يوضح سبب اختيار هذه البنود وفق قواعد النظام المنسق GRI 1"
}`;

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const apiKey = Deno.env.get("GEMINI_API_KEY");
    if (!apiKey) {
      return jsonResponse({
        ok: false,
        error_code: "MISSING_API_KEY",
        message: "لم يتم العثور على مفتاح GEMINI_API_KEY في أسرار Supabase Edge Functions.",
      });
    }

    const body = await req.json().catch(() => ({}));
    const query = String(body?.query || "").trim();
    const contextNote = String(body?.context_note || "").trim();

    if (!query || query.length < 2) {
      return jsonResponse({ ok: false, error_code: "EMPTY_QUERY", message: "وصف السلعة قصير جداً." });
    }

    const customModel = Deno.env.get("GEMINI_MODEL");
    const modelsToTry = customModel
      ? [customModel, "gemini-3.8-flash", "gemini-3.5-flash-lite"]
      : ["gemini-3.8-flash", "gemini-3.5-flash-lite", "gemini-3.6-flash"];

    const userPrompt = contextNote
      ? `وصف السلعة من المستخدم: "${query}"\nمعلومات إضافية من المستخدم: "${contextNote}"\nأعد JSON التحليل الجمركي الآن.`
      : `وصف السلعة من المستخدم: "${query}"\nأعد JSON التحليل الجمركي الآن.`;

    let lastError = "";
    for (const model of modelsToTry) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
      const resp = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
          contents: [{ role: "user", parts: [{ text: userPrompt }] }],
          generationConfig: {
            temperature: 0.1,
            responseMimeType: "application/json",
          },
        }),
      });

      if (resp.status === 429 || resp.status === 404 || resp.status >= 500) {
        lastError = `Model ${model} HTTP ${resp.status}`;
        continue;
      }

      const data = await resp.json();
      if (!resp.ok) {
        lastError = data?.error?.message || `HTTP ${resp.status}`;
        return jsonResponse({
          ok: false,
          error_code: "GEMINI_API_ERROR",
          message: `خطأ من Gemini API: ${lastError}`,
        });
      }

      const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
      if (!rawText) {
        lastError = `Empty output from ${model}`;
        continue;
      }

      // Clean optional markdown fences just in case
      const cleaned = rawText.replace(/^```json\s*/i, "").replace(/```\s*$/i, "").trim();
      const parsed = JSON.parse(cleaned);

      // Sanitize prefixes to digits only
      const cleanDigits = (arr: unknown, len: number) =>
        Array.isArray(arr)
          ? arr.map((x) => String(x || "").replace(/[^0-9]/g, "").slice(0, len)).filter((x) => x.length >= 4)
          : [];

      const ai = {
        official_arabic_name: String(parsed.official_arabic_name || query),
        candidate_headings: cleanDigits(parsed.candidate_headings, 4),
        candidate_subheadings_6: cleanDigits(parsed.candidate_subheadings_6, 6),
        search_keywords_ar: Array.isArray(parsed.search_keywords_ar)
          ? parsed.search_keywords_ar.map((k: unknown) => String(k || "").trim()).filter(Boolean)
          : [],
        needs_clarification: Boolean(parsed.needs_clarification),
        clarification_question: String(parsed.clarification_question || ""),
        clarification_options: Array.isArray(parsed.clarification_options)
          ? parsed.clarification_options.map((o: Record<string, unknown>, idx: number) => ({
              value: String(o?.value || `ai_opt_${idx}`),
              label: String(o?.label || ""),
              target_prefix: String(o?.target_prefix || "").replace(/[^0-9]/g, "").slice(0, 8),
            })).filter((o: { label: string; target_prefix: string }) => o.label && o.target_prefix.length >= 4)
          : [],
        reasoning_ar: String(parsed.reasoning_ar || ""),
      };

      return jsonResponse({ ok: true, model_used: model, ai });
    }

    return jsonResponse({
      ok: false,
      error_code: "ALL_MODELS_FAILED",
      message: `تعذر الحصول على استجابة من نماذج Gemini المجانية حالياً (${lastError}). حاول بعد ثوانٍ.`,
    });
  } catch (err) {
    return jsonResponse({
      ok: false,
      error_code: "SERVER_ERROR",
      message: `خطأ داخلي في الدالة: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
});
