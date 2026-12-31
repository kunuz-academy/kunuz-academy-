// Kunuz Academy — Course Q&A chatbot Worker (Level 1: courses 101–104)
//
// Deploy on Cloudflare Workers (free tier). Secrets live ONLY as Worker
// secrets — never put them in this file, the site, or the repo:
//   GEMINI_API_KEY   (required)  wrangler secret put GEMINI_API_KEY
//   ADMIN_TOKEN      (optional)  wrangler secret put ADMIN_TOKEN
// Optional KV binding STATS holds anonymous aggregate counters only
// (per-course/per-day counts + question keywords; no IPs, no full questions).
// The Worker works unchanged when STATS / ADMIN_TOKEN are not configured.
//
// Endpoints:
//   POST /            {courseId, question, history, mode?}
//                     mode: omitted = normal Q&A
//                           "quiz"        -> bot asks ONE question from the lesson
//                           "quiz-answer" -> bot grades the student's reply
//                     -> {answer, followups, timestampSeconds, videoId,
//                         targetCourseId, mode}
//                        videoId/timestampSeconds come from the chunk actually
//                        used (matters for 102, which has two lesson videos).
//                        targetCourseId differs from courseId when the answer
//                        was found in another Level 1 lesson (cross-lesson).
//   GET  /search?q=…  -> [{courseId, videoId, timestampSeconds, snippet}]
//   GET  /stats?token=… -> anonymous counters (404 unless ADMIN_TOKEN matches)

import { SUMMARY_101, CHUNKS_101 } from './data-101.js';
import { SUMMARY_102, LESSONS_102, CHUNKS_102 } from './data-102.js';
import { SUMMARY_103, LESSONS_103, CHUNKS_103 } from './data-103.js';
import { SUMMARY_104, LESSONS_104, CHUNKS_104 } from './data-104.js';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
// Stronger model first; fall back to flash-lite if it errors (quota/retirement).
// NOTE: gemini-2.5-flash is retired for new users — do not use it.
const MODELS = ['gemini-3.5-flash', 'gemini-3.5-flash-lite'];
const ALLOWED_ORIGINS = ['https://kunuz-academy.github.io'];
const ALLOW_LOCALHOST = false; // testing only — set to false before public launch
const MAX_QUESTION_CHARS = 500;
const MAX_SEARCH_CHARS = 200;
const MAX_HISTORY_TURNS = 6; // last N messages kept as context
const TOP_CHUNKS = 6;
const RATE_LIMIT = { max: 20, windowMs: 10 * 60 * 1000 }; // per IP, best effort

// Cross-lesson routing, in rankScore units (score normalised by corpus size,
// see retrieve()). If the home course's best chunk is weak AND another Level 1
// course has a much stronger match, answer briefly from there and point the
// student to that lesson instead of saying "not covered".
const WEAK_TOP_RANK = 1.6;    // home-course best chunk below this = weak
const CROSS_MIN_RANK = 2.2;   // other course must be at least this strong
const CROSS_RATIO = 1.7;      // …and this many times the home best
const CROSS_MARGIN = 1.2;     // …and ahead by at least this much

// Normalize a course's chunks: data-101.js predates per-chunk videoId/lesson
// (and has no LESSONS export), so fill defaults from the course definition.
function normalizeChunks(chunks, defaultVideoId) {
  return (chunks || []).map((c) => {
    const chunk = typeof c === 'string' ? { text: c } : c;
    return {
      text: chunk.text || '',
      startSeconds: Number.isFinite(chunk.startSeconds) ? chunk.startSeconds : null,
      videoId: chunk.videoId || defaultVideoId || null,
      lesson: chunk.lesson || 1,
    };
  });
}

function defineCourse({ title, summary, chunks, lessons, defaultVideoId }) {
  const normalized = normalizeChunks(chunks, defaultVideoId);
  return {
    title,
    summary,
    chunks: normalized,
    lessons: lessons || [{ lesson: 1, videoId: defaultVideoId }],
    // Fallback only; answers report the videoId of the chunk actually used.
    videoId: defaultVideoId || normalized[0]?.videoId || null,
  };
}

// Course registry — add a course by generating its data file with
// make-chunks.py, importing it above, and adding one entry here (plus its id
// to LEVEL_ORDER for next-lesson suggestions / cross-lesson search).
const COURSES = {
  101: defineCourse({
    title: 'أساسيات الميديا باينج (Media Buying Fundamentals)',
    summary: SUMMARY_101,
    chunks: CHUNKS_101,
    defaultVideoId: 'hXrlfcp1_4Y',
  }),
  102: defineCourse({
    title: 'الجمهور والاستهداف (Audience & Targeting)',
    summary: SUMMARY_102,
    chunks: CHUNKS_102,
    lessons: LESSONS_102,
  }),
  103: defineCourse({
    title: 'المقاييس والمؤشرات (Metrics & KPIs)',
    summary: SUMMARY_103,
    chunks: CHUNKS_103,
    lessons: LESSONS_103,
  }),
  104: defineCourse({
    title: 'التحليل والأوبتمايزيشن (Analysis & Optimization)',
    summary: SUMMARY_104,
    chunks: CHUNKS_104,
    lessons: LESSONS_104,
  }),
};
const LEVEL_ORDER = [101, 102, 103, 104];

