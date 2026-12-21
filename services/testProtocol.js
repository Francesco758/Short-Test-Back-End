'use strict';

const { detectLanguageOrDefault } = require('../utils/language');

/**
 * Prompt-driven protocol engine.
 *
 * Turns ANY admin-authored test prompt into an ordered list of stages the
 * conversation must follow, plus the exact strings the prompt mandates
 * (opening line, per-stage question, closing formula) and the tool budget
 * (how many web searches and how many images the prompt actually defines).
 *
 * This is deliberately NOT test-specific: it reads the prompt text with the
 * same generic heuristics an admin would expect (headings, quoted questions,
 * "after the search" paragraphs, generate/consent wording). If a prompt has no
 * recognisable structure, the engine reports an empty plan and callers fall
 * back to the previous free-form behaviour.
 */

const fold = (s) =>
  String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

const INTERROGATIVE_RE = /\b(quale|quali|qual|come|cosa|perch[eé]|chi|quando|quanto|which|what|how|why|who|when|where|combien|quel|quelle|comment|pourquoi|c[oó]mo|qu[eé]|welche|wie|warum)\b/i;

/**
 * Sentence splitting that ignores terminators inside a quotation. A quoted
 * caption ("Caption: \u201cCould one shared record reduce duplicate work?\u201d") must not be
 * read as a sentence boundary: the naive `?`-based split cut a tutor reply down
 * to a dangling fragment starting with a stray `\u201d` (tester run: Elisa QA
 * Split Retest, Test C, brief turn). Terminators outside quotes behave exactly
 * like the previous regex (`\n` ends a token; runs of `.!?` stay together).
 */
function splitSentences(text) {
  const s = String(text || '');
  const out = [];
  let buf = '';
  let close = null; // closing quote char for the open quote, if any
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    buf += ch;
    if (ch === '\u201c' || ch === '\u00ab') { close = ch === '\u201c' ? '\u201d' : '\u00bb'; continue; }
    if (close && ch === close) { close = null; continue; }
    if (ch === '"') { close = close === '"' ? null : '"'; continue; }
    if (close) continue; // inside a quotation: no sentence boundary here
    if (ch === '\n') { out.push(buf); buf = ''; continue; }
    if (ch === '.' || ch === '!' || ch === '?') {
      while (i + 1 < s.length && '.!?'.includes(s[i + 1])) { i++; buf += s[i]; }
      out.push(buf);
      buf = '';
    }
  }
  if (buf) out.push(buf);
  return out;
}

// A paragraph instructs a search only with an explicit search verb.
const SEARCH_ACTION_RE = /(web[\s_-]?search|\bthen\s+search\b|\bsearch\s+(?:and|for|the|this|that|up\s+to|publicly|public|online|using)\b|\bresearch\s+(?:that|the|this|using|its|them|and)\b|\blook\s+up\b|\bbrowse\b|\bcheck\s+(?:in\s+)?public\s+sources\b|\bcerca(?:re|te|r[oà]|ndo)?\s+(?:sul|nel|con|una|le|i|il|tra|dei|delle|fonti|online|dopo|prima|quest)\b|\bfai\s+una\s+ricerca\b|\bricerca\s+(?:sul|sulle|sui|nelle|nei|con|delle|dei|fonti|una|le|online)\b|\bverifica\s+(?:nelle|sulle|con|le)\s+fonti\b|\brecherche[rz]?\b|\brecherchez\b|\bbuscar\b|\bbusque\b|\bsuche\b|\bsuchen\b)/i;
const AFTER_SEARCH_HEADING_RE = /^(?:[^\s.]+[\s.]+){0,2}(?:after|dopo|apres|despues|nach|tras)\b/i;
const TOOL_POLICY_HEADING_RE = /^(?:tool|tools|tool handling|tool use|strumenti|uso degli strumenti|gestione strumenti|dopo gli strumenti|image protocol|protocol for each image|revisione del visual)\b/i;
// A conversation-policy block ("CONVERSAZIONE. Risposte brevi... poi chiedi come
// la applicherebbe") is internal guidance, not a stage of the interview. Left in
// the parse, its fallback instruction became a real question BEFORE the opening
// and the participant's first message was judged against it (tester run 1616).
const CONVERSATION_POLICY_HEADING_RE = /^(?:conversazione|conversation|dialogo|dialog|stile|style|tono|tone)\b/i;
const SEARCH_FORBIDDEN_RE = /(do not use (?:the )?(?:web|web[_ ]?search)|no web search|without (?:a )?web search|never (?:use|call) web[_ ]?search|non usare (?:la ricerca|il web|la ricerca web)|senza ricerca web|niente ricerca web|text-only control)/i;

// An image step is a paragraph that actually asks to produce a visual.
const IMAGE_GENERATE_RE = /(generate_image|genera(?:re|te)?\s+(?:una\s+|un'|un\s+)?immagine|generate\s+(?:a|an|one|new)\s+(?:new\s+)?(?:image|visual)|genera\s+(?:una\s+)?(?:sola\s+)?volta|generate\s+one\s+image|generate\s+a\s+new\s+visual|proponi\s+un\s+visual|propose\s+a\s+visual|produce\s+a\s+[^.]*\bvisual\b|concept\s+diagram)/i;
const IMAGE_HEADING_RE = /\b(image|visual|immagine|grafico|chart|postcard|cartolina)\b/i;
const IMAGE_SKIP_HEADING_RE = /(tool|protocol|revision|review|accept|accett|verify the visual|verifica del visual)/i;
// Headings that TALK ABOUT the image but are the NEXT question stage
// ("VALIDATION AFTER THE IMAGE", "AFTER IMAGE ACCEPTANCE", "DOPO IL VISUAL").
// "PROPOSAL AND VALIDATION VISUAL" is a real image stage, so the pattern must
// require the "after/dopo" relationship (or "image acceptance"), not merely the
// words validation+visual.
const IMAGE_FOLLOWUP_HEADING_RE = /(?:\bafter\b|\bdopo\b)[^\n]{0,40}\b(?:image|visual|immagine)\b|\b(?:image|visual|immagine)\b[^\n]{0,30}\b(?:acceptance|accettazione)\b/i;
const IMAGE_FORBIDDEN_RE = /(do not use (?:web search, )?(?:image|images|image generation)|no image|text-only control|senza immagini|non usare (?:la )?(?:generazione di )?immagin|niente immagini|non riprodurre immagini)/i;

// A completion/closing heading closes the test. "FINAL ACTION" / "azione finale"
// is a QUESTION stage (it must ask the next step), so it is explicitly excluded.
const COMPLETION_HEADING_RE = /^(?:\d+[.)]\s*)?(?:completion|closing|chiusura|conclusione|completamento|final(?!\s+action)|finale)\b/i;

/**
 * Extracts a usable question from a paragraph, preferring the prompt's quoted
 * wording, then the last "?" sentence, then an "ask/chiedi ..." clause.
 * Returns { question, quoted, instructed }.
 *
 * `instructed` marks questions the admin is explicitly telling the tutor to
 * ASK (quoted, or introduced by "ask/chiedi"). Incidental question sentences
 * inside a stage description are `instructed: false` — those are often internal
 * notes ("What activity is most affected, then ask for an episode?") and must
 * never be forced on the participant.
 */
function extractQuestion(block) {
  const text = String(block || '');
  if (!text.trim()) return { question: null, quoted: false, instructed: false };

  const quoted = /(?:^|[\s(:«"'])[«"']([^«»"']{10,300}\?)\s*[»"']/g;
  for (const m of text.matchAll(quoted)) {
    const q = normalizeQuestion(m[1]);
    if (q) return { question: q, quoted: true, instructed: true };
  }

  const sentences = text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
  const questions = sentences.filter((s) => s.endsWith('?'));
  for (let i = questions.length - 1; i >= 0; i--) {
    const q = normalizeQuestion(questions[i]);
    if (q) return { question: q, quoted: false, instructed: false };
  }

  const askRe = /\b(?:chiedi|ask)\b\s*:?\s*([^.!?;\n]{15,240})/gi;
  for (const m of text.matchAll(askRe)) {
    const clause = m[1];
    if (!INTERROGATIVE_RE.test(clause)) continue;
    const q = normalizeQuestion(clause);
    if (q) return { question: q, quoted: false, instructed: true };
  }
  return { question: null, quoted: false, instructed: false };
}

// Meta-instruction markers that make an extracted question an internal note
// rather than something to read to the participant ("... then ask for an
// episode?", "... them what they would try?", "... to the participant ...").
const META_QUESTION_RE = /(\bthen ask\b|\band ask\b|\bor ask\b|\bask (?:for|them|the participant|whether|if|confirmation)\b|\bthem what\b|\bwhat they would\b|\bthe participant\b|\bpartecipante\b|\bfor an episode\b|\bwhether the focus\b)/i;

function looksParticipantFacing(question) {
  const s = String(question || '').trim();
  if (!s) return false;
  return !META_QUESTION_RE.test(s);
}

// A question that is really an instruction TO the tutor ("Al partecipante quale
// domanda deve chiarire...", "To the participant ask ...", "then ask the
// participant ..."). This is narrower than looksParticipantFacing on purpose:
// descriptive first questions such as "What concrete problem the participant
// wants to address, for whom, and their first idea?" ARE participant-facing and
// must be kept (tests 21/22/23).
function isTutorDirectedQuestion(question) {
  const s = String(question || '').trim();
  if (!s) return false;
  if (/^(?:al|alla|allo|ai|agli|alle|to the|for the|ask the|chiedi al|chiedi alla|chiedi allo|chiedi ai)\s+(?:partecipante|participant)\b/i.test(s)) return true;
  if (/\b(?:chiedi al partecipante|ask the participant)\b/i.test(s)) return true;
  return false;
}

// Neutral, localized captions for generated visuals. They tell the participant
// WHICH visual they are looking at, so an accepted optional scenario image is
// never mistaken for the later required proposal visual (tester run 2359 read
// the required visual as a repeat of the accepted postcard).
const IMAGE_STAGE_LABELS = {
  optional: {
    en: 'Hypothetical scenario (optional)',
    it: 'Scenario ipotetico (facoltativo)',
    fr: 'Scénario hypothétique (facultatif)',
    es: 'Escenario hipotético (opcional)',
    de: 'Hypothetisches Szenario (optional)'
  },
  required: {
    en: 'Visual to review',
    it: 'Visual da verificare',
    fr: 'Visuel à vérifier',
    es: 'Visual a revisar',
    de: 'Grafik zur Prüfung'
  }
};

/**
 * A short, localized caption for a generated visual. It is intentionally NOT
 * derived from the prompt's stage heading: those headings are internal (often
 * English inside an Italian prompt, sometimes section labels such as "DIALOGO")
 * and would be shown verbatim to the participant. The caption only states the
 * visual's PURPOSE — optional scenario vs the required visual — so two separate
 * visuals can never be mistaken for a repeat of the same one.
 */
function imageStageLabel(stage, language) {
  const group = stage && stage.optional ? IMAGE_STAGE_LABELS.optional : IMAGE_STAGE_LABELS.required;
  return group[language] || group.en;
}

// Prompts that ask the tutor to confirm the problem focus after summarising it
// ("... summarize the problem briefly and ask whether the focus is right").
const FOCUS_CONFIRMATION_RE = /(focus is right|focus (?:è|e) corretto|chiedi se (?:il )?focus|conferma(?:re)? (?:il |che il )?focus|focus su cui|whether the focus|whether this is the problem)/i;

// Localized "is this the right focus?" checkpoint added to a prose stage whose
// prompt asks for a focus confirmation.
const FOCUS_CONFIRMATION_SUB = {
  en: 'Is this the problem you want to focus on?',
  it: 'È questo il problema su cui vuoi concentrarti?',
  fr: 'Est-ce bien le problème sur lequel vous voulez vous concentrer ?',
  es: '¿Es este el problema en el que quiere centrarse?',
  de: 'Ist das das Problem, auf das Sie sich konzentrieren möchten?'
};

/**
 * Localized prompts for prose-described stages. Some prompts describe a stage as
 * an instruction ("ask for a recent concrete episode", "ask who must approve")
 * with no clean participant-facing question. These templates give the cursor a
 * usable question for that stage so it cannot be skipped, in the test language.
 */
const STAGE_TEMPLATES = {
  image_brief: {
    it: "Che cosa dovrebbe mostrare il visual, e quale beneficio deve comunicare?",
    en: "What should the visual show, and what benefit should it communicate?",
    fr: "Que devrait montrer le visuel, et quel bénéfice doit-il communiquer ?",
    es: "¿Qué debería mostrar el visual y qué beneficio debe comunicar?",
    de: "Was soll die Grafik zeigen, und welchen Nutzen soll sie vermitteln?"
  },
  business_problem: {
    it: "Raccontami un episodio concreto recente in cui questo problema si è presentato: chi è stato coinvolto e quali conseguenze ha avuto?",
    en: "Tell me about a recent concrete episode where this problem occurred: who was involved and what consequences did it have?",
    fr: "Raconte-moi un épisode concret récent où ce problème s'est produit : qui était impliqué et quelles conséquences cela a-t-il eues ?",
    es: "Cuéntame un episodio concreto reciente en el que ocurrió este problema: ¿quién estuvo implicado y qué consecuencias tuvo?",
    de: "Erzähl mir von einem konkreten aktuellen Vorfall, bei dem dieses Problem auftrat: Wer war beteiligt und welche Folgen hatte er?"
  },
  participant_idea: {
    it: "Qual è la tua prima idea concreta per risolvere questo problema, e come la useresti in quell'episodio?",
    en: "What is your first concrete idea to solve this problem, and how would you use it in that episode?",
    fr: "Quelle est ta première idée concrète pour résoudre ce problème, et comment l'utiliserais-tu dans cet épisode ?",
    es: "¿Cuál es tu primera idea concreta para resolver este problema y cómo la usarías en ese episodio?",
    de: "Was ist deine erste konkrete Idee zur Lösung dieses Problems, und wie würdest du sie in diesem Vorfall einsetzen?"
  },
  feasibility: {
    it: "Qual è il vincolo principale da verificare e con quali risorse minime potresti farlo?",
    en: "What is the main constraint to check, and with what minimum resources could you do it?",
    fr: "Quelle est la principale contrainte à vérifier, et avec quelles ressources minimales pourrais-tu le faire ?",
    es: "¿Cuál es la principal restricción a verificar y con qué recursos mínimos podrías hacerlo?",
    de: "Was ist die wichtigste zu prüfende Einschränkung, und mit welchen minimalen Ressourcen könntest du sie prüfen?"
  },
  recipient: {
    it: "Chi deve approvare questa proposta e quale beneficio concreto vuoi comunicargli?",
    en: "Who must approve this proposal, and what concrete benefit do you want to communicate to them?",
    fr: "Qui doit approuver cette proposition, et quel bénéfice concret veux-tu lui communiquer ?",
    es: "¿Quién debe aprobar esta propuesta y qué beneficio concreto quieres comunicarle?",
    de: "Wer muss diesen Vorschlag genehmigen, und welchen konkreten Nutzen möchtest du ihm vermitteln?"
  }
};

function proseStageForHeading(heading) {
  const h = String(heading || '');
  if (/(business problem|problem discovery|observed business|problema aziendale|problema osservato)/i.test(h)) return 'business_problem';
  if (/(participant idea|idea and design|solution idea|prima idea|idea del partecipante)/i.test(h)) return 'participant_idea';
  if (/(feasibility|constraint|cost-benefit|fattibilit|vincolo)/i.test(h)) return 'feasibility';
  if (/(recipient|stakeholder|validation message|destinatario|messaggio)/i.test(h)) return 'recipient';
  return null;
}

/**
 * Short quoted phrases a stage uses as a visible label ("labelled «Scenario
 * ipotetico»", "using «Proposta da verificare»"). Questions are excluded.
 */
function extractQuotedLabels(block) {
  const out = [];
  for (const m of String(block || '').matchAll(/[«"']([^«»"'\n]{2,48})[»"']/g)) {
    const label = m[1].trim();
    if (!label || /\?$/.test(label) || !/[a-zà-ÿ]/i.test(label)) continue;
    out.push(label);
  }
  return out;
}

function extractSubQuestions(block) {
  const text = String(block || '');
  const out = [];
  const seen = new Set();
  const add = (raw) => {
    const q = normalizeQuestion(raw);
    if (!q) return;
    if (!looksParticipantFacing(q)) return;
    const key = fold(q);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(q);
  };
  const quoted = /(?:^|[\s(:«"'])[«"']([^«»"']{10,300}\?)\s*[»"']/g;
  for (const m of text.matchAll(quoted)) add(m[1]);
  const sentences = text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
  for (const s of sentences) if (s.endsWith('?')) add(s);
  // "ask ..." clauses inside a CONDITIONAL sentence are optional follow-ups
  // ("If financial evidence is missing, ask what they revise based on it").
  // Treating them as required made the completion audit demand a question whose
  // trigger never occurred, so skip conditional sentences here.
  const askRe = /\b(?:chiedi|ask)\b\s*:?\s*([^.!?;\n]{15,240})/gi;
  for (const s of sentences) {
    if (/^(?:if|se|quando|qualora|unless|when|nel caso)\b/i.test(s)) continue;
    for (const m of s.matchAll(askRe)) {
      if (INTERROGATIVE_RE.test(m[1])) add(m[1]);
    }
  }
  return out;
}

function normalizeQuestion(raw) {
  let q = String(raw || '').trim();
  if (!q) return null;
  if (q.includes(':') && !/[?!]\s*$/.test(q)) {
    const after = q.slice(q.lastIndexOf(':') + 1);
    if (after.trim().length >= 10) q = after;
  }
  q = q.replace(/^[\s"'«»„“”‘’]+/, '').replace(/[\s"'«»„“”‘’]+$/, '');
  q = q.replace(/^[\s,;:.·\-–—]+/, '');
  q = q.replace(/\s+/g, ' ').trim();
  if (!q) return null;
  if (/\b(deve essere esattamente|must be exactly|exactly the following|chiudi (?:con|il messaggio)|close (?:with|the message))\b/i.test(q)) return null;
  const f = fold(q);
  if (f.length < 10 || f.length > 300) return null;
  // Reject accept/revise questions (handled by the image protocol), but keep
// genuine brief questions such as "What should the image show?" — the old
// blanket image/visual filter dropped those and let the model jump to a later
// stage (deployed QA A, attempt 1336).
  if (/(accett|accept|revis|modific)/.test(f) && /(visual|immagine|image)/.test(f)) return null;
  if (!/[a-z0-9]/i.test(q)) return null;
  if (!q.endsWith('?')) q += '?';
  return q.charAt(0).toUpperCase() + q.slice(1);
}

function headingOf(block) {
  const firstLine = String(block || '').split('\n')[0].trim();
  // Prefer an uppercase stage label at the very start, even when the body
  // follows on the same line ("VALIDAZIONE. Dopo la scheda e la scelta sul
  // visual, chiedi..."). Returning the first 90 chars here used to make such a
  // block look like an IMAGE step because the body mentioned "visual".
  const label = firstLine.match(/^([\p{Lu}][\p{Lu}0-9 _.:|\/-]{2,60}?)(?=[.:;\n]|$)/u);
  if (label) return label[1].trim();
  return firstLine.length <= 90 ? firstLine : firstLine.slice(0, 90);
}

function isStageHeading(block) {
  const line = headingOf(block);
  if (!line || line.length > 90) return false;
  return /^[«"'(\d]*\p{Lu}/u.test(line) || /:\s*$/.test(line);
}

/**
 * Extracts the exact opening sentence/paragraph the prompt mandates
 * ("Inizia così: «...»", "Open with: «...»", "si apre con «...»").
 */
function extractOpening(systemPrompt) {
  const text = String(systemPrompt || '');
  const patterns = [
    /Inizia\s+(?:cos[ìi]|con)[^«"']*[«"']([\s\S]{20,600}?)[»"']/i,
    /Open\s+with[^«"']*[«"']([\s\S]{20,600}?)[»"']/i,
    /Start\s+with[^«"']*[«"']([\s\S]{20,600}?)[»"']/i,
    /si\s+apre\s+con[^«"']*[«"']([\s\S]{20,600}?)[»"']/i,
    /(?:INIZIO|START)\b[^«"']{0,200}?[«"']([\s\S]{20,600}?)[»"']/i
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m && m[1].trim().length >= 20) return m[1].replace(/\s+/g, ' ').trim();
  }
  // Heading-based opening: an APERTURA / OPENING / INIZIO / START block whose
  // mandated opener is a quoted question ("APERTURA. Chiedi: «Quale problema...»").
  const blocks = text.split(/\n\s*\n/);
  for (const b of blocks) {
    if (!/^(?:APERTURA|OPENING|INIZIO|START)\b/i.test(headingOf(b))) continue;
    const m = b.match(/[«"']([\s\S]{20,600}?)[»"']/);
    if (m && m[1].trim().length >= 20) return m[1].replace(/\s+/g, ' ').trim();
  }
  return null;
}

/**
 * Extracts the exact closing formula the prompt mandates
 * ("... fallback è esattamente: ...", "... used exactly: ...").
 */
function extractClosingFormula(systemPrompt) {
  const text = String(systemPrompt || '');
  const candidates = [...text.matchAll(/(?:esattamente|esatta|esatto|esatti|esatte|exactly|exact)\s*:?\s*([^\n]{20,300})/gi)].map((m) => m[1]);
  for (const raw of candidates) {
    const formula = raw.replace(/^[\s"'«»„“”]+/, '').replace(/[\s"'«»„“”]+$/, '').trim();
    if (formula.split(/\s+/).length < 4) continue;
    // A real closing formula talks about the assessment being completed.
    if (!/(completed|complete|completat|terminat)/i.test(formula)) continue;
    return formula;
  }
  return null;
}

/**
 * Parses a prompt into stages + tool budgets + mandated strings.
 */
function parseTestProtocol(systemPrompt) {
  const prompt = String(systemPrompt || '');
  const blocks = prompt.split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);
  const opening = extractOpening(prompt);
  const closingFormula = extractClosingFormula(prompt);
  const forbidsWeb = SEARCH_FORBIDDEN_RE.test(fold(prompt));
  const forbidsImage = IMAGE_FORBIDDEN_RE.test(fold(prompt));

  const stages = [];

  blocks.forEach((block, i) => {
    const heading = headingOf(block);
    const isOpening = /^(?:APERTURA|OPENING|INIZIO|START)\b/i.test(heading);
    if (TOOL_POLICY_HEADING_RE.test(heading)) return;
    if (CONVERSATION_POLICY_HEADING_RE.test(heading)) return;

    if (COMPLETION_HEADING_RE.test(heading)) {
      stages.push({ kind: 'completion' });
      return;
    }

    // ---- web step: an explicit search action plus the question it must end on
    if (!forbidsWeb && SEARCH_ACTION_RE.test(block)) {
      const own = extractQuestion(block);
      const next = blocks[i + 1] || '';
      const afterNext = next && AFTER_SEARCH_HEADING_RE.test(headingOf(next)) ? extractQuestion(next) : { question: null };
      const q = afterNext.question || own.question;
      const quoted = afterNext.question ? afterNext.quoted : own.quoted;
      const instructed = afterNext.question ? afterNext.instructed : own.instructed;
      if (q) {
        // A search stage that the prompt only asks for "for products/services"
        // or "if needed" is conditional: it must not force a search for an
        // internal-process run.
        const conditional = /(prodotto o servizio|product or service|se serve|solo se|if needed|quando .*pu(?:ò|o)|eventual)/i.test(block);
        if (own.question && afterNext.question && fold(own.question) !== fold(afterNext.question)) {
          // Keep the pre-search question ("what requirement should we check?")
          // and the after-search question as separate ordered stages, so the
          // server can run the search exactly between them.
          stages.push({ kind: 'question', question: own.question, quoted: own.quoted, instructed: own.instructed, isOpening, preWeb: true });
          stages.push({ kind: 'web', question: afterNext.question, conditional, quoted: afterNext.quoted, instructed: afterNext.instructed, isOpening });
        } else {
          stages.push({ kind: 'web', question: q, conditional, quoted, instructed, isOpening });
        }
        return;
      }
    }

    // ---- image step: a paragraph whose heading is about a visual, or an
    // explicit generate_image instruction. A "VALIDATION/AFTER IMAGE" heading is
    // the NEXT question stage, not another image (QA C).
    if (!forbidsImage && !IMAGE_SKIP_HEADING_RE.test(heading) &&
        !IMAGE_FOLLOWUP_HEADING_RE.test(heading) &&
        (IMAGE_HEADING_RE.test(heading) || /\bgenerate_image\b/.test(block))) {
      const own = extractQuestion(block);
      // An image stage is optional when the prompt presents it as a choice in its
      // heading/opening ("optional scenario image", "if the user asks", ...).
      // Only the first 180 chars are inspected so a later sentence mentioning
      // "the optional postcard" cannot make the validation visual optional.
      const head = block.slice(0, 180).replace(/[’‘`]/g, "'");
      const optional = /(optional|opzionale|facoltativ|se (?:l'utente|il partecipante|lo) (?:lo )?chiede|su richiesta|if (?:the )?(?:user|participant|they|you) (?:ask|request)|pu(?:ò|o) servire|cartolina|postcard|scenario image)/i.test(head);
      stages.push({
        kind: 'image',
        question: own.question,
        optional,
        quoted: own.quoted,
        instructed: own.instructed,
        isOpening,
        templateKey: 'image_brief',
        // Labels this stage's own brief can use ("Scenario ipotetico",
        // "Proposta da verificare", "Concept in valutazione"). Kept per stage so
        // the generated image is labelled by purpose, not by the first label in
        // the whole prompt.
        imageLabels: extractQuotedLabels(block)
      });
      return;
    }

    // ---- plain question step
    if (/\?/.test(block) || /\b(chiedi|ask|domanda|question)\b/i.test(block)) {
      const own = extractQuestion(block);
      // A tutor-directed instruction ("Chiedi al partecipante quale domanda deve
      // chiarire...") must never be shown to the participant as if it were the
      // question. Drop it; a heading template (if any) supplies a real question.
      const participantQuestion = own.question && !isTutorDirectedQuestion(own.question) ? own.question : null;
      stages.push({
        kind: 'question',
        question: participantQuestion,
        quoted: participantQuestion ? own.quoted : false,
        instructed: participantQuestion ? own.instructed : false,
        isOpening,
        templateKey: proseStageForHeading(heading),
        subQuestions: extractSubQuestions(block),
        asksFocusConfirmation: FOCUS_CONFIRMATION_RE.test(block)
      });
    }
  });

  // Collapse consecutive image steps: a "sheet + visual" paragraph immediately
  // followed by the visual paragraph is ONE image purpose, not two.
  const merged = [];
  for (const s of stages) {
    const prev = merged[merged.length - 1];
    if (s.kind === 'image' && prev && prev.kind === 'image') continue;
    merged.push(s);
  }

  const webStages = merged.filter((s) => s.kind === 'web');
  const imageStages = merged.filter((s) => s.kind === 'image');

  // Conversation language: inferred from the prompt's VERBATIM questions (the
  // participant-facing text), not from the surrounding instructions. Mixed
  // prompts (e.g. test 24: Italian questions, English stage notes) must not
  // force an English internal note into an Italian conversation.
  const language = detectLanguageOrDefault(
    merged.filter(s => s.quoted && s.question).map(s => s.question).join(' ') || prompt,
    'en'
  );

  // (The cross-stage "solution before feasibility" guard runs after the prose
  // templates are resolved, further below.)

  // Every image stage carries a short participant-facing caption purpose.
  for (const s of merged) {
    if (s.kind !== 'image') continue;
    s.label = imageStageLabel(s, language);
  }

  // Prose-described stages get a localized prompt so the cursor can enforce them
  // even though the prompt never stated an exact question for them.
  for (const s of merged) {
    if (!s.templateKey) continue;
    const q = s.question;
    const needsTemplate = !q || !s.instructed || !looksParticipantFacing(q) ||
      detectLanguageOrDefault(q, language) !== language;
    if (needsTemplate) {
      const tpl = STAGE_TEMPLATES[s.templateKey];
      s.question = (tpl && tpl[language]) || (tpl && tpl.en) || q;
      // Image-brief prompts are localized but are NOT prose narrative stages
      // (they are enforced by the image/acceptance protocol, not the audit).
      if (s.kind !== 'image') s.prose = true;
      s.instructed = true;
    }
  }

  // For prose stages keep the extra asks the prompt makes ("how would someone
  // use it", "who else could use the same approach") so the completion audit can
  // require them, not just the first question (tester runs 2350/2355 skipped
  // "who else").
  for (const s of merged) {
    if (!s.prose) continue;
    const subs = (Array.isArray(s.subQuestions) ? s.subQuestions : [])
      .filter((q) => fold(q) !== fold(s.question));
    // Some prompts ask the tutor to confirm the problem focus after summarising
    // it ("ask whether the focus is right"). That instruction carries no
    // interrogative clause, so it is added here as a localized checkpoint
    // instead of being silently dropped (deployed UI run, attempt 1373).
    if (s.asksFocusConfirmation) {
      const focusQ = FOCUS_CONFIRMATION_SUB[language] || FOCUS_CONFIRMATION_SUB.en;
      if (!subs.some((q) => fold(q) === fold(focusQ))) subs.unshift(focusQ);
    }
    s.subQuestions = subs.slice(0, 4);
  }

  // Cross-stage dependency: a solution comparison or a feasibility question only
  // makes sense once the participant has proposed a solution. Some prose prompts
  // describe the solution step only as a sentence ("fagli proporre un'idea..."),
  // so the compiler produced no question for it and the cursor asked feasibility
  // before any solution existed (tester runs 1615/1616, tests 17/32). If no
  // earlier stage already asks for an idea/solution, insert the localized idea
  // stage before the first solution-dependent step. This runs AFTER the templates
  // are resolved, so a stage already mapped to `participant_idea` counts as the
  // existing idea and is never duplicated (test 24).
  const SOLUTION_DEPENDENT_Q_RE = /(vincolo principale|main constraint|fattibilit|feasibility|risorse minime|minimum resources|provarlo in piccolo|test it small|minimum time, budget|people, time and minimum cost)/i;
  const SOLUTION_CHOICE_Q_RE = /(scegli(?:ere)?|choose|miglioramento|improvement|alternativ|proposta|proposal|soluzione|solution)/i;
  const EARLIER_IDEA_Q_RE = /(prima idea|first idea|idea concreta|idea fattibile|initial idea|prima proposta|soluzione|solution|proposta|proposal|approccio|approach|come la useresti|how would you use)/i;
  const dependencyIdx = merged.findIndex((s) => {
    if (!s.question) return false;
    if (s.kind === 'web') return SOLUTION_CHOICE_Q_RE.test(s.question);
    if (s.kind === 'question') return SOLUTION_DEPENDENT_Q_RE.test(s.question);
    return false;
  });
  if (dependencyIdx > 0) {
    const earlierIdea = merged.slice(0, dependencyIdx).some((s) =>
      (s.templateKey === 'participant_idea') || (s.question && EARLIER_IDEA_Q_RE.test(s.question)));
    if (!earlierIdea) {
      const ideaTpl = STAGE_TEMPLATES.participant_idea[language] || STAGE_TEMPLATES.participant_idea.en;
      merged.splice(dependencyIdx, 0, {
        kind: 'question',
        question: ideaTpl,
        quoted: false,
        instructed: true,
        isOpening: false,
        templateKey: 'participant_idea',
        prose: true,
        subQuestions: [],
        asksFocusConfirmation: false
      });
    }
  }

  // The prompt's closing question: the last question-bearing stage before the
  // completion stage. The completion gate uses it to refuse an early close on a
  // prompt whose image/tools come before later stages.
  const questionStages = merged.filter((s) => (s.kind === 'question' || s.kind === 'web') && s.question);
  const finalQuestion = questionStages.length ? questionStages[questionStages.length - 1].question : null;

  // Mandated questions: the questions the prompt explicitly tells the tutor to
  // ASK (quoted, or introduced by "ask/chiedi") BEFORE its closing question.
  // These are the admin's own wording for intermediate stages (feasibility,
  // validation, ...), so the server can insist they are asked in order instead
  // of letting the model skip a stage (QA A/B/C). The opening question is
  // excluded (it is the first turn and is handled separately), and incidental
  // question sentences inside a stage description stay unenforced.
  let finalStageIndex = -1;
  merged.forEach((s, i) => {
    if ((s.kind === 'question' || s.kind === 'web') && s.question) finalStageIndex = i;
  });
  let firstQuestionStageIndex = -1;
  merged.forEach((s, i) => {
    if (firstQuestionStageIndex === -1 && (s.kind === 'question' || s.kind === 'web') && s.question) {
      firstQuestionStageIndex = i;
    }
  });
  const mandatedQuestions = [];
  const seenMandated = new Set();
  merged.forEach((s, i) => {
    if (i <= firstQuestionStageIndex) return;
    if (i >= finalStageIndex) return;
    if (s.kind !== 'question' && s.kind !== 'web') return;
    if (s.prose) return; // prose prompts are enforced by the cursor/audit, not verbatim
    // A conditional/optional step is not required, so its wording must never
    // block completion (QA 16: the conditional web question was counted as
    // mandated and could never be asked, so the test stayed Pending forever).
    if (s.conditional || s.optional) return;
    if (!s.question || !s.instructed || !looksParticipantFacing(s.question)) return;
    const key = fold(s.question);
    if (seenMandated.has(key)) return;
    seenMandated.add(key);
    mandatedQuestions.push(s.question);
  });

  // Language filtering keeps an English internal note out of a non-English
  // conversation (mixed prompts).
  const mandatedInLanguage = mandatedQuestions.filter(
    (q) => detectLanguageOrDefault(q, language) === language
  );

  // Sequence-enforcement data. Mandatory counts exclude stages the prompt makes
  // conditional/optional, so an internal-process run is never forced to search,
  // and a declined optional postcard is not treated as missing.
  const mandatoryWebBudget = webStages.filter((s) => !s.conditional).length;
  const mandatoryImageCount = imageStages.filter((s) => !s.optional).length;
  const questionStageCount = merged.filter((s) => s.kind === 'question' || s.kind === 'web').length;
  const minAnswers = Math.max(2, Math.ceil(questionStageCount * 0.5));
  const imageWaiverAllowed = /(rinunc|saltare il visual|skip the (?:image|visual)|waiver|brief sostitutivo|written brief|fallback)/i.test(prompt);
  // The prompt may explicitly allow ONE revision after a specified change
  // ("A specified change authorizes one revision"). The hard image cap must
  // include that, otherwise the model cannot regenerate and falls back to a
  // written brief (QA B, attempt 1329).
  const revisionAllowed = !forbidsImage && imageStages.length > 0 &&
    /(one revision|a single revision|una (?:sola )?revisione|autorizza una revisione)/i.test(prompt);
  const requiresAcceptance = !forbidsImage && imageStages.length > 0 &&
    /(accept|accett|revis|modific)/i.test(prompt);

  return {
    opening,
    closingFormula,
    language,
    stages: merged,
    webStages,
    imageStages,
    finalQuestion,
    mandatedQuestions: mandatedInLanguage,
    mandatoryWebBudget,
    mandatoryImageCount,
    questionStageCount,
    minAnswers,
    imageWaiverAllowed,
    revisionAllowed,
    requiresAcceptance,
    webBudget: forbidsWeb ? 0 : webStages.length,
    imageBudget: forbidsImage ? 0 : imageStages.length,
    // Hard generation cap = image purposes + the prompt's one allowed revision.
    imageGenerationCap: forbidsImage ? 0 : imageStages.length + (revisionAllowed ? 1 : 0),
    forbidsWeb,
    forbidsImage,
    hasStructure: merged.length > 0
  };
}

/**
 * Deterministically makes `question` the ONLY and final question of `reply`:
 *  - if the reply already contains it, other question sentences are dropped and
 *    the required question is moved to the end;
 *  - otherwise every model-authored question sentence is removed and the
 *    required one is appended.
 * This is what makes the order and wording follow the prompt deterministically.
 */
function enforceFinalQuestion(reply, question) {
  const text = String(reply || '').trim();
  const target = String(question || '').trim();
  if (!target) return text;
  const flat = (s) => fold(s).replace(/\s+/g, ' ').trim();
  const tFlat = flat(target);

  const sentences = splitSentences(text);
  const qi = sentences.findIndex((s) => s.trim() && flat(s).includes(tFlat));

  if (qi !== -1) {
    // Already present. Keep the required question and drop any OTHER question
    // sentence, then make the required one the final sentence. This guarantees
    // exactly one question and that it is the prompt's own closing question.
    const targetSentence = sentences[qi];
    const kept = sentences.filter((s, i) => i === qi || !/\?\s*$/.test(s.trim()));
    const targetIdx = kept.indexOf(targetSentence);
    if (targetIdx !== -1) kept.splice(targetIdx, 1);
    kept.push(targetSentence);
    return kept.join('').replace(/\s+$/, '').trim();
  }

  // Not present: drop EVERY question sentence the model wrote and append the
  // required one, so the turn ends with exactly one question — the prompt's.
  const kept = sentences.filter((s) => !/\?\s*$/.test(s.trim()));
  const base = kept.join('').replace(/\s+$/, '');
  return base ? `${base}\n\n${target}` : target;
}

/**
 * Enforces "one question per turn". When a reply contains two or more question
 * sentences it keeps the FIRST one that is a real interrogative (falling back to
 * the last), and drops the extra question sentences. Non-question content is
 * preserved. Web/image/completion turns are excluded by the caller, so the
 * prompt-mandated question enforcement is never affected.
 */
function trimExtraQuestions(reply) {
  const text = String(reply || '').trim();
  const sentences = splitSentences(text);
  const qIdx = sentences.map((s, i) => (/\?\s*$/.test(s.trim()) ? i : -1)).filter((i) => i >= 0);
  if (qIdx.length < 2) return text;
  const interrogative = qIdx.find((i) => INTERROGATIVE_RE.test(sentences[i]));
  const keep = interrogative !== undefined ? interrogative : qIdx[qIdx.length - 1];
  const kept = sentences.filter((s, i) => !qIdx.includes(i) || i === keep);
  return kept.join('').replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

const PLAN_VERSION = 1;

/**
 * Validates a compiled plan. Returns structured errors/warnings so the admin
 * preview can show exactly what the engine understood — and refuse to confirm a
 * plan with hard errors. This is the deterministic half of the "compile once"
 * step: the LLM (or the heuristics) produce the plan, this checks it.
 */
function validatePlan(plan) {
  const errors = [];
  const warnings = [];
  if (!plan || plan.hasStructure !== true) {
    errors.push('No recognisable stages were found in the prompt.');
    return { ok: false, errors, warnings };
  }
  const stages = plan.stages || [];
  const questionIdx = stages
    .map((s, i) => ({ s, i }))
    .filter(({ s }) => (s.kind === 'question' || s.kind === 'web') && s.question)
    .map(({ i }) => i);
  if (!plan.finalQuestion) errors.push('No closing question could be identified.');
  if (questionIdx.length < 2) warnings.push('Fewer than two question stages were found.');
  if (!plan.opening) warnings.push('No verbatim opening line was found; the tutor will phrase it.');
  const completionIdx = stages.findIndex(s => s.kind === 'completion');
  const finalIdx = questionIdx.length ? questionIdx[questionIdx.length - 1] : -1;
  if (completionIdx !== -1 && finalIdx !== -1 && completionIdx < finalIdx) {
    warnings.push('The completion stage appears before the closing question.');
  }
  if ((plan.mandatoryWebBudget || 0) > (plan.webBudget || 0)) {
    errors.push('Mandatory web stages exceed the web budget.');
  }
  if ((plan.mandatoryImageCount || 0) > (plan.imageBudget || 0)) {
    errors.push('Mandatory image stages exceed the image budget.');
  }
  if (plan.requiresAcceptance && !(plan.stages || []).some(s => s.kind === 'image')) {
    warnings.push('Acceptance is required but no image stage was found.');
  }
  return { ok: errors.length === 0, errors, warnings };
}

/**
 * Compiles ANY admin prompt into a versioned, validated plan. This is the single
 * entry point the admin preview/confirm flow and the runtime both use, so what
 * the admin approves is exactly what the server enforces.
 */
/**
 * Deterministic cleanup of a stage list (used for heuristic, AI and edited
 * plans):
 *  - drop empty "question"/"web" stages (parser noise; they never run);
 *  - drop a question that duplicates the immediately preceding web/question
 *    (the after-search question is often extracted twice);
 *  - keep exactly one completion stage and always place it LAST.
 */
function sanitizePlanStages(stages) {
  const arr = (Array.isArray(stages) ? stages : []).filter(Boolean);
  // 1) drop empty question/web noise
  const nonEmpty = arr.filter((s) => {
    if (s.kind === 'question' || s.kind === 'web') return !!(s.question && String(s.question).trim());
    return true;
  });
  // 2) dedupe a question repeated immediately after a web/question with the same text
  const deduped = [];
  for (const s of nonEmpty) {
    const prev = deduped[deduped.length - 1];
    if (prev && s.question && prev.question &&
        fold(s.question) === fold(prev.question) &&
        s.kind === 'question' && (prev.kind === 'web' || prev.kind === 'question')) {
      continue;
    }
    deduped.push(s);
  }
  // 3) one completion stage, last
  const completions = deduped.filter((s) => s.kind === 'completion');
  const rest = deduped.filter((s) => s.kind !== 'completion');
  if (completions.length) rest.push({ ...completions[0], question: null });
  return rest;
}

/**
 * Recomputes every derived field of a plan from its editorial stages, so a plan
 * produced by the AI compiler or edited by the admin is internally consistent
 * and enforceable by the runtime. Accepts partial/raw input and never throws on
 * malformed fields.
 */
function normalizePlan(rawPlan, opts = {}) {
  const prompt = String(opts.prompt || '');
  const plan = (rawPlan && typeof rawPlan === 'object') ? rawPlan : {};
  const ALLOWED = new Set(['question', 'web', 'image', 'completion']);
  const mappedStages = (Array.isArray(plan.stages) ? plan.stages : [])
    .filter((s) => s && typeof s === 'object')
    .map((s) => {
      const kind = ALLOWED.has(s.kind) ? s.kind : 'question';
      const question = typeof s.question === 'string' && s.question.trim() ? s.question.trim() : null;
      const out = {
        kind,
        question,
        quoted: !!s.quoted,
        instructed: s.instructed !== false,
        isOpening: !!s.isOpening,
        optional: !!s.optional,
        conditional: !!s.conditional,
        prose: !!s.prose,
        templateKey: s.templateKey || null,
        subQuestions: Array.isArray(s.subQuestions) ? s.subQuestions.filter(Boolean).map((q) => String(q)) : [],
        asksFocusConfirmation: !!s.asksFocusConfirmation
      };
      if (typeof s.objective === 'string' && s.objective.trim()) out.objective = s.objective.trim();
      if (typeof s.condition === 'string' && s.condition.trim()) out.condition = s.condition.trim();
      if (kind === 'image') {
        out.imageLabels = Array.isArray(s.imageLabels) ? s.imageLabels.filter(Boolean).map(String) : [];
      }
      return out;
    });
  const stages = sanitizePlanStages(mappedStages);
  const language = plan.language || detectLanguageOrDefault(
    stages.filter((s) => s.quoted && s.question).map((s) => s.question).join(' ') || prompt,
    'en'
  );
  for (const s of stages) {
    if (s.kind === 'image') s.label = imageStageLabel(s, language);
  }
  const webStages = stages.filter((s) => s.kind === 'web');
  const imageStages = stages.filter((s) => s.kind === 'image');
  const questionStages = stages.filter((s) => (s.kind === 'question' || s.kind === 'web') && s.question);
  const finalQuestion = questionStages.length
    ? questionStages[questionStages.length - 1].question
    : (plan.finalQuestion || null);

  let finalStageIndex = -1;
  stages.forEach((s, i) => { if ((s.kind === 'question' || s.kind === 'web') && s.question) finalStageIndex = i; });
  let firstQuestionStageIndex = -1;
  stages.forEach((s, i) => { if (firstQuestionStageIndex === -1 && (s.kind === 'question' || s.kind === 'web') && s.question) firstQuestionStageIndex = i; });
  const mandatedQuestions = [];
  const seenMandated = new Set();
  stages.forEach((s, i) => {
    if (i <= firstQuestionStageIndex || i >= finalStageIndex) return;
    if (s.kind !== 'question' && s.kind !== 'web') return;
    if (s.prose) return;
    if (s.conditional || s.optional) return;
    if (!s.question || !s.instructed || !looksParticipantFacing(s.question)) return;
    const key = fold(s.question);
    if (seenMandated.has(key)) return;
    seenMandated.add(key);
    mandatedQuestions.push(s.question);
  });
  const mandatedInLanguage = mandatedQuestions.filter((q) => detectLanguageOrDefault(q, language) === language);

  const forbidsWeb = plan.forbidsWeb != null ? !!plan.forbidsWeb : false;
  const forbidsImage = plan.forbidsImage != null ? !!plan.forbidsImage : false;
  const revisionAllowed = plan.revisionAllowed != null ? !!plan.revisionAllowed : false;
  const questionStageCount = stages.filter((s) => s.kind === 'question' || s.kind === 'web').length;

  return {
    opening: typeof plan.opening === 'string' && plan.opening.trim() ? plan.opening.trim() : null,
    closingFormula: typeof plan.closingFormula === 'string' && plan.closingFormula.trim() ? plan.closingFormula.trim() : null,
    language,
    stages,
    webStages,
    imageStages,
    finalQuestion,
    mandatedQuestions: mandatedInLanguage,
    mandatoryWebBudget: webStages.filter((s) => !s.conditional).length,
    mandatoryImageCount: imageStages.filter((s) => !s.optional).length,
    questionStageCount,
    minAnswers: Math.max(2, Math.ceil(questionStageCount * 0.5)),
    imageWaiverAllowed: !!plan.imageWaiverAllowed,
    revisionAllowed,
    requiresAcceptance: plan.requiresAcceptance != null ? !!plan.requiresAcceptance : (imageStages.length > 0),
    webBudget: forbidsWeb ? 0 : webStages.length,
    imageBudget: forbidsImage ? 0 : imageStages.length,
    imageGenerationCap: forbidsImage ? 0 : imageStages.length + (revisionAllowed ? 1 : 0),
    forbidsWeb,
    forbidsImage,
    hasStructure: stages.length > 0
  };
}

/**
 * Ensures a solution-dependent step (feasibility, or a comparison/choice) is
 * preceded by a stage that asks for the participant's idea/solution. Operates on
 * a mutable stages array (as produced by the AI compiler) and returns it.
 */
function ensureSolutionPrerequisite(stages, language) {
  const arr = Array.isArray(stages) ? stages : [];
  const SOLUTION_DEPENDENT_Q_RE = /(vincolo principale|main constraint|fattibilit|feasibility|risorse minime|minimum resources|provarlo in piccolo|test it small|minimum time, budget|people, time and minimum cost)/i;
  const SOLUTION_CHOICE_Q_RE = /(scegli(?:ere)?|choose|miglioramento|improvement|alternativ|proposta|proposal|soluzione|solution)/i;
  const EARLIER_IDEA_Q_RE = /(prima idea|first idea|idea concreta|idea fattibile|initial idea|prima proposta|soluzione|solution|proposta|proposal|approccio|approach|come la useresti|how would you use)/i;
  const dependencyIdx = arr.findIndex((s) => {
    if (!s || !s.question) return false;
    if (s.kind === 'web') return SOLUTION_CHOICE_Q_RE.test(s.question);
    if (s.kind === 'question') return SOLUTION_DEPENDENT_Q_RE.test(s.question);
    return false;
  });
  if (dependencyIdx > 0) {
    const earlierIdea = arr.slice(0, dependencyIdx).some((s) =>
      (s.templateKey === 'participant_idea') || (s.question && EARLIER_IDEA_Q_RE.test(s.question)));
    if (!earlierIdea) {
      const ideaTpl = STAGE_TEMPLATES.participant_idea[language] || STAGE_TEMPLATES.participant_idea.en;
      arr.splice(dependencyIdx, 0, {
        kind: 'question',
        question: ideaTpl,
        quoted: false,
        instructed: true,
        isOpening: false,
        templateKey: 'participant_idea',
        prose: true,
        subQuestions: [],
        asksFocusConfirmation: false
      });
    }
  }
  return arr;
}

/**
 * The plan the runtime executes for a test: the admin-compiled/edited plan
 * stored on the test when present, otherwise the prompt-derived heuristic plan.
 */
function resolveRuntimePlan(test) {
  const settings = test && test.settings && typeof test.settings === 'object' ? test.settings : null;
  const stored = settings && settings.protocolPlan;
  if (stored && stored.hasStructure === true && Array.isArray(stored.stages) && stored.stages.length > 0) {
    // Re-derive the fields the runtime relies on (mandated questions, budgets,
    // sanitized stages) so improvements to the normalizer apply to plans that
    // were stored/confirmed earlier, without touching the admin's edits.
    try {
      return normalizePlan(stored, { prompt: (test && test.systemPrompt) || '' });
    } catch (e) {
      return stored;
    }
  }
  return parseTestProtocol(test && test.systemPrompt ? test.systemPrompt : '');
}

function compileTestPlan(systemPrompt) {
  const parsed = parseTestProtocol(systemPrompt);
  const plan = normalizePlan(parsed, { prompt: systemPrompt });
  const validation = validatePlan(plan);
  return { version: PLAN_VERSION, ...plan, validation };
}

module.exports = {
  parseTestProtocol,
  compileTestPlan,
  normalizePlan,
  sanitizePlanStages,
  resolveRuntimePlan,
  ensureSolutionPrerequisite,
  validatePlan,
  extractOpening,
  extractClosingFormula,
  extractQuestion,
  extractSubQuestions,
  extractQuotedLabels,
  imageStageLabel,
  normalizeQuestion,
  looksParticipantFacing,
  isTutorDirectedQuestion,
  enforceFinalQuestion,
  trimExtraQuestions,
  headingOf
};
