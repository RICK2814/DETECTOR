// routes/detect.js  VERSION=4.0-ACCURATE
const express = require("express");
const router  = express.Router();
const Groq    = require("groq-sdk");
const axios   = require("axios");
const cheerio = require("cheerio");
const multer  = require("multer");
const { v4: uuidv4 } = require("uuid");
const db = require("../db");

console.log("detect.js VERSION 4.0-ACCURATE loaded");

let PDFParse;
try { PDFParse = require("pdf-parse").PDFParse; } catch(e) {}

let groqClient;
function getGroqClient() {
  const key = (process.env.GROQ_API_KEY || "").trim();
  if (!key || key.includes("_your_")) {
    const err = new Error("GROQ_API_KEY is missing. Add it to backend/.env");
    err.status = 503;
    throw err;
  }
  if (!groqClient) groqClient = new Groq({ apiKey: key });
  return groqClient;
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter(req, file, cb) {
    const ok = [
      "text/plain","text/html","text/markdown","application/pdf",
      "application/msword","application/octet-stream","binary/octet-stream",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "image/jpeg", "image/png", "image/webp", "image/gif"
    ].includes(file.mimetype) || /\.(txt|md|html|htm|pdf|jpg|jpeg|png|webp|gif)$/i.test(file.originalname);
    ok ? cb(null, true) : cb(new Error("Unsupported file type."));
  },
});

function parseGoogleUrl(url) {
  const docsMatch = url.match(/docs\.google\.com\/document\/d\/([a-zA-Z0-9_-]+)/);
  if (docsMatch) return {
    type: "gdoc", id: docsMatch[1],
    urls: [
      "https://docs.google.com/document/d/" + docsMatch[1] + "/export?format=txt",
      "https://docs.google.com/document/d/" + docsMatch[1] + "/export?format=html",
    ],
  };
  const driveMatch = url.match(/drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]+)/);
  if (driveMatch) return {
    type: "gdrive", id: driveMatch[1],
    urls: [
      "https://docs.google.com/document/d/" + driveMatch[1] + "/export?format=txt",
      "https://drive.google.com/uc?export=download&id=" + driveMatch[1],
    ],
  };
  const openMatch = url.match(/drive\.google\.com\/open\?id=([a-zA-Z0-9_-]+)/);
  if (openMatch) return {
    type: "gdrive", id: openMatch[1],
    urls: [
      "https://docs.google.com/document/d/" + openMatch[1] + "/export?format=txt",
      "https://drive.google.com/uc?export=download&id=" + openMatch[1],
    ],
  };
  const sheetsMatch = url.match(/docs\.google\.com\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/);
  if (sheetsMatch) return {
    type: "gsheets", id: sheetsMatch[1],
    urls: ["https://docs.google.com/spreadsheets/d/" + sheetsMatch[1] + "/export?format=csv"],
  };
  const slidesMatch = url.match(/docs\.google\.com\/presentation\/d\/([a-zA-Z0-9_-]+)/);
  if (slidesMatch) return {
    type: "gslides", id: slidesMatch[1],
    urls: ["https://docs.google.com/presentation/d/" + slidesMatch[1] + "/export?format=txt"],
  };
  return null;
}