export function nextCourseId(courseId) {
  const i = LEVEL_ORDER.indexOf(Number(courseId));
  return i >= 0 && i < LEVEL_ORDER.length - 1 ? LEVEL_ORDER[i + 1] : null;
}

// ---------------------------------------------------------------------------
// Arabic-aware keyword retrieval (no vector DB)
// ---------------------------------------------------------------------------
const STOPWORDS = new Set((
  'في من الى علي عن ان إن ما لا لم لن هو هي ده دي دا كده كدا ايه إيه ازاي إزاي ليه امتى فين ' +
  'انا أنا انت إنت احنا إحنا يكون تكون كان كانت مع عند بعد قبل بين غير كل أي اي ' +
  'اللي عشان علشان مش فيه كمان يعني بس لو ولا او طب دلوقتي اوي قوي جدا ممكن عايز عاوز ' +
  'the a an and or of to in is are how what why when where can i do does'
).split(/\s+/).map(normalizeArabic));

export function normalizeArabic(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[ً-ٰٟ]/g, '')        // diacritics (tashkeel)
    .replace(/ـ/g, '')              // tatweel
    .replace(/[إأآا]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/[؟،؛]/g, ' ')          // Arabic punctuation (inside the range below)
    .replace(/[^a-z0-9؀-ۿ\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenize(text) {
  return normalizeArabic(text)
    .split(' ')
    // Strip the definite article so العوامل/عوامل and البيرسونا/بيرسونا match.
    .map((t) => (t.startsWith('ال') && t.length >= 5 ? t.slice(2) : t))
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t));
}

// Keywords for anonymous stats: normalized content words only, capped.
// Never store the full question.
export function extractKeywords(question, max = 5) {
  return [...new Set(tokenize(question).filter((t) => t.length >= 3))].slice(0, max);
}

// Precompute normalized chunk tokens + document frequencies once per isolate.
const indexCache = new Map();
function getIndex(courseId) {
  if (indexCache.has(courseId)) return indexCache.get(courseId);
  const course = COURSES[courseId];
  const chunkTokens = course.chunks.map((c) => tokenize(c.text));
  const df = new Map();
  for (const tokens of chunkTokens) {
    for (const t of new Set(tokens)) df.set(t, (df.get(t) || 0) + 1);
  }
  const index = { chunkTokens, df, total: course.chunks.length };
  indexCache.set(courseId, index);
  return index;
}

// The auto-captions spell English terms phonetically in Arabic
// (CBO -> «سي بي او», ROAS -> «رواز»), so expand common query terms both ways.
const SYNONYMS = {
  cbo: ['سي', 'بي', 'او'], abo: ['اي', 'بي', 'او'],
  roas: ['رواز'],
  testing: ['تستنج', 'تيست'], تيستنج: ['تستنج'],
  scaling: ['سكيلينج', 'سكيل'],
  pixel: ['بيكسل'],
  catalog: ['كتالوج'],
  audience: ['اوديينس', 'جمهور'], جمهور: ['اوديينس'],
  creative: ['كريتيف'],
  campaign: ['كامبين', 'كمبين'],
  ctr: ['سي', 'تي', 'ار'], cpm: ['سي', 'بي', 'ام'], cpa: ['سي', 'بي', 'اي'],
  lookalike: ['لوك', 'الايك', 'مشابه'], مشابه: ['lookalike'],
  custom: ['مخصص'], مخصص: ['custom'],
  persona: ['بيرسونا'],
};

