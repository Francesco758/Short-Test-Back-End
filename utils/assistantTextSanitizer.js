/**
 * Assistant text sanitizer (used by the conversation service both on WRITE,
 * before a GPT reply is persisted, and on READ, when replaying historic
 * messages back to the participant UI).
 *
 * Strips four classes of model-emitted artifacts that must never reach the
 * participant:
 *   1. Fenced code blocks (```json ... ``` etc.) whose body looks like the
 *      internal evaluation payload — this was leaking KPI scores directly
 *      into the chat as raw JSON.
 *   2. Bare inline JSON objects mirroring the evaluator shape.
 *   3. Markdown links/images whose target is a `data:` URI, an "omitted"
 *      placeholder, or empty. The actual media is rendered separately via
 *      the message's `components`, so these were broken self-links pointing
 *      at the current page anyway.
 *
 * It deliberately does NOT strip the completion formula. Admin-authored
 * system prompts can mandate an exact closing sentence (the seeded shorTests
 * require "You have completed the shorTest. Your results have been recorded.
 * This test is now complete."), and the previous rule removed it from the
 * participant's view even though the prompt required it — a real
 * spec/implementation conflict reported in QA. Removing a closing formula is
 * now the model's job (the prompt forbids it before the end), never ours.
 *
 * The function is intentionally idempotent (running it on an already-clean
 * string is a no-op), so it can safely be applied at both write time and
 * read time.
 *
 * IMPORTANT: run this AFTER completion-keyword detection so that removing
 * "this test is now complete." does not disable the keyword_fallback path.
 */

const EVAL_JSON_KEYS = [
  '"simplification"',
  '"criticalThinking"',
  '"feasibility"',
  '"proactivity"',
  '"originality"',
  '"overallScore"',
  '"problem_key"',
  '"solution_key"',
  '"closureEvidence"'
];

function looksLikeEvaluationJson(body) {
  const lower = String(body || '').toLowerCase();
  return EVAL_JSON_KEYS.some(k => lower.includes(k.toLowerCase()));
}

// Collapse a reply whose ENTIRE body was emitted twice back-to-back with no
// separator (a streamed-chunk append/retry glitch: "<paragraph><paragraph>").
// Only acts on an EXACT character-level doubling, so legitimate content is never
// touched. Idempotent: running it on already-clean text is a no-op.
function collapseExactDoubling(text) {
  const n = text.length;
  if (n >= 40 && n % 2 === 0) {
    const half = n / 2;
    if (text.slice(0, half) === text.slice(half)) return text.slice(0, half);
  }
  return text;
}

// Drop a sentence that is an immediate, whitespace/case-insensitive repeat of
// the previous one (catches "...soglia?...soglia?" partial doubling). Guarded by
// a minimum length so short legitimate repetitions ("Sì. Sì.") are preserved.
function collapseConsecutiveDuplicateSentences(text) {
  const parts = text.match(/[^.!?\n]+[.!?\n]*|\n+/g);
  if (!parts || parts.length < 2) return text;
  const norm = (s) => String(s).replace(/\s+/g, ' ').trim().toLowerCase();
  const kept = [];
  for (const p of parts) {
    const prev = kept.length ? norm(kept[kept.length - 1]) : null;
    if (p.trim().length >= 40 && norm(p) === prev) continue;
    kept.push(p);
  }
  return kept.join('');
}

function sanitizeAssistantText(text) {
  if (typeof text !== 'string' || text.length === 0) return text;
  let out = text;

  // (1) Fenced ```json ... ``` or ``` ... ``` blocks whose body looks like
  //     the evaluator payload. Preserve unrelated code fences (rare but
  //     possible in non-assessment prompts).
  out = out.replace(/```(?:[a-zA-Z0-9_+-]*)?\s*([\s\S]*?)```/g, (full, body) => {
    return looksLikeEvaluationJson(body) ? '' : full;
  });

  // (2) Bare inline objects containing evaluator keys. Non-greedy, one level
  //     deep only, so we won't touch nested real content.
  out = out.replace(
    /\{[^{}]*"(?:overallScore|simplification|criticalThinking|feasibility|proactivity|originality|problem_key|solution_key|closureEvidence)"[^{}]*\}/gi,
    ''
  );

  // (3) Markdown images / <img> tags and external image URLs. The actual media
  //     is rendered from the message `components`, so ANY image reference the
  //     model leaves in the text is redundant. Worse, models often embed an
  //     external host (e.g. an OpenAI DALL·E blob URL) while the stored
  //     component is a `data:` URI, so the leftover text reference renders as a
  //     broken CORS/expired duplicate image next to the correct inline one.
  //     Strip every image reference in text regardless of its target.
  out = out.replace(/!\[[^\]]*\]\([^)]*\)/gi, '');            // markdown images (any target)
  out = out.replace(/<img\b[^>]*>/gi, '');                     // raw <img> tags
  out = out.replace(/https?:\/\/[^\s)\]"']*(?:oaidalleapiprodscus\.blob\.core\.windows\.net|dalle|\.fs1\.openai|\.(?:png|jpe?g|gif|webp|svg|bmp))(?:\?[^\s)\]"']*)?/gi, '');
  // Non-image markdown links whose target is empty/data/omitted: keep the text.
  out = out.replace(/\[([^\]]+)\]\(\s*(?:data:[^)\s]*|[^)]*omitted[^)]*|)\s*\)/gi, '$1');

  // (4) Completion boilerplate is intentionally preserved: an admin-authored
  //     system prompt may require an exact closing formula and the participant
  //     must see it. See the header note.

  // (4b) Instruction leakage. Models occasionally echo fragments of their own
  //     system instructions into the participant-facing reply (e.g. "Mark
  //     eventual assumptions. One question focused.", "Wait for the answer.",
  //     "Do not insert a generic question"). These are never tutor content, so
  //     they are removed wherever they appear.
  out = out.replace(/\s*(?:one|1)\s+(?:short\s+)?(?:focused\s+)?question(?:\s+per\s+turn)?\.?/gi, '');
  out = out.replace(/\s*mark\s+[^.!?\n]{0,30}assumptions?\.?/gi, '');
  out = out.replace(/\s*wait\s+for\s+the\s+(?:participant'?s\s+)?(?:answer|response)[.!]?/gi, '');
  out = out.replace(/\s*do\s+not\s+(?:insert|repeat|use|ask|include|add|paraphrase|translate)\b[^.!?\n]{0,90}[.!]?/gi, '');
  out = out.replace(/\s*(?:keep|follow)\s+(?:phase names|the sequence|tool handling)\b[^.!?\n]{0,60}[.!]?/gi, '');
  out = out.replace(/\s*never\s+(?:treat|announce)\b[^.!?\n]{0,90}[.!]?/gi, '');

  // (5) Collapse streamed doubling (whole-body repeat or adjacent duplicate
  //     sentence). Runs last so it only sees already-sanitized text, and it is
  //     idempotent so historic clean messages are unaffected.
  out = collapseExactDoubling(out);
  out = collapseConsecutiveDuplicateSentences(out);

  // Collapse triple+ blank lines and stray double spaces introduced by removals.
  out = out.replace(/[ \t]{2,}/g, ' ');
  out = out.replace(/\n{3,}/g, '\n\n').trim();
  return out;
}

module.exports = { sanitizeAssistantText, looksLikeEvaluationJson };