async function fetchGoogleContent(info) {
  const headers = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
    "Accept": "text/html,text/plain,*/*",
  };
  for (const tryUrl of info.urls) {
    try {
      console.log("[GOOGLE] Trying: " + tryUrl);
      const res = await axios.get(tryUrl, {
        timeout: 25000, headers,
        maxContentLength: 5 * 1024 * 1024,
        maxRedirects: 10,
        validateStatus: function(s) { return s < 400; },
      });
      const ct = (res.headers["content-type"] || "").toLowerCase();
      let text = "";
      if (ct.includes("text/plain")) {
        text = String(res.data).replace(/\r\n/g, "\n").trim();
      } else if (ct.includes("text/html") || ct.includes("text/csv")) {
        const $ = cheerio.load(res.data);
        const title = $("title").text().toLowerCase();
        if (title.includes("sign in") || title.includes("login") || title.includes("consent")) {
          console.warn("[GOOGLE] Hit login page, trying next...");
          continue;
        }
        $("script,style,head,nav,footer,form,button").remove();
        text = $("body").text().replace(/\s+/g, " ").trim();
      } else if (typeof res.data === "string") {
        text = res.data.replace(/\s+/g, " ").trim();
      }
      const words = text.split(/\s+/).filter(Boolean).length;
      console.log("[GOOGLE] Got " + words + " words");
      if (words >= 20) {
        if (text.toLowerCase().includes("sign in to google") && text.length < 500) continue;
        return text;
      }
    } catch (e) {
      const status = e.response ? e.response.status : null;
      console.warn("[GOOGLE] Failed: " + (status || e.message));
      if (status === 403) {
        throw new Error("Google Drive access denied (403).\n\nFix: Open the Google Doc > Share > 'Anyone with the link can view' > Save.");
      }
    }
  }
  throw new Error("Could not read this Google Drive link.\n\nMake sure:\n1. Shared as 'Anyone with the link can view'\n2. It is a Google Doc/Sheet/Slide\n\nOr paste the text directly into the Text tab.");
}

function extractTextFromCheerio($) {
  $("script,style,noscript,iframe,nav,header,footer,aside,form,button").remove();
  var clean = function(t) { return t.replace(/\s+/g, " ").trim(); };
  var wc = function(t) { return t.split(/\s+/).filter(Boolean).length; };
  var selectors = ["article","main","[role='main']",".post-content",".entry-content","#content","#main-content"];
  for (var i = 0; i < selectors.length; i++) {
    try {
      var text = clean($(selectors[i]).first().text());
      if (wc(text) >= 30) return text;
    } catch(_) {}
  }
  var paras = $("p").map(function(_, el) { return $(el).text().trim(); }).get().filter(function(t) { return t.length > 40; });
  if (paras.length >= 3) return paras.join(" ").trim();
  return clean($("body").text());
}

async function extractFromUrl(url) {
  const googleInfo = parseGoogleUrl(url);
  if (googleInfo) {
    console.log("[GOOGLE] Detected " + googleInfo.type);
    return fetchGoogleContent(googleInfo);
  }
  const HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    "Accept": "text/html,application/xhtml+xml,*/*",
  };
  let html = null;
  try {
    const res = await axios.get(url, { timeout: 15000, headers: HEADERS, maxContentLength: 5*1024*1024, maxRedirects: 5 });
    html = res.data;
  } catch (e) {
    const s = e.response && e.response.status;
    if (s === 401 || s === 403 || s === 429) throw new Error("Site blocked access (HTTP " + s + "). Paste the text instead.");
  }
  if (!html || html.length < 300) {
    try {
      const r = await axios.get("https://api.allorigins.win/get?url=" + encodeURIComponent(url), { timeout: 12000 });
      html = (r.data && r.data.contents) || "";
    } catch(e) {}
  }
  if (!html || html.length < 300) throw new Error("Could not fetch this URL. Paste the text into the Text tab instead.");
  const $ = cheerio.load(html);
  const text = extractTextFromCheerio($);
  if (text.split(/\s+/).filter(Boolean).length < 20) throw new Error("Not enough text at this URL. Try the Text tab.");
  return text;
}

// ─── IMPROVED SYSTEM PROMPT ───────────────────────────────────────────────────
// Detailed signal-based prompt for much higher accuracy