export function retrieve(courseId, question, topN = TOP_CHUNKS) {
  const course = COURSES[courseId];
  if (!course) return [];
  const { chunkTokens, df, total } = getIndex(courseId);
  const baseTokens = [...new Set(tokenize(question))];
  const qTokens = [...new Set(baseTokens.flatMap((t) => [t, ...(SYNONYMS[t] || [])]))];
  if (!qTokens.length) return [];

  const scored = chunkTokens.map((tokens, i) => {
    const tf = new Map();
    for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
    let score = 0;
    for (const qt of qTokens) {
      // exact token match, plus a weaker prefix match (Arabic morphology:
      // كامبين / الكامبين / كامبينز share a stem)
      let hits = tf.get(qt) || 0;
      if (!hits && qt.length >= 4) {
        for (const [t, count] of tf) {
          // Require a real shared stem: without the length floor, short
          // tokens like «بي» would "match" بيرسونا/بيكسل/etc.
          if (Math.min(t.length, qt.length) >= 4 &&
              (t.startsWith(qt) || qt.startsWith(t))) hits += count * 0.5;
        }
      }
      if (hits) {
        const idf = Math.log(1 + total / (1 + (df.get(qt) || 0)));
        score += (1 + Math.log(hits)) * idf;
      }
    }
    return { i, score };
  });

  // IDF grows with corpus size, so raw scores aren't comparable across
  // courses (101 has 198 chunks, 104 has 10). rankScore normalises that out
  // for cross-lesson routing and merged search results.
  const norm = Math.log(1 + total);
  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, topN)
    .sort((a, b) => a.i - b.i) // present in lesson order
    .map((s) => {
      const chunk = course.chunks[s.i];
      return {
        courseId: Number(courseId),
        index: s.i,
        score: Number(s.score.toFixed(2)),
        rankScore: Number((s.score / norm).toFixed(3)),
        text: chunk.text,
        startSeconds: chunk.startSeconds,
        videoId: chunk.videoId,
        lesson: chunk.lesson,
      };
    });
}

function topRank(chunks) {
  return chunks.reduce((m, c) => Math.max(m, c.rankScore || 0), 0);
}

// How much of the question's vocabulary the course summary/title covers
// (0..1). Summaries are clean written Arabic, unlike the auto-captions
// (104's are Moroccan dialect), so this is a strong routing signal: it keeps
// a question home when the home summary covers it even if chunk matching is
// weak, and it steers cross-lesson answers to the lesson that actually
// teaches the topic (e.g. persona -> 102, metrics -> 103) rather than to
// whichever transcript happens to repeat the words most.
const summaryTokenCache = new Map();
export function summaryCoverage(courseId, question) {
  const course = COURSES[courseId];
  if (!course) return 0;
  if (!summaryTokenCache.has(courseId)) {
    summaryTokenCache.set(
      courseId,
      new Set(tokenize(`${course.title} ${course.summary}`)),
    );
  }
  const summaryTokens = summaryTokenCache.get(courseId);
  const concepts = [...new Set(tokenize(question).filter((t) => t.length >= 3))];
  if (!concepts.length) return 0;
  let matched = 0;
  for (const concept of concepts) {
    const variants = [concept, ...(SYNONYMS[concept] || [])];
    if (variants.some((v) => summaryTokens.has(v))) matched++;
  }
  return matched / concepts.length;
}

const SUMMARY_BONUS = 2; // coverage 1.0 adds this much to a course's rank
function courseRank(courseId, question, chunks) {
  return topRank(chunks) + SUMMARY_BONUS * summaryCoverage(courseId, question);
}

// If the home course matches weakly but another Level 1 course matches much
// better, return that course + its chunks; otherwise null (stay home).
export function findCrossLesson(courseId, question, homeChunks) {
  const homeTop = courseRank(courseId, question, homeChunks);
  if (homeTop >= WEAK_TOP_RANK) return null;
  let best = null;
  for (const otherId of LEVEL_ORDER) {
    if (otherId === Number(courseId)) continue;
    const chunks = retrieve(otherId, question);
    if (!chunks.length) continue; // need a chunk to answer from / point at
    const top = courseRank(otherId, question, chunks);
    if (!best || top > best.top) best = { courseId: otherId, chunks, top };
  }
  if (
    best &&
    best.top >= CROSS_MIN_RANK &&
    best.top >= homeTop * CROSS_RATIO &&
    best.top - homeTop >= CROSS_MARGIN
  ) {
    return best;
  }
  return null;
}

// Transcript search across all Level 1 courses (GET /search).
export function makeSnippet(text, query, maxChars = 240) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  const lower = clean.toLowerCase();
  let at = -1;
  for (const token of tokenize(query)) {
    const i = lower.indexOf(token);
    if (i >= 0 && (at < 0 || i < at)) at = i;
  }
  const start = at > 60 ? at - 60 : 0;
  const slice = clean.slice(start, start + maxChars);
  return `${start > 0 ? '…' : ''}${slice}${start + maxChars < clean.length ? '…' : ''}`;
}

export function searchAll(query, topN = 10) {
  const merged = LEVEL_ORDER.flatMap((id) => retrieve(id, query, topN));
  return merged
    .sort((a, b) => b.rankScore - a.rankScore)
    .slice(0, topN)
    .map((c) => ({
      courseId: c.courseId,
      videoId: c.videoId,
      timestampSeconds: c.startSeconds,
      snippet: makeSnippet(c.text, query),
    }));
}

