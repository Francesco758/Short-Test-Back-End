'use strict';

/**
 * AI-assisted plan compiler.
 *
 * Two modes:
 *  - "enrich" (default): the deterministic parser produces a SANITIZED draft and
 *    the model only adds per-stage objectives/conditions and replaces
 *    tutor-directed meta questions. Structure, order and wording are preserved,
 *    so the tested sequence cannot be silently re-sequenced.
 *  - "direct" (opt-in): the model builds the plan directly from the original
 *    prompt, ignoring the heuristic stages entirely; the result is sanitized
 *    (empty stages dropped, duplicate post-search question removed, completion
 *    last, solution-before-feasibility prerequisite) and validated.
 *
 * Both modes are validated and fall back to the sanitized heuristic plan on any
 * failure. The admin reviews/edits/approves before the runtime uses the plan.
 */

const gpt = require('./gptService');
const {
  compileTestPlan,
  normalizePlan,
  ensureSolutionPrerequisite,
  validatePlan,
  isTutorDirectedQuestion
} = require('./testProtocol');

const PLAN_MODEL = process.env.TEST_PLAN_MODEL || null;

function compactDraft(plan) {
  return {
    language: plan.language,
    opening: plan.opening,
    closingFormula: plan.closingFormula,
    forbidsWeb: plan.forbidsWeb,
    forbidsImage: plan.forbidsImage,
    requiresAcceptance: plan.requiresAcceptance,
    stages: (plan.stages || []).map((s) => ({
      kind: s.kind,
      question: s.question || null,
      objective: s.objective || null,
      prose: !!s.prose,
      optional: !!s.optional,
      conditional: !!s.conditional,
      templateKey: s.templateKey || null,
      subQuestions: Array.isArray(s.subQuestions) ? s.subQuestions : []
    }))
  };
}

function buildEnrichMessages(systemPrompt, heuristicPlan) {
  const system = [
    'You ENRICH an existing draft plan for a short critical-thinking assessment. You do NOT restructure it.',
    'Return STRICT JSON only: no prose, no markdown, no comments.',
    'Rules:',
    '- Keep EXACTLY the same stages, in the same order, with the same kind. Do NOT add, remove, split, merge or reorder stages.',
    '- Keep each stage\'s participant-facing "question" EXACTLY as in the draft, UNLESS it is a tutor-directed instruction (for example "Ask the participant ...") or empty; in that case write the real participant question in the plan language.',
    '- Add a concise "objective" to every stage: what the participant must achieve there.',
    '- Add a "condition" only when a conditional step applies only in some cases.',
    '- Keep "optional", "conditional", "prose", "templateKey", "subQuestions" and "isOpening" from the draft.',
    '- Keep "opening", "closingFormula", "language", "forbidsWeb", "forbidsImage", "revisionAllowed", "imageWaiverAllowed" and "requiresAcceptance" from the draft.',
    'Required JSON shape (same as the draft):',
    '{"language":"it|en|fr|es|de","opening":"...","closingFormula":"...","forbidsWeb":false,"forbidsImage":false,"revisionAllowed":false,"imageWaiverAllowed":false,"requiresAcceptance":false,"stages":[{"kind":"question","question":"...","objective":"...","prose":false,"optional":false,"conditional":false,"condition":null,"templateKey":null,"subQuestions":[],"isOpening":false}]}'
  ].join(' ');

  const user = [
    'ADMIN PROMPT (source of truth for objectives and conditions):',
    '"""',
    String(systemPrompt || ''),
    '"""',
    '',
    'DRAFT PLAN TO ENRICH (keep its stages, order and questions):',
    JSON.stringify(compactDraft(heuristicPlan), null, 1),
    '',
    'Return the enriched plan JSON now.'
  ].join('\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user }
  ];
}

function buildDirectMessages(systemPrompt) {
  const system = [
    'You convert the ADMIN PROMPT of a short critical-thinking assessment into ONE structured, enforceable PLAN, directly from the prompt.',
    'Return STRICT JSON only: no prose, no markdown, no comments.',
    'Rules:',
    '- Create ONE stage per phase/section of the prompt (the prompt\'s own phases/headings), using that phase\'s main question. Put extra required asks of that phase in the stage\'s subQuestions array instead of creating additional stages.',
    '- Use the prompt\'s EXACT participant-facing wording verbatim for questions that are quoted or introduced by "ask"/"chiedi"; never paraphrase a mandated question.',
    '- Only create stages for steps the prompt explicitly defines as interview steps. Do NOT create stages for fallback instructions inside a phase or for extra clarifying questions mentioned only in passing.',
    '- Never emit a tutor-directed instruction as a question; turn it into the real participant question.',
    '- For a web phase: emit the pre-search question as its own "question" stage, then the "web" stage whose "question" is the AFTER-search question. Do not put the after-search question in subQuestions.',
    '- The runtime handles the visual accept/revise protocol itself: emit ONE image stage per visual, with the brief question as its "question". Do not emit stages for consent, acceptance, revision, "what to change" or waiver. For an optional scenario visual, set optional:true and put the offer/decline question in subQuestions.',
    '- Put every extra required ask the prompt mentions in that phase into the stage\'s subQuestions array, using the prompt\'s wording.',
    '- Whenever a stage has one or more subQuestions, set prose: true (the runtime derives checkpoints from subQuestions only when prose is true).',
    '- optional: true only for a step the prompt makes optional. conditional: true when the step applies only in some cases; explain it in "condition".',
    '- Order dependencies correctly: a solution comparison or feasibility/constraint step MUST come after a stage that asks for the participant\'s own idea/solution.',
    '- Exactly one completion stage, and it MUST be the LAST stage. Never put a question after completion.',
    '- Never duplicate the same question (in particular, no question stage right after a web stage with the same text).',
    '- Exactly one final question: the last question/web stage before completion.',
    '- opening / closingFormula: the verbatim strings the prompt mandates, else null. language: ISO code (it|en|fr|es|de).',
    '- forbidsWeb / forbidsImage: true when the prompt excludes web/image. revisionAllowed / imageWaiverAllowed / requiresAcceptance: as the prompt states.',
    'Required JSON shape:',
    '{"language":"it|en|fr|es|de","opening":"...","closingFormula":"...","forbidsWeb":false,"forbidsImage":false,"revisionAllowed":false,"imageWaiverAllowed":false,"requiresAcceptance":false,"stages":[{"kind":"question","question":"...","objective":"...","prose":false,"optional":false,"conditional":false,"condition":null,"templateKey":null,"subQuestions":[],"isOpening":false}]}'
  ].join(' ');

  const user = ['ADMIN PROMPT:', '"""', String(systemPrompt || ''), '"""', '', 'Return the plan JSON now.'].join('\n');
  return [
    { role: 'system', content: system },
    { role: 'user', content: user }
  ];
}