const SYSTEM_PROMPT = `You are a senior forensic linguist specializing in AI text detection. Your objective is to determine if a text is human-written or generated by a Large Language Model (LLM).

Analyze the text across these critical dimensions:

1. LINGUISTIC STYLOMETRY:
- Sentence Length Variance (Burstiness): AI tends to produce uniform sentence lengths. Humans have high variance (short, punchy sentences mixed with long, complex ones).
- Transition Frequency: AI overuses logical connectors (Furthermore, Moreover, In conclusion).
- Word Choice (Perplexity): AI uses common, high-probability word sequences. Humans use unique, low-probability phrasing and creative metaphors.

2. SYNTACTIC PATTERNS:
- Repetitive Structures: Look for "The [Subject] [Verb]" patterns repeated at the start of multiple paragraphs.
- Balanced Perspectives: AI often presents "on one hand / on the other hand" arguments without taking a definitive, biased stance characteristic of human opinion.
- Passive Voice: AI defaults to formal, passive constructions more often than humans.

3. CONTENT & CONTEXT:
- Personal Voice: Humans include anecdotes, subjective emotions, and "I" statements with specific context. AI-generated "I" statements often feel generic or fake.
- Factual Specificity: AI often uses vague examples. Humans name specific dates, people, and niche locations naturally.
- Typos & Slang: Humans make occasional spelling/grammar mistakes and use current slang or domain-specific jargon inconsistently. AI is usually too "perfect."

SCORING:
- 0-20: Human (Natural variance, high perplexity, personal voice)
- 21-40: Likely Human (Minor AI-like markers, possibly AI-edited)
- 41-59: Mixed/Uncertain (Hybrid content or highly formal human writing)
- 60-79: Likely AI (Uniform structure, low perplexity, over-used transitions)
- 80-100: AI (Procedural patterns, repetitive syntax, no personal voice)

JSON structure:
{
  "verdict": "AI" | "Human" | "Mixed",
  "ai_probability": integer,
  "confidence": "Low" | "Medium" | "High" | "Very High",
  "summary": "Technical summary of linguistic markers found.",
  "signals": {
    "burstiness": {"score": 0-100, "label": "description"},
    "perplexity": {"score": 0-100, "label": "description"},
    "transition_density": {"score": 0-100, "label": "description"},
    "stylometric_consistency": {"score": 0-100, "label": "description"}
  },
  "ai_flags": [],
  "human_flags": [],
  "suspicious_phrases": [],
  "word_count": integer,
  "sentence_count": integer,
  "avg_sentence_length": float
}`;

const SYSTEM_MEDIA_PROMPT = `You are a world-class forensic image analyst specializing in the detection of AI-generated content (deepfakes, synthetic media). Your task is to perform a rigorous, pixel-level analysis of the provided image.

Analyze these specific categories for AI-generated artifacts:

1. ANATOMICAL & STRUCTURAL CONSISTENCY:
- Look for "digit hallucinations" (extra/missing fingers, fused limbs).
- Check facial symmetry: AI often struggles with ear alignment, mismatched pupils, or non-matching earrings.
- Inspect the "Uncanny Valley" effect: overly smooth skin, lack of micro-wrinkles, or robotic expressions.
- Check hair-to-skin transitions: AI often creates "blurry" or "painterly" edges where hair meets the forehead.

2. LIGHTING, SHADOWS & REFLECTIONS:
- Verify light source consistency: Are shadows falling in the correct direction for all objects?
- Check eye reflections (specular highlights): In real photos, these are usually crisp and match the environment. In AI, they are often circular blobs or mismatched.
- Look for "global illumination" errors: objects that don't cast shadows on nearby surfaces or seem to "float."

3. TEXTURE & NOISE PATTERNS:
- Inspect for "AI Noise": Uniform, procedural grain that differs from natural camera sensor noise (ISO grain).
- Look for "Texture Smearing": Areas that look like smooth plastic or oil paintings when zoomed in.
- Check for "Frequency Artifacts": Strange repetitive patterns or checkerboard effects in complex textures like fabric or brick.

4. BACKGROUND & CONTEXTUAL COHERENCE:
- Inspect background logic: Do stairs lead nowhere? Are window frames bent? Is text on signs garbled/gibberish?
- Check depth of field: AI often has inconsistent bokeh (background blur) that eats into the edges of the foreground subject.

SCORING:
- 0-20: Authentic Photograph (High certainty)
- 21-40: Likely Authentic (Minor artifacts, possibly heavy post-processing)
- 41-59: Uncertain/Mixed (Significant digital manipulation or low-quality AI)
- 60-79: Likely AI-Generated (Clear synthetic markers found)
- 80-100: Almost Certainly AI-Generated (Pixel-perfect synthetic artifacts detected)

JSON structure:
{
  "verdict": "AI" | "Human" | "Mixed",
  "ai_probability": integer (0-100),
  "confidence": "Low" | "Medium" | "High" | "Very High",
  "summary": "Detailed technical explanation of findings.",
  "signals": {
    "anatomical_consistency": {"score": 0-100, "label": "string description"},
    "lighting_logic": {"score": 0-100, "label": "string description"},
    "texture_fidelity": {"score": 0-100, "label": "string description"},
    "contextual_coherence": {"score": 0-100, "label": "string description"}
  },
  "ai_flags": ["list of specific artifacts found"],
  "human_flags": ["list of authentic photographic markers found"]
}`;