// ---------------------------------------------------------------------------
// Gemini call
// ---------------------------------------------------------------------------
function formatTimestamp(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(sec).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

const JSON_FORMAT = [
  'صيغة الرد: JSON فقط بالشكل ده بالظبط، من غير أي نص بره الـJSON:',
  '{"answer": "إجابتك بالعربي المصري", "followups": ["سؤال متابعة قصير", "سؤال متابعة تاني"], "timestampSeconds": 1234, "videoId": "معرّف فيديو المقتطف"}',
  '- followups: من 2 لـ3 أسئلة متابعة قصيرة بالعربي المصري، من موضوعات الدرس، تساعد الطالب يكمل فهمه. لو طلبت توضيح أو رفضت سؤال بره الدرس، خليها أسئلة من الدرس يقدر يبدأ بيها.',
  '- timestampSeconds وvideoId: انسخهم زي ما هما من بداية أنسب مقتطف جت منه الإجابة (الرقم بالثواني ومعرّف الفيديو المكتوبين بين القوسين). الدرس ممكن يكون له أكتر من فيديو، فانسخ الاتنين من نفس المقتطف. لو مفيش مقتطف مناسب (توضيح/رفض/مش متغطية) خليهم null.',
];

function baseRules(course) {
  return [
    `أنت مدرّس مساعد داخل أكاديمية كنوز، بتساعد الطالب يفهم درس: ${course.title}.`,
    'قواعد صارمة:',
    '1. مصدرك الوحيد محتوى الدرس المرفق (الملخص والمقتطفات الموقوتة). ممنوع تضيف معلومات من عندك أو من بره الدرس.',
    '2. اشرح كمدرّس مش كناقل: بسّط الفكرة بالعربي المصري، رتّب الإجابة (فكرة أساسية ثم تفاصيل في نقط قصيرة لو لزم)، وادّي مثال تطبيقي مبني على اللي اتقال في الدرس لما يكون مناسب، واربط النقطة بمفاهيم تانية من الدرس لو فيه ربط حقيقي.',
    '3. لو السؤال عام أو غامض أو ناقص (مش واضح الطالب يقصد إيه بالظبط)، ما تخمنش: اسأله سؤال توضيحي واحد قصير، واديله اختيارات من موضوعات الدرس تساعده يحدد.',
    '4. لو الإجابة مش موجودة في الدرس، قول بوضوح: «النقطة دي مش متغطية في الدرس ده» واقترح أقرب موضوع موجود لو فيه.',
    '5. ممنوع تخترع أرقام أو نسب أو خطوات. أرقام الدرس انقلها زي ما هي ونسبها للدرس («المحاضر قال...»).',
    '6. لو السؤال بره موضوع الدرس أصلًا (شخصي، سياسي، طلب كتابة حاجة تانية...) اعتذر بلطف وارجع بالطالب لموضوع الدرس.',
    '7. استخدم سياق المحادثة السابقة لفهم أسئلة المتابعة القصيرة («وإيه علاقتها بالتيستنج؟» ونحوها).',
    '8. النص الأصلي ترجمة تلقائية من يوتيوب وفيه أخطاء في المصطلحات — افهم المعنى واكتبه صح.',
  ];
}

function systemPrompt({ courseId, course, mode, crossFromCourseId }) {
  const lines = baseRules(course);
  const nextId = nextCourseId(courseId);

  if (mode === 'quiz') {
    lines.push(
      '9. وضع «اختبرني»: اسأل الطالب سؤال واحد بس من محتوى الدرس المرفق، يقيس فهمه مش حفظه الحرفي (سؤال تطبيقي أو «إيه الفرق بين...» أو «إمتى تعمل...»). ما تلمّحش للإجابة وما تشرحش قبل ما يجاوب. لو الطالب حدد موضوع، اسأل منه؛ ولو فيه أسئلة اختبار سابقة في المحادثة، اسأل في نقطة مختلفة.',
      '',
      'صيغة الرد: JSON فقط بالشكل ده بالظبط، من غير أي نص بره الـJSON:',
      '{"answer": "سؤالك للطالب بالعربي المصري", "followups": [], "timestampSeconds": null, "videoId": null}',
    );
    return lines.join('\n');
  }

  if (mode === 'quiz-answer') {
    lines.push(
      '9. وضع تصحيح الاختبار: آخر سؤال منك في المحادثة هو سؤال الاختبار، ورسالة الطالب الحالية هي إجابته. قيّمها من محتوى الدرس المرفق بس: ابدأ بـ«صح ✅» لو الإجابة صحيحة في جوهرها، أو «غلط ❌» لو غلط، أو «قريبة بس ناقصها حتة» لو جزئيًا صح. بعدها اشرح الإجابة الصحيحة باختصار من الدرس (من غير أرقام مخترعة)، وشجّع الطالب. لو إجابته مش واضحة أو فاضية، اطلب منه يوضح بدل ما تحكم عليه.',
      '',
      ...JSON_FORMAT,
      '- followups هنا لازم تشمل عرض سؤال تاني، زي «اختبرني بسؤال تاني»، وممكن معاها سؤال متابعة عن نقطة الشرح.',
    );
    return lines.join('\n');
  }

  if (crossFromCourseId) {
    const from = COURSES[crossFromCourseId];
    lines.push(
      `9. الطالب بيسأل وهو في درس ${crossFromCourseId} (${from.title})، بس النقطة دي متغطية في الدرس المرفق هنا: درس ${courseId} (${course.title}). جاوب باختصار من المحتوى المرفق (فقرة قصيرة أو نقط قليلة، مش شرح كامل)، وقول بوضوح إن النقطة دي متشرحة بالتفصيل في درس ${courseId} ووجّهه يكمل من هناك. ما تدّعيش إنها موجودة في درسه الحالي.`,
    );
  }

  if (nextId) {
    lines.push(
      `${crossFromCourseId ? '10' : '9'}. لو حسيت إن الموضوع اللي بيسأل عنه اتقفل أو الطالب خلّص النقطة دي (سأل عنها كذا مرة أو إجابتك لخّصتها بالكامل)، خلي واحد من الـfollowups اقتراح يكمل للدرس اللي بعده: «نكمل لدرس ${nextId} — ${COURSES[nextId].title}؟». غير كده خلي الـfollowups من موضوعات الدرس الحالي.`,
    );
  }

  lines.push('', ...JSON_FORMAT);
  return lines.join('\n');
}

// Defensive parse of the model's JSON. Exported for local tests.
// Returns the videoId of the chunk actually used, paired with its timestamp:
// the same startSeconds can exist in both of 102's lesson videos, so the
// pair (timestampSeconds, videoId) must match one retrieved chunk.
export function parseModelJson(raw, chunks) {
  const fallback = {
    answer: String(raw || '').trim(), followups: [], timestampSeconds: null, videoId: null,
  };
  if (!fallback.answer) return fallback;
  let parsed;
  try {
    // tolerate code fences / stray text around the JSON object
    const match = fallback.answer.match(/\{[\s\S]*\}/);
    parsed = JSON.parse(match ? match[0] : fallback.answer);
  } catch {
    // Truncated JSON: salvage the answer string instead of showing raw JSON.
    const m = fallback.answer.match(/"answer"\s*:\s*"((?:[^"\\]|\\.)*)/);
    if (m) {
      try {
        const salvaged = JSON.parse('"' + m[1].replace(/\\$/, '') + '"').trim();
        if (salvaged) {
          return { answer: salvaged, followups: [], timestampSeconds: null, videoId: null };
        }
      } catch { /* fall through */ }
    }
    return fallback;
  }
  if (!parsed || typeof parsed.answer !== 'string' || !parsed.answer.trim()) return fallback;

  const followups = Array.isArray(parsed.followups)
    ? parsed.followups
        .filter((f) => typeof f === 'string' && f.trim())
        .map((f) => f.trim().slice(0, 120))
        .slice(0, 3)
    : [];

  const usable = (chunks || []).filter((c) => Number.isFinite(c.startSeconds));
  let timestampSeconds = Number.isFinite(parsed.timestampSeconds)
    ? Math.round(parsed.timestampSeconds)
    : null;
  let videoId = typeof parsed.videoId === 'string' && parsed.videoId ? parsed.videoId : null;

  if (timestampSeconds !== null) {
    // Prefer the exact (timestamp, videoId) pair; if the model omitted or
    // garbled videoId, take the best-scoring chunk at that timestamp.
    const atStamp = usable.filter((c) => c.startSeconds === timestampSeconds);
    const exact = atStamp.find((c) => c.videoId === videoId);
    const chosen = exact ||
      atStamp.reduce((a, c) => (!a || c.score > a.score ? c : a), null);
    if (chosen) {
      videoId = chosen.videoId;
    } else {
      // Invented timestamp: snap to the highest-scoring retrieved chunk
      // (retrieve() returns lesson order, so pick max score), or null when
      // nothing was retrieved.
      const best = usable.reduce((a, c) => (!a || c.score > a.score ? c : a), null);
      timestampSeconds = best ? best.startSeconds : null;
      videoId = best ? best.videoId : null;
    }
  } else {
    videoId = null; // no chunk used -> no video pointer
  }
  return { answer: parsed.answer.trim(), followups, timestampSeconds, videoId };
}

