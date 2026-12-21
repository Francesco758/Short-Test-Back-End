const { prisma } = require('../../utils/prismaClient');
const { streamChatCompletion } = require('../gptService');
const { detectLanguage } = require('../../utils/language');

// In-memory, per-process cache for the expensive LLM-generated globalSummary.
// Key = user/company identity + latest report id + count + score + language, so
// it naturally invalidates the moment a new report lands (latestReportId or
// overallScore changes) while repeated dashboard visits within a session hit
// the cache. Two secondary protections:
//   - TTL 15 min guards against stale values in a long-lived process.
//   - LRU cap 500 entries guards against unbounded growth.
const _globalSummaryCache = new Map();
const GS_CACHE_TTL_MS = 15 * 60 * 1000;
const GS_CACHE_MAX = 500;
function _gsCacheGet(key) {
  const e = _globalSummaryCache.get(key);
  if (!e) return undefined;
  if (Date.now() - e.ts > GS_CACHE_TTL_MS) { _globalSummaryCache.delete(key); return undefined; }
  // Refresh recency for LRU ordering (Map preserves insertion order).
  _globalSummaryCache.delete(key);
  _globalSummaryCache.set(key, e);
  return e.value;
}
function _gsCacheSet(key, value) {
  if (_globalSummaryCache.size >= GS_CACHE_MAX) {
    const oldestKey = _globalSummaryCache.keys().next().value;
    _globalSummaryCache.delete(oldestKey);
  }
  _globalSummaryCache.set(key, { value, ts: Date.now() });
}

async function generateGlobalSummary(allReports, context = 'user', authoritativeCkpi = null, language = 'en') {
  if (!allReports || allReports.length === 0) return null;

  // Only consider reports with a meaningful summary
  const meaningful = allReports.filter(r => r.summary);

  if (meaningful.length === 0) {
    return null;
  }

  if (meaningful.length === 1) {
    // Do not echo the raw LLM paragraph as the "global" insight for a single
    // report: the paragraph is free-form and may quote a percentage that does
    // not match the canonical overallScore. Return null so the FE falls back to
    // the deterministic template summary (which literally embeds overallScore).
    return null;
  }

  // Canonical CKPI: prefer the value passed in by the caller (single source of
  // truth shared with the dashboard donut and the summary text). Fall back to
  // the same formula when no override is provided.
  const totalScore = Number.isFinite(authoritativeCkpi)
    ? Math.round(authoritativeCkpi)
    : Math.round(meaningful.reduce((s, r) => s + (r.kpis?.final || 0), 0) / meaningful.length);
  const sorted = [...meaningful].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const latestScore = sorted[0]?.kpis?.final || 0;
  const trend = sorted.length >= 2
    ? (latestScore >= sorted[1]?.kpis?.final ? 'improving generally' : 'varying')
    : 'stable';

  const summaries = sorted.slice(0, 10).map((r, i) =>
    `Test ${i + 1} (Score: ${r.kpis?.final || 'N/A'}%): ${(r.summary || '').substring(0, 300)}`
  ).join('\n');

  const isManager = context === 'manager';
  const langCode = String(language || 'en').toLowerCase();
  const languageDirective = `HARD LANGUAGE CONSTRAINT: Write the entire insight ONLY in the language identified by ISO 639-1 code \`${langCode}\` (en=English, it=Italian, fr=French, es=Spanish, de=German). Do NOT switch languages, do NOT translate to English, do NOT mix sentences. Every word of your response, including any percentages or component names, must be in \`${langCode}\`. This keeps the aggregate summary consistent with the participant's test language so the Change KPI box never mixes Italian and English copy.`;
  const prompt = `You are a professional assessment synthesizer. Based on a user's ${allReports.length} completed change-management assessments, write a cohesive 3-4 sentence "global insight" that:
- Summarizes the overall CKPI performance (average: ${totalScore}%, trend: ${trend})
- Highlights the strongest and weakest areas based on the data
- Provides a meaningful forward-looking observation
- Is written in a professional, encouraging tone

${languageDirective}

HARD NUMERIC CONSTRAINT: The subject's overall CKPI is EXACTLY ${totalScore}%. This is the single authoritative value shown to the user in their dashboard donut and template summary. If you mention any overall CKPI/percentage in the insight, it MUST equal ${totalScore}%. Do NOT invent, average, or round to any other overall number; individual component numbers may be quoted only if they come directly from the individual test summaries below.

${isManager
  ? 'IMPORTANT: Write in third person. Refer to the subject as "the user" or "the participant" — never use "you" or "your". This text will be read by a manager reviewing the user\'s results.'
  : 'IMPORTANT: Write in second person, addressing the user directly — use "you" and "your". This text will be shown to the user on their personal dashboard.'}

Individual test summaries:
${summaries}

Write only the insight paragraph, no labels or prefixes.`;

  // Use the shared, reasoning-safe gptService path so this respects the
  // system-wide model (gpt-6-luna) and its API constraints automatically
  // (temperature omitted and max_completion_tokens handled inside gptService).
  const messages = [
    { role: 'system', content: 'You synthesize multiple assessment results into concise professional insights. Return only the insight text, no JSON.' },
    { role: 'user', content: prompt }
  ];

  let text = '';
  try {
    // Await the promise directly (no onError): streamChatCompletion rejects on
    // failure, which this catch turns into the fallback; success resolves after
    // onChunk has accumulated the full text.
    await streamChatCompletion({
      messages,
      temperature: 0.5,
      onChunk: (c) => { text += c; }
    });
    return text.trim() || sorted[0].summary;
  } catch (err) {
    console.error('Failed to generate global summary:', err);
    return sorted[0].summary;
  }
}