function extractJson(raw) {
  if (!raw || !raw.trim()) throw new Error("Empty response from model.");
  
  const cleaned = raw.trim();
  try { return JSON.parse(cleaned); } catch(_) {}

  // Look for JSON in markdown blocks
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    try { return JSON.parse(fenced[1].trim()); } catch(_) {}
  }

  // Find first { and last }
  const start = cleaned.indexOf("{");
  const end   = cleaned.lastIndexOf("}");
  if (start !== -1 && end > start) {
    const candidate = cleaned.slice(start, end + 1);
    try { return JSON.parse(candidate); } catch(e) {
      console.error("[JSON PARSE ERROR] Candidate:", candidate.slice(0, 200));
    }
  }

  console.error("[GROQ] Extraction failed. Raw response snippet:", cleaned.slice(0, 500));
  throw new Error("Could not parse detection result. Please try again.");
}

// ─── Pre-compute text stats for better accuracy ───────────────────────────────
function computeTextStats(text) {
  const sentences = text.match(/[^.!?]+[.!?]+/g) || [text];
  const words     = text.trim().split(/\s+/).filter(Boolean);

  // Sentence length variance (low = AI, high = human)
  const lengths   = sentences.map(s => s.trim().split(/\s+/).length);
  const avgLen    = lengths.reduce((a,b) => a+b, 0) / (lengths.length || 1);
  const variance  = lengths.reduce((a,b) => a + Math.pow(b - avgLen, 2), 0) / (lengths.length || 1);

  // AI phrase detection
  const aiPhrases = [
    "furthermore","moreover","in conclusion","it is worth noting",
    "it is important to","in today's world","in summary","on the other hand",
    "it is essential","needless to say","as mentioned above",
    "in this regard","it goes without saying","at the end of the day",
  ];
  const foundPhrases = aiPhrases.filter(p => text.toLowerCase().includes(p));

  // Passive voice count (rough)
  const passiveMatches = text.match(/\b(is|are|was|were|been|being)\s+\w+ed\b/gi) || [];

  return {
    wordCount:       words.length,
    sentenceCount:   sentences.length,
    avgSentenceLen:  Math.round(avgLen * 10) / 10,
    sentenceVariance: Math.round(variance * 10) / 10,
    aiPhrasesFound:  foundPhrases,
    passiveCount:    passiveMatches.length,
  };
}