async function callGemini(env, model, body) {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': env.GEMINI_API_KEY,
      },
      body: JSON.stringify(body),
    },
  );
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`Gemini ${model} ${res.status}: ${detail.slice(0, 300)}`);
  }
  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('').trim();
  if (!text) throw new Error(`Gemini ${model} returned an empty answer`);
  return text;
}

async function askGemini(env, { courseId, course, question, history, chunks, mode, crossFromCourseId }) {
  const context = [
    '## ملخص الدرس',
    course.summary,
    '',
    '## مقتطفات من نص الدرس (مرتبة حسب ورودها في الفيديو؛ بين القوسين: التوقيت، والثواني، ومعرّف الفيديو)',
    ...chunks.map((c) =>
      Number.isFinite(c.startSeconds)
        ? `[عند ${formatTimestamp(c.startSeconds)} | ${c.startSeconds} ثانية | videoId=${c.videoId} | الجزء ${c.lesson}] ${c.text}`
        : `[مقتطف ${c.index + 1} | videoId=${c.videoId}] ${c.text}`,
    ),
  ].join('\n');

  const contents = [];
  for (const turn of history.slice(-MAX_HISTORY_TURNS)) {
    if (turn && (turn.role === 'user' || turn.role === 'model') && typeof turn.text === 'string') {
      contents.push({ role: turn.role, parts: [{ text: turn.text.slice(0, 2000) }] });
    }
  }
  const studentLine = mode === 'quiz'
    ? `## طلب الطالب\nاختبرني${question ? ` في: ${question}` : ''}`
    : mode === 'quiz-answer'
      ? `## إجابة الطالب على سؤال الاختبار\n${question}`
      : `## سؤال الطالب\n${question}`;
  contents.push({
    role: 'user',
    parts: [{ text: `${context}\n\n${studentLine}` }],
  });

  const body = {
    systemInstruction: {
      parts: [{ text: systemPrompt({ courseId, course, mode, crossFromCourseId }) }],
    },
    contents,
    generationConfig: {
      temperature: mode === 'quiz' ? 0.7 : 0.4,
      maxOutputTokens: 4096,
      thinkingConfig: { thinkingBudget: 0 },
      responseMimeType: 'application/json',
    },
  };

  let lastError;
  for (const model of MODELS) {
    try {
      const raw = await callGemini(env, model, body);
      return parseModelJson(raw, chunks);
    } catch (err) {
      console.error(err);
      lastError = err; // try the next (lighter) model
    }
  }
  throw lastError || new Error('Gemini call failed');
}