/**
 * Merge the model's enrichment onto the sanitized deterministic draft. Structure,
 * order and wording are preserved; only objectives, condition text and a
 * meta-question replacement are taken from the model.
 */
function mergeAIEnrichment(heuristic, aiRaw) {
  const aiStages = Array.isArray(aiRaw && aiRaw.stages) ? aiRaw.stages : [];
  const stages = (heuristic.stages || []).map((s, i) => {
    const a = aiStages[i] && aiStages[i].kind === s.kind ? aiStages[i] : null;
    if (!a) return { ...s };
    const out = { ...s };
    if (typeof a.objective === 'string' && a.objective.trim()) out.objective = a.objective.trim();
    if (typeof a.condition === 'string' && a.condition.trim()) out.condition = a.condition.trim();
    if (s.question && String(s.question).trim() && isTutorDirectedQuestion(s.question) &&
        typeof a.question === 'string' && a.question.trim()) {
      out.question = a.question.trim();
    }
    return out;
  });
  return {
    ...heuristic,
    opening: heuristic.opening || (aiRaw && aiRaw.opening) || null,
    closingFormula: heuristic.closingFormula || (aiRaw && aiRaw.closingFormula) || null,
    language: heuristic.language || (aiRaw && aiRaw.language) || 'en',
    stages
  };
}

async function callModel(messages, context) {
  const raw = await gpt.evaluateAnswer({
    model: PLAN_MODEL,
    messages,
    temperature: 0,
    max_tokens: 3500,
    context
  });
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.stages) || raw.stages.length === 0) {
    throw new Error('AI compiler returned no stages');
  }
  return raw;
}

function applyDirectEditorial(raw, heuristic) {
  return {
    ...raw,
    opening: raw.opening || heuristic.opening || null,
    closingFormula: raw.closingFormula || heuristic.closingFormula || null,
    language: raw.language || heuristic.language || 'en',
    forbidsWeb: raw.forbidsWeb != null ? !!raw.forbidsWeb : heuristic.forbidsWeb,
    forbidsImage: raw.forbidsImage != null ? !!raw.forbidsImage : heuristic.forbidsImage,
    revisionAllowed: raw.revisionAllowed != null ? !!raw.revisionAllowed : heuristic.revisionAllowed,
    imageWaiverAllowed: raw.imageWaiverAllowed != null ? !!raw.imageWaiverAllowed : heuristic.imageWaiverAllowed,
    requiresAcceptance: raw.requiresAcceptance != null ? !!raw.requiresAcceptance : heuristic.requiresAcceptance
  };
}

/**
 * Compile a prompt with the model, sanitized and validated. Always resolves; on
 * any failure it returns the sanitized heuristic plan (fallback=true).
 *
 * @param {string} systemPrompt
 * @param {{mode?:'enrich'|'direct'}} context
 * @returns {{plan:object, validation:object, source:'ai'|'heuristic', mode:string, fallback?:boolean}}
 */
async function compilePlanWithAI(systemPrompt, context = {}) {
  const heuristic = compileTestPlan(systemPrompt);
  const mode = context.mode === 'direct' ? 'direct' : 'enrich';
  const prompt = String(systemPrompt || '').trim();
  if (!prompt) return { plan: heuristic, validation: heuristic.validation, source: 'heuristic', mode, fallback: true };

  try {
    const messages = mode === 'direct'
      ? buildDirectMessages(systemPrompt)
      : buildEnrichMessages(systemPrompt, heuristic);
    const raw = await callModel(messages, context);

    const merged = mode === 'direct'
      ? applyDirectEditorial(raw, heuristic)
      : mergeAIEnrichment(heuristic, raw);

    merged.stages = ensureSolutionPrerequisite(merged.stages, merged.language);
    const plan = normalizePlan(merged, { prompt: systemPrompt });
    const validation = validatePlan(plan);
    if (!validation.ok) {
      return {
        plan: heuristic,
        validation: heuristic.validation,
        source: 'heuristic',
        mode,
        fallback: true,
        aiValidation: validation
      };
    }
    return { plan, validation, source: 'ai', mode, heuristicValidation: heuristic.validation };
  } catch (err) {
    return {
      plan: heuristic,
      validation: heuristic.validation,
      source: 'heuristic',
      mode,
      fallback: true,
      error: err && err.message
    };
  }
}

module.exports = { compilePlanWithAI };