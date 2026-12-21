'use strict';

/**
 * Test supervisor (the "net" layer).
 *
 * A single, cheap LLM review of the tutor's DRAFT reply against the admin
 * prompt and the compiled plan. It is deliberately NOT a second driver:
 *   - it never calls tools;
 *   - it never decides completion;
 *   - it can only flag concrete violations and propose a minimal text fix.
 *
 * The deterministic orchestrator (protocol plan, stage cursor, acceptance and
 * completion gates) remains authoritative. The supervisor fails OPEN: any
 * timeout, API error or malformed answer leaves the draft untouched.
 *
 * Enabled by default; set TEST_SUPERVISOR_ENABLED=false to disable it.
 * Model can be overridden with TEST_SUPERVISOR_MODEL.
 */

const gpt = require('./gptService');

const SUPERVISOR_ENABLED = String(process.env.TEST_SUPERVISOR_ENABLED || 'true').toLowerCase() !== 'false';
const SUPERVISOR_MODEL = process.env.TEST_SUPERVISOR_MODEL || null;

const metrics = {
  reviews: 0,
  violations: 0,
  corrected: 0,
  failed: 0,
  noCorrection: 0,
  completionAudits: 0,
  completionBlocked: 0
};

function supervisorEnabled() {
  return SUPERVISOR_ENABLED;
}