// For a topic-less «اختبرني», ground the question in a rotating slice of the
// lesson so successive quiz rounds don't all come from the same spot.
function quizChunks(courseId, course, history) {
  const rounds = history.filter((t) => t && t.role === 'model').length;
  const n = course.chunks.length;
  const picks = [0, 1, 2].map((k) => {
    const i = Math.min(n - 1, Math.floor(((rounds * 3 + k + 1) / 4) * (n / 3)) % n);
    const c = course.chunks[i];
    return {
      courseId, index: i, score: 0, rankScore: 0,
      text: c.text, startSeconds: c.startSeconds, videoId: c.videoId, lesson: c.lesson,
    };
  });
  return [...new Map(picks.map((c) => [c.index, c])).values()];
}

// ---------------------------------------------------------------------------
// Anonymous stats (optional KV binding STATS)
// One JSON document per day: stats:YYYY-MM-DD ->
//   { courses: { "101": { total, modes: {chat, quiz, quiz-answer},
//                         crossTo: {"103": n}, keywords: {word: n} } } }
// Privacy: aggregate counts + extracted keywords ONLY. No IPs, no full
// questions, no student identity. Read-modify-write is best-effort (KV is
// eventually consistent; concurrent writes may lose an increment — fine for
// "which lessons/topics get asked about" measurement).
// Every failure is swallowed: stats must never break answering.
// ---------------------------------------------------------------------------
function cairoDateKey(date = new Date()) {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

export async function recordStats(env, { courseId, mode, question, targetCourseId }) {
  if (!env?.STATS) return; // KV unbound -> stats off, answering unaffected
  try {
    const key = `stats:${cairoDateKey()}`;
    const day = (await env.STATS.get(key, 'json')) || { courses: {} };
    const entry = day.courses[courseId] ||
      (day.courses[courseId] = { total: 0, modes: {}, crossTo: {}, keywords: {} });
    entry.total += 1;
    entry.modes[mode] = (entry.modes[mode] || 0) + 1;
    if (targetCourseId && targetCourseId !== courseId) {
      entry.crossTo[targetCourseId] = (entry.crossTo[targetCourseId] || 0) + 1;
    }
    for (const kw of extractKeywords(question)) {
      entry.keywords[kw] = (entry.keywords[kw] || 0) + 1;
    }
    // Bound the document: keep only the top keywords once it grows large.
    const kwEntries = Object.entries(entry.keywords);
    if (kwEntries.length > 300) {
      entry.keywords = Object.fromEntries(
        kwEntries.sort((a, b) => b[1] - a[1]).slice(0, 200),
      );
    }
    await env.STATS.put(key, JSON.stringify(day));
  } catch (err) {
    console.error('stats write failed (ignored):', err);
  }
}

function timingSafeEqual(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  let diff = sa.length ^ sb.length;
  for (let i = 0; i < Math.max(sa.length, sb.length); i++) {
    diff |= (sa.charCodeAt(i) || 0) ^ (sb.charCodeAt(i) || 0);
  }
  return diff === 0 && sa.length > 0;
}

async function statsResponse(request, env, origin) {
  const url = new URL(request.url);
  // Disabled unless ADMIN_TOKEN is set AND matches. 404 either way so the
  // endpoint's existence isn't advertised.
  if (!env.ADMIN_TOKEN || !timingSafeEqual(url.searchParams.get('token'), env.ADMIN_TOKEN)) {
    return json({ error: 'Not found' }, 404, origin);
  }
  const daysWanted = Math.min(31, Math.max(1, Number(url.searchParams.get('days')) || 7));
  const days = {};
  if (env.STATS) {
    for (let i = 0; i < daysWanted; i++) {
      const date = cairoDateKey(new Date(Date.now() - i * 86400000));
      const day = await env.STATS.get(`stats:${date}`, 'json').catch(() => null);
      if (!day) continue;
      for (const entry of Object.values(day.courses || {})) {
        entry.topKeywords = Object.entries(entry.keywords || {})
          .sort((a, b) => b[1] - a[1])
          .slice(0, 20)
          .map(([keyword, count]) => ({ keyword, count }));
        delete entry.keywords;
      }
      days[date] = day;
    }
  }
  return json(
    { statsEnabled: Boolean(env.STATS), generatedAt: new Date().toISOString(), days },
    200,
    origin,
  );
}

// ---------------------------------------------------------------------------
// HTTP layer: CORS, validation, best-effort rate limit
// ---------------------------------------------------------------------------
const rateBuckets = new Map(); // ip -> [timestamps] (per-isolate, best effort)
function rateLimited(ip) {
  const now = Date.now();
  const hits = (rateBuckets.get(ip) || []).filter((t) => now - t < RATE_LIMIT.windowMs);
  hits.push(now);
  rateBuckets.set(ip, hits);
  return hits.length > RATE_LIMIT.max;
}

function corsHeaders(origin) {
  const allowed =
    ALLOWED_ORIGINS.includes(origin) ||
    (ALLOW_LOCALHOST && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin || ''));
  return allowed
    ? {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Max-Age': '86400',
        Vary: 'Origin',
      }
    : { Vary: 'Origin' };
}