const TRANSLATIONS = {
  en: {
    simplification: 'Simplification',
    originality: 'Originality',
    // UI convention: the user-facing label for the `originality` KPI is
    // "Creativity". Keep both keys so backend data can still be keyed by
    // `originality` while the dashboard shows the localized creativity label.
    creativity: 'Creativity',
    feasibility: 'Feasibility',
    criticalThinking: 'Critical Thinking',
    proactivity: 'Proactivity',
    impact: 'Impact',
    assessmentSingular: 'assessment',
    assessmentPlural: 'assessments',
    summaryTemplate: (count, assessmentText, score, strength, strengthScore, weakness, weaknessScore) => 
      `Based on your performance across ${count} ${assessmentText}, your average overall score is ${score}%. You demonstrate consistent strength in ${strength} (${strengthScore}%), while ${weakness} (${weaknessScore}%) represents a key area for continued development.`
  },
  it: {
    simplification: 'Semplificazione',
    originality: 'Originalità',
    creativity: 'Creatività',
    feasibility: 'Fattibilità',
    criticalThinking: 'Pensiero Critico',
    proactivity: 'Proattività',
    impact: 'Impatto',
    assessmentSingular: 'valutazione',
    assessmentPlural: 'valutazioni',
    summaryTemplate: (count, assessmentText, score, strength, strengthScore, weakness, weaknessScore) => 
      `Basandosi sulla tua performance in ${count} ${assessmentText}, il tuo punteggio medio complessivo è ${score}%. Dimostri una forza costante in ${strength} (${strengthScore}%), mentre ${weakness} (${weaknessScore}%) rappresenta un'area chiave per un ulteriore sviluppo.`
  },
  fr: {
    simplification: 'Simplification',
    originality: 'Originalité',
    creativity: 'Créativité',
    feasibility: 'Faisabilité',
    criticalThinking: 'Esprit Critique',
    proactivity: 'Proactivité',
    impact: 'Impact',
    assessmentSingular: 'évaluation',
    assessmentPlural: 'évaluations',
    summaryTemplate: (count, assessmentText, score, strength, strengthScore, weakness, weaknessScore) => 
      `Sur la base de vos performances dans ${count} ${assessmentText}, votre score global moyen est de ${score}%. Vous faites preuve d'une force constante en ${strength} (${strengthScore}%), tandis que ${weakness} (${weaknessScore}%) représente un domaine clé à développer.`
  },
  es: {
    simplification: 'Simplificación',
    originality: 'Originalidad',
    creativity: 'Creatividad',
    feasibility: 'Factibilidad',
    criticalThinking: 'Pensamiento Crítico',
    proactivity: 'Proactividad',
    impact: 'Impacto',
    assessmentSingular: 'evaluación',
    assessmentPlural: 'evaluaciones',
    summaryTemplate: (count, assessmentText, score, strength, strengthScore, weakness, weaknessScore) => 
      `Basado en tu desempeño en ${count} ${assessmentText}, tu puntaje general promedio es ${score}%. Demuestras una fortaleza constante en ${strength} (${strengthScore}%), mientras que ${weakness} (${weaknessScore}%) representa un área clave para el desarrollo continuo.`
  },
  de: {
    simplification: 'Vereinfachung',
    originality: 'Originalität',
    creativity: 'Kreativität',
    feasibility: 'Machbarkeit',
    criticalThinking: 'Kritisches Denken',
    proactivity: 'Proaktivität',
    impact: 'Wirkung',
    assessmentSingular: 'Bewertung',
    assessmentPlural: 'Bewertungen',
    summaryTemplate: (count, assessmentText, score, strength, strengthScore, weakness, weaknessScore) => 
      `Basierend auf Ihrer Leistung in ${count} ${assessmentText} beträgt Ihre durchschnittliche Gesamtpunktzahl ${score}%. Sie zeigen beständige Stärke in ${strength} (${strengthScore}%), während ${weakness} (${weaknessScore}%) einen Schlüsselbereich für die weitere Entwicklung darstellt.`
  }
};