async function callGroqDetection(text) {
  if (!text || text.trim().length < 50) throw new Error("Text is too short for reliable AI detection.");

  // Compute stats to include in prompt — helps model focus
  const stats = computeTextStats(text);

  // Use up to 4000 chars for better accuracy
  const truncated = text.slice(0, 4000);
  console.log("[GROQ] Analyzing " + truncated.length + " chars, " + stats.wordCount + " words");

  // Include pre-computed stats in the user message to guide the model
  const userMessage = [
    "Analyze this text for AI detection:",
    "",
    "PRE-COMPUTED STATS (use these to guide your analysis):",
    "- Word count: " + stats.wordCount,
    "- Sentence count: " + stats.sentenceCount,
    "- Avg sentence length: " + stats.avgSentenceLen + " words",
    "- Sentence length variance: " + stats.sentenceVariance + " (low variance = AI)",
    "- AI transition phrases found: " + (stats.aiPhrasesFound.length > 0 ? stats.aiPhrasesFound.join(", ") : "none"),
    "- Passive voice instances: " + stats.passiveCount,
    "",
    "TEXT TO ANALYZE:",
    truncated,
  ].join("\n");

  const completion = await getGroqClient().chat.completions.create({
    model: "llama-3.3-70b-versatile",
    messages: [
      { role: "system", content: SYSTEM_PROMPT + "\n\nCRITICAL: You must output a valid JSON object." },
      { role: "user",   content: userMessage },
    ],
    response_format: { type: "json_object" },
    temperature: 0.0,  // Zero temp = deterministic, more consistent
    max_tokens: 1000,
  });

  const raw = (completion.choices[0] && completion.choices[0].message && completion.choices[0].message.content) || "";
  console.log("[GROQ] Response: " + raw.slice(0, 200));

  const result = extractJson(raw);

  // Merge our pre-computed stats into result for accuracy
  result.word_count     = result.word_count     || stats.wordCount;
  result.sentence_count = result.sentence_count || stats.sentenceCount;
  result.avg_sentence_length = result.avg_sentence_length || stats.avgSentenceLen;

  // Boost ai_probability if we found many AI phrases (model sometimes undershoots)
  if (stats.aiPhrasesFound.length >= 3 && result.ai_probability < 60) {
    result.ai_probability = Math.min(result.ai_probability + 15, 100);
    result.suspicious_phrases = [...(result.suspicious_phrases || []), ...stats.aiPhrasesFound].slice(0, 5);
  }

  return result;
}

async function extractFromFile(buffer, mimetype, originalname) {
  if (mimetype === "application/pdf" || originalname.toLowerCase().endsWith(".pdf")) {
    if (!PDFParse) throw new Error("PDF parser unavailable.");
    const parser = new PDFParse({ data: buffer });
    const result = await parser.getText();
    const text = (typeof result.text === "string" ? result.text : (result.pages||[]).map(function(p) { return p.text||""; }).join("\n")).replace(/\s+/g," ").trim();
    if (text.length < 50) throw new Error("No readable text in PDF.");
    return text;
  }
  return buffer.toString("utf-8");
}

async function saveScan(id, source_type, source_ref, text, result, ip) {
  // Defensive defaults to prevent DB NOT NULL constraint failures
  const scan = {
    id, source_type, source_ref,
    input_text: (text || "").slice(0, 500),
    word_count: result.word_count || 0,
    verdict:    result.verdict    || "Mixed",
    ai_prob:    typeof result.ai_probability === "number" ? result.ai_probability : 50,
    confidence: result.confidence || "Low",
    summary:    result.summary    || "No summary available.",
    signals:     result.signals     || {},
    ai_flags:    result.ai_flags    || [],
    human_flags: result.human_flags || [],
    phrases:     result.suspicious_phrases || [],
    ip_address:  ip,
  };

  try {
    await db.saveScan(scan);
  } catch (err) {
    console.error("[DB ERROR] saveScan failed:", err.message);
    // Continue even if save fails — we still want to return the result to the user
  }
}