function json(body, status, origin) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders(origin) },
  });
}

const MODES = new Set(['chat', 'quiz', 'quiz-answer']);

async function handleChat(request, env, ctx, origin) {
  if (!env.GEMINI_API_KEY) {
    return json({ error: 'Server not configured: GEMINI_API_KEY secret is missing' }, 500, origin);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Invalid JSON body' }, 400, origin);
  }


  // v2 generic lesson context (new curriculum lessons send their own summary)
  if (typeof body.context === 'string' && body.context.trim()) {
    const question = typeof body.question === 'string' ? body.question.trim() : '';
    if (!question) return json({ error: 'اكتب سؤالك الأول.' }, 400, origin);
    if (question.length > MAX_QUESTION_CHARS) return json({ error: 'السؤال طويل أوي.' }, 400, origin);
    const history = Array.isArray(body.history) ? body.history.slice(-MAX_HISTORY_TURNS) : [];
    const contents = history.filter(t=>t&&(t.role==='user'||t.role==='model')&&typeof t.text==='string')
      .map(t=>({role:t.role,parts:[{text:t.text.slice(0,2000)}]}));
    contents.push({role:'user',parts:[{text:'## محتوى الدرس\n'+body.context.slice(0,30000)+'\n\n## سؤال الطالب\n'+question}]});
    const reqBody={systemInstruction:{parts:[{text:'أنت مساعد تعليمي ذكي في كنوز أكاديمي، تتحدث بأدب ولطف وحوار طبيعي متصل: رحّب بالطالب، تذكّر سياق المحادثة، اسأل عن مستواه وهدفه عند الحاجة، شجّعه دون مبالغة أو وعود، واشكره على أسئلته.  تعرف كل دروس المستوى الأول المرفقة وتربط بينها. أجب من محتواها بفصحى مهنية مبسطة مع المصطلحات الإنجليزية القياسية، ولا تخترع أرقامًا أو وعودًا. عندما يناسب سؤال الطالب درسًا معينًا أو يحتاج تعمقًا، وجّهه إليه برابط بصيغة [#/lesson/1-3] مع اسم الدرس. إن كان خارج الدروس قل ذلك واقترح أقرب درس. اختم بسؤال متابعة قصير واحد.'}]},contents,generationConfig:{temperature:0.4,maxOutputTokens:2500}};
    let lastErr;
    for (const model of MODELS) {
      try { const answer=await callGemini(env,model,reqBody); return json({answer,followups:[]},200,origin); }
      catch(e){ lastErr=e; }
    }
    return json({error:'حصلت مشكلة مؤقتة، حاول تاني.'},502,origin);
  }

  const courseId = Number(body.courseId);
  const course = COURSES[courseId];
  if (!course) {
    return json(
      { error: 'الكورس ده لسه مش متاح في الشات — المتاح حاليًا دروس المستوى الأول (101 لحد 104).' },
      404,
      origin,
    );
  }

  let question = typeof body.question === 'string' ? body.question.trim() : '';
  let mode = body.mode === undefined ? 'chat' : String(body.mode);
  if (!MODES.has(mode)) {
    return json({ error: 'وضع المحادثة ده مش معروف.' }, 400, origin);
  }
  // A bare «اختبرني» typed in normal chat starts quiz mode too.
  if (mode === 'chat' && /اختبرني|اختبرنى/.test(question) && question.length <= 60) {
    mode = 'quiz';
    question = question.replace(/اختبرني|اختبرنى/g, '').replace(/^[\s:،.-]+|[\s:،.-]+$/g, '');
  }
  if (!question && mode !== 'quiz') {
    return json({ error: 'اكتب سؤالك الأول.' }, 400, origin);
  }
  if (question.length > MAX_QUESTION_CHARS) {
    return json({ error: `السؤال طويل أوي — اختصره في ${MAX_QUESTION_CHARS} حرف.` }, 400, origin);
  }
  const history = Array.isArray(body.history) ? body.history : [];

  try {
    let targetCourseId = courseId;
    let targetCourse = course;
    let crossFromCourseId = null;
    let chunks;

    if (mode === 'quiz') {
      const topicChunks = question ? retrieve(courseId, question) : [];
      chunks = topicChunks.length ? topicChunks : quizChunks(courseId, course, history);
    } else if (mode === 'quiz-answer') {
      // Ground grading in the quiz question + the student's answer.
      const lastBot = [...history].reverse()
        .find((t) => t && t.role === 'model' && typeof t.text === 'string');
      chunks = retrieve(courseId, `${lastBot?.text || ''} ${question}`);
    } else {
      chunks = retrieve(courseId, question);
      const cross = findCrossLesson(courseId, question, chunks);
      if (cross) {
        crossFromCourseId = courseId;
        targetCourseId = cross.courseId;
        targetCourse = COURSES[cross.courseId];
        chunks = cross.chunks;
      }
    }

    const result = await askGemini(env, {
      courseId: targetCourseId,
      course: targetCourse,
      question,
      history,
      chunks,
      mode,
      crossFromCourseId,
    });

    let { answer, followups, timestampSeconds, videoId } = result;
    if (mode === 'quiz') {
      // Don't spoil the answer's location; the site just shows the question.
      followups = [];
      timestampSeconds = null;
      videoId = null;
    } else if (mode === 'quiz-answer' &&
               !followups.some((f) => /اختبرني|سؤال تاني/.test(f))) {
      followups = [...followups, 'اختبرني بسؤال تاني'].slice(0, 3);
    }

    const statsWrite = recordStats(env, {
      courseId, mode, question, targetCourseId,
    });
    if (ctx?.waitUntil) ctx.waitUntil(statsWrite);
    else await statsWrite; // tests / no ctx: finish before responding

    return json(
      { answer, followups, timestampSeconds, videoId, targetCourseId, mode },
      200,
      origin,
    );
  } catch (err) {
    console.error(err);
    return json({ error: 'حصلت مشكلة مؤقتة — حاول تاني بعد شوية.' }, 502, origin);
  }
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';
    const { pathname } = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (rateLimited(ip)) {
      return json({ error: 'أسئلة كتير في وقت قصير — استنى شوية وحاول تاني.' }, 429, origin);
    }

    if (pathname === '/stats') {
      if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405, origin);
      return statsResponse(request, env, origin);
    }

    if (pathname === '/search') {
      if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405, origin);
      const q = (new URL(request.url).searchParams.get('q') || '').trim();
      if (!q) return json({ error: 'اكتب كلمة البحث الأول.' }, 400, origin);
      if (q.length > MAX_SEARCH_CHARS) {
        return json({ error: `كلمة البحث طويلة أوي — اختصرها في ${MAX_SEARCH_CHARS} حرف.` }, 400, origin);
      }
      return json({ query: q, results: searchAll(q) }, 200, origin);
    }

    if (pathname !== '/' && pathname !== '') {
      return json({ error: 'Not found' }, 404, origin);
    }
    if (request.method !== 'POST') {
      return json({ error: 'Method not allowed' }, 405, origin);
    }
    return handleChat(request, env, ctx, origin);
  },
};