async function getUserCKPIMetrics(userId) {
  const now = new Date();
  const currentMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  const lastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);

  // Get all reports for this user
  const allReports = await prisma.report.findMany({
    where: { 
      userTest: { userId, status: 'COMPLETED' }
    },
    include: {
      userTest: {
        include: {
          test: {
            select: { settings: true, systemPrompt: true }
          }
        }
      }
    },
    orderBy: { createdAt: 'desc' }
  });

  // Only consider reports with meaningful summaries
  const meaningful = allReports.filter(r => r.summary);

  if (!meaningful.length) {
    return {
      userAverages: { simplification: 0, originality: 0, feasibility: 0, criticalThinking: 0, proactivity: 0, impact: 0 },
      componentTrends: { simplification: 0, originality: 0, feasibility: 0, criticalThinking: 0, proactivity: 0, impact: 0 },
      totalReports: 0,
      trend: 0,
      lastUpdated: new Date().toLocaleString()
    };
  }

  // Current month reports
  const currentMonthReports = meaningful.filter(r => new Date(r.createdAt) >= currentMonth);
  // Last month reports
  const lastMonthReports = meaningful.filter(r => 
    new Date(r.createdAt) >= lastMonth && new Date(r.createdAt) < currentMonth
  );

  // Helper to calculate component averages
  const getComponentAverages = (reports) => {
    if (!reports.length) return { simplification: 0, originality: 0, feasibility: 0, criticalThinking: 0, proactivity: 0, impact: 0 };
    const sums = reports.reduce((acc, r) => {
      const comps = r.kpis?.components || {};
      acc.simplification += comps.simplification || 0;
      acc.originality += comps.originality || 0;
      acc.feasibility += comps.feasibility || 0;
      acc.criticalThinking += comps.criticalThinking || 0;
      acc.proactivity += comps.proactivity || 0;
      acc.impact += comps.impact || 0;
      return acc;
    }, { simplification: 0, originality: 0, feasibility: 0, criticalThinking: 0, proactivity: 0, impact: 0 });

    return {
      simplification: Math.round(sums.simplification / reports.length),
      originality: Math.round(sums.originality / reports.length),
      feasibility: Math.round(sums.feasibility / reports.length),
      criticalThinking: Math.round(sums.criticalThinking / reports.length),
      proactivity: Math.round(sums.proactivity / reports.length),
      impact: Math.round(sums.impact / reports.length)
    };
  };

  const userComps = getComponentAverages(meaningful);
  const currentComps = getComponentAverages(currentMonthReports);
  const lastComps = getComponentAverages(lastMonthReports);

  // Calculate component-level trends
  const componentTrends = {};
  Object.keys(userComps).forEach(key => {
    const currentVal = currentComps[key];
    const lastVal = lastComps[key];
    
    if (lastVal > 0) {
      componentTrends[key] = Math.round(((currentVal - lastVal) / lastVal) * 100);
    } else if (currentVal > 0) {
      componentTrends[key] = 100; // 100% improvement if there was no value before
    } else {
      componentTrends[key] = 0;
    }
  });

  // Calculate overall trend
  const currentAvg = currentMonthReports.length > 0 
    ? currentMonthReports.reduce((sum, r) => sum + (r.kpis?.final || 0), 0) / currentMonthReports.length
    : 0;
  const lastAvg = lastMonthReports.length > 0
    ? lastMonthReports.reduce((sum, r) => sum + (r.kpis?.final || 0), 0) / lastMonthReports.length
    : 0;

  const trend = lastAvg > 0 ? Math.round(((currentAvg - lastAvg) / lastAvg) * 100) : 0;

  // Generate summary based on averages across meaningful reports.
  // CANONICAL OVERALL CKPI: single, authoritative number used by the FE donut,
  // the template summary text, and the LLM globalSummary. Formula: rounded mean
  // of per-report kpis.final across meaningful reports. Chosen to match the
  // dashboard donut's existing computation so text and displayed value never
  // disagree.
  const overallScore = Math.round(
    meaningful.reduce((s, r) => s + (r.kpis?.final || 0), 0) / meaningful.length
  );

  // Determine participant language. Priority:
  //   1. Explicit Test settings.language (if the admin ever exposes it in the
  //      test editor; today the field exists in JSON but is not written)
  //   2. Detected from the test's systemPrompt (the language the test was
  //      authored in — the strongest stable signal)
  //   3. Detected from the latest report's summary
  //   4. Default 'en'
  // The chosen language drives BOTH the deterministic template summary AND the
  // LLM-generated globalSummary so the Change KPI box on the participant
  // dashboard never mixes Italian and English copy.
  const latestReport = meaningful[0];
  const testRow = latestReport?.userTest?.test;
  const declaredLanguage = String(testRow?.settings?.language || '').toLowerCase();
  const detectedFromPrompt = detectLanguage(testRow?.systemPrompt || '');
  const detectedFromSummary = detectLanguage(latestReport?.summary || '');
  const language = declaredLanguage || detectedFromPrompt || detectedFromSummary || 'en';
  const t = TRANSLATIONS[language] || TRANSLATIONS['en'];

  // Helper to format component names
  const formatComp = (key) => {
    return t[key] || key;
  };

  // Find strongest and weakest areas
  const entries = Object.entries(userComps);
  entries.sort((a, b) => b[1] - a[1]); // Sort by score descending
  
  const strongest = entries[0];
  const weakest = entries[entries.length - 1];

  const assessmentText = meaningful.length === 1 ? t.assessmentSingular : t.assessmentPlural;
  const summary = t.summaryTemplate(
    meaningful.length,
    assessmentText,
    overallScore,
    formatComp(strongest[0]),
    strongest[1],
    formatComp(weakest[0]),
    weakest[1]
  );

  // Aggregate strengths and improvements from recent reports (top 5)
  // to give a representative overview
  const recentReports = meaningful.slice(0, 5);
  
  const aggregateList = (reports, key) => {
    const allItems = reports.flatMap(r => r.kpis?.[key] || []);
    if (allItems.length === 0) return [];
    
    // Count occurrences
    const counts = allItems.reduce((acc, item) => {
      acc[item] = (acc[item] || 0) + 1;
      return acc;
    }, {});
    
    // Sort by frequency and take top 3
    return Object.entries(counts)
      .sort((a, b) => b[1] - a[1])
      .map(([item]) => item)
      .slice(0, 3);
  };

  const strengths = aggregateList(recentReports, 'strengths');
  const improvements = aggregateList(recentReports, 'improvements');

  // Cache the expensive LLM call for repeated dashboard visits within the same
  // session. Invalidates automatically when the underlying reports change.
  const cacheKey = `user:${userId}:${latestReport?.id ?? 0}:${meaningful.length}:${language}:${overallScore}`;
  let globalSummary;
  const cached = _gsCacheGet(cacheKey);
  if (cached !== undefined) {
    globalSummary = cached;
  } else {
    globalSummary = await generateGlobalSummary(meaningful, 'user', overallScore, language);
    _gsCacheSet(cacheKey, globalSummary);
  }

  return {
    averages: userComps,
    overallScore,
    // Localized component labels so the dashboard metric-bar captions match
    // the SAME language as the summary paragraph. `creativity` follows the
    // UI convention that the user-facing label for the `originality` KPI is
    // "Creativity" in English (Creatività / Créativité / Creatividad /
    // Kreativität elsewhere).
    labels: {
      criticalThinking: t.criticalThinking,
      creativity: t.creativity || t.originality,
      feasibility: t.feasibility,
      proactivity: t.proactivity,
      simplification: t.simplification,
      impact: t.impact
    },
    language,
    componentTrends,
    totalReports: meaningful.length,
    trend,
    lastUpdated: new Date().toLocaleString(),
    strengths,
    improvements,
    summary,
    globalSummary
  };
}

module.exports = { getUserCKPIMetrics, generateGlobalSummary };