async function callGroqMediaDetection(imageBuffer, mimetype) {
  const base64Image = imageBuffer.toString("base64");
  const dataUrl = `data:${mimetype};base64,${base64Image}`;

  const completion = await getGroqClient().chat.completions.create({
    model: "meta-llama/llama-4-scout-17b-16e-instruct",
    messages: [
      { role: "system", content: SYSTEM_MEDIA_PROMPT + "\n\nCRITICAL: You must output a valid JSON object. Do not include any preamble, markdown formatting, or postscript." },
      {
        role: "user",
        content: [
          { type: "text", text: "Perform a forensic analysis on this image. First, examine the fine details (eyes, skin, background, lighting) step-by-step in your internal reasoning. Then, provide the final detection results in the specified JSON format." },
          { type: "image_url", image_url: { url: dataUrl } },
        ],
      },
    ],
    response_format: { type: "json_object" },
    temperature: 0.0,
    max_tokens: 1500,
  });

  const raw = (completion.choices[0] && completion.choices[0].message && completion.choices[0].message.content) || "";
  return extractJson(raw);
}

router.post("/text", async (req, res) => {
  try {
    const { text } = req.body;
    if (!text) return res.status(400).json({ error: "text is required" });
    if (text.trim().split(/\s+/).length < 20) return res.status(400).json({ error: "Minimum 20 words required." });
    const result = await callGroqDetection(text.trim());
    const id = uuidv4();
    await saveScan(id, "text", null, text.trim(), result, req.ip);
    res.json({ id, ...result });
  } catch (err) {
    console.error("[text]", err.message);
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.post("/url", async (req, res) => {
  try {
    const { url, text: preExtracted } = req.body;
    if (!url || !/^https?:\/\/.+/.test(url)) return res.status(400).json({ error: "Valid URL required" });
    const text = (preExtracted && preExtracted.trim().split(/\s+/).length >= 20)
      ? preExtracted.trim()
      : await extractFromUrl(url);
    const result = await callGroqDetection(text);
    const id = uuidv4();
    await saveScan(id, "url", url, text, result, req.ip);
    res.json({ id, url, ...result });
  } catch (err) {
    console.error("[url]", err.message);
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.post("/file", upload.single("file"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "No file uploaded" });
    const text = await extractFromFile(req.file.buffer, req.file.mimetype, req.file.originalname);
    if (!text || text.split(/\s+/).length < 20) return res.status(400).json({ error: "File has too little text." });
    const result = await callGroqDetection(text.trim());
    const id = uuidv4();
    await saveScan(id, "file", req.file.originalname, text.trim(), result, req.ip);
    res.json({ id, filename: req.file.originalname, ...result });
  } catch (err) {
    console.error("[file]", err.message);
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.post("/media", upload.single("file"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "No media file uploaded" });

    // Groq base64 limit is 4MB. Base64 is ~33% larger than raw binary.
    // 3MB raw binary -> ~4MB base64. Let's limit to 3MB to be safe.
    if (req.file.size > 3 * 1024 * 1024) {
      return res.status(413).json({ 
        error: "Image is too large (max 3MB for base64 analysis). Please compress it or use a smaller image." 
      });
    }
    
    const isImage = (req.file.mimetype || "").startsWith("image/");
    if (!isImage) return res.status(400).json({ error: "Only image detection is supported currently." });

    console.log("[MEDIA] Analyzing:", req.file.originalname, `(${Math.round(req.file.size/1024)}KB)`);
    const result = await callGroqMediaDetection(req.file.buffer, req.file.mimetype);
    const id = uuidv4();
    
    await saveScan(id, "media", req.file.originalname, "Image analysis", result, req.ip);
    res.json({ id, source_type: "media", filename: req.file.originalname, ...result });
  } catch (err) {
    console.error("[media] CRITICAL ERROR:", err.stack || err.message);
    
    // Better user error messages
    let msg = err.message || "Internal server error during media analysis.";
    if (msg.includes("413") || msg.includes("too large")) {
      msg = "Image size exceeds API limits. Please use a smaller file.";
    }
    
    res.status(err.status || 500).json({ error: msg });
  }
});

module.exports = router;