function buildSupervisorMessages({ language, prompt, plan, transcript, draftReply, dueStage, answerStage, answerText }) {
  const planSummary = (plan.stages || [])
    .map((s, i) => `${i + 1}. ${s.kind}${s.optional ? ' (optional)' : ''}${s.conditional ? ' (conditional)' : ''}: ${s.question || '(no question)'}`)
    .join('\n');

  const system = [
    'You are a strict supervisor for a short critical-thinking assessment.',
    'You do NOT talk to the participant. You audit BOTH the TUTOR DRAFT and the PARTICIPANT\'S LATEST MESSAGE.',
    'PART A — audit the TUTOR DRAFT against the admin test prompt and the ordered plan. Flag ONLY concrete violations:',
    '(a) a required stage or question skipped, or asked out of order;',
    '(b) more than one question in the reply;',
    '(c) a question that is not the mandated wording when the plan marks it verbatim;',
    '(d) inventing a tool or step the prompt does not define;',
    '(e) declaring completion before every stage is consumed;',
    '(f) a feasibility/constraint question or a solution-comparison question asked while the participant has NOT yet proposed any concrete solution — flag the missing prerequisite; the correctedReply must ask for the participant\'s concrete solution first, not the later feasibility/comparison question.',
    'PART B — judge whether the PARTICIPANT\'S ANSWER TO JUDGE meets the OBJECTIVE of the ANSWER STAGE. Treat that field as the participant\'s cumulative answer to the question, even when it spans several messages.',
    'Set "answerOk": false when the message does not achieve that question\'s objective: it is off-topic, vague, circular, a placeholder, a bare restatement of the tutor, or it omits the concrete content the question asks for (for example the who/where/when/what-feedback the question requires).',
    'If the question asks for SPECIFIC content — a number/estimate/cost, a named person or channel, a date or deadline, a concrete action, a real example/episode, or a choice — a general opinion, a feeling, or a restatement is NOT enough: set "answerOk": false.',
    'Example: for "initial estimate of cost, time and benefit, and which cost item is most uncertain", an answer like "I think the savings make it worthwhile; staff are stretched" is answerOk=false (no estimate, no uncertain item).',
    'Set "answerOk": true when the CUMULATIVE answer substantively addresses the objective using the participant\'s own concrete reasoning. Be lenient about length and phrasing, but strict about whether the required content is actually present.',
    'Also set "answerKind" (PART B): "off-topic" when the message does not address the ANSWER STAGE subject at all (unrelated or fictional); "incomplete" when it addresses the subject but omits required content; "ok" when "answerOk" is true.',
    'Examples for "answerKind": an answer about unrelated things (e.g. "I don\'t like the colour of the form and the office is noisy") to a question asking for a concrete idea is "off-topic"; an answer that gives the behaviour to measure but not the threshold asked by the question is "incomplete".',
    'Also set "dueAlreadyMet": true ONLY when the DUE STAGE is a main question stage and the participant has ALREADY fully met its objective earlier in the conversation (for example they proactively provided everything the DUE STAGE asks for), so that question does not need to be asked again; otherwise false. Never set it for image consent, image brief, web search, or sub-question steps.',
    'Be conservative on PART A: if unsure, treat the draft as acceptable.',
    'Return STRICT JSON only, no prose:',
    '{"ok":true|false,"answerOk":true|false,"answerKind":"ok"|"incomplete"|"off-topic","dueAlreadyMet":true|false,"violations":["..."],"answerIssue":"...","correctedReply":"..."}',
    'When "ok" is true the draft has no violation; when false, "correctedReply" MUST be a minimal rewrite of the draft that fixes only the listed violations, keeps the same language, asks at most ONE question, adds no tools, and ends with the DUE question when one is provided.',
    'When "answerOk" is false, "correctedReply" MUST NOT advance to another stage: in the conversation language, acknowledge what the participant ALREADY supplied and ask ONE focused question for ONLY the part still missing. Do NOT repeat the whole ANSWER STAGE question verbatim when they already answered part of it. If they supplied none of the required content, re-ask the ANSWER STAGE question verbatim.',
    'If the participant\'s answer already contains concrete specifics the question asked for (a number, amount, cost, date, weekday, named person or channel), it is PARTIAL: acknowledge exactly those and ask ONLY for the missing part — NEVER re-ask the whole ANSWER STAGE question verbatim.',
    'When both apply, the "answerOk":false instruction wins (do not advance).',
    'When PART B is answerOk=false you MUST always provide "correctedReply" (even if PART A is ok); this overrides the ok-true rule.',
    'When "answerOk" is true and "ok" is true, "correctedReply" MUST be "".'
  ].join(' ');

  const user = [
    `LANGUAGE: ${language || 'it'}`,
    `ORDERED PLAN:\n${planSummary || '(none)'}`,
    `DUE STAGE (the next question the draft should ask): ${dueStage ? `${dueStage.order + 1} — ${dueStage.question}` : 'none'}`,
    `ANSWER STAGE (the question the participant is answering): ${answerStage ? `${answerStage.order + 1} — ${answerStage.question}` : 'none'}`,
    `PARTICIPANT ANSWER TO JUDGE (cumulative for the answer stage; if empty use the last participant line of the transcript):\n${answerText || '(none)'}`,
    `MANDATED QUESTIONS:\n${(plan.mandatedQuestions || []).map((q) => `- ${q}`).join('\n') || '(none)'}`,
    `FINAL QUESTION: ${plan.finalQuestion || '(none)'}`,
    `TOOL BUDGET: web=${plan.webBudget ?? 0} image=${plan.imageBudget ?? 0} imageCap=${plan.imageGenerationCap ?? 0}`,
    `ADMIN PROMPT (for intent only):\n${String(prompt || '').slice(0, 4000)}`,
    `TRANSCRIPT:\n${transcript || '(empty)'}`,
    `DRAFT TUTOR REPLY:\n${draftReply || ''}`
  ].join('\n\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user }
  ];
}

/**
 * Review a draft reply. Always resolves; never throws.
 * @returns {{ok:boolean, violations:string[], correctedReply:string, skipped?:boolean, failed?:boolean}}
 */
async function reviewReply(opts = {}) {
  if (!SUPERVISOR_ENABLED) {
    return { ok: true, answerOk: true, violations: [], correctedReply: '', skipped: true };
  }
  if ((!opts.draftReply || !String(opts.draftReply).trim()) &&
      (!opts.answerText || !String(opts.answerText).trim())) {
    return { ok: true, answerOk: true, violations: [], correctedReply: '', skipped: true };
  }
  metrics.reviews += 1;
  try {
    const messages = buildSupervisorMessages(opts);
    const out = await gpt.evaluateAnswer({
      model: SUPERVISOR_MODEL,
      messages,
      temperature: 0,
      max_tokens: 700,
      context: opts.context
    });
    const violations = Array.isArray(out && out.violations)
      ? out.violations.map((v) => String(v || '').trim()).filter(Boolean)
      : [];
    // PART B: did the participant's latest message actually meet the objective
    // of the question it was answering? When it did not, the draft must not
    // advance, so we treat the draft as not acceptable and keep the guidance.
    const answerOk = !(out && out.answerOk === false);
    const answerIssue = typeof (out && out.answerIssue) === 'string' ? out.answerIssue.trim() : '';
    const answerKind = typeof (out && out.answerKind) === 'string' ? out.answerKind.trim().toLowerCase() : '';
    const dueAlreadyMet = !!(out && out.dueAlreadyMet === true);
    let ok = !(out && out.ok === false) && violations.length === 0;
    let correctedReply = typeof (out && out.correctedReply) === 'string' ? out.correctedReply.trim() : '';
    if (answerOk === false) ok = false;
    if (ok) correctedReply = '';

    if (!ok) {
      metrics.violations += 1;
      if (correctedReply) metrics.corrected += 1;
      else metrics.noCorrection += 1;
    }
    if (answerOk === false) metrics.answerRejected = (metrics.answerRejected || 0) + 1;
    return { ok, violations, correctedReply, answerOk, answerIssue, answerKind, dueAlreadyMet };
  } catch (err) {
    metrics.failed += 1;
    return { ok: true, answerOk: true, violations: [], correctedReply: '', failed: true, error: err && err.message };
  }
}

/**
 * Completion audit (the safety net for prose-described stages).
 *
 * Some prompts describe stages in prose ("ask for a recent concrete episode",
 * "ask which people must approve") rather than as exact questions. Those stages
 * have no deterministic checkpoint, so the model can skip them. Before the test
 * is allowed to end, this audit checks the transcript against the prompt's
 * COMPLETION requirements and returns the first missing item as a question.
 *
 * Fails OPEN (complete=true) on any API/parse error so a transient failure never
 * locks a participant out; the deterministic gate still applies.
 */
async function auditCompletion({ prompt, plan, transcript, language, stages, context } = {}) {
  if (!SUPERVISOR_ENABLED) {
    return { complete: true, missing: [], nextQuestion: '', skipped: true };
  }
  // Only the prose-described stages are audited. Exact questions, tools, image
  // acceptance and the final action are already enforced deterministically.
  const proseStages = (Array.isArray(stages) ? stages : [])
    .filter((s) => s && s.question)
    .map((s, i) => ({
      index: i + 1,
      label: s.stageLabel || s.templateKey || 'stage',
      prompt: s.question,
      subs: Array.isArray(s.subQuestions) ? s.subQuestions.filter(Boolean).slice(0, 4) : []
    }));
  if (!proseStages.length) {
    return { complete: true, missing: [], nextQuestion: '', skipped: true };
  }

  metrics.completionAudits += 1;
  try {
    const stageList = proseStages
      .map((s) => `${s.index}. ${s.label} — expected question: "${s.prompt}"` +
        (s.subs.length ? `\n   also required when applicable: ${s.subs.map((q) => `"${q}"`).join('; ')}` : ''))
      .join('\n');
    const messages = [
      {
        role: 'system',
        content: [
          'You check whether a short list of NARRATIVE stages is present in an assessment transcript.',
          'For each MAIN stage, mark it satisfied if the participant gave substantive content addressing it; paraphrase is fine.',
          'For each listed SUB-QUESTION, require that the tutor explicitly asked it (in any language or wording) and the participant answered it.',
          'If a listed sub-question was never asked, mark complete=false and return it as the next question; do not infer that it was covered.',
          'Ignore a sub-question only when its stated condition did not occur (e.g. "if the evidence is missing" when it was not).',
          'Mark complete=false if a stage has NO participant content at all, or a required sub-question was never asked/answered.',
          'Do NOT flag wording, reasons, the completion confirmation mechanics, or anything not in the list.',
          'Be lenient about the wording of main-stage questions, but strict about whether each listed sub-question was actually asked and answered.',
          'Respond with a SINGLE JSON object and nothing else: {"complete":true|false,"missing":["..."],"nextQuestion":"..."}',
          'When complete=false, nextQuestion must be ONE question in the conversation language asking for the first missing stage or sub-question.',
          'When complete=true, nextQuestion must be "".'
        ].join(' ')
      },
      {
        role: 'user',
        content: `LANGUAGE: ${language || 'en'}\n\nSTAGES TO CHECK:\n${stageList}\n\nTRANSCRIPT:\n${transcript || '(empty)'}`
      }
    ];
    const out = await gpt.evaluateAnswer({
      model: SUPERVISOR_MODEL,
      messages,
      temperature: 0,
      max_tokens: 1200,
      context
    });
    const missing = Array.isArray(out && out.missing)
      ? out.missing.map((m) => String(m || '').trim()).filter(Boolean)
      : [];
    const nextQuestion = typeof (out && out.nextQuestion) === 'string' ? out.nextQuestion.trim() : '';
    const complete = !(out && out.complete === false) && missing.length === 0;
    if (!complete) metrics.completionBlocked += 1;
    return { complete, missing, nextQuestion };
  } catch (err) {
    metrics.failed += 1;
    return { complete: true, missing: [], nextQuestion: '', failed: true, error: err && err.message };
  }
}

/**
 * Whether the participant's LAST message genuinely answers the FINAL question's
 * objective, as opposed to a clarification request or a vague intention.
 *
 * The deterministic gate accepts any substantive-sounding message (see
 * `isSubstantiveFinalAnswer`), so a clarification ("where do I find it?") or a
 * vague intention ("I'll talk to someone and see how it goes") used to close the
 * assessment. This asks the AI to judge the answer against the final question,
 * which the rule cannot do. Fails OPEN (ok=true) on any API/parse error so a
 * transient failure never locks a participant out; the deterministic gate still
 * applies.
 *
 * @returns {{ok:boolean, reason:string, skipped?:boolean, failed?:boolean}}
 */
async function auditFinalAnswer({ finalQuestion, participantMessage, language, context } = {}) {
  if (!SUPERVISOR_ENABLED) {
    return { ok: true, reason: 'disabled', skipped: true };
  }
  const question = String(finalQuestion || '').trim();
  const answer = String(participantMessage || '').trim();
  if (!question || !answer) {
    return { ok: true, reason: 'no-final-turn', skipped: true };
  }

  metrics.finalAnswerAudits = (metrics.finalAnswerAudits || 0) + 1;
  try {
    const messages = [
      {
        role: 'system',
        content: [
          'You judge whether a participant\'s LAST message truly ANSWERS the FINAL question of a short critical-thinking assessment, meeting the objective of that question.',
          'Return ok=false when the message is:',
          '- a clarification, meta or process question (e.g. "what do you mean?", "where do I find it?", "should I do X or Y first?") instead of an answer;',
          '- vague, evasive or incomplete for the question\'s objective (e.g. "I will talk to someone and see how it goes" when the question asks for a concrete next action with whom/which channel, by when, and the feedback or decision criterion);',
          '- a deferral ("I will think about it", "maybe", "we will see").',
          'Return ok=true ONLY when the message substantively answers the final question\'s objective with concrete content (an action and, where the question asks for them, the who/channel, the timing and the feedback/criterion).',
          'Be strict about non-answers, process questions and vague intentions; be lenient about phrasing and brevity — a concrete short answer is ok=true.',
          'Respond with a SINGLE JSON object and nothing else: {"ok":true|false,"reason":"short reason"}'
        ].join(' ')
      },
      {
        role: 'user',
        content: `LANGUAGE: ${language || 'en'}\n\nFINAL QUESTION:\n"${question}"\n\nPARTICIPANT'S LAST MESSAGE:\n"${answer}"`
      }
    ];
    const out = await gpt.evaluateAnswer({
      model: SUPERVISOR_MODEL,
      messages,
      temperature: 0,
      max_tokens: 400,
      context
    });
    const ok = !(out && out.ok === false);
    const reason = typeof (out && out.reason) === 'string' ? out.reason.trim() : '';
    if (!ok) metrics.finalAnswerBlocked = (metrics.finalAnswerBlocked || 0) + 1;
    return { ok, reason };
  } catch (err) {
    metrics.failed += 1;
    return { ok: true, reason: '', failed: true, error: err && err.message };
  }
}

function getSupervisorMetrics() {
  return { enabled: SUPERVISOR_ENABLED, ...metrics };
}

module.exports = {
  supervisorEnabled,
  buildSupervisorMessages,
  reviewReply,
  auditCompletion,
  auditFinalAnswer,
  getSupervisorMetrics
};