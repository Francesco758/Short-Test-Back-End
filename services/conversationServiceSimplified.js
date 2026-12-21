const { prisma } = require('../utils/prismaClient');
const { streamChatCompletion, evaluateAnswer, runChatWithTools, defaultTools, getActiveModel, executeTool } = require('./gptService');
const teamService = require('./teamService');
const logger = require('../utils/logger');
const { ConflictError, ValidationError } = require('../utils/errors');
const { buildLaunchMetadata } = require('../utils/helpers');
const { detectLanguageOrDefault } = require('../utils/language');
const { sanitizeAssistantText } = require('../utils/assistantTextSanitizer');
const { parseTestProtocol, resolveRuntimePlan, enforceFinalQuestion, trimExtraQuestions, looksParticipantFacing } = require('./testProtocol');
const supervisor = require('./testSupervisor');

const MAX_MESSAGES_PER_ATTEMPT = 50;
const MIN_MESSAGE_INTERVAL_MS = 2000;
const MAX_IMAGE_GENERATIONS_PER_ATTEMPT = 8;

// Localized "accept or revise" prompts used to GUARANTEE the visual-confirmation
// question appears on every image turn (enforced in handleUserMessage below).
// Kept in the participant's language so the chat never mixes English copy.
const VISUAL_CONFIRM_PROMPTS = {
  en: 'Do you accept this visual, or would you like to revise it? Reply "Accept" or "Revise".',
  it: 'Vuoi accettare questo visual o modificarlo? Rispondi "Accetta" oppure "Modifica".',
  fr: 'Acceptez-vous ce visuel ou souhaitez-vous le modifier ? Répondez « Accepter » ou « Modifier ».',
  es: '¿Aceptas este visual o quieres modificarlo? Responde "Aceptar" o "Modificar".',
  de: 'Möchtest du diese Grafik annehmen oder überarbeiten? Antworte "Annehmen" oder "Überarbeiten".'
};

const LANGUAGE_NAMES = {
  en: 'English', it: 'Italian', fr: 'French', es: 'Spanish', de: 'German'
};

/**
 * Required sub-questions owned by the ENGINE.
 *
 * Long admin prompts often add asks in prose ("ask who else could use it",
 * "ask whether the focus is right"). Relying on the model produced the exact
 * regression the tester reported: the model skipped one mid-flow, the completion
 * audit found it missing at the END, and the server asked an earlier question
 * after the final answer (live test 24, attempts 1384/1386).
 *
 * Each spec recognises the ask semantically and carries a localized wording, so
 * the checkpoint is enforced at its own stage — for any test, without per-test
 * code and without ever emitting a sub-question in the wrong language.
 */
const REQUIRED_SUB_SPECS = [
  {
    tag: 'focus',
    match: /(problema giusto|problema su cui|concentrar|focus|questo e il problema|questo è il problema|is this the problem|right problem|problem you want to focus)/i,
    asked: /(problema giusto|problema su cui (?:vuoi )?concentrar|concentrar(?:ti|ci)|e questo il problema|è questo il problema|questo e il problema|questo è il problema|right problem|problem you want to focus|focus on)/i,
    prompt: {
      it: 'È questo il problema su cui vuoi concentrarti?',
      en: 'Is this the problem you want to focus on?',
      fr: 'Est-ce bien le problème sur lequel vous voulez vous concentrer ?',
      es: '¿Es este el problema en el que quieres concentrarte?',
      de: 'Ist das das Problem, auf das du dich konzentrieren möchtest?'
    }
  },
  {
    tag: 'who-else',
    match: /(who else|other people|other groups|same approach|chi altro|altre persone|altri gruppi|stesso approccio|quale altro gruppo)/i,
    asked: /(who else|other people|other groups|same approach|chi altro|altre persone|altri gruppi|stesso approccio|quale altro gruppo|altre pratiche)/i,
    prompt: {
      it: 'Chi altro potrebbe usare lo stesso approccio senza ampliare inutilmente l’ambito?',
      en: 'Who else could use the same approach without expanding the scope unnecessarily?',
      fr: 'Qui d’autre pourrait utiliser la même approche sans élargir inutilement le périmètre ?',
      es: '¿Quién más podría usar el mismo enfoque sin ampliar innecesariamente el alcance?',
      de: 'Wer sonst könnte denselben Ansatz nutzen, ohne den Umfang unnötig zu erweitern?'
    }
  },
  {
    tag: 'why-response',
    match: /(observable response|observable signal|justify continuing|why.*(?:response|continue|proceed)|risposta osservabile|riscontro osservabile|giustific\w*\s+continuare|giustific\w*\s+proseguire|perch[eé].*riscontro|perch[eé].*proseguire|perch[eé].*continuare)/i,
    asked: /(riscontro osservabile|risposta osservabile|giustific\w*\s+(?:continuare|proseguire)|perch[eé].*riscontro|perch[eé].*proseguire|perch[eé].*continuare|observable response|observable signal|justify continuing|why.*(?:continue|proceed))/i,
    prompt: {
      it: 'Perché quel riscontro osservabile ti farebbe decidere di proseguire?',
      en: 'Why would that observable response justify continuing?',
      fr: 'Pourquoi cette réponse observable justifierait-elle de continuer ?',
      es: '¿Por qué esa respuesta observable justificaría continuar?',
      de: 'Warum würde diese beobachtbare Reaktion dafür sprechen, weiterzumachen?'
    }
  },
  {
    tag: 'stronger-action',
    match: /(stronger action|stronger commitment|more incisive|more significant|azione piu incisiva|azione più incisiva|azione piu forte|azione più forte|azione piu significativa|azione più significativa|piu incisiva|più incisiva|piu significativa|più significativa)/i,
    asked: /(stronger action|stronger commitment|more incisive|more significant|azione piu incisiva|azione più incisiva|azione piu forte|azione più forte|azione piu significativa|azione più significativa|piu incisiva|più incisiva|piu significativa|più significativa)/i,
    prompt: {
      it: 'Quale azione più incisiva sarebbe coerente con l’obiettivo del destinatario?',
      en: 'What stronger action would fit the recipient’s goal?',
      fr: 'Quelle action plus incisive serait cohérente avec l’objectif du destinataire ?',
      es: '¿Qué acción más contundente encajaría con el objetivo del destinatario?',
      de: 'Welche stärkere Aktion würde zum Ziel des Adressaten passen?'
    }
  }
];

function subSpecFor(text) {
  const s = String(text || '');
  if (!s) return null;
  return REQUIRED_SUB_SPECS.find((spec) => spec.match.test(s)) || null;
}

function localizedSubPrompt(spec, language) {
  return (spec && spec.prompt && (spec.prompt[language] || spec.prompt.en)) || '';
}

/**
 * The prose stages handed to the completion audit, with their sub-questions
 * reduced to the ones the engine actually gates (REQUIRED_SUB_SPECS). This keeps
 * the audit consistent with the cursor/gate: it can no longer demand an
 * extractor artifact ("how would you use it") at the end and pull the
 * conversation backwards.
 */
function requiredAuditStages(plan) {
  return (Array.isArray(plan && plan.stages) ? plan.stages : [])
    .filter((s) => s && s.prose)
    .map((s) => ({
      ...s,
      subQuestions: (Array.isArray(s.subQuestions) ? s.subQuestions : [])
        .filter((q) => !!subSpecFor(q))
    }));
}

// Consent question used when the brief is agreed but the image has not been
// generated yet. Asking it deterministically prevents the model from skipping
// the generation step and moving on to research/feasibility (deployed QA A).
const IMAGE_CONSENT_PROMPTS = {
  en: 'May I generate this visual from the brief now?',
  it: 'Procedo a generare il visual da questo brief?',
  fr: 'Puis-je générer ce visuel à partir du brief maintenant ?',
  es: '¿Puedo generar este visual a partir del brief ahora?',
  de: 'Darf ich diese Grafik jetzt aus dem Brief generieren?'
};

// Localized "what do you want to change?" prompt, used when the participant
// asks for a revision without details ("Revise"/"Modifica"). The image protocol
// requires asking what to change instead of regenerating blindly.
const VISUAL_CHANGE_DETAIL_PROMPTS = {
  it: 'Che cosa vuoi cambiare nel visual?',
  en: 'What would you like to change in the visual?',
  fr: 'Que souhaitez-vous modifier dans le visuel ?',
  es: '¿Qué te gustaría cambiar en el visual?',
  de: 'Was möchtest du an der Grafik ändern?'
};

// Localized follow-up questions used to GUARANTEE the tutor asks the next
// question in the SAME message that presents web-search results (enforced in
// handleUserMessage below). Without this the participant is left staring at the
// results and has to type "Continue" to advance — the exact bug reported.
const WEB_SEARCH_FOLLOWUP_PROMPTS = {
  en: 'Which of these existing solutions would you adopt, or how would you evolve your idea in light of the comparison, and why?',
  it: 'Quale soluzione esistente adotteresti o come faresti evolvere la tua idea alla luce del confronto, e perché?',
  fr: 'Laquelle de ces solutions existantes adopteriez-vous, ou comment feriez-vous évoluer votre idée à la lumière de la comparaison, et pourquoi ?',
  es: '¿Qué solución existente adoptarías o cómo harías evolucionar tu idea a la luz de la comparación, y por qué?',
  de: 'Welche dieser bestehenden Lösungen würdest du übernehmen oder wie würdest du deine Idee angesichts des Vergleichs weiterentwickeln, und warum?'
};

// Localized "final validation" question the server appends if the tutor tries
// to close the assessment right after the visual was accepted WITHOUT ever
// asking a concrete next-action question. This guarantees the participant
// always gets one explicit chance to state what they will actually do (with
// whom, on which channel, by when, and what feedback they will use) before
// the report is generated — the tester's "closed on image acceptance,
// skipping the final question" bug (see attempt 1243).
const FINAL_VALIDATION_PROMPTS = {
  en: 'What is the first concrete step you will take, with whom, on which channel, by when, and what feedback will you use to decide whether to proceed?',
  it: 'Qual è il primo passo concreto che farai, con chi, su quale canale, entro quando e quale riscontro userai per decidere se proseguire?',
  fr: 'Quelle est la première action concrète que vous mènerez, avec qui, sur quel canal, d’ici quand, et quel retour utiliserez-vous pour décider de continuer ?',
  es: '¿Cuál es el primer paso concreto que dará, con quién, en qué canal, antes de cuándo y qué retroalimentación usará para decidir si continúa?',
  de: 'Welchen konkreten ersten Schritt werden Sie unternehmen, mit wem, über welchen Kanal, bis wann und welches Feedback verwenden Sie, um zu entscheiden, ob Sie fortfahren?'
};

// Neutral version used by the generic (no visual) completion gate: when a test
// never enters the visual protocol we still refuse to close on a bare
// acknowledgement, and ask for one concrete detail instead. Kept deliberately
// generic so it works for ANY admin-authored prompt (custom and normal tests)
// and never invents a stage the prompt does not define.
const FINAL_DETAIL_PROMPTS = {
  en: 'Before we close, could you add one concrete detail to your last answer — what exactly you will do and by when?',
  it: 'Prima di chiudere, puoi aggiungere un dettaglio concreto alla tua ultima risposta: cosa farai esattamente ed entro quando?',
  fr: 'Avant de conclure, pouvez-vous ajouter un détail concret à votre dernière réponse : que ferez-vous exactement et d’ici quand ?',
  es: 'Antes de cerrar, ¿puede añadir un detalle concreto a su última respuesta: qué hará exactamente y antes de cuándo?',
  de: 'Bevor wir abschließen: Können Sie Ihrer letzten Antwort ein konkretes Detail hinzufügen – was genau Sie tun werden und bis wann?'
};

// Detects whether the participant's message explicitly asks to CHANGE the visual
// (a revision request). Used to gate image generation: once a visual has been
// produced, a NEW image is allowed ONLY when this returns true.
//
// This is deliberately the strict direction. The previous rule blocked an image
// only on a SHORT explicit acceptance (<= 40 chars), so a substantive final
// answer (> 40 chars) was never treated as an acceptance and the model was free
// to regenerate the visual on that very turn. Two of the tester's six runs show
// the result: a third image after the final answer, which then re-opened the
// visual stage and left the test permanently open (attempts 1265/1266).
//
// A false negative (a genuine revision phrased without a cue) costs one
// clarifying turn: the blocked call returns guidance, the tutor asks what to
// change, the participant restates it with clearer words. A false positive
// (allowing a spurious image) is what traps the test, so the bar is now
// "asks to change something", not "did not explicitly accept".
const VISUAL_EDIT_CUES = [
  // Italian — edit verbs
  'modific', 'cambi', 'aggiorn', 'aggiung', 'rimuov', 'togli', 'elimin', 'rimett', 'rifai', 'rigenera',
  'rivis', 'sostituisc', 'sposta', 'riduci', 'aumenta', 'metti', 'rendi', 'evidenz', 'ingrandis', 'rimpicciolis',
  // English
  'modif', 'change', 'add ', 'remove', 'regenerat', 'revise', 'replace', 'highlight', 'resize', 'move ', 'redo',
  // Spanish
  'camb', 'anad', 'agreg', 'quita', 'reform',
  // French
  'modifi', 'chang', 'ajout', 'enlev', 'remplac', 'reform',
  // German
  'ander', 'modifiz', 'hinzufig', 'entfern', 'ersatz'
];

const VISUAL_ATTR_CUES = [
  'visual', 'immagine', 'image', 'grafico', 'diagram', 'cartolina', 'postcard', 'colore', 'colori',
  'sfondo', 'titolo', 'layout', 'impagin', 'logo', 'dimensione', 'margine', 'carattere', 'font',
  'etichett', 'label', 'in alto', 'in basso', 'a destra', 'a sinistra', 'visibile', 'leggibile',
  'piu chiaro', 'piu scuro', 'background', 'title', 'bigger', 'smaller', 'larger', 'position',
  'clearer', 'readable', 'another', 'different', 'diversa', 'diverso', 'un altro', 'un altra', 'risalto',
  'icona', 'icon', 'riquadro', 'box', 'pannello', 'panel', 'scritta', 'messaggio', 'text', 'testo',
  'caption', 'didascalia', 'sottotitolo', 'subtitle'
];

function participantRequestsVisualRevision(text) {
  const s = String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  if (!s.trim()) return false;
  // An ACCEPTANCE that merely refers to the visual that was already modified is
  // not a new revision request. "Accetto il visual modificato" contains the
  // revision stem "modific" right next to "visual", so without this rule the
  // acceptance turn generated a THIRD image (live test 24, attempt 1384; masked
  // in QA B only because its image cap of 2 was already reached).
  if (/(accett|accept|acept|accepte|akzeptier|annehm|va bene|perfetto|ottimo)/.test(s) &&
      /(?:(?:visual|immagine|image|grafica|grafico|versione|version|concept)\s+(?:modificat|aggiornat|revisionat|rivist|corrett|revised|modified|updated|corrected)|(?:modificat|aggiornat|revisionat|rivist|corrett|revised|modified|updated|corrected)\s+(?:visual|immagine|image|grafica|grafico|versione|version|concept))/.test(s)) {
    return false;
  }
  // A NEGATED mention is not a revision request: "non serve rigenerarlo",
  // "non voglio modificare", "il visual e gia generato/accettato". Without this
  // the cue inside the negation generated a duplicate image (deployed run,
  // attempt 1349).
  if (/(non\s+(?:serve|voglio|devi|bisogna|occorre|va|e necessario)[^.!?]{0,60}(?:rigenera|modific|cambi|aggiorn|rifai|revis|regenerat|change)|non\s+(?:rigenera|modific|cambi)|senza\s+(?:modifiche|modificare|cambi|ritocchi)|nessuna\s+modifica|no\s+changes|without\s+changes|gia\s+(?:generato|accettato)|already\s+(?:generated|accepted))/.test(s)) {
    return false;
  }
  // A revision request must contain an actual EDIT verb. Attributes alone
  // ("Titolo «...» e dicitura «...»") are part of a brief, not a request to
  // change the image; treating them as a revision made the tutor re-ask the
  // image brief (live test 24, attempts 1416/1417: the brief was asked twice).
  const hasEdit = VISUAL_EDIT_CUES.some(cue => s.includes(cue));
  if (!hasEdit) return false;
  // A visual attribute must be NEAR the edit verb. Checking the whole message
  // treated a long brief's benefit sentence ("eliminare il doppione") plus the
  // word "visual" elsewhere as a revision request (live test 24, attempt 1417).
  const nearVisual = VISUAL_EDIT_CUES.some((edit) => {
    let i = s.indexOf(edit);
    while (i !== -1) {
      const window = s.slice(Math.max(0, i - 30), i + edit.length + 30);
      if (VISUAL_ATTR_CUES.some(attr => window.includes(attr))) return true;
      i = s.indexOf(edit, i + 1);
    }
    return false;
  });
  if (nearVisual) return true;
  // A strong, unambiguous edit verb is enough even without a visual noun.
  return /(modific|modifi|cambi|change|rivis|revise|rigenera|regenerat|rifai|redo|rimpicciolis|ingrandis|resize|sostituisc|replace)/.test(s);
}

/**
 * A revision request that names no specific change ("Revise", "Modifica",
 * "Please change it"). The image protocol says such a request must be met with
 * "what do you want to change?" and NOT a regenerated image. Live QA B attempt
 * 1443 #8: "Modifica." produced a second image immediately.
 */
function participantRequestsRevisionWithoutDetails(text) {
  if (!participantRequestsVisualRevision(text)) return false;
  const raw = String(text || '').trim();
  if (!raw) return false;
  const s = foldText(raw);
  // A concrete visual attribute or a quoted piece of text is a detail.
  if (VISUAL_ATTR_CUES.some(cue => s.includes(cue))) return false;
  if (/[«"'][^«»"']{2,}[»"']/.test(raw)) return false;
  const words = s.split(/\s+/).filter(Boolean);
  return words.length <= 6;
}

// A short "what do you want to change?" context makes an attribute-only answer
// ("Il timer in alto a destra e il logo più grande.") a revision even without an
// explicit edit verb. This keeps the stricter brief/revision split from blocking
// a legitimate revision the tutor explicitly asked for.
function tutorAskedWhatToChange(reply) {
  return /(cosa (?:vuoi|vorresti|devi) (?:cambiare|modificare)|quali (?:modifiche|cambi)|what (?:would you like to |do you want to )?change|what should (?:i )?change|which changes)/i.test(String(reply || ''));
}

function hasVisualAttribute(text) {
  const s = String(text || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  return VISUAL_ATTR_CUES.some(cue => s.includes(cue));
}

// Explicit consent to generate the visual the tutor has just proposed. A plain
// "yes" is not enough (it may answer another question); these phrases name the
// act of generating/showing a new visual.
const VISUAL_CONSENT_CUES = [
  'acconsento', 'consenso a generare', 'do il consenso', 'con il mio consenso',
  'genera il visual', 'genera il grafico', 'genera l\'immagine', 'genera la cartolina',
  'crea il visual', 'crea l\'immagine', 'procedi con il visual', 'procedi a generare',
  'procedo a generare', 'procediamo a generare', 'procedo con il visual',
  'procedi pure', 'generalo', 'generala', 'vai avanti con il visual',
  'sì, genera', 'si, genera', 'sì procedo', 'si procedo', 'va bene, genera', 'vai pure con il visual',
  // Explicit authorisation phrasings (live test 24, attempts 1417/1418: the
  // participant wrote "autorizzo una sola immagine" / "vorrei una cartolina"
  // and the server did not generate, so the model had to answer that it could
  // not create images).
  'autorizzo', 'autorizzo la generazione', 'autorizzo a generare', 'autorizzo una sola immagine',
  'autorizzo l\'immagine', 'autorizzo il visual', 'confermo il brief', 'confermo e autorizzo',
  'vorrei una cartolina', 'vorrei la cartolina', 'vorrei un\'immagine', 'vorrei l\'immagine',
  'vorrei il visual', 'i authorize', 'i approve', 'i\'d like a postcard', 'i want a postcard',
  'i would like an image', 'i\'d like an image',
  'i consent', 'i give consent', 'consent to generate', 'yes, generate', 'please generate',
  'go ahead and generate', 'generate it', 'generate the visual', 'generate the image'
];

function participantConsentsToVisual(text) {
  const s = String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  if (!s.trim()) return false;
  // A negated offer is never consent.
  if (/(non\s+(?:vorrei|voglio|autorizzo|acconsento|desidero)[^.!?]{0,40}(?:cartolina|immagine|visual|genera)|non\s+generare)/.test(s)) {
    return false;
  }
  return VISUAL_CONSENT_CUES.some(cue => s.includes(cue.replace(/\\/g, '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')));
}

// Explicit refusal of the visual (or of the offer to create one). A refusal can
// satisfy an optional image stage, and a waiver can satisfy a mandatory one only
// when the prompt explicitly allows skipping the visual.
const VISUAL_DECLINE_CUES = [
  'non mi interessa il visual', 'niente visual', 'salta il visual', 'saltiamo il visual',
  'senza visual', 'non serve il visual', 'rinuncio al visual', 'passiamo all azione',
  'non voglio il visual', 'no visual', 'skip the image', 'skip the visual', 'no image',
  'decline the visual', 'without the visual', 'skip it',
  // Scenario-postcard / image declines phrased without the word "visual".
  'senza la cartolina', 'senza cartolina', 'niente cartolina', 'non voglio la cartolina',
  'salta la cartolina', 'saltiamo la cartolina', 'no cartolina', 'skip the postcard',
  'without the postcard', 'no postcard', 'senza immagine', 'niente immagine',
  'non voglio immagine', 'non voglio una immagine', 'non voglio un immagine',
  'preferisco continuare a parole', 'preferisco a parole', 'preferisco proseguire a parole',
  'continuare a parole senza', 'proseguire a parole senza', 'meglio a parole'
];

function participantDeclinesVisual(text) {
  const s = foldText(text);
  if (!s.trim()) return false;
  return VISUAL_DECLINE_CUES.some(cue => s.includes(cue));
}

/**
 * Whether any earlier assistant turn already asked this prompt-mandated
 * question. Scans the WHOLE transcript (not just the last reply, unlike
 * closingQuestionMatches) and uses a slightly stricter token overlap because a
 * long history makes a partial echo more likely.
 */
function historyAsksQuestion(history, question) {
  const qTokens = [...new Set(contentTokens(question))];
  if (!qTokens.length) return true;
  const hay = foldText(history);
  const hits = qTokens.filter(token => hay.includes(token)).length;
  return hits / qTokens.length >= 0.5;
}

/**
 * How far the conversation has progressed through the prompt's stages, and
 * whether the closing stage may be reached. This is the server-side guard
 * against the model skipping the middle of the journey (BUG-010).
 */
function sequenceProgress(protocol, answers) {
  const rows = Array.isArray(answers) ? answers : [];
  const searches = rows.filter(a => a.components && a.components.webSearch).length;
  const images = rows.filter(a => a.components && a.components.imageUrl).length;
  const declined = rows.some(a => a.userMessage && participantDeclinesVisual(a.userMessage));

  // Per-STAGE consumption, not just totals: an optional postcard that was
  // generated or DECLINED consumes the FIRST image stage, so the participant's
  // first generated image can then satisfy the later mandatory validation visual
  // (live QA test 24: optional postcard declined, validation visual generated).
  const webStages = (protocol && protocol.webStages) || [];
  const imageStages = (protocol && protocol.imageStages) || [];
  const mandatoryImageCount = (protocol && protocol.mandatoryImageCount) || imageStages.filter((s) => !s.optional).length;

  // Images generated BEFORE the first web search are a pre-research optional
  // postcard; images after it belong to the later mandatory visual stages. This
  // stops an accepted/declined/ignored optional postcard from consuming the
  // mandatory validation-visual slot (deployed tester runs 2355/2350: the
  // postcard was declined with "senza la cartolina", the validation visual was
  // the first generated image, and the gate asked for it again).
  const planStages = (protocol && protocol.stages) || [];
  const firstWebStageIndex = planStages.findIndex((s) => s.kind === 'web');
  const optionalStageIndex = planStages.findIndex((s) => s.kind === 'image' && s.optional);
  const firstMandatoryImageIndex = planStages.findIndex((s) => s.kind === 'image' && !s.optional);
  // The pre-research split below is valid only when the plan really places the
  // optional postcard before the first search and the required visual after it.
  const optionalBeforeWeb = optionalStageIndex !== -1 &&
    (firstWebStageIndex === -1 || optionalStageIndex < firstWebStageIndex) &&
    (firstMandatoryImageIndex === -1 ||
      firstWebStageIndex === -1 ||
      firstMandatoryImageIndex > firstWebStageIndex);
  const firstSearchIdx = rows
    .filter((r) => r.components && r.components.webSearch)
    .reduce((min, r) => Math.min(min, Number(r.messageIndex) || 0), Infinity);
  // Images generated BEFORE the first search belong to the optional pre-research
  // postcard. With no search in the transcript yet there is no such delimiter, so
  // no image is classified as the optional postcard.
  const preSearchImages = firstSearchIdx === Infinity
    ? 0
    : rows.filter((r) => r.components && r.components.imageUrl && (Number(r.messageIndex) || 0) < firstSearchIdx).length;

  let mandatoryImageMissing;
  if (optionalBeforeWeb) {
    // The optional postcard is waived when declined or simply not requested;
    // every image generated after the pre-research step counts toward the
    // mandatory validation visuals.
    const mandatoryImages = Math.max(0, images - preSearchImages);
    mandatoryImageMissing = Math.max(0, mandatoryImageCount - mandatoryImages);
  } else {
    let imageConsumed = images;
    if (declined && imageStages[0] && imageStages[0].optional) imageConsumed += 1;
    mandatoryImageMissing = imageStages.filter((s, i) => !s.optional && i >= imageConsumed).length;
  }
  const mandatoryWebMissing = webStages.filter((s, i) => !s.conditional && i >= searches).length;

  // Prompt-mandated intermediate questions (the admin's verbatim wording) must
  // actually have been asked before the closing question. Without this, a model
  // can skip a whole question stage (e.g. the feasibility step) and jump
  // straight to the final action (attempt 1325).
  const history = rows.map(a => String(a.gptResponse || '')).join('\n');
  // A mandated question belonging to a stage whose objective was already met by
  // an earlier participant answer (global objective tracking) does not need to
  // be asked verbatim.
  const satisfiedOrdersSeq = new Set();
  for (const r of rows) {
    const ss = r.components && r.components.satisfiedStages;
    if (Array.isArray(ss)) {
      for (const o of ss) {
        const n = Number(o);
        if (Number.isFinite(n)) satisfiedOrdersSeq.add(n);
      }
    }
  }
  const satisfiedQuestions = new Set();
  if (satisfiedOrdersSeq.size) {
    try {
      buildStageTimeline(protocol).forEach((e, i) => {
        if (satisfiedOrdersSeq.has(i) && e.question) satisfiedQuestions.add(foldText(e.question));
      });
    } catch (e) { /* ignore */ }
  }
  const missingMandated = ((protocol && protocol.mandatedQuestions) || [])
    .filter(q => !satisfiedQuestions.has(foldText(q)) && !historyAsksQuestion(history, q));

  const answersCount = rows.filter(a => a.userMessage && String(a.userMessage).trim()).length;
  const minAnswers = (protocol && protocol.minAnswers) || 0;

  // Prose-described stages are not part of the tool/mandated counters, so the
  // sequence could be declared "ready" while feasibility or the recipient were
  // still unanswered — the server then enforced the final question early and the
  // participant had to answer it twice (UI run 2373). A pending prose stage or a
  // pending REQUIRED sub-question keeps the sequence incomplete until it is
  // actually asked and answered; this is the single definition of "open" shared
  // with the cursor, so the completion audit can never be the first to notice a
  // missing sub-question after the final answer.
  let prosePending = false;
  let pendingSubQuestion = null;
  // A required DECISION (the "choose which proposal to take forward" checkpoint)
  // must actually be made. The plain prose/stage cursor is not enough here: an
  // undecided answer ("il registro potrebbe aiutare, ma non so ancora...") used
  // to be read as a choice, after which the test could close with the decision
  // still open. `nextDueQuestion` now rejects such answers, so if the decision
  // stage is still due we block completion instead of producing a report that
  // admits the choice was never made.
  let decisionPending = null;
  try {
    const due = nextDueQuestion(protocol, rows);
    prosePending = !!(due && ((due.kind === 'question' && due.prose) || due.kind === 'sub-question'));
    if (due && due.kind === 'sub-question') pendingSubQuestion = due.question || null;
    if (due && due.kind === 'web' && !due.conditional && due.question && isDecisionQuestion(due.question)) {
      decisionPending = due.question;
    }
  } catch (e) {
    prosePending = false;
  }

  return {
    allowed: mandatoryWebMissing === 0 && mandatoryImageMissing === 0 &&
      missingMandated.length === 0 && answersCount >= minAnswers &&
      !prosePending && !decisionPending,
    mandatoryWebMissing,
    mandatoryImageMissing,
    missingMandatedQuestion: missingMandated[0] || null,
    missingMandatedCount: missingMandated.length,
    prosePending,
    pendingSubQuestion,
    decisionPending,
    searches,
    images,
    answersCount,
    minAnswers
  };
}

// Localized prompts used when the model tries to close before the prompt's
// stages are complete. They name the next missing element instead of ending the
// assessment.
const SEQUENCE_CONTINUE_PROMPTS = {
  it: {
    web: 'Prima di concludere, dobbiamo ancora verificare un\'ipotesi nelle fonti: quale assunzione concreta vuoi controllare?',
    image: 'Prima di concludere, manca il visual della proposta: che cosa dovrebbe mostrare?',
    more: 'Prima di concludere, mancano ancora alcuni passaggi: riprendiamo da dove eravamo. Qual è il prossimo elemento che vuoi chiarire?'
  },
  en: {
    web: 'Before we close, we still need to check an assumption in public sources: which concrete assumption would you like to check?',
    image: 'Before we close, the proposal visual is still missing: what should it show?',
    more: 'Before we close, some steps are still missing. Let\'s resume: which element would you like to clarify next?'
  }
};

function sequenceContinuePrompt(progress, language) {
  const set = SEQUENCE_CONTINUE_PROMPTS[language] || SEQUENCE_CONTINUE_PROMPTS.en;
  // An unmade decision is the most specific missing element: ask the admin's own
  // decision question verbatim so the participant actually makes the choice.
  if (progress.decisionPending) return progress.decisionPending;
  if (progress.mandatoryWebMissing > 0) return set.web;
  if (progress.mandatoryImageMissing > 0) return set.image;
  // Prefer the prompt's own wording for the stage that is still missing: this is
  // what keeps the intermediate questions in the admin's exact order.
  if (progress.missingMandatedQuestion) return progress.missingMandatedQuestion;
  return set.more;
}

/**
 * Ordered question checkpoints for the server-driven cursor.
 *
 * Each entry is a mandatory, participant-facing question the prompt walks
 * through: the opening is removed, conditional searches and optional visuals
 * are skipped, and duplicate questions are collapsed. This is the ordered list
 * the server uses to decide which question is DUE on a turn, so the model can
 * never ask a later stage's question while an earlier one is still unanswered
 * (QA A/B/C). It is prompt-agnostic: the list comes straight from the plan.
 */
function buildQuestionCheckpoints(plan) {
  const stages = (plan && plan.stages) || [];
  const list = [];
  const seen = new Set();
  // Questions attached to a web step are asked AFTER the search, so they are
  // owned by the web follow-up enforcement, never by the question cursor.
  // Forcing them as generic checkpoints asked them before the search (live
  // QA B run, attempt 1334).
  const webQuestionKeys = new Set(
    stages.filter(s => s.kind === 'web' && s.question).map(s => foldText(s.question))
  );
  for (let i = 0; i < stages.length; i++) {
    const s = stages[i];
    if (s.kind !== 'question' && s.kind !== 'web' && s.kind !== 'image') continue;
    if (s.optional || s.conditional || s.isOpening) continue;
    if (s.kind === 'image') {
      // Ordering marker only: the server never forces a brief verbatim, but it
      // must know the image stage sits between the text stages so a jump past it
      // is detected (QA B).
      list.push({ stageIndex: i, kind: 'image', question: s.question || null });
      continue;
    }
    if (!s.question) continue;
    if (webQuestionKeys.has(foldText(s.question))) continue;
    // Never force a question written in a different language than the
    // conversation (mixed prompts: Italian test, English stage notes).
    if (plan && plan.language && detectLanguageOrDefault(s.question, plan.language) !== plan.language) continue;
    // Only participant-facing questions the prompt explicitly tells the tutor
    // to ask. Incidental question sentences inside a stage description are
    // notes, not things to read to the participant.
    if (!s.instructed || !looksParticipantFacing(s.question)) continue;
    const key = foldText(s.question);
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({ stageIndex: i, kind: s.kind, question: s.question, prose: !!s.prose });
  }
  // The closing question is always the last checkpoint, even when the prompt
  // states it in prose (so it may not be `instructed`).
  if (plan && plan.finalQuestion) {
    const key = foldText(plan.finalQuestion);
    if (!list.some(cp => cp.question && foldText(cp.question) === key)) {
      list.push({ stageIndex: stages.length - 1, kind: 'final', question: plan.finalQuestion });
    }
  }
  // Remove the opening question when it is stated verbatim in the prompt.
  const openingFold = foldText((plan && plan.opening) || '');
  const filtered = openingFold
    ? list.filter(cp => !(cp.question && openingFold.includes(foldText(cp.question))))
    : list;
  return filtered.map((cp, i) => ({ ...cp, order: i }));
}

/**
 * The FULL ordered timeline of the plan (every stage except completion), with
 * tool ordinals, so the cursor can advance past web/image/opening markers and
 * enforce the prose stages in order.
 *
 * Prose stages also contribute their REQUIRED sub-questions as extra ordered
 * checkpoints (see REQUIRED_SUB_SPECS). This is what makes the deterministic
 * cursor and the completion gate agree: a sub-question the prompt asks for is
 * enforced at its own stage, so it can never be pulled to the end after the
 * final answer.
 */
function buildStageTimeline(plan) {
  const stages = (plan && plan.stages) || [];
  const language = (plan && plan.language) || 'en';
  const timeline = [];
  let webOrdinal = 0;
  let imageOrdinal = 0;
  stages.forEach((s, i) => {
    if (s.kind === 'completion') return;
    const prev = timeline[timeline.length - 1];
    // The after-search question often appears twice (on the web stage and as
    // the following paragraph). Keep it once, on the web stage.
    if (s.kind === 'question' && s.question && prev && prev.kind === 'web' && prev.question &&
        foldText(prev.question) === foldText(s.question)) {
      return;
    }
    const entry = {
      stageIndex: i,
      kind: s.kind,
      question: s.question || null,
      objective: s.objective || null,
      prose: !!s.prose,
      optional: !!s.optional,
      conditional: !!s.conditional,
      isOpening: !!s.isOpening
    };
    if (s.kind === 'web') entry.webOrdinal = webOrdinal++;
    if (s.kind === 'image') entry.imageOrdinal = imageOrdinal++;
    timeline.push(entry);
    if (entry.kind === 'question' && entry.prose) {
      for (const sub of requiredSubEntriesForStage(s, i, language)) {
        timeline.push({
          ...sub,
          prose: true,
          optional: false,
          conditional: false,
          isOpening: false
        });
      }
    }
  });
  return timeline;
}

/**
 * The engine-owned sub-questions of a prose stage, deduped by semantic tag and
 * with a localized wording. Contributions that the stage's own main question
 * already contains are skipped so the participant is never asked the same thing
 * twice (e.g. "how would you use it" inside the idea question).
 */
function requiredSubEntriesForStage(stage, stageIndex, language) {
  if (!stage || stage.kind !== 'question' || !stage.prose) return [];
  if (stage.optional || stage.conditional) return [];
  const subs = Array.isArray(stage.subQuestions) ? stage.subQuestions : [];
  const out = [];
  const seenTags = new Set();
  for (const sub of subs) {
    if (!sub) continue;
    const spec = subSpecFor(sub);
    if (!spec || seenTags.has(spec.tag)) continue;
    if (stage.question && (spec.asked.test(String(stage.question)) ||
        replyCoversQuestion(String(stage.question), sub))) {
      continue;
    }
    const question = localizedSubPrompt(spec, language);
    if (!question) continue;
    seenTags.add(spec.tag);
    out.push({
      stageIndex,
      kind: 'sub-question',
      parentStageIndex: stageIndex,
      specTag: spec.tag,
      sourceQuestion: sub,
      askedRegex: spec.asked,
      question
    });
  }
  return out;
}

/** Which checkpoint (if any) the current reply already asks. */
function replyAsksCheckpoint(reply, checkpoints) {
  const text = String(reply || '');
  if (!text.trim()) return null;
  for (const cp of checkpoints) {
    if (cp.kind === 'image') {
      // A reply that asks about the visual/diagram is at the image stage.
      if (mentionsVisual(text) && replyAsksQuestion(text)) return cp.order;
      continue;
    }
    // A sub-question is recognised by meaning in an actual QUESTION sentence, so
    // a summary statement that merely mentions the next ask does not count as
    // having asked it (live API run 1403: "azione più incisiva" in a summary was
    // consumed as the stronger-action question and the brief jumped ahead).
    if (cp.kind === 'sub-question' && cp.askedRegex) {
      if (replyAsksSubQuestion(text, cp.askedRegex)) return cp.order;
      continue;
    }
    if (cp.question && closingQuestionMatches(text, cp.question)) return cp.order;
  }
  return null;
}

/**
 * True only when `text` asks the sub-question (the cue appears inside a question
 * sentence). Statements that mention the same words are not an ask.
 */
function replyAsksSubQuestion(text, askedRegex) {
  const s = String(text || '');
  if (!s || !askedRegex) return false;
  // Only the LAST question is the one the participant actually answers (the
  // one-question rule). A summary that quotes an earlier question, or a reply
  // that asks the brief after mentioning the stronger action, must not count as
  // having asked that sub (live postcard run 1427: brief before stronger).
  const questionSentences = s.match(/[^.!?\n]*\?/g) || [];
  if (!questionSentences.length) return false;
  return askedRegex.test(questionSentences[questionSentences.length - 1]);
}

/**
 * A message that ONLY accepts the visual ("I accept this image as it is") is a
 * protocol acknowledgement, not an answer to the stage question. Without this,
 * a bare acceptance was counted as the substantive answer that consumed the
 * next stage and the cursor advanced too early (QA C, attempt 1330).
 */
function isBareVisualAcceptance(text) {
  const s = foldText(text);
  if (!s) return false;
  if (!/(accept|accett|acept|accepte|akzeptier|annehm)/.test(s)) return false;
  const words = s.replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(w => w.length > 3);
  const meaningful = words.filter(w =>
    !/(accept|accett|acept|accepte|akzeptier|annehm|image|immagine|visual|this|that|questo|questa|cosi|bene|okay|visible|currently)/.test(w)
  );
  return meaningful.length === 0;
}

/**
 * A message that is *about the visual* (consent, generation request, revision)
 * is not an answer to a text/research question. Without this, "Yes, please
 * generate the visual" consumed the research-hypothesis stage and the server
 * ran the web search on the image-acceptance turn (live QA A).
 */
function isVisualTurnMessage(text) {
  const s = String(text || '');
  if (!s.trim()) return false;
  return mentionsVisual(s) && (participantConsentsToVisual(s) || participantRequestsVisualRevision(s));
}

/**
 * Removes question sentences that ask a checkpoint the conversation has already
 * consumed. A model can glue an answered question and the due one into a single
 * sentence ("...how would you check it—and, after that, may I generate this
 * visual...", live QA B attempt 1392); dropping that sentence is what stops the
 * repeat, and the caller re-appends the due question.
 */
function stripConsumedQuestions(reply, consumed) {
  const text = String(reply || '');
  if (!text.trim() || !Array.isArray(consumed) || !consumed.length) return text;
  const sentences = text.match(/[^.!?\n]+[.!?]?|\n+/g) || [text];
  const kept = sentences.filter((sentence) => {
    if (!/\?/.test(sentence)) return true;
    return !consumed.some((cp) => cp.question && closingQuestionMatches(sentence, cp.question));
  });
  return kept.join('').replace(/[ \t]+$/g, '').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Removes sentences that ANNOUNCE completion while the assessment is not
 * actually being closed. Live runs announced "Report in preparazione." or
 * "the assessment is complete" and then kept asking questions (attempts 1382,
 * 1390), which reads as a broken page.
 */
function stripPrematureCompletion(reply) {
  const text = String(reply || '');
  if (!text.trim()) return text;
  const sentences = text.match(/[^.!?\n]+[.!?]?|\n+/g) || [text];
  const kept = sentences.filter((sentence) =>
    !/(report in preparazione|report is being prepared|assessment is complete|the test is complete|test is now complete|you have completed the shorTest|you have completed the shortest|hai completato il|valutazione inviata|results have been recorded)/i.test(sentence)
  );
  return kept.join('').replace(/[ \t]+$/g, '').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Removes a FALSE claim that an existing visual was not generated. The model
 * still occasionally denies the image even though it is stored in the
 * conversation (live API run 1408: "Mi accorgo che il visual non è stato
 * effettivamente generato" after an accepted visual). The VISUAL STATE note is
 * the prompt-side guard; this is the deterministic backstop.
 */
function stripFalseVisualDenial(reply, hasVisuals) {
  if (!hasVisuals) return String(reply || '');
  const text = String(reply || '');
  if (!text.trim()) return text;
  const sentences = text.match(/[^.!?\n]+[.!?]?|\n+/g) || [text];
  const kept = sentences.filter((sentence) =>
    !/(non\s+è\s+stato(?:\s+effettivamente)?\s+generat|senza\s+averlo(?:\s+effettivamente)?\s+generat|senza\s+(?:averlo\s+)?generat[oa]|non\s+(?:l['’]|lo\s+|la\s+)?ho(?:\s+effettivamente)?\s+generat|non\s+(?:l['’]|lo\s+|la\s+)?ho(?:\s+effettivamente)?\s+(?:mostrat|visualizzat|invi)|non\s+ho\s+(?:mostrato|visualizzato|inviato)|non\s+vedo\s+(?:un|il)\s+visual|il\s+visual\s+non\s+(?:è|e)\s+stato\s+generat|non\s+c['’]?è\s+(?:un|il|nessun)\s+visual|non\s+(?:sono|sei)\s+riuscit[oa]\s+a\s+generare|not\s+(?:been\s+)?generated|without\s+(?:actually\s+)?generating|i\s+(?:haven['’]?t|have\s+not|didn['’]?t|did\s+not)(?:\s+actually)?\s+(?:generat|shown?|display(?:ed)?|sent)|no\s+visual\s+(?:was|has\s+been)\s+generated|there['’]?s\s+no\s+visual|i\s+(?:don['’]?t|do\s+not)\s+see\s+(?:a|the)\s+visual|no\s+(?:image|visual|asset|picture|illustration|graphic)(?:\s+asset)?[^.!?]{0,40}(?:produced|generated|created|shown|displayed|made)|(?:image|visual|asset|picture|illustration|graphic)(?:\s+asset)?[^.!?]{0,30}(?:was|were|has|have|is|are|had)\s+not[^.!?]{0,25}(?:produced|generated|created|shown|displayed|made)|never(?:\s+actually)?\s+(?:produced|generated|created|shown|displayed))/i.test(sentence)
  );
  return kept.join('').replace(/[ \t]+$/g, '').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Removes a false "I cannot generate an image" claim. Image generation is
 * server-owned: the system generates the visual once the brief is agreed and the
 * participant consents (live QA B run 1447: "I can't generate the image here"
 * before the system did generate it).
 */
function stripFalseGenerationRefusal(reply) {
  const text = String(reply || '');
  if (!text.trim()) return text;
  const sentences = text.match(/[^.!?]+\?|[^.!?\n]+[.!?]?|\n+/g) || [text];
  const kept = sentences.filter((sentence) =>
    !/(non\s+posso\s+(?:generare|creare|produrre)[^.!?]{0,45}(?:immagine|visual|cartolina|grafic)|non\s+posso\s+(?:mostrare|inserire)[^.!?]{0,35}(?:immagine|visual)|la\s+generazione\s+di\s+immagini\s+non|image\s+generation\s+is\s+not\s+available|i\s+(?:can['’]?t|cannot|can\s+not)\s+(?:generate|create|produce)[^.!?]{0,45}(?:image|visual|graphic|picture))/i.test(sentence)
  );
  return kept.join('').replace(/[ \t]+$/g, '').replace(/\n{3,}/g, '\n\n').trim();
}
function stripQuestionSentences(reply) {
  const text = String(reply || '');
  if (!text.trim()) return text;
  const sentences = text.match(/[^.!?\n]+[.!?]?|\n+/g) || [text];
  const kept = sentences.filter((sentence) => !/\?\s*$/.test(sentence.trim()));
  return kept.join('').replace(/[ \t]+$/g, '').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Pure stage-cursor decision (used inline in the message path and unit-tested):
 * if the draft asks any checkpoint OTHER than the one that is due — earlier
 * (a repeat of an answered question) or later (a skip) — replace its question
 * with the due one. Otherwise leave the draft untouched.
 *
 * Two guarantees live here:
 *   - already-consumed questions are stripped first, so a reply can never repeat
 *     a question the participant has answered;
 *   - server-owned due questions (image consent and the prompt's required
 *     sub-questions) are enforced in the conversation language.
 */
function enforceStageCursor({ plan, answers, draftReply }) {
  const due = nextDueQuestion(plan, answers);
  // When every checkpoint is already consumed there is nothing to enforce, and
  // stripping "consumed" questions would remove a question the server itself
  // just re-asked (e.g. the final question after the answer was rejected as
  // incomplete), leaving an empty reply. Leave the draft untouched in that case.
  if (!due) {
    return { reply: draftReply, changed: false, due: null, matched: null };
  }
  const timeline = buildStageTimeline(plan).map((e, i) => ({ ...e, order: i }));
  // Match the draft against the FULL timeline (including web questions and
  // sub-questions), so a jump to a later stage's question is detected.
  const consumed = timeline.filter((e) =>
    e.question && !e.optional && !e.conditional && !e.isOpening &&
    e.order < due.order
  );
  const reply = stripConsumedQuestions(draftReply, consumed);
  const matchable = timeline.filter(e => e.question && !e.optional && !e.conditional && !e.isOpening);
  const matched = replyAsksCheckpoint(reply, matchable);
  // Consent and required sub-questions are server-owned exact asks: after
  // stripping, make the due question the reply's only question.
  if (due.kind === 'image-consent' || due.kind === 'sub-question') {
    const lastQuestionText = (String(reply || '').match(/[^.!?\n]*\?/g) || []).slice(-1)[0] || '';
    // Only the LAST question is the one the participant answers. If the reply
    // mentions the due phrase earlier but ends on another stage's question, the
    // due question must be enforced (live postcard run 1427: brief before
    // stronger-action).
    const alreadyAsked = closingQuestionMatches(lastQuestionText, due.question) ||
      replyAsksSubQuestion(reply, due.askedRegex);
    if (alreadyAsked) {
      return { reply, changed: reply !== draftReply, due, matched };
    }
    const enforced = enforceFinalQuestion(reply, due.question);
    return { reply: enforced, changed: enforced !== draftReply, due, matched };
  }
  // A due web stage carries no question; the reactive server search handles it.
  if (!due.question) return { reply, changed: reply !== draftReply, due, matched };
  // Every live turn must end with a question. If stripping the consumed
  // questions left none, ask the due one (this is also what replaces a draft
  // that only repeated an already-answered question).
  if (!replyAsksQuestion(reply)) {
    const enforced = enforceFinalQuestion(reply, due.question);
    return { reply: enforced, changed: enforced !== draftReply, due, matched };
  }
  // A non-prose question is the admin's exact wording. If the model paraphrased
  // it, enforce the verbatim question so the participant always sees the
  // approved protocol wording (QA B: the feasibility question was paraphrased
  // and the planned follow-up was never recognised).
  if (!due.prose) {
    const flatText = (s) => foldText(String(s || '')).replace(/\s+/g, ' ').trim();
    const dueFlat = flatText(due.question);
    if (dueFlat && !flatText(reply).includes(dueFlat)) {
      const enforced = enforceFinalQuestion(reply, due.question);
      return { reply: enforced, changed: enforced !== draftReply, due, matched };
    }
  }
  if (matched === null || matched === due.order) {
    return { reply, changed: reply !== draftReply, due, matched };
  }
  const enforced = enforceFinalQuestion(reply, due.question);
  return { reply: enforced, changed: enforced !== draftReply, due, matched };
}

/**
 * Pure acceptance decision: an image turn MUST end by asking accept/revise, in
 * the conversation's language.
 *
 * The server always owns this question. Relying on the model's own phrasing let
 * a reasoning model answer an Italian image turn with the English
 * "Do you accept this visual ... Reply "Accept" or "Revise"" (live browser run,
 * test 24, 2026-12-03): the whole conversation was Italian and only this
 * server-enforced step switched language. Keeping the localized prompt
 * verbatim makes the step deterministic for every test and language.
 */
function enforceAcceptanceReply({ reply, language }) {
  const replyText = String(reply || '').trim();
  const lang = VISUAL_CONFIRM_PROMPTS[language] ? language : 'en';
  const confirmPrompt = VISUAL_CONFIRM_PROMPTS[lang];
  if (asksVisualAcceptOrRevise(replyText) && closingQuestionMatches(replyText, confirmPrompt)) {
    return { reply: replyText, changed: false, prompt: null };
  }
  const enforced = enforceFinalQuestion(replyText, confirmPrompt);
  return { reply: enforced, changed: enforced !== replyText, prompt: confirmPrompt };
}

/**
 * A durable, server-owned statement of which visuals already exist, appended to
 * the model's system context. Images are stored in `TestAnswer.components`, not
 * in the text history, so after a few turns the model can deny that a visual was
 * generated at all (UI run 2373: it asked the participant to waive the postcard
 * and the validation visual that were already generated and accepted).
 */
function buildVisualStateNote(answers) {
  const visuals = (Array.isArray(answers) ? answers : []).filter((a) => a.components && a.components.imageUrl);
  if (!visuals.length) return '';
  return "\n\nVISUAL STATE (server-owned and authoritative): " +
    visuals.map((a) => `the visual "${a.components.imageLabel || 'visual'}" was already generated and shown to the participant (message ${a.messageIndex})`).join('; ') +
    ". These images exist in this conversation. Never claim that a visual was not generated and never propose to generate it again as if it were missing. If the participant accepted one, keep it; only an explicit revision request authorises a new image.";
}

// Neutral in-image labels used when the prompt does not define one for the
// current image purpose.
const IMAGE_CONTENT_LABELS = {
  required: {
    it: 'Proposta da verificare', en: 'Proposal to verify', fr: 'Proposition à vérifier',
    es: 'Propuesta a verificar', de: 'Vorschlag zur Prüfung'
  },
  optional: {
    it: 'Scenario ipotetico', en: 'Hypothetical scenario', fr: 'Scénario hypothétique',
    es: 'Escenario hipotético', de: 'Hypothetisches Szenario'
  }
};

/**
 * Pick the label baked INTO the generated image, by image purpose.
 *
 * The old code took the first "labelled «...»" in the prompt, so every image —
 * including the validation visual — inherited the optional postcard's label
 * (UI run 2373: the validation visual was titled "Scenario ipotetico"). Labels
 * are now matched to the stage that is actually being generated: the optional
 * postcard vs the required visual, and for the required visual the internal
 * ("Proposta da verificare") vs market ("Concept in valutazione") variant.
 */
function pickImageLabel({ systemPrompt, plan, existingAnswers, message, existingImageCount = 0, revision = false } = {}) {
  const language = (plan && plan.language) || detectLanguageOrDefault(systemPrompt, 'en');
  const declinedOptional = ((plan && plan.imageStages) || []).some((s) => s.optional) &&
    (Array.isArray(existingAnswers) ? existingAnswers : []).some((a) => a.userMessage && participantDeclinesVisual(a.userMessage));
  const wantsRequired = revision || existingImageCount > 0 || declinedOptional;
  const fallbackGroup = wantsRequired ? IMAGE_CONTENT_LABELS.required : IMAGE_CONTENT_LABELS.optional;
  const fallback = fallbackGroup[language] || fallbackGroup.en;

  // Labels are parsed per image stage, so the optional postcard's label can
  // never be used for the validation visual and vice versa.
  const stages = (plan && plan.imageStages) || [];
  const stage = wantsRequired ? stages.find((s) => !s.optional) : stages.find((s) => s.optional);
  const labels = stage && Array.isArray(stage.imageLabels) ? stage.imageLabels.filter(Boolean) : [];
  if (!labels.length) return fallback;
  if (labels.length === 1 || !wantsRequired) return labels[0];

  // A required visual can define an internal variant and a market variant
  // ("«Concept in valutazione» for an undeveloped market proposal or «Proposta
  // da verificare» for an internal change"). Pick by what the conversation is
  // actually about.
  const conversation = [
    ...(Array.isArray(existingAnswers) ? existingAnswers.map((a) => String(a.userMessage || '')) : []),
    String(message || '')
  ].join(' ');
  const looksInternal = /(interno|interna|internal|processo|process|ufficio|office|collegh|team|studio)/i.test(conversation);
  const looksMarket = /(mercato|market|prodotto|product|servizio|service|vendit|sales|campagna)/i.test(conversation);
  const text = String(systemPrompt || '');
  const variantOf = (label) => {
    const idx = text.indexOf(label);
    if (idx === -1) return {};
    // Skip the closing quote/space right after the label before reading the
    // qualifying phrase ("... for an internal change").
    const raw = text.slice(idx + label.length).replace(/^[»"'«\s]+/, '').slice(0, 140);
    const tail = raw.split(/[«»"']|\b(?:or|oppure|and|e)\b|[,;.]/i)[0] || '';
    return {
      internal: /(internal|interno|interna|process|processo|ufficio|office)/i.test(tail),
      market: /(market|mercato|product|prodotto|service|servizio)/i.test(tail)
    };
  };
  const classified = labels.map((label) => ({ label, ...variantOf(label) }));
  if (looksInternal && !looksMarket) return (classified.find((c) => c.internal) || classified[0]).label;
  if (looksMarket && !looksInternal) return (classified.find((c) => c.market) || classified[0]).label;
  return classified[0].label;
}

/**
 * Server-owned image generation (inverted tool control).
 *
 * When the participant consents to the proposed visual — or asks for a
 * specified revision — the SERVER generates it instead of waiting for the model
 * to call `generate_image`. This removes the last model-dependent step: a model
 * that jumps to feasibility after the brief can no longer skip the image
 * (deployed QA A, attempt 1337). Returns the accept/revise reply and the tool
 * output, or null when it is not an image turn.
 */
async function maybeServerImage({ plan, existingAnswers, existingImageCount = 0, message = '', previousReply = '', systemPrompt = '', testContext = {} } = {}) {
  if (!plan || !plan.imageGenerationCap) return null;
  if (existingImageCount >= plan.imageGenerationCap) return null;

  // The image stage must actually be due on this turn. Without this guard a
  // stray "change" verb in an earlier stage (e.g. a feasibility answer "cambi
  // la data") could generate the required visual before the brief/audience
  // stages (tester run 1751).
  let dueAfterMessage = null;
  try {
    dueAfterMessage = nextDueQuestion(plan, [
      ...(Array.isArray(existingAnswers) ? existingAnswers : []),
      { messageIndex: 999999, userMessage: message, gptResponse: null, components: null }
    ]);
  } catch (e) { dueAfterMessage = null; }
  const imageStageDue = !!dueAfterMessage &&
    (dueAfterMessage.kind === 'image-consent' || dueAfterMessage.kind === 'image');

  const bareRevision = existingImageCount > 0 && participantRequestsRevisionWithoutDetails(message);
  const revision = existingImageCount > 0 && !bareRevision && (
    participantRequestsVisualRevision(message) ||
    (tutorAskedWhatToChange(previousReply) && hasVisualAttribute(message))
  );
  // A revision request is only valid when the tutor was actually asking to
  // accept/revise the visual or what to change. A passing mention of a screen
  // in an unrelated question ("aggiunge una schermata ... Qual è il vincolo?")
  // is not a visual context.
  const tutorAskedRevision = asksVisualAcceptOrRevise(previousReply) || tutorAskedWhatToChange(previousReply);
  const tutorOnVisual = asksVisualAcceptOrRevise(previousReply) ||
    (mentionsVisual(previousReply) && replyAsksQuestion(previousReply));
  // A plain "Sì" is a valid answer to the server's own consent question
  // ("Procedo a generare il visual da questo brief?"). The consent vocabulary
  // also accepts the first-person "procedo a generare", which the model's own
  // consent prompt invites (live API run 1404 repeated the question forever
  // because only "procedi a generare" was recognised).
  const shortAffirmation = /^(?:s[iì]|yes|ok|okay|va bene|procedi|procediamo|procedo|vai|d'accordo|daccordo)[.!]?$/i
    .test(String(message || '').trim());
  // Consent authorizes the NEXT planned image, not only the first one. After an
  // accepted postcard the required validation visual is the second stage; the old
  // `existingImageCount === 0` check made it impossible to generate and the tutor
  // repeated the consent question forever (live API postcard run 1426).
  const declinedOptional = (Array.isArray(existingAnswers) ? existingAnswers : [])
    .some(a => a.userMessage && participantDeclinesVisual(a.userMessage));
  const pendingImageStages = ((plan && plan.imageStages) || [])
    .filter(s => !(s.optional && declinedOptional));
  const hasPendingImageStage = existingImageCount < pendingImageStages.length;
  // The FIRST image may be the optional scenario postcard. Optional image stages
  // are not "due" in the cursor (they are a choice), so they are allowed on
  // consent without the due-guard. Required visuals still need the image stage
  // to be due, which is what blocks an early required image.
  const optionalFirstPending = existingImageCount === 0 && !declinedOptional &&
    pendingImageStages.some(s => s.optional);
  const consent = hasPendingImageStage &&
    (participantConsentsToVisual(message) || (shortAffirmation && tutorOnVisual));

  if (revision) {
    // A revision is only valid while the tutor is actually asking accept/revise
    // or what to change.
    if (!tutorAskedRevision) return null;
  } else if (!(imageStageDue || optionalFirstPending) || !consent || !tutorOnVisual) {
    return null;
  }

  const label = pickImageLabel({
    systemPrompt,
    plan,
    existingAnswers,
    message,
    existingImageCount,
    revision
  });

  const recentBriefs = (Array.isArray(existingAnswers) ? existingAnswers : [])
    .filter(a => a.userMessage && isSubstantiveFinalAnswer(a.userMessage))
    .slice(-1)
    .map(a => String(a.userMessage));
  const brief = [...recentBriefs, String(message || '')]
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 900) || 'the proposed concept';

  const prompt = `Create a clean, simple ${revision ? 'revised concept visual' : 'concept illustration'} for: ${brief}. Label it "${label}". No prices and no guaranteed results.`;

  const img = await executeTool('generate_image', { prompt, size: '1024x1024' }, {
    ...testContext,
    blockImageGeneration: false
  });
  if (!img || !img.url || img.error) return null;

  // The test's own language owns every server-authored prompt. The compiled
  // plan infers it from the prompt's verbatim questions; the raw system prompt
  // can be written in English ("Respond in the participant's language") and
  // must never be used as the prompt language.
  const lang = (plan && plan.language) ||
    detectLanguageOrDefault(message, detectLanguageOrDefault(systemPrompt, 'en'));
  const reply = VISUAL_CONFIRM_PROMPTS[lang] || VISUAL_CONFIRM_PROMPTS.en;
  return {
    reply,
    toolOutput: { name: 'generate_image', output: { url: img.url, size: img.size } }
  };
}

function buildServerSearchQuery({ answers, message } = {}) {
  const recent = (Array.isArray(answers) ? answers : [])
    .filter(a => a.userMessage && isSubstantiveFinalAnswer(a.userMessage))
    .slice(-2)
    .map(a => String(a.userMessage));
  const base = [...recent, String(message || '')].join(' ').replace(/\s+/g, ' ').trim();
  return base.slice(0, 400) || 'public evidence for the current proposal';
}

/** Compact transcript for the supervisor review (participant + tutor turns). */
function buildSupervisorTranscript(answers, currentMessage) {
  const rows = (Array.isArray(answers) ? answers : [])
    .filter(Boolean)
    .slice()
    .sort((a, b) => (Number(a.messageIndex) || 0) - (Number(b.messageIndex) || 0));
  const lines = [];
  for (const r of rows) {
    if (r.userMessage) lines.push(`P: ${String(r.userMessage).replace(/\s+/g, ' ').slice(0, 600)}`);
    if (r.gptResponse) lines.push(`T: ${String(r.gptResponse).replace(/\s+/g, ' ').slice(0, 600)}`);
    if (r.components && r.components.webSearch) lines.push('[web search shown]');
    if (r.components && r.components.imageUrl) lines.push('[image shown]');
  }
  if (currentMessage) lines.push(`P: ${String(currentMessage).replace(/\s+/g, ' ').slice(0, 600)}`);
  return lines.join('\n');
}

/**
 * The participant's CUMULATIVE answer to one checkpoint: the current message
 * plus any earlier messages the objective check flagged for the SAME question.
 *
 * A complete answer split across two messages (one turn gives the action/who,
 * the next the feedback) must be judged as a whole. Judging only the latest
 * message rejected each half until the participant repeated everything in one
 * message (tester run: Elisa QA, Test A). The flagged earlier messages carry
 * `components.objectiveStage` so their stage can be matched precisely.
 *
 * @param {Array} rows transcript rows
 * @param {{stageQuestion?:string, specTag?:string, includeIndex?:number, upToIndex?:number}} opts
 */
function buildCumulativeAnswer(rows, { stageQuestion = null, specTag = null, includeIndex = null, upToIndex = null } = {}) {
  const targetQ = foldText(stageQuestion || '');
  const parts = [];
  const sorted = (Array.isArray(rows) ? rows : [])
    .filter(Boolean)
    .slice()
    .sort((a, b) => (Number(a.messageIndex) || 0) - (Number(b.messageIndex) || 0));
  for (const r of sorted) {
    if (!r.userMessage || !String(r.userMessage).trim()) continue;
    const mi = Number(r.messageIndex) || 0;
    if (upToIndex != null && mi > upToIndex) continue;
    const st = r.components && r.components.objectiveStage;
    const sameStage = st && (
      (targetQ && st.question && foldText(st.question) === targetQ) ||
      (specTag && st.specTag === specTag)
    );
    if (sameStage || (includeIndex != null && mi === includeIndex)) {
      parts.push(String(r.userMessage).trim());
    }
  }
  // Drop consecutive duplicates (a repeated message must not pad the answer).
  const unique = [];
  for (const p of parts) {
    if (!unique.length || unique[unique.length - 1] !== p) unique.push(p);
  }
  return unique.join('\n');
}

/**
 * The stage questions that come AFTER `afterOrder` in the plan timeline. Used to
 * detect guidance that drifted forward while the current answer's objective is
 * still unmet (the participant must not be advanced).
 */
function laterStageQuestions(plan, afterOrder) {
  try {
    return buildStageTimeline(plan)
      .map((e, i) => ({ ...e, order: i }))
      .filter((e) => e && e.question && Number(e.order) > Number(afterOrder))
      .map((e) => e.question);
  } catch (e) {
    return [];
  }
}

/**
 * Whether an answer supplied at least one CONCRETE element (a number, amount,
 * date, weekday or month). Used as a deterministic backstop for the "ask only
 * for the missing part" guidance: a targeted follow-up is only safe when the
 * participant actually supplied something concrete. An answer that supplies
 * none of the required content (e.g. "I don't like the colour of the form and
 * the office is noisy") must get the prompt's full question re-asked, which is
 * what re-tests an off-topic answer.
 */
function hasConcreteAnswerContent(text) {
  const s = String(text || '');
  if (!s.trim()) return false;
  if (/\d/.test(s)) return true;
  if (/(€|\$|£|\beuro\b|\beuros?\b|\bdollars?\b|\bsterline?\b)/i.test(s)) return true;
  if (/\b(lunedi|martedi|mercoledi|giovedi|venerdi|sabato|domenica|monday|tuesday|wednesday|thursday|friday|saturday|sunday|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|lunes|martes|miercoles|jueves|viernes|sabado|domingo|montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonntag)\b/i.test(s)) return true;
  if (/\b(gennaio|febbraio|marzo|aprile|maggio|giugno|luglio|agosto|settembre|ottobre|novembre|dicembre|january|february|march|april|may|june|july|august|september|october|november|december|janvier|fevrier|mars|avril|mai|juin|juillet|aout|septembre|octobre|novembre|decembre|enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)\b/i.test(s)) return true;
  return false;
}

/**
 * The question's final clause, as a standalone question. Deterministic safety
 * net for the "ask only for the missing information" guidance: when the
 * supervisor fails to produce a targeted follow-up and just repeats the whole
 * question, the server asks only its last clause (the specific item usually
 * still missing, e.g. "which cost item is most uncertain?" or "what feedback
 * will help you decide whether to continue?").
 */
function lastQuestionClause(question) {
  const q = String(question || '').trim();
  if (!q) return '';
  const parts = q
    .split(/\s*(?:,|;|\band\b|\be\b|\bet\b|\bo\b|\bund\b)\s+/i)
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length < 2) return '';
  let last = parts[parts.length - 1].replace(/\?+\s*$/, '').trim();
  if (!last) return '';
  last = last.charAt(0).toUpperCase() + last.slice(1);
  return last + '?';
}

/**
 * The first question checkpoint that has not been asked yet (or was asked but
 * never answered substantively). Returns null when every checkpoint is done.
 * `answers` must include the in-flight participant turn (userMessage set,
 * gptResponse null) so a just-answered question counts as answered.
 */
function imageAcceptanceState(rows, plan, imageIndex) {
  if (!plan || !plan.requiresAcceptance) return 'not-required';
  const accepted = rows.some(r =>
    (Number(r.messageIndex) || 0) > imageIndex && r.userMessage &&
    participantAcceptsVisual(r.userMessage, { imageWaiverAllowed: !!(plan && plan.imageWaiverAllowed) })
  );
  return accepted ? 'accepted' : 'pending';
}

function imageAcceptanceDue(cp, idx, lang) {
  return {
    ...cp,
    order: idx,
    timelineIndex: idx,
    kind: 'image-consent',
    question: VISUAL_CONFIRM_PROMPTS[lang] || VISUAL_CONFIRM_PROMPTS.en
  };
}

function nextDueQuestion(plan, answers) {
  const timeline = buildStageTimeline(plan);
  if (!timeline.length) return null;
  const rows = (Array.isArray(answers) ? answers : [])
    .filter(Boolean)
    .slice()
    .sort((a, b) => (Number(a.messageIndex) || 0) - (Number(b.messageIndex) || 0));
  // Global objective tracking: stages whose objective was already met by an
  // earlier participant answer are marked in components.satisfiedStages and
  // skipped exactly like consumed stages.
  const satisfiedOrders = new Set();
  for (const r of rows) {
    const ss = r.components && r.components.satisfiedStages;
    if (Array.isArray(ss)) {
      for (const o of ss) {
        const n = Number(o);
        if (Number.isFinite(n)) satisfiedOrders.add(n);
      }
    }
  }
  const imageRowIndices = rows
    .filter(r => r.components && r.components.imageUrl)
    .map(r => Number(r.messageIndex) || 0)
    .sort((a, b) => a - b);
  const imagesGenerated = imageRowIndices.length;
  // An answer the objective check rejected (components.objectiveOk === false)
  // must NOT consume its stage: it stays due until the participant answers it
  // properly. This is what makes the AI objective verdict deterministic.
  const objectiveOk = (r) => !(r.components && r.components.objectiveOk === false);
  const isAnswer = (r) =>
    objectiveOk(r) && r.userMessage && isSubstantiveFinalAnswer(r.userMessage) && !isDeferredAnswer(r.userMessage) &&
    !isBareVisualAcceptance(r.userMessage) && !isVisualTurnMessage(r.userMessage);
  // The image BRIEF answer naturally mentions the visual ("Titolo ... visual"),
  // which the revision detector can read as a revision request. For the brief
  // stage that exclusion is wrong: a substantive answer IS the brief (live test
  // 24, attempts 1416/1417: the brief was asked twice).
  const isBriefAnswer = (r) =>
    objectiveOk(r) && r.userMessage && isSubstantiveFinalAnswer(r.userMessage) && !isDeferredAnswer(r.userMessage) && !isBareVisualAcceptance(r.userMessage);
  const lang = (plan && plan.language) || 'en';
  // The optional pre-research postcard is waived when the participant declines it
  // or when the research step has already run without one. Its stage then yields
  // no image and must not consume the next image slot.
  const optionalDeclinedOrPassed = rows.some(r => r.userMessage && participantDeclinesVisual(r.userMessage)) ||
    rows.some(r => r.components && r.components.webSearch);
  // Images are consumed BY IMAGE STAGE, not by a global "any image exists" flag:
  // a plan with an optional postcard plus a required validation visual must not
  // treat the validation stage as done when only the postcard exists (deployed
  // UI run, attempt 1373: the visual stage was skipped and the final question
  // was enforced before the visual).
  let imagesConsumed = 0;
  // `cursor` = the messageIndex of the last consumed answer, so each stage is
  // matched against the transcript AFTER the previous one (order enforcement).
  let cursor = -1;

  for (let idx = 0; idx < timeline.length; idx++) {
    const cp = timeline[idx];
    const at = (mi) => Number(mi) || 0;
    if (cp.isOpening || cp.conditional) continue;
    if (satisfiedOrders.has(idx)) continue;

    if (cp.kind === 'sub-question') {
      // A required sub-question is consumed when a tutor reply asks it (in any
      // language, matched by meaning) AND the participant answers it. The ask
      // may come slightly out of order (models sometimes confirm the focus after
      // the idea); what is NOT accepted is a late ask after the prompt's own
      // final question, which would be the "went back after the final answer"
      // regression. The boundary is the final question's own row — but a reply
      // that both quotes the final question in a preamble AND asks this sub
      // (live API run 1402) is not that boundary.
      let bound = Infinity;
      if (plan && plan.finalQuestion) {
        const finalRow = rows.find(r => {
          const mi = at(r.messageIndex);
          if (mi < cursor || !r.gptResponse) return false;
          // Use the stricter paraphrase matcher: the looser one treated the
          // stronger-action question as the final question, so the why answer
          // after it fell outside the boundary and the sub was re-asked (live
          // test 24, attempt 1416).
          if (!replyCoversQuestion(String(r.gptResponse), plan.finalQuestion)) return false;
          return !replyAsksSubQuestion(String(r.gptResponse), cp.askedRegex);
        });
        if (finalRow) bound = at(finalRow.messageIndex);
      }
      const asked = cp.askedRegex ? rows.find(r => {
        const mi = at(r.messageIndex);
        return mi >= cursor && mi < bound && r.gptResponse && replyAsksSubQuestion(String(r.gptResponse), cp.askedRegex);
      }) : null;
      if (!asked) return { ...cp, order: idx, timelineIndex: idx };
      const ans = rows.find(r => {
        const mi = at(r.messageIndex);
        const answered = isAnswer(r) || (cp.specTag === 'focus' && isConfirmationAnswer(r.userMessage));
        // The answer may share the row where the final question was asked: the
        // participant message at that index happened BEFORE the tutor asked the
        // final question, so it is still a valid answer to the sub-question.
        return mi > at(asked.messageIndex) && mi <= bound && answered;
      });
      if (!ans) return { ...cp, order: idx, timelineIndex: idx };
      cursor = at(ans.messageIndex) || cursor;
      continue;
    }

    if (cp.kind === 'image') {
      // Each image stage is matched to the image that carries its caption
      // ("Scenario ipotetico (facoltativo)" / "Visual da verificare"), so the
      // optional postcard can never satisfy the required validation visual.
      // Rows persisted before captions existed fall back to ordinal consumption.
      const stageDef = ((plan && plan.stages) || [])[cp.stageIndex] || {};
      const stageLabel = stageDef.label;
      const rowsHaveLabels = rows.some(r => r.components && r.components.imageUrl && r.components.imageLabel);
      if (stageLabel && rowsHaveLabels) {
        const producedRow = rows.find(r => r.components && r.components.imageUrl &&
          foldText(r.components.imageLabel) === foldText(stageLabel));
        if (producedRow) {
          // When the approved plan requires acceptance, the image stage is not
          // consumed until the participant actually accepts it (or an explicit
          // waiver is allowed by the plan). A rejection keeps accept/revise due.
          if (!cp.optional && imageAcceptanceState(rows, plan, Number(producedRow.messageIndex) || 0) === 'pending') {
            return imageAcceptanceDue(cp, idx, lang);
          }
          cursor = Math.max(cursor, Number(producedRow.messageIndex) || 0);
          continue;
        }
        // The optional postcard is a choice: the cursor never forces it.
        if (cp.optional) continue;
        // Required stage without its image → fall through to brief/consent.
      } else {
        if (cp.optional) {
          const skipped = imagesConsumed === 0 && optionalDeclinedOrPassed;
          if (!skipped && imagesConsumed < imagesGenerated) {
            cursor = Math.max(cursor, imageRowIndices[imagesConsumed] || 0);
            imagesConsumed += 1;
          }
          continue;
        }
        if (imagesConsumed < imagesGenerated) {
          const imgIdx = imageRowIndices[imagesConsumed] || 0;
          if (imageAcceptanceState(rows, plan, imgIdx) === 'pending') {
            return imageAcceptanceDue(cp, idx, lang);
          }
          cursor = Math.max(cursor, imgIdx);
          imagesConsumed += 1;
          continue;
        }
      }
      let askedIdx = -1;
      if (cp.question) {
        for (const r of rows) {
          if (at(r.messageIndex) >= cursor && r.gptResponse && closingQuestionMatches(String(r.gptResponse), cp.question)) {
            askedIdx = at(r.messageIndex);
            break;
          }
        }
      }
      if (askedIdx === -1) {
        // A brief asked in the model's own words still counts.
        const v = rows.find(r => at(r.messageIndex) >= cursor && r.gptResponse && mentionsVisual(String(r.gptResponse)) && replyAsksQuestion(String(r.gptResponse)));
        if (v) askedIdx = at(v.messageIndex);
      }
      const briefAnswer = askedIdx !== -1 ? rows.find(r => at(r.messageIndex) > askedIdx && isBriefAnswer(r)) : null;
      if (askedIdx === -1 || !briefAnswer) return { ...cp, order: idx, timelineIndex: idx };
      cursor = at(briefAnswer.messageIndex) || cursor;
      return {
        ...cp,
        order: idx,
        timelineIndex: idx,
        kind: 'image-consent',
        question: IMAGE_CONSENT_PROMPTS[lang] || IMAGE_CONSENT_PROMPTS.en
      };
    }

    // Non-image optional stages are never cursor-enforced.
    if (cp.optional) continue;

    if (cp.kind === 'web') {
      // A search stage is consumed only when its search AND its after-search
      // question have been answered. This keeps the cursor past the web step so
      // the next prose stage starts after the participant's evidence answer.
      const search = rows.find(r => at(r.messageIndex) >= cursor && r.components && r.components.webSearch);
      if (!search) return { ...cp, order: idx, timelineIndex: idx, question: null };
      let qIdx = at(search.messageIndex);
      if (cp.question) {
        const qRow = rows.find(r => at(r.messageIndex) >= qIdx && r.gptResponse && closingQuestionMatches(String(r.gptResponse), cp.question));
        // The after-search question must actually have been ASKED before the
        // stage counts as consumed. Without this, the first substantive answer
        // after the search (e.g. the feasibility answer) satisfied the web stage
        // and the prompt's mandated comparison question was skipped entirely
        // (UI run: after the second search the tutor jumped to feasibility).
        if (!qRow) return { ...cp, order: idx, timelineIndex: idx };
        qIdx = at(qRow.messageIndex);
      }
      // The alternatives/decision stage needs a real CHOICE, not a restatement of
      // the comparison criteria. Live test 24, attempt 1416: the participant wrote
      // "Confrontiamo le alternative..." and the server moved to feasibility
      // without a chosen solution.
      const isDecisionStage = isDecisionQuestion(cp.question);
      const ans = rows.find(r => at(r.messageIndex) > qIdx && (isDecisionStage ? (objectiveOk(r) && isDecisionAnswer(r.userMessage)) : isAnswer(r)));
      if (!ans) return { ...cp, order: idx, timelineIndex: idx };
      cursor = at(ans.messageIndex);
      continue;
    }

    if (!cp.question) continue;
    if (cp.prose) {
      // Prose stage: use the tutor's next question that does NOT belong to a
      // later stage (skip past any earlier jump), then one substantive answer.
      // Sub-questions of this same stage are not "later stages"; they are
      // consumed by their own checkpoints right after this one.
      //
      // Exclude ANY sub-question and ANY earlier-stage question from being read
      // as this stage's ask. Live test 24, attempt 1416: the repeated focus
      // question (#6) was accepted as the idea question, so the idea stage was
      // consumed and the cursor jumped to who-else after a short focus answer.
      const laterQuestions = timeline.slice(idx + 1)
        .filter(x => x.kind !== 'sub-question')
        .map(x => x.question).filter(Boolean);
      const earlierQuestions = timeline.slice(0, idx)
        .filter(x => x.kind !== 'sub-question')
        .map(x => x.question).filter(Boolean);
      const subEntries = timeline.filter(x => x.kind === 'sub-question' && x.askedRegex);
      const isOtherAsk = (text) =>
        subEntries.some(x => replyAsksSubQuestion(text, x.askedRegex)) ||
        earlierQuestions.some(q => replyCoversQuestion(text, q)) ||
        laterQuestions.some(q => replyCoversQuestion(text, q));
      const reply = rows.find(r => {
        if (at(r.messageIndex) < cursor || !r.gptResponse || !replyAsksQuestion(String(r.gptResponse))) return false;
        return !isOtherAsk(String(r.gptResponse));
      });
      if (!reply) return { ...cp, order: idx, timelineIndex: idx };
      const ans = rows.find(r => at(r.messageIndex) > at(reply.messageIndex) && isAnswer(r));
      if (!ans) return { ...cp, order: idx, timelineIndex: idx };
      cursor = at(ans.messageIndex) || cursor;
      continue;
    }
    let askedIdx = -1;
    for (const r of rows) {
      if (at(r.messageIndex) >= cursor && r.gptResponse && closingQuestionMatches(String(r.gptResponse), cp.question)) {
        askedIdx = at(r.messageIndex);
        break;
      }
    }
    if (askedIdx === -1) return { ...cp, order: idx, timelineIndex: idx };
    const answer = rows.find(r => at(r.messageIndex) > askedIdx && isAnswer(r));
    if (!answer) return { ...cp, order: idx, timelineIndex: idx };
    cursor = at(answer.messageIndex) || cursor;
  }
  return null;
}

const VISUAL_NOUNS = [
  'visual', 'immagine', 'grafic', 'schermata', 'screenshot', 'image', 'picture', 'poster', 'flyer',
  'banner', 'infografic', 'locandina', 'illustrazione', 'diagram', 'diagramma', 'illustrat', 'schema',
  'mockup', 'wireframe', 'flowchart', 'cartolina', 'cartoline', 'postcard'
];

function mentionsVisual(text) {
  const s = String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  return VISUAL_NOUNS.some(noun => s.includes(noun));
}

/**
 * Whether a new image must be BLOCKED on this turn.
 *
 * The prompt's own image budget is the hard cap (`imageBudget`): a prompt that
 * defines N image purposes can produce at most N images. Within that budget, a
 * new image is allowed when the participant asks for a change OR explicitly
 * consents to the visual the tutor just proposed, and the tutor's previous turn
 * was about the visual. A substantive final answer (e.g. "tomorrow I will add
 * the consent checkbox") is not a visual turn, so it can never unlock a
 * regeneration — the mechanism behind the "another image after the final answer"
 * runs (attempts 1265/1266).
 */
function shouldBlockImageGeneration({ existingImageCount = 0, imageBudget = Infinity, message = '', previousReply = '' } = {}) {
  if (existingImageCount >= imageBudget) return true;
  if (existingImageCount < 1) return false;
  // A "Revise" without details must not generate: ask what to change first.
  if (participantRequestsRevisionWithoutDetails(message)) return true;
  const wantsNewImage = participantRequestsVisualRevision(message) ||
    (tutorAskedWhatToChange(previousReply) && hasVisualAttribute(message)) ||
    participantConsentsToVisual(message);
  if (!wantsNewImage) return true;
  const tutorOnVisual = asksVisualAcceptOrRevise(previousReply) ||
    (mentionsVisual(previousReply) && replyAsksQuestion(previousReply));
  return !tutorOnVisual;
}

/**
 * Detects whether the participant's message is an explicit ACCEPTANCE of the
 * visual (rather than a revision request). Used to unlock the FINAL question
 * stage of the assessment: the tutor must ask one concrete next-action question
 * AFTER the accept and BEFORE completion. A message that is neither a revision
 * cue nor empty is treated as an acceptance so the check can never lock the
 * attempt open (worst case a plain textual answer is misread as acceptance and
 * the participant still has to answer one more question before the report).
 */
function participantAcceptsVisual(text, opts = {}) {
  const s = String(text || '').trim();
  if (!s) return false;
  if (participantRequestsVisualRevision(s)) return false;
  // An explicit decline is only acceptance when the approved plan allows
  // skipping the visual with a written brief.
  if (participantDeclinesVisual(s)) return !!opts.imageWaiverAllowed;
  // Plain rejection phrases ("No", "Non mi piace", "Non accetto", "Rifiuto",
  // "Reject", "Not good") are NOT acceptance. They are not revision requests
  // either, but they must not unlock the gate while the approved plan requires
  // an explicit acceptance.
  if (/(?:^|[.!?;,:\s])(?:no|nope|rifiuto|annulla|reject|decline|cancel)(?:[.!?,;:\s]|$)|non\s+(?:mi\s+piace|accetto|va\s+bene|lo\s+voglio|mi\s+convince|va|e\s+(?:giusto|corretto)|è\s+(?:giusto|corretto))|non\s+va\s+bene|non\s+corretto|sbagliat|i\s+(?:don['’]?t|do\s+not)\s+(?:like|accept)|not\s+(?:accepted|good|right|correct)|wrong|incorrect/i.test(s)) {
    return false;
  }
  return true;
}

// Short, anchored affirmations that unambiguously mean "I accept the visual as
/**
 * Detects whether a reply ALREADY asks the participant to accept or revise the
 * visual, in any supported language, regardless of whether that question is the
 * final sentence. The image-turn enforcement below uses this so the localized
 * accept/revise prompt is appended ONLY when the model did not ask at all. The
 * previous "ends with ?" test missed model phrasings that ask the question but
 * close with a period ("...Rispondi Accetta oppure Modifica."), so the server
 * appended a second identical question — the doubled accept/revise bug seen on
 * every image turn across attempts 1250/1251/1252.
 */
function asksVisualAcceptOrRevise(text) {
  const s = String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  if (!s.trim()) return false;
  if (/accettare|accetti|accettarlo|accetta|accettato|vuoi\s+(accettare|modificare)|rispondi\s+["' ]?(accetta|modifica)|modificare\s+(il|questo)\s+visual|accept\s+(this|it|the).{0,40}(visual|image).{0,40}(revise|modify|change)|revise\s+(this|the)\s+(visual|image)|accept\s+or\s+(revise|modify)|do\s+you\s+(accept|like)\s+(this|the)\s+(visual|image)/.test(s)) {
    return true;
  }
  // Generic multi-language check: the reply already offers an acceptance verb
  // AND a revision verb in the same short closing window, in any supported
  // language and any wording ("Rispondi con ACCEPT ... oppure REDO o MODIFY").
  // Without this, an admin prompt that defines its own ACCEPT/REDO/MODIFY
  // vocabulary got the server's prompt stacked on top of it (duplicate ask).
  const tail = s.slice(-320);
  const acceptVerb = /(accept|accett|acept|accepte|akzeptier|annehm)/.test(tail);
  const reviseVerb = /(redo|modify|modific|revise|révis|revis|modificar|überarbeit|uberarbeit|andern|ander)/.test(tail);
  return acceptVerb && reviseVerb;
}

/**
 * Whether the tutor's reply asks a question about the COMPARISON stage: which
 * existing solution to adopt, or how to evolve the idea in light of the
 * comparison (and why). The server can only inspect wording, so the cue list is
 * generous across languages — a false negative appends one extra question,
 * which is far cheaper than skipping the comparison stage altogether.
 *
 * Why this exists: the previous rule only required the reply to end with SOME
 * question. When the model asked its next-step question instead ("which meeting
 * would you test on?"), the comparison follow-up was never added — the tester's
 * "after the web search the tutor skips the follow-up and moves straight to the
 * next step" (attempt 1267), even with the server-side guard in place.
 */
const COMPARISON_QUESTION_CUES = [
  // Italian — only phrases that tie the choice to the MARKET COMPARISON. Bare
  // words like "confronto"/"differenza" are deliberately excluded: they also
  // appear in "confrontare i campioni" or "confronto prezzi", which made the
  // detector skip the follow-up on a live run (ring-size test).
  'adott', 'alla luce del confronto', 'rispetto alla tua idea', 'rispetto all idea',
  'evolvere la tua idea', 'migliorare la tua idea', 'miglioreresti la tua',
  'quale soluzione', 'quale di queste', 'soluzioni esistenti', 'soluzione esistente',
  'concorrent', 'differenziare la tua', 'differenziarla', 'per differenziar',
  'proseguire con la tua', 'modificare o restringere',
  // English
  'adopt', 'in light of', 'evolve your idea', 'improve your idea', 'which solution',
  'which of these', 'existing solution', 'competitor', 'differentiate your', 'proceed with your',
  // French
  'adopter', 'evoluer votre', 'ameliorer votre', 'quelle solution', 'concurrent',
  // Spanish
  'adoptar', 'evolucionar su', 'mejorar su', 'que solucion', 'competidor',
  // German
  'ubernehmen', 'weiterentwickeln', 'verbessern sie', 'welche losung', 'wettbewerb'
];

function replyAsksComparisonQuestion(text) {
  const s = String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  if (!s) return false;
  // Comparison questions live at the end of the reply; a short window keeps a
  // cue mentioned earlier in a long analysis from masking a missing follow-up.
  const tail = s.slice(-700);
  if (!tail.includes('?')) return false;
  return COMPARISON_QUESTION_CUES.some(cue => tail.includes(cue));
}

// ---------------------------------------------------------------------------
// Prompt-driven search plan and follow-up questions
// ---------------------------------------------------------------------------
// The admin's prompt is the source of truth for both the number of web-search
// steps and the question each step must end with, so editing a prompt (or
// creating a new test) changes behaviour with no code change.
//
// A paragraph is a search STEP only when it instructs a search AND carries the
// question that step must end with — in the paragraph itself, or in the
// "after the search" paragraph immediately following it. This is what keeps
// global tool policy ("use web_search only when comparing…"), tool-handling
// rules ("after web search, ask…") and roadmaps ("idea -> research -> pilot")
// from being mistaken for stages. Those false stages were the reason tests
// 21-23 picked the visual clause "What to change?", test 18 picked the
// design-stage example question, and test 20 leaked instruction text.
const SEARCH_ACTION_RE = /(web[\s_-]?search|\bthen\s+search\b|\bsearch\s+(?:and|for|the|this|that|up\s+to|publicly|public|online|using)\b|\bresearch\s+(?:that|the|this|using|its|them|and)\b|\blook\s+up\b|\bbrowse\b|\bcheck\s+(?:in\s+)?public\s+sources\b|\bcerca(?:re|te|r[oà]|ndo)?\s+(?:sul|nel|con|una|le|i|il|tra|dei|delle|fonti|online|dopo|prima|quest)\b|\bfai\s+una\s+ricerca\b|\bricerca\s+(?:sul|sulle|sui|nelle|nei|con|delle|dei|fonti|una|le|online)\b|\bverifica\s+(?:nelle|sulle|con|le)\s+fonti\b|\brecherche[rz]?\b|\brecherchez\b|\bbuscar\b|\bbusque\b|\bsuche\b|\bsuchen\b)/i;
// A stage's question may sit in the paragraph right AFTER its search
// instruction ("AFTER WEB RESEARCH", "DOPO IL WEB", "VINCOLO DOPO IL
// CONFRONTO"). Allow up to two heading words before the marker.
const AFTER_SEARCH_HEADING_RE = /^(?:[^\s.]+\s+){0,2}(?:after|dopo|apres|despues|nach|tras)\b/i;
// Global tool-handling paragraphs describe policy; they are not stages, even
// when they mention "web search" and contain an "ask what to change" clause.
const TOOL_POLICY_HEADING_RE = /^\s*(tool|tools|tool handling|tool use|strumenti|uso degli strumenti|gestione strumenti|dopo gli strumenti)\b/i;
// Only an explicit instruction disables the tool. A prompt that merely mentions
// "web search" is not opting out.
const SEARCH_FORBIDDEN_RE = /(do not use (?:the )?(?:web|web[_ ]?search)|no web search|without (?:a )?web search|never (?:use|call) web[_ ]?search|non usare (?:la ricerca|il web|la ricerca web)|senza ricerca web|niente ricerca web)/i;
const INTERROGATIVE_RE = /\b(quale|quali|come|cosa|perch[eé]|chi|quando|quanto|which|what|how|why|who|when|where|combien|quel|quelle|comment|pourquoi|c[oó]mo|qu[eé]|welche|wie|warum)\b/i;

function foldText(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

/**
 * Normalises a question extracted from the prompt: strips wrapping quotes and
 * instruction prefixes, rejects instruction-shaped text, and guarantees a
 * single balanced sentence ending in "?". Returns null when the candidate is
 * not a usable question (so the caller can try the next one).
 */
function normalizePromptQuestion(raw) {
  let q = String(raw || '').trim();
  if (!q) return null;

  // If the instruction wraps the question in quotes, keep only the quoted part.
  // The opening quote only counts at a boundary, so an Italian apostrophe
  // ("l'ultima") is never treated as the start of a quoted question.
  const quoted = q.match(/(?:^|[\s(:\u201c«])["\u201c«']([^"\u201d»']{10,300}\?)\s*["\u201d»']/);
  if (quoted) {
    q = quoted[1];
  } else if (q.includes(':') && !/[?!]\s*$/.test(q)) {
    // "Ultima domanda deve essere esattamente: quale …?" -> drop the prefix.
    const after = q.slice(q.lastIndexOf(':') + 1);
    if (after.trim().length >= 10) q = after;
  }

  q = q.replace(/^[\s"'\u201c\u201d\u2018\u2019«»,;:.\-\u2013\u2014]+/, '').replace(/[\s"'\u201c\u201d\u2018\u2019«»]+$/, '');
  // A clause captured after "chiedi/ask" can start with a parenthetical
  // ("…, in una sola domanda, come …"). Keep the actual question.
  q = q.replace(/^(?:in\s+(?:una\s+sola\s+)?domanda|in\s+a\s+single\s+question|in\s+one\s+question|en\s+une\s+seule\s+question|en\s+una\s+sola\s+pregunta)\s*,\s*/i, '');
  q = q.replace(/\s+/g, ' ').trim();
  if (!q) return null;
  // Fragments that begin with punctuation or a closing bracket are not questions.
  if (!/^[\p{L}\p{N}"\u201c\u00ab]/u.test(q)) return null;

  // Still instruction-shaped → not a question the participant should be asked.
  if (/\b(deve essere esattamente|must be exactly|exactly the following|chiudi (?:con|il messaggio)|close (?:with|the message))\b/i.test(q)) return null;

  const folded = foldText(q);
  if (folded.length < 10 || folded.length > 300) return null;
  // Never mistake the visual or opening wording for a stage question.
  if (/visual|immagine|image|accett|accept/.test(folded)) return null;
  if (/sono il tuo|i am your|i'm your|sei shortutor|you are shortutor/.test(folded)) return null;
  if (!/[a-z0-9]/i.test(q)) return null;

  if (!q.endsWith('?')) q += '?';
  return q.charAt(0).toUpperCase() + q.slice(1);
}

/**
 * The question a single prompt paragraph defines for its stage, if any.
 * Priority: the prompt's quoted wording, then the last "?" sentence (stage
 * instructions close with the question they want), then an "ask / chiedi …"
 * clause written without a question mark.
 */
function blockQuestion(block) {
  const text = String(block || '');
  if (!text.trim()) return null;

  const quotedRe = /(?:^|[\s(:\u201c«])["\u201c«']([^"\u201d»']{10,300}\?)\s*["\u201d»']/g;
  for (const m of text.matchAll(quotedRe)) {
    const q = normalizePromptQuestion(m[1]);
    if (q) return q;
  }

  const sentences = text.split(/(?<=[.!?])\s+|\n+/).map(s => s.trim()).filter(Boolean);
  const questions = sentences.filter(s => s.endsWith('?'));
  for (let i = questions.length - 1; i >= 0; i--) {
    const q = normalizePromptQuestion(questions[i]);
    if (q) return q;
  }

  const askRe = /\b(?:chiedi|ask|demande[rz]?|pregunta|frage)\b\s*:?\s*([^.!?;\n]{15,240})/gi;
  for (const m of text.matchAll(askRe)) {
    const clause = m[1];
    if (!INTERROGATIVE_RE.test(clause)) continue;
    const q = normalizePromptQuestion(clause);
    if (q) return q;
  }

  return null;
}

/**
 * Reads the web-search plan from the admin's prompt: how many search steps it
 * defines, the question each step must end with, and whether it forbids the
 * tool. Re-read on every turn, so a new or edited prompt needs no code change.
 */
function promptSearchPlan(systemPrompt) {
  const prompt = String(systemPrompt || '');
  const blocks = prompt.split(/\n\s*\n/).map(b => b.trim()).filter(Boolean);
  if (!prompt.trim()) return { budget: 1, questions: [], forbidsSearch: false };
  if (SEARCH_FORBIDDEN_RE.test(foldText(prompt))) {
    return { budget: 0, questions: [], forbidsSearch: true };
  }

  const questions = [];
  blocks.forEach((block, i) => {
    if (TOOL_POLICY_HEADING_RE.test(block)) return;
    if (!SEARCH_ACTION_RE.test(block)) return;
    const own = blockQuestion(block);
    const next = blocks[i + 1] || '';
    const afterNext = next && AFTER_SEARCH_HEADING_RE.test(next) ? blockQuestion(next) : null;
    // A search mention with no question in reach is tool policy, not a step.
    if (!own && !afterNext) return;
    questions.push(afterNext || own);
  });

  return {
    budget: questions.length,
    questions,
    forbidsSearch: false
  };
}

/**
 * Backward-compatible accessor: the question of the FIRST search step.
 * Tests and callers that only need "the" question keep working.
 */
function extractRequiredFollowUpQuestion(systemPrompt) {
  return promptSearchPlan(systemPrompt).questions[0] || null;
}

/**
 * Decides whether a web-search reply needs this step's question appended.
 * Pure (no DB, no model), so the rule can be tested directly.
 *
 * `searchesShown` is the number of searches presented in EARLIER turns: it
 * selects which step of the prompt's plan this turn belongs to, so a two-step
 * plan asks the context question first and the alternatives question second.
 */
function chooseWebSearchFollowUp({ systemPrompt, replyText, searchesShown = 0 } = {}) {
  const plan = promptSearchPlan(systemPrompt);
  const text = String(replyText || '').trim();
  const stageIndex = plan.questions.length
    ? Math.min(Math.max(0, Number(searchesShown) || 0), plan.questions.length - 1)
    : 0;
  const stageQuestion = plan.questions[stageIndex] || null;
  const asksNothing = !replyAsksQuestion(text);
  const skippedStage = !asksNothing && replyAsksLaterStageQuestion(text);
  return {
    needed: asksNothing || skippedStage,
    reason: asksNothing ? 'reply-asked-nothing' : (skippedStage ? 'reply-skipped-stage' : 'reply-already-asked'),
    stageIndex,
    searchStepsInPrompt: plan.questions.length,
    forbidsSearch: plan.forbidsSearch,
    stageQuestion
  };
}

// Content words are enough to recognise the same question phrased slightly
// differently, without demanding an exact string match.
const QUESTION_STOPWORDS = new Set([
  'what', 'which', 'would', 'could', 'should', 'your', 'yours', 'about', 'their', 'this', 'that',
  'these', 'those', 'with', 'from', 'have', 'does', 'did', 'and', 'the', 'for', 'you', 'they',
  'quale', 'quali', 'della', 'dello', 'delle', 'degli', 'sono', 'come', 'cosa', 'perche', 'quando',
  'quanto', 'quella', 'questo', 'questa', 'queste', 'questi', 'tuo', 'tua', 'tuoi', 'tue', 'loro',
  'con', 'per', 'del', 'dei', 'alla', 'alle', 'nel', 'nella', 'piu', 'anche', 'sarebbe', 'potrebbe',
  'vorresti', 'pensi', 'secondo', 'quali', 'sulla', 'sullo', 'dagli', 'dalla'
]);

function contentTokens(text) {
  return foldText(text)
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 3 && !QUESTION_STOPWORDS.has(w));
}

/**
 * Whether the tutor's closing question is the prompt's final-action question.
 * A slightly looser threshold than replyCoversQuestion (0.4 vs 0.6) because
 * models legitimately shorten "with whom, by when, and what feedback" while
 * still asking the right question. Early-stage questions score far below this.
 */
function closingQuestionMatches(reply, question) {
  const qTokens = [...new Set(contentTokens(question))];
  if (!qTokens.length) return true;
  const tail = foldText(reply).slice(-1200);
  const hits = qTokens.filter(token => tail.includes(token)).length;
  return hits / qTokens.length >= 0.4;
}

/**
 * Whether the reply already asks the given question (or a close paraphrase).
 * Used to avoid stacking the same question twice when the model followed the
 * admin's wording.
 */
function replyCoversQuestion(reply, question) {
  const qTokens = [...new Set(contentTokens(question))];
  if (!qTokens.length) return false;
  const tail = foldText(reply).slice(-1200);
  const hits = qTokens.filter(token => tail.includes(token));
  // One short token ("change") is too weak a signal: live runs showed it
  // suppressing a genuinely different question. Require two matches, or one
  // distinctive (long) match.
  if (hits.length < 2 && !hits.some(token => token.length >= 7)) return false;
  return hits.length / qTokens.length >= 0.6;
}

/**
 * True when a tutor reply still asks the participant something. A pending
 * decision can be a bare trailing "?" OR a question followed by a short
 * directive ("...o modificarlo? Rispondi Accetta oppure Modifica"), so the
 * whole final line is inspected — the previous trailing-`?`-only test missed
 * the second shape and let the test close right after showing a visual.
 */
function replyAsksQuestion(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  const lastLine = s.split(/\n+/).filter(Boolean).pop() || '';
  return /\?\s*$/.test(s) || /\?/.test(lastLine);
}

// Stage cues for questions that belong AFTER the search step (pilot, validation,
// next action). Used only to decide whether a search reply skipped the step's
// question entirely — never to judge the wording of a legitimate follow-up.
const LATER_STAGE_QUESTION_RE = /\b(pilot|test|provare|prova|testare|validar|validate|validation|next step|prossim|primo passo|first step|first concrete|action|azione|entro quando|by when|deadline|feedback|riscontro|con chi|with whom)\b/i;

/**
 * Whether the LAST question of the reply is already about a later stage
 * (pilot / validation / next action). If so, the search step's own question
 * was skipped and the prompt's wording for that step can be added.
 */
function replyAsksLaterStageQuestion(text) {
  const s = foldText(text);
  if (!s) return false;
  const end = s.lastIndexOf('?');
  if (end === -1) return false;
  const start = Math.max(
    s.lastIndexOf('.', end - 1),
    s.lastIndexOf('!', end - 1),
    s.lastIndexOf('\n', end - 1)
  );
  return LATER_STAGE_QUESTION_RE.test(s.slice(start + 1, end + 1));
}

// Tokens that carry no substantive content on their own. A participant reply
// made only of these ("ok", "sì, procedi pure", "grazie") never counts as the
// final answer the prompt requires: "Un 'forse', 'grazie', 'ci penserò' o la
// sola accettazione del visual non definiscono l'azione."
const ACK_TOKENS = new Set([
  'ok', 'okay', 'k', 'si', 'sì', 'yes', 'yeah', 'yep', 'no', 'nope', 'certo', 'certa',
  'va', 'bene', 'benissimo', 'perfetto', 'perfetta', 'grazie', 'grazie mille', 'thanks',
  'thank', 'you', 'great', 'good', 'nice', 'ottimo', 'ottima', 'accetto', 'accetta',
  'accettato', 'accept', 'accepted', 'procedi', 'procediamo', 'go', 'ahead', 'avanti',
  'confermo', 'confirm', 'confirmed', 'done', 'fine', 'allora', 'quindi', 'pure',
  'molto', 'super', 'capito', 'chiaro', 'd accordo', 'daccordo', 'esatto', 'giusto',
  'apposto', 'tutto', 'bene grazie', 'ottimo grazie'
]);

// Grammatical filler. It can never make an acknowledgement substantive on its
// own ("Accetto il visual" must not pass just because it has two words).
const STOPWORDS = new Set([
  'il', 'lo', 'la', 'i', 'gli', 'le', 'un', 'uno', 'una', 'di', 'a', 'da', 'in', 'con',
  'su', 'per', 'tra', 'fra', 'e', 'ed', 'o', 'ma', 'che', 'del', 'della', 'dei', 'delle',
  'al', 'alla', 'ai', 'alle', 'questo', 'questa', 'quello', 'quella', 'sono', 'sei',
  'the', 'an', 'of', 'to', 'on', 'for', 'with', 'and', 'or', 'but', 'is', 'are', 'it',
  'this', 'that', 'its', 'my', 'your', 'de', 'du', 'des', 'les', 'une', 'et', 'ou',
  'pour', 'avec', 'el', 'los', 'las', 'y', 'para', 'es', 'son', 'der', 'die', 'das',
  'den', 'dem', 'und', 'oder', 'mit', 'für', 'ist', 'sind'
]);

const CLARIFY_RE = /(non ho capito|non capisco|non mi e chiaro|non e chiaro|cosa vuoi dire|cosa intendi|cosa significa|in che senso|puoi (spiegare|spiegarmi|chiarire|chiarirmi|ripetere|ripetermi)|mi (spieghi|chiarisci|ripeti)|come (mai|funziona)|che cosa devo fare|cosa devo fare|dove (la |lo |si )?(trovo|vedo|sta)|non (la |lo )?vedo|non (la |lo )?trovo|devo (gia|prima|adesso)|o (prima|dopo) devo|e adesso|quindi adesso|what do you mean|i (don'?t|do not) understand|can you (explain|clarify|repeat|rephrase)|could you (explain|clarify)|in what sense|where (can|do) i (find|see)|what should i do|should i (do|use)|how do i)/i;

/**
 * Whether the participant's message is a clarification / meta / process
 * question rather than an answer. It NEVER counts as a substantive answer to
 * any stage: the tutor must first answer it and then re-ask the due question.
 *
 * Live attempts 1474/1476 (Dec 12): "…Dove la trovo?" and "Ma quindi adesso
 * devo già far stampare i biglietti o prima devo parlarne con la titolare?"
 * were accepted as the final answer and closed the test.
 */
function isClarificationRequest(text) {
  const raw = String(text || '').trim();
  if (!raw) return false;
  const s = foldText(raw);
  const explicit = /(non ho capito|non capisco|non mi e chiaro|non e chiaro|i (don'?t|do not) understand)/.test(s);
  if (!/\?/.test(raw) && !explicit) return false;
  if (explicit) return true;
  if (CLARIFY_RE.test(s)) return true;
  // A very short question ("Come?", "In che senso?", "Puoi ripetere?") is a
  // clarification, not an answer.
  const words = s.split(/\s+/).filter(Boolean);
  if (words.length <= 4 && /\?/.test(raw)) return true;
  return false;
}

/**
 * Whether the participant's reply is a real answer rather than a bare
 * acknowledgement. Prompt-agnostic: it never inspects the test instructions, it
 * only refuses the shapes the prompt itself calls out as insufficient. A
 * normal short answer ("Domani chiamo Sara") passes; "ok", "grazie",
 * "sì, procedi" do not.
 */
function isSubstantiveFinalAnswer(text) {
  const raw = String(text || '').trim();
  if (!raw) return false;
  // A clarification / meta / process question is not an answer to any stage.
  if (isClarificationRequest(raw)) return false;
  const normalized = raw
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return false;
  // Explicit deferrals are never a complete final action. The prompts say a
  // "forse", "grazie", "ci penserò" or a bare acceptance does not define the
  // next action; without this guard "Ci penso." counted as substantive and the
  // test stalled with no follow-up question (attempt 1321).
  const DEFERRAL_RE = /\b(ci penso|ci pensero|ci devo pensare|devo pensarci|pensarci|non lo so|lo so|non saprei|non so|non ho idea|nessuna idea|non ho deciso|non ancora|forse|magari|grazie|poi ti dico|ti faccio sapere|vediamo|non ora|aspetta|boh|mah)\b/;
  if (DEFERRAL_RE.test(normalized) && normalized.split(' ').filter(Boolean).length <= 6) return false;
  if (normalized.length < 8) return false;
  const words = normalized.split(' ').filter(w => w.length > 1);
  if (words.length === 0) return false;
  const contentWords = words.filter(w => !ACK_TOKENS.has(w) && !STOPWORDS.has(w));
  // At least two meaningful words, or one meaningful word inside a longer
  // sentence ("Domani vado" is short but concrete enough).
  if (contentWords.length >= 2) return true;
  return contentWords.length >= 1 && normalized.length >= 25;
}

/**
 * The alternatives/decision checkpoint: a stage whose question asks the
 * participant to CHOOSE a proposal/solution to take forward after a comparison
 * or search. The compiled plan does not label a generic web stage as a decision,
 * so it is detected from the admin's question wording. Kept in one helper so the
 * stage cursor, the sequence gate and the completion gate agree on what a
 * required decision is.
 */
const DECISION_QUESTION_RE = /(alla luce del|dopo il confronto|quale (?:proposta|soluzione|alternativa|opzione)|scegli|decidi|decisione|mantieni|cambieresti|portare avanti|which (?:proposal|solution|alternative|option)|choose|decision|what would you (?:keep|change)|take forward|keep or change|je choisis|quel(?:le)? (?:proposition|solution)|decide|elijo|welche|entscheide|behalten)/i;

function isDecisionQuestion(question) {
  return DECISION_QUESTION_RE.test(foldText(question));
}

// Explicit "still undecided" language. A comparison, a hedge or a deferral is
// NOT a decision, even when it names the proposal ("il registro potrebbe
// aiutare, ma non so ancora se sia la scelta migliore").
const DECISION_UNDECIDED_RE = /(non so(?: ancora)? se|non sono sicur|non e (?:ancora )?chiaro|non ho ancora (?:deciso|scelto|definito)|non ho (?:deciso|scelto|definito)|devo ancora (?:decidere|scegliere|valutare)|potrebbe (?:aiutare|essere|funzionare)|potrebbero|non saprei|incert|dubbi|resta (?:aperta|da)|da (?:verificare|valutare|decidere)|non necessariamente|dipende|i (?:am|'m) not sure|not sure|i (?:do not|don'?t) know|might help|could help|could be|maybe|perhaps|undecided|still open|to be (?:decided|verified|evaluated)|need to (?:decide|choose|evaluate))/i;

// A real commitment to a choice. These are the verbs a participant actually uses
// when they pick one option ("scelgo/mantengo/vado con/opt per...").
const DECISION_COMMITMENT_RE = /(scelgo|ho scelto|scelto|mantengo|mi tengo|tengo|adotto|vado con|proseguo con|opt(?:o|iamo) per|preferisco|terrei|la mia scelta|la scelta (?:e|ricade|va su)|cambierei|aggiungo|non passo|keep|choose|chose|adopt|go with|stick with|i(?:'ll| will) (?:keep|go with|use|adopt|choose|stick)|i would (?:keep|choose|adopt|go with|stick with|retain|prefer)|my choice|i prefer|retain|move forward|je garde|choisir|j'adopte|je retiens|elijo|adopto|me quedo|prefiero|behalte|wahle|entscheide|ich nehme|bleibe bei)/i;

// Naming the chosen artifact is a valid choice only in a SHORT answer ("La
// tabella"). A long answer that merely mentions it is a comparison, not a pick.
const DECISION_ARTIFACT_RE = /(la tabella|la proposta|la soluzione|il registro|il gestionale|lo strumento|il foglio|the table|the proposal|the solution|the register|the tool|the sheet|the spreadsheet)/i;

/**
 * Whether a message is a real CHOICE for the alternatives/decision stage, not a
 * restatement of the comparison criteria or an explicit "I'm still undecided".
 *
 * Live test 24, attempts 1457/1460 (December 11, library reservation): the
 * participant answered the decision question with "Il registro unico potrebbe
 * aiutare, ma non so ancora se sia la scelta migliore rispetto ai fogli
 * separati." The old cue list matched the bare noun "il registro", so the cursor
 * moved to feasibility and the report closed with the choice still open.
 */
function isDecisionAnswer(text) {
  const s = foldText(text);
  if (!s.trim()) return false;
  // A clear commitment wins, unless it is negated or hedged BEFORE the verb
  // ("potrei scegliere...", "non ho ancora scelto..."). This keeps "Scelgo il
  // registro, ma non so se funzionerà" a valid choice (the open part is the
  // outcome, not the choice), while a hypothetical "potrei scegliere X" is not.
  const commitment = DECISION_COMMITMENT_RE.test(s) &&
    !/\b(?:non|potrei|potrebbe|potremmo|forse|magari|non so se|non sono sicur)\b[^.!?]{0,25}\b(?:scelg|ho scelto|scelto|manteng|teng|adott|preferisc|vado con|proseguo con)\b/.test(s);
  if (commitment) return true;
  // No commitment: an explicit "still undecided" answer is NOT a decision.
  if (isDeferredAnswer(s) || DECISION_UNDECIDED_RE.test(s)) return false;
  // A short answer that names the chosen option is a choice ("La tabella").
  const words = s.split(/\s+/).filter(Boolean);
  if (words.length <= 10 && DECISION_ARTIFACT_RE.test(s)) return true;
  return false;
}

/**
 * A yes/no confirmation ("Sì, è il problema giusto", "confermo") fully answers
 * a confirmation checkpoint such as the focus question. Without this the tutor
 * re-asked the focus question after a short confirmation (live test 24,
 * attempt 1416 #5-#7).
 */
function isConfirmationAnswer(text) {
  const s = foldText(text).trim();
  if (!s) return false;
  if (s.length > 140) return false;
  return /^(si|yes|ok|okay|va bene|confermo|corretto|esatto|certo|perfetto|giusto)\b/.test(s) ||
    /(problema giusto|questo e il problema|questo è il problema|e il problema giusto|è il problema giusto|confermo il problema|questo e il punto|è il punto giusto)/.test(s);
}

/**
 * A deferred or undecided answer does not satisfy the question, even when it is
 * long enough to look substantive. Live QA A attempt 1445: the final answer was
 * "Non ho ancora deciso con chi fare la prova né quando." and the test completed.
 */
const DEFERRED_ANSWER_RE = /(non ho ancora deciso|non ho deciso|non ho ancora scelto|non ho scelto|non ho ancora definito|non ho definito|non ho ancora stabilito|non ho stabilito|non so ancora|non lo so|non saprei|devo ancora decidere|devo decidere|devo ancora scegliere|devo scegliere|ci devo pensare|ci penso|da decidere|da definire|da scegliere|non e ancora deciso|i haven'?t decided|i have not decided|not decided yet|haven'?t chosen|have not chosen|not chosen yet|haven'?t figured out|not sure yet|don'?t know yet|do not know yet|not yet decided|not yet chosen|to be decided|tbd|no idea yet|still deciding|undecided)/i;

function isDeferredAnswer(text) {
  const s = foldText(text);
  if (!s.trim()) return false;
  return DEFERRED_ANSWER_RE.test(s);
}

function isCompleteFinalAction(text) {
  return isSubstantiveFinalAnswer(text) && !isDeferredAnswer(text);
}

/**
 * THE single completion gate. Pure and side-effect free, so the exact same
 * evaluation can be applied on every completion path:
 *   1. a completion signal detected in a live turn (finish_assessment
 *      confirmed OR text fallback) — via `evaluateCompletionDecision`;
 *   2. `completeTest()`, which every auto, manual and direct `/complete` call
 *      funnels through.
 *
 * It is driven only by the persisted conversation, never by the model's prose
 * claim, and it has two modes:
 *
 *   VISUAL PROTOCOL (when an image was produced): image → accept → final
 *   question → substantive final answer. Strict, because the admin prompt
 *   mandates it for shorTests.
 *
 *   GENERIC PROTOCOL (no image, e.g. a custom test with no visual): the last
 *   tutor turn must have asked something and the participant's final message
 *   must be a substantive answer. This is prompt-agnostic and works for any
 *   admin-authored instructions.
 *
 * `answers` may contain the in-flight row for the current turn (userMessage
 * set, gptResponse null). That is exactly how the live path calls it, so the
 * live decision and the post-persist `completeTest` decision evaluate the same
 * rows.
 *
 * @returns {{allowed:boolean, stage:string, reason:string|null,
 *            finalPromptNeeded:boolean, visual:boolean,
 *            finalQuestionIndex:number, finalAnswerIndex:number}}
 */
function evaluateCompletionGate(answers, metadata = {}, options = {}) {
  const rows = (Array.isArray(answers) ? answers : [])
    .filter(Boolean)
    .map(r => ({
      messageIndex: Number(r.messageIndex) || 0,
      userMessage: String(r.userMessage || '').trim(),
      gptResponse: r.gptResponse == null ? null : String(r.gptResponse),
      hasImage: !!(r.components && r.components.imageUrl),
      // An answer the objective check rejected is not a valid final answer.
      objectiveOk: !(r.components && r.components.objectiveOk === false),
      imageLabel: r.components && r.components.imageLabel ? String(r.components.imageLabel) : null
    }))
    .sort((a, b) => a.messageIndex - b.messageIndex);

  let lastUserIdx = -1;
  for (const r of rows) {
    if (r.userMessage) {
      lastUserIdx = r.messageIndex;
    }
  }

  // Anchor the visual protocol on the last image the participant actually
  // REQUESTED (the first visual, or a later one they asked to change). An image
  // the model regenerates without a revision request must not count: it would
  // otherwise move the acceptance anchor past an acceptance that already
  // happened, re-open the stage and leave the test open forever (attempts
  // 1265/1266). Unrequested images are ignored for staging; they are still
  // displayed, and the completion gate keeps working on the accepted visual.
  let lastImageIdx = -1;
  let lastRelevantImageIdx = -1;
  const imageRows = rows.filter(r => r.hasImage);
  // A required visual can be generated on consent (not only on a revision), so
  // its acceptance must be anchored by the stage label as well. Without this the
  // gate anchored on the optional postcard and never enforced acceptance of the
  // required visual (tester run 1750/1751).
  const requiredLabels = new Set(((options && options.imageStages) || [])
    .filter(s => s && !s.optional && s.label)
    .map(s => foldText(s.label)));
  imageRows.forEach((r, i) => {
    if (r.messageIndex > lastImageIdx) lastImageIdx = r.messageIndex;
    const matchesRequired = !!(r.imageLabel && requiredLabels.has(foldText(r.imageLabel)));
    const requested = i === 0 || matchesRequired ||
      participantRequestsVisualRevision(r.userMessage) || participantConsentsToVisual(r.userMessage);
    if (requested && r.messageIndex > lastRelevantImageIdx) lastRelevantImageIdx = r.messageIndex;
  });

  // Metadata fallback: only when the image rows themselves were lost/corrupted
  // (no row carries imageUrl). If rows exist we trust them — using the recorded
  // last index here would re-anchor on a spurious image and reintroduce the
  // stuck state on legacy attempts (1265/1266).
  if (imageRows.length === 0) {
    const metaRelevantIdx = Number(metadata?.protocol?.lastRelevantImageIndex);
    const metaImageIdx = Number(metadata?.protocol?.lastImageIndex);
    if (Number.isFinite(metaRelevantIdx)) {
      lastRelevantImageIdx = metaRelevantIdx;
    } else if (Number.isFinite(metaImageIdx)) {
      lastRelevantImageIdx = metaImageIdx;
    }
    if (lastRelevantImageIdx > lastImageIdx) lastImageIdx = lastRelevantImageIdx;
  }

  if (lastRelevantImageIdx >= 0) {
    // Acceptance = first participant message after the accepted visual that is
    // not a revision request (permissive on purpose: it can never lock a
    // participant out of the final stage, and the answer itself is validated
    // below).
    const acceptRow = rows.find(r =>
      r.messageIndex > lastRelevantImageIdx && r.userMessage &&
      participantAcceptsVisual(r.userMessage, options)
    );
    if (!acceptRow) {
      return {
        allowed: false,
        stage: 'pending_acceptance',
        reason: 'pending_visual_acceptance',
        finalPromptNeeded: false,
        visual: true,
        finalQuestionIndex: -1,
        finalAnswerIndex: -1
      };
    }

    // Pick the LAST tutor question after image acceptance that has a
    // substantive participant answer after it — the real closing question.
    //
    // The previous code took the FIRST question after acceptance, which is only
    // correct when the image is the last stage. For prompts that put the image
    // BEFORE research/evidence/feasibility (tests 20/21: "visual before web"),
    // that first question was the research hypothesis, so the attempt was
    // considered "ready" long before the final action. Selecting the latest
    // ANSWERED question fixes that generically, while still tolerating a
    // trailing redundant "shall I close?" question that the participant has not
    // answered.
    // A real closing question is tutor prose, not an image turn. Excluding
    // responses that carry an image keeps spurious-image turns (attempts
    // 1265/1266) from being mistaken for the closing question, while still
    // selecting the LATEST answered real question for prompts whose image comes
    // before research/evidence/feasibility. (We deliberately do NOT also exclude
    // accept/revise-looking text: a validation question can legitimately mention
    // "the accepted visual".)
    const closingCandidates = rows.filter(r =>
      r.messageIndex >= acceptRow.messageIndex &&
      r.gptResponse && replyAsksQuestion(r.gptResponse) &&
      !r.hasImage
    );
    let questionRow = null;
    let answerRow = null;
    for (const q of closingCandidates) {
      const ans = rows.find(r =>
        r.messageIndex > q.messageIndex && r.userMessage && r.objectiveOk && isCompleteFinalAction(r.userMessage)
      );
      if (ans) { questionRow = q; answerRow = ans; }
    }
    if (!questionRow && closingCandidates.length) {
      // No answered question yet: report the last real question so the stage and
      // reason stay informative (still blocked).
      questionRow = closingCandidates[closingCandidates.length - 1];
    }
    if (!questionRow) {
      return {
        allowed: false,
        stage: 'awaiting_final_question',
        reason: 'pending_final_question',
        finalPromptNeeded: true,
        visual: true,
        finalQuestionIndex: -1,
        finalAnswerIndex: -1
      };
    }
    if (lastUserIdx <= questionRow.messageIndex) {
      return {
        allowed: false,
        stage: 'final_question_open',
        reason: 'pending_final_answer',
        finalPromptNeeded: true,
        visual: true,
        finalQuestionIndex: questionRow.messageIndex,
        finalAnswerIndex: -1
      };
    }
    if (!answerRow) {
      return {
        allowed: false,
        stage: 'final_question_open',
        reason: 'insufficient_final_answer',
        finalPromptNeeded: true,
        visual: true,
        finalQuestionIndex: questionRow.messageIndex,
        finalAnswerIndex: lastUserIdx
      };
    }

    // The prompt's OWN closing question must have been the one asked. This is
    // what stops an early "ready" on prompts whose image/tools come before later
    // stages (e.g. "visual before web"): the research/evidence question is not a
    // valid closing question even though it is answered.
    if (options.finalQuestion) {
      const matches = closingCandidates.filter(q => closingQuestionMatches(q.gptResponse || '', options.finalQuestion));
      let chosen = null, ans = null;
      for (const q of matches) {
        const a = rows.find(r => r.messageIndex > q.messageIndex && r.userMessage && r.objectiveOk && isCompleteFinalAction(r.userMessage));
        if (a) { chosen = q; ans = a; }
      }
      if (!chosen) {
        return {
          allowed: false,
          stage: 'awaiting_final_question',
          reason: 'final_question_not_asked',
          finalPromptNeeded: true,
          visual: true,
          finalQuestionIndex: questionRow.messageIndex,
          finalAnswerIndex: -1
        };
      }
      questionRow = chosen;
      answerRow = ans;
    }

    return {
      allowed: true,
      stage: 'ready',
      reason: null,
      finalPromptNeeded: false,
      visual: true,
      finalQuestionIndex: questionRow.messageIndex,
      finalAnswerIndex: answerRow.messageIndex
    };
  }

  // Generic protocol (no visual). The tutor must have asked something before
  // the participant's final message, and that message must be substantive.
  const priorQuestion = [...rows]
    .reverse()
    .find(r => r.messageIndex < lastUserIdx && r.gptResponse && replyAsksQuestion(r.gptResponse));
  if (!priorQuestion) {
    return {
      allowed: false,
      stage: 'no_question_asked',
      reason: 'no_final_question',
      finalPromptNeeded: true,
      visual: false,
      finalQuestionIndex: -1,
      finalAnswerIndex: lastUserIdx
    };
  }
  const genericAnswer = rows.find(r =>
    r.messageIndex > priorQuestion.messageIndex && r.userMessage && r.objectiveOk && isCompleteFinalAction(r.userMessage)
  );
  if (!genericAnswer) {
    return {
      allowed: false,
      stage: 'insufficient_final_answer',
      reason: 'insufficient_final_answer',
      finalPromptNeeded: true,
      visual: false,
      finalQuestionIndex: priorQuestion.messageIndex,
      finalAnswerIndex: lastUserIdx
    };
  }
  // The prompt's own closing question must have been asked (same rule as the
  // visual branch), so a generic prompt cannot close on an unrelated question.
  if (options.finalQuestion && !closingQuestionMatches(priorQuestion.gptResponse || '', options.finalQuestion)) {
    return {
      allowed: false,
      stage: 'awaiting_final_question',
      reason: 'final_question_not_asked',
      finalPromptNeeded: true,
      visual: false,
      finalQuestionIndex: priorQuestion.messageIndex,
      finalAnswerIndex: -1
    };
  }
  return {
    allowed: true,
    stage: 'ready',
    reason: null,
    finalPromptNeeded: false,
    visual: false,
    finalQuestionIndex: priorQuestion.messageIndex,
    finalAnswerIndex: genericAnswer.messageIndex
  };
}

/**
 * Audit trace of the protocol stage, derived from the stored rows so it can be
 * recomputed at any time. Persisted on the existing JSON metadata column (no
 * migration).
 */
function summarizeProtocol(answers, systemPrompt, planOverride = null) {
  const rows = (Array.isArray(answers) ? answers : [])
    .filter(Boolean)
    .slice()
    .sort((a, b) => (Number(a.messageIndex) || 0) - (Number(b.messageIndex) || 0));
  let lastImageIndex = -1;
  let lastRelevantImageIndex = -1;
  let imageCount = 0;
  let webSearchCount = 0;
  const imageRows = rows.filter(r => r.components && r.components.imageUrl);
  imageRows.forEach((r, i) => {
    imageCount += 1;
    const idx = Number(r.messageIndex) || 0;
    lastImageIndex = Math.max(lastImageIndex, idx);
    const requested = i === 0 || participantRequestsVisualRevision(r.userMessage);
    if (requested) lastRelevantImageIndex = Math.max(lastRelevantImageIndex, idx);
  });
  for (const r of rows) {
    if (r.components && r.components.webSearch) webSearchCount += 1;
  }
  const plan = planOverride || (systemPrompt ? parseTestProtocol(systemPrompt) : null);
  const finalQuestion = plan ? plan.finalQuestion : null;
  const gate = evaluateCompletionGate(rows, {}, {
    finalQuestion,
    requiresAcceptance: !!(plan && plan.requiresAcceptance),
    imageWaiverAllowed: !!(plan && plan.imageWaiverAllowed),
    imageStages: (plan && plan.imageStages) || []
  });
  let pendingDue = null;
  try {
    const due = plan ? nextDueQuestion(plan, rows) : null;
    if (due) pendingDue = { kind: due.kind, order: due.order, question: due.question || null };
  } catch (e) {
    pendingDue = null;
  }
  return {
    protocolVersion: 5,
    stage: gate.stage,
    visual: gate.visual,
    imageCount,
    lastImageIndex,
    lastRelevantImageIndex,
    webSearchCount,
    finalQuestionIndex: gate.finalQuestionIndex,
    finalAnswerIndex: gate.finalAnswerIndex,
    pendingDue,
    updatedAt: new Date().toISOString()
  };
}

async function persistProtocolState(testAttempt, answers, systemPrompt, planOverride = null) {
  try {
    // Manual/auto finish skips the normal turn flow, so the caller may not have
    // the transcript in memory. Recompute from the stored rows instead of
    // persisting an empty summary (UI run 2376: imageCount/webSearchCount were
    // overwritten with 0 at the 50-message auto-finish).
    let rows = Array.isArray(answers) ? answers : [];
    if (!rows.length) {
      rows = await prisma.testAnswer.findMany({
        where: { testAttemptId: testAttempt.id },
        select: { messageIndex: true, userMessage: true, gptResponse: true, components: true },
        orderBy: { messageIndex: 'asc' }
      });
    }
    const metadata = { ...(testAttempt.metadata || {}) };
    metadata.protocol = summarizeProtocol(rows, systemPrompt, planOverride);
    await prisma.testAttempt.update({ where: { id: testAttempt.id }, data: { metadata } });
    testAttempt.metadata = metadata;
  } catch (e) {
    logger.warn({ msg: 'Failed to persist protocol stage', error: e.message });
  }
}

/**
 * Whether the server must append the missing closing question to this reply.
 * Extracted so the rule is testable and identical for every caller:
 *   - only when the protocol says a question is due;
 *   - never on a manual finish;
 *   - never on an image or web-search turn (those prompts are authoritative);
 *   - visual protocol: after acceptance, until the final question is asked;
 *   - generic protocol: only at a genuine closing stage (bare acknowledgement,
 *     or the tutor tried to close without ever asking), so a custom prompt's
 *     opening statement is never interrupted.
 */
function shouldEnforceClosingQuestion(gate, { isManualFinish = false, components = null, blockReason = null } = {}) {
  if (!gate || gate.finalPromptNeeded !== true) return false;
  if (isManualFinish) return false;
  if (components && (components.imageUrl || components.webSearch)) return false;
  if (gate.visual) {
    return gate.stage === 'awaiting_final_question' || gate.stage === 'final_question_open';
  }
  return gate.stage === 'insufficient_final_answer' ||
    (gate.stage === 'no_question_asked' && blockReason === 'no_final_question');
}

/**
 * Persist the authoritative reason a test was closed onto the attempt's existing
 * JSON metadata column (no schema migration). This makes every completion
 * auditable after the fact: "what actually triggered this test to end?"
 */
async function persistCompletionTrigger(testAttempt, trigger, extra = {}) {
  try {
    const metadata = { ...(testAttempt.metadata || {}) };
    metadata.completionTrigger = {
      trigger,
      at: new Date().toISOString(),
      messageCount: testAttempt.messageCount,
      ...extra
    };
    await prisma.testAttempt.update({
      where: { id: testAttempt.id },
      data: { metadata }
    });
    testAttempt.metadata = metadata;
  } catch (e) {
    logger.warn({ msg: 'Failed to persist completion trigger', error: e.message });
  }
}

/**
 * Removes participant turns that never received a reply.
 *
 * The pre-fix code persisted the user GPTMessage BEFORE calling the model, so a
 * failed turn (network/DB drop) left a user message with no assistant reply
 * behind forever. Such an orphan inflates participantAnswerCount, makes a
 * resumed conversation show a question that was never answered, and gives the
 * model the same turn twice.
 *
 * Every completed turn in this service writes user -> assistant, so ANY user
 * message that is not followed by an assistant message before the next user
 * message (or that ends the transcript) belongs to a turn that never finished.
 * Those are the ones removed — mid-conversation residue included, not just the
 * trailing run. The matching TestAnswer placeholder is already replaced on the
 * next message, so this only brings the GPTMessage history in line with it.
 *
 * @param {Array<{id:number, role:string, content:string}>} messages
 * @returns {Promise<Array>} the cleaned array (deleted rows are also removed)
 */
async function pruneIncompleteParticipantTurns(messages, { testAttemptId, log } = {}) {
  const msgs = Array.isArray(messages) ? messages : [];
  if (msgs.length === 0) return msgs;

  const orphanIndexes = new Set();
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (m.role !== 'user') continue;
    let answered = false;
    for (let j = i + 1; j < msgs.length; j++) {
      if (msgs[j].role === 'assistant') { answered = true; break; }
      if (msgs[j].role === 'user') break;
    }
    if (!answered) orphanIndexes.add(i);
  }
  if (orphanIndexes.size === 0) return msgs;

  const orphans = [...orphanIndexes].map(i => msgs[i]);
  const ids = orphans.map(m => m.id).filter(id => id != null);
  if (ids.length > 0) {
    await prisma.gPTMessage.deleteMany({ where: { id: { in: ids } } });
  }
  if (log) {
    log.warn({
      msg: 'Pruned incomplete participant turns (user turn with no reply)',
      removed: orphans.length,
      testAttemptId
    });
  }
  return msgs.filter((m, i) => !orphanIndexes.has(i));
}

/**
 * Simplified Dynamic Conversation Service
 * - No fixed phases
 * - GPT guides the entire conversation
 * - Single system prompt per test
 */

/**
 * Start a new test conversation
 */
async function startTestConversation({ user, body, requestId }) {
  const { userTestId, source, context } = body;

  const log = logger.child({ requestId, userTestId, component: 'startTest' });

  if (!userTestId) {
    throw new ValidationError('userTestId is required');
  }

  // Get user test with test details
  const userTest = await prisma.userTest.findFirst({
    where: {
      id: parseInt(userTestId),
      userId: user.id
    },
    include: {
      test: true,
      attempts: {
        orderBy: { createdAt: 'desc' },
        take: 1
      }
    }
  });

  if (!userTest) {
    throw new Error('Test not found or not assigned to you');
  }

  // Guests may only take tests while their company's guest mode is on.
  // Deactivation flips Company.guestMode off, which must immediately stop any
  // still-logged-in guest from starting or resuming.
  if (user?.isGuest && user?.companyId) {
    const company = await prisma.company.findUnique({
      where: { id: user.companyId },
      select: { guestMode: true }
    });
    if (company?.guestMode !== true) {
      throw new ValidationError('Guest access is no longer enabled for this company');
    }
  }

  if (userTest.status === 'COMPLETED') {
    throw new Error('Test already completed');
  }

  // Check if test has system prompt
  if (!userTest.test.systemPrompt) {
    throw new Error('Test configuration incomplete - no system prompt');
  }

  // Create or get existing test attempt
  let testAttempt;
  
  if (userTest.attempts.length > 0 && !userTest.attempts[0].isCompleted) {
    // Continue existing attempt
    testAttempt = userTest.attempts[0];
  } else {
    // Create new attempt
    // Optional launch attribution (originating system + optional context such as
    // an email subject or a Teams message) is stored on the existing JSON
    // metadata column. When no source/context is sent, nothing is written and
    // behaviour is exactly as before.
    const launchMetadata = buildLaunchMetadata({ source, context });

    testAttempt = await prisma.testAttempt.create({
      data: {
        userTestId: userTest.id,
        testId: userTest.test.id,
        messageCount: 0,
        isCompleted: false,
        ...(launchMetadata ? { metadata: launchMetadata } : {})
      }
    });

    // Update user test status
    await prisma.userTest.update({
      where: { id: userTest.id },
      data: {
        status: 'IN_PROGRESS',
        startedAt: new Date()
      }
    });
  }

  // Get all previous messages for context. Incomplete participant turns left
  // behind by an earlier failed call are pruned here too, so a resumed
  // conversation never shows a question the tutor never answered.
  const previousMessages = await pruneIncompleteParticipantTurns(
    await prisma.gPTMessage.findMany({
      where: { testAttemptId: testAttempt.id },
      orderBy: { createdAt: 'asc' }
    }),
    { testAttemptId: testAttempt.id, log }
  );

  // If no previous messages, handle initial state
  if (previousMessages.length === 0) {
    let initialGptResponse = null;

    // For Normal Tests (not custom), generate an initial GPT response
    if (!userTest.test.isCustom) {
      // When the prompt mandates an exact opening line, use it verbatim so the
      // tutor always starts exactly as the admin wrote it (no paraphrase).
      const initialProtocol = resolveRuntimePlan(userTest.test);
      if (initialProtocol.opening) {
        initialGptResponse = sanitizeAssistantText(initialProtocol.opening);
        await prisma.gPTMessage.create({
          data: { testAttemptId: testAttempt.id, role: 'assistant', content: initialGptResponse }
        });
        await prisma.testAnswer.create({
          data: { testAttemptId: testAttempt.id, messageIndex: 0, userMessage: '', gptResponse: initialGptResponse }
        });
        return {
          testAttemptId: testAttempt.id,
          gptResponse: initialGptResponse,
          messageCount: 1,
          isCompleted: false,
          messages: [{ role: 'assistant', content: initialGptResponse, createdAt: new Date() }],
          brief: userTest.brief,
          isCustom: userTest.test.isCustom,
          testTitle: userTest.test.title
        };
      }
      try {
        const chatResult = await runChatWithTools({
          messages: [
            {
              role: 'system',
              content: userTest.test.systemPrompt + 
                "\n\nIMPORTANT: Start the assessment professionally. Introduce yourself briefly and ask the first assessment question."
            }
          ],
          temperature: 0.7,
          tools: defaultTools(),
          context: { userId: user.id, companyId: user.companyId, source: 'test_message' }
        });
        
        const rawGptResponse = chatResult.gptResponse || chatResult.content;
        const toolOutputs = chatResult.toolOutputs || [];
        const components = attachImageLabel(
          buildComponentsFromToolOutputs(toolOutputs),
          initialProtocol,
          0
        );
        
        let cleanedInitialResponse = rawGptResponse;
        if (components && components.imageUrl && !components.imageUrl.startsWith('data:')) {
          const url = components.imageUrl;
          const escapedUrl = url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          cleanedInitialResponse = cleanedInitialResponse.replace(new RegExp(`!\\[.*?\\]\\(${escapedUrl}\\)`, 'g'), '');
          cleanedInitialResponse = cleanedInitialResponse.replace(new RegExp(escapedUrl, 'g'), '');
          cleanedInitialResponse = cleanedInitialResponse.trim();
        }

        initialGptResponse = cleanedInitialResponse;

        // Save initial assistant message
        await prisma.gPTMessage.create({
          data: {
            testAttemptId: testAttempt.id,
            role: 'assistant',
            content: initialGptResponse
          }
        });

        // Also create a TestAnswer entry for the initial message if it has components
        // messageIndex 0 for initial message
        await prisma.testAnswer.create({
          data: {
            testAttemptId: testAttempt.id,
            messageIndex: 0,
            userMessage: '',
            gptResponse: initialGptResponse,
            components: components || undefined
          }
        });

        return {
          testAttemptId: testAttempt.id,
          gptResponse: initialGptResponse,
          messageCount: 1,
          isCompleted: false,
          messages: [{
            role: 'assistant',
            content: initialGptResponse,
            createdAt: new Date(),
            components: components || undefined
          }],
          components: components || undefined,
          brief: userTest.brief,
          isCustom: userTest.test.isCustom,
          testTitle: userTest.test.title
        };
    } catch (err) {
        log.error({ err }, 'Failed to generate initial GPT response');
      }
    }

    return {
      testAttemptId: testAttempt.id,
      gptResponse: initialGptResponse,
      messageCount: initialGptResponse ? 1 : 0,
      isCompleted: false,
      messages: initialGptResponse ? [{
        role: 'assistant',
        content: initialGptResponse,
        createdAt: new Date()
      }] : [],
      brief: userTest.brief,
      isCustom: userTest.test.isCustom,
      testTitle: userTest.test.title
    };
  }

  // Return existing conversation with components
  const testAnswers = await prisma.testAnswer.findMany({
    where: { testAttemptId: testAttempt.id },
    orderBy: { messageIndex: 'asc' }
  });

  const formattedMessages = [];
  // Monotonic cursor over TestAnswers (ordered by messageIndex asc).
  let answerCursor = 0;

  for (const msg of previousMessages) {
    const formatted = {
      role: msg.role,
      content: msg.content,
      createdAt: msg.createdAt,
      timestamp: msg.createdAt
    };

    if (msg.role === 'assistant') {
      // Attach the components produced for THIS assistant reply.
      // Primary match: the TestAnswer whose stored reply text equals this message
      // (self-corrects if message/answer ordering ever drifts, e.g. an assistant
      // message that has no backing TestAnswer such as a manual-finish note).
      // Fallback: positional match at the cursor. The cursor only moves forward,
      // so a TestAnswer is never reused or attached to the wrong bubble.
      const contentKey = typeof msg.content === 'string' ? msg.content : '';
      let matchingAnswer = null;
      for (let k = answerCursor; k < testAnswers.length; k++) {
        if (testAnswers[k].gptResponse != null && String(testAnswers[k].gptResponse) === contentKey) {
          matchingAnswer = testAnswers[k];
          answerCursor = k + 1;
          break;
        }
      }
      if (!matchingAnswer) {
        matchingAnswer = testAnswers[answerCursor] || null;
        answerCursor += 1;
      }
      if (matchingAnswer && matchingAnswer.components) {
        formatted.components = matchingAnswer.components;
      }
      // Defense-in-depth on READ: historic rows persisted BEFORE the write
      // sanitizer existed may still contain raw evaluation JSON / broken
      // data-URI links / English completion boilerplate. sanitizeAssistantText
      // is idempotent, so applying it here is safe on freshly-written rows too.
      formatted.content = sanitizeAssistantText(formatted.content);
    }
    formattedMessages.push(formatted);
  }

  return {
    testAttemptId: testAttempt.id,
    messages: formattedMessages,
    messageCount: previousMessages.length,
    isCompleted: testAttempt.isCompleted,
    brief: userTest.brief,
    isCustom: userTest.test.isCustom,
    testTitle: userTest.test.title
  };
}

/**
 * Handle user message in ongoing conversation
 */
async function handleUserMessage({ user, body, requestId }) {
  const { userTestId, message } = body;
  const log = logger.child({ requestId, userTestId, component: 'handleMessage' });

  if (!userTestId || !message || message.trim().length === 0) {
    throw new Error('userTestId and message are required');
  }

  // Get user test with attempt
  const userTest = await prisma.userTest.findFirst({
    where: {
      id: parseInt(userTestId),
      userId: user.id
    },
    include: {
      test: true,
      attempts: {
        orderBy: { createdAt: 'desc' },
        take: 1,
        include: {
          gptMessages: {
            orderBy: { createdAt: 'asc' }
          }
        }
      }
    }
  });

  if (!userTest || userTest.attempts.length === 0) {
    throw new Error('Test attempt not found');
  }

  const testAttempt = userTest.attempts[0];

  if (testAttempt.isCompleted) {
    throw new Error('This test has already been completed');
  }

  // Repair any participant turn left without a reply by an earlier failed call
  // before it can pollute the model history or the participant count.
  testAttempt.gptMessages = await pruneIncompleteParticipantTurns(
    testAttempt.gptMessages,
    { testAttemptId: testAttempt.id, log }
  );

  const manualFinishPhrase = message.trim().toLowerCase() === 'finish my test';
  let autoFinishAtCap = false;

  // Rate limit: max messages per attempt. A long conversation (often caused by
  // model loops) must not become impossible to close: when the prompt's sequence
  // is already complete, finish the assessment instead of refusing forever
  // (UI run 2374 was stranded at 50 messages with the report never generated).
  if (testAttempt.messageCount >= MAX_MESSAGES_PER_ATTEMPT && !manualFinishPhrase) {
    try {
      const capPlan = resolveRuntimePlan(userTest.test);
      const capRows = await prisma.testAnswer.findMany({
        where: { testAttemptId: testAttempt.id },
        select: { messageIndex: true, userMessage: true, gptResponse: true, components: true },
        orderBy: { messageIndex: 'asc' }
      });
      const capState = sequenceProgress(capPlan, [
        ...capRows,
        { messageIndex: testAttempt.messageCount, userMessage: message.trim(), gptResponse: null, components: null }
      ]);
      // At the hard cap, a pending sub-question must not strand the attempt.
      // Everything else (tools, mandated questions, minimum answers) still has
      // to be complete.
      autoFinishAtCap = capState.allowed || (
        !!capState.pendingSubQuestion &&
        capState.mandatoryWebMissing === 0 &&
        capState.mandatoryImageMissing === 0 &&
        capState.missingMandatedCount === 0
      );
    } catch (e) {
      autoFinishAtCap = false;
    }
    if (!autoFinishAtCap) {
      const err = new Error(`Maximum of ${MAX_MESSAGES_PER_ATTEMPT} messages reached. Send "finish my test" to close the assessment and generate your report.`);
      err.status = 429;
      throw err;
    }
  }

  // ✅ MANUAL FINISH TRIGGER: an explicit request, or the automatic close above.
  const isManualFinish = manualFinishPhrase || autoFinishAtCap;

  // Rate limit: minimum interval between messages (skip for manual finish)
  if (testAttempt.gptMessages.length > 0 && !isManualFinish) {
    const lastMsg = testAttempt.gptMessages[testAttempt.gptMessages.length - 1];
    const elapsed = Date.now() - new Date(lastMsg.createdAt).getTime();
    if (elapsed < MIN_MESSAGE_INTERVAL_MS) {
      const err = new Error('Please wait a moment before sending another message.');
      err.status = 429;
      throw err;
    }
  }

  // The participant message is persisted together with the reply, AFTER the
  // model call succeeds. Writing it up-front (the old behaviour) left a user
  // row behind on every failed turn — network/timeout errors duplicated the
  // participant in the model history and inflated participantAnswerCount
  // (attempt 1257 recorded 11 "answers" for 8 real turns).

  // Save as TestAnswer for record.
  // Persistence contract: exactly one TestAnswer per messageIndex, patched only
  // on that row. A prior turn that failed mid-way (network/DB drop) leaves an
  // orphan row at this still-uncommitted index with a null response; because
  // messageCount is only incremented on success, a retry reuses the same index.
  // Delete those orphans first so retries never stack duplicate rows, and
  // capture the created row id so the post-response patch targets THIS row only
  // (the old updateMany keyed on (testAttemptId, messageIndex) broadcast one
  // reply + one imageUrl onto every row at the index — attempts 1250/1251/1252).
  const messageIndex = testAttempt.messageCount + 1;
  await prisma.testAnswer.deleteMany({
    where: { testAttemptId: testAttempt.id, messageIndex, gptResponse: null }
  });
  const answerRow = await prisma.testAnswer.create({
    data: {
      testAttemptId: testAttempt.id,
      messageIndex,
      userMessage: message.trim()
    },
    select: { id: true }
  });

  let gptResponse;
  let toolOutputs = [];
  let shouldComplete = false;
  // Hoisted so the post-persist enforcement below (which is shared between the
  // manual-finish and normal paths) can read them without re-declaring.
  let decision = { shouldComplete: false, trigger: null, blockReason: null, finishConfirmed: false, responseAsksQuestion: false, producedImageThisTurn: false, participantAnswerCount: 0 };
  let gate = { allowed: false, stage: 'collecting', reason: null, finalPromptNeeded: false, visual: false, finalQuestionIndex: -1, finalAnswerIndex: -1 };
  let existingAnswersOfTurn = [];
  // Web searches already shown in earlier turns. Hoisted for the same reason as
  // `gate`: the post-persist web-search enforcement runs outside the chat branch.
  let webSearchesBeforeTurn = 0;
  // Prompt-derived protocol for this turn (stages, exact questions, budgets).
  // Hoisted so the enforcement blocks after the chat branch can use it.
  let turnProtocol = null;
  // Visuals that already existed before this turn, hoisted for the caption of a
  // newly generated image (which stage purpose it belongs to).
  let priorImageCount = 0;
  // True when the plan's optional visual was declined (or already passed without
  // being generated), so the next image is the required one, not the postcard.
  let optionalImageSkipped = false;
  // Stage-sequence progress for this turn (server guard against skipping stages).
  let sequence = null;
  // Set when the answer did not meet the due question's objective: the server
  // then guides instead of advancing, and must not let the cursor/closing
  // enforcement move to the next question on this turn.
  let objectiveFailedThisTurn = false;

  if (isManualFinish) {
     // Short-circuit GPT call if user manually finishes
     gptResponse = "Thank you. Your assessment is now complete. Generating your report...";
     shouldComplete = true;

     // Manual finish is an explicit participant action, so the pending-question
     // guard does not apply, but we still log + persist the trigger for audit.
     log.info({ msg: 'Completion triggered manually', trigger: 'manual_finish', testAttemptId: testAttempt.id });
     await persistCompletionTrigger(testAttempt, 'manual_finish', { messageCount: testAttempt.messageCount + 1 });

     // Force mark the attempt as completed in DB immediately to prevent further messages
     await prisma.testAttempt.update({
       where: { id: testAttempt.id },
       data: { isCompleted: true }
     });
   } else {
    // The search policy given to the model is read from the admin's prompt, not
    // hardcoded: a test that defines one search step gets one, a test with two
    // research stages gets two, and a text-only test gets none.
    const promptPlan = promptSearchPlan(userTest.test.systemPrompt);
    const searchRuleText = promptPlan.forbidsSearch
      ? 'Your instructions exclude web search for this assessment: never call web_search.'
      : (promptPlan.budget === 0
        ? 'Your instructions do not define any web-search step: never call web_search for this assessment.'
        : (promptPlan.budget === 1
          ? 'Your instructions define one web-search step: call web_search at most once, and only where your instructions ask for public sources.'
          : `Your instructions define ${promptPlan.budget} web-search steps: call web_search at most once per step, in the order your instructions give, and only where they ask for public sources.`));

    // Existing conversation rows for this attempt. The in-flight row created
    // above for this turn (gptResponse still null) is excluded and the current
    // participant message is added as the prospective row instead, so the live
    // decision and the post-persist `completeTest` decision evaluate the exact
    // same data.
    const existingAnswers = await prisma.testAnswer.findMany({
      where: { testAttemptId: testAttempt.id, id: { not: answerRow.id } },
      select: {
        messageIndex: true,
        userMessage: true,
        gptResponse: true,
        components: true
      },
      orderBy: { messageIndex: 'asc' }
    });
    existingAnswersOfTurn = existingAnswers;

    // Parse the prompt BEFORE building the model context: every server-authored
    // prompt (language, stages, exact questions, budgets) must come from the
    // compiled plan, never from the raw instruction text. Test 24's instructions
    // are English while its questions are Italian, so detecting the language
    // from the system prompt alone returned 'en' and the server confirmed the
    // visual in English inside an Italian conversation.
    turnProtocol = resolveRuntimePlan(userTest.test);
    if (!turnProtocol.language) turnProtocol.language = detectLanguageOrDefault(userTest.test.systemPrompt, 'en');
    const conversationLanguage = turnProtocol.language;

    // Durable visual state for the model (see buildVisualStateNote).
    const visualStateNote = buildVisualStateNote(existingAnswers);

    // Build conversation history
    const conversationHistory = [
      {
        role: 'system',
        content: (userTest.test.isCustom
          ? `${userTest.test.systemPrompt}\n\nContext: Company Brief -> ${userTest.brief || 'N/A'}`
          : userTest.test.systemPrompt) + 
         "\n\nLANGUAGE RULE (mandatory): the conversation language is " + (LANGUAGE_NAMES[conversationLanguage] || 'English') + ". Write EVERY participant-facing sentence — questions, summaries, reflections and tool acknowledgements — in that language, even though these assessment instructions are written in English. Never switch to English because the instructions are in English." +
         "\n\nIMPORTANT COMPLETION INSTRUCTION: The ONLY reliable way to end the assessment is the `finish_assessment` tool, used through its two-step protocol: first call it to REQUEST completion, then verify the closure checklist it returns against the whole conversation, and call it again with confirmed=true and concrete closure_evidence ONLY if every stage and every closure condition of your assessment instructions has genuinely been satisfied by the participant's own answers. Never confirm while a question you asked is still unanswered or an answer is vague or missing — ask your next focused question instead. Never announce that the assessment is complete before that confirmed call. AFTER the confirmed call, close with the exact closing formula your assessment instructions require, if they specify one (do not paraphrase or translate it), and do not add another question. Do NOT generate the evaluation yourself or output it as raw JSON; the system generates the report." +
          "\n\nIMPORTANT TOOL INSTRUCTION: You have access to web search and chart tools. IMAGE GENERATION IS HANDLED BY THE SYSTEM, not by a tool you call: once you and the participant agree the brief and the participant gives consent, the system generates the visual automatically. Never say that you cannot generate an image, never say image generation is unavailable, and never claim a visual was already generated before the system shows it. Agree the brief and ask for consent. If the system has already shown a visual, reuse it and do not regenerate unless the participant asks for a change. Do NOT include raw URLs or JSON in your text response for a system-generated visual; the system renders it for the user." +
          "\n\nSTRICT VISUAL PROTOCOL (mandatory, never violate): (1) EVERY time you generate an image, that same reply must end by explicitly asking the participant whether they ACCEPT the visual or want to REVISE it (in the conversation's language). Never skip this question and never move to another stage or close the assessment while that question is unanswered. (2) Generate a NEW or replacement image ONLY if the participant's latest message explicitly asks for a change or describes revisions. If they accept (or simply answer another question), do NOT call the image tool again on that turn — reuse the already accepted visual. The system ENFORCES this: once a visual exists, any image call made without the participant requesting a revision is blocked and returns an instruction instead of an image. (3) After the visual is accepted, ask your final validation question, and only after it is answered may you start the finish_assessment two-step protocol. The system blocks completion on any turn that produces an image, so generating an unnecessary image postpones your participant's report." +
          "\n\nWEB SEARCH RULE (mandatory): " + searchRuleText + " Never repeat a search you have already performed, never search at a step that does not ask for sources, and never search after the participant has answered the question that step required. When your reply presents search results, that SAME reply must end with the follow-up question YOUR INSTRUCTIONS specify for that step, in the conversation's language. If your instructions define no question for that step, ask one focused question that follows from the results. Never end a search message without a question." +
          "\n\nONE QUESTION RULE (mandatory): every reply must contain EXACTLY ONE question, and nothing after it. Never use numbered lists of questions. If you need several details, ask only the single most important one, wait for the answer, and ask the next detail in the following turn." +
          visualStateNote
      },
      ...testAttempt.gptMessages.map(m => ({
        role: m.role,
        content: m.content
      })),
      {
        role: 'user',
        content: message.trim()
      }
    ];

    // Tool usage fallback from the persisted protocol record: a row whose
    // `components` were lost must not re-open the one-shot stages.
    const metaProtocol = testAttempt.metadata?.protocol || {};
    const existingImageCount = Math.max(
      existingAnswers.filter(a => a.components?.imageUrl).length,
      Number(metaProtocol.imageCount) || 0
    );
    const existingWebSearchCount = Math.max(
      existingAnswers.filter(a => a.components?.webSearch).length,
      Number(metaProtocol.webSearchCount) || 0
    );
    priorImageCount = existingImageCount;
    webSearchesBeforeTurn = existingWebSearchCount;

    // Deterministic image-generation gate: the prompt's own image budget is the
    // hard cap (a prompt that defines two image purposes can produce two
    // images); within it, a new image needs a revision request or an explicit
    // consent to the visual the tutor just proposed, on a visual turn.
    const previousReply = [...existingAnswers].reverse().find(a => a.gptResponse)?.gptResponse || '';
    // The optional postcard stage yields no image when the participant declines
    // it, or when the research step already ran without one being generated.
    const hasOptionalImageStage = (turnProtocol.imageStages || []).some((s) => s.optional);
    optionalImageSkipped = hasOptionalImageStage && existingImageCount === 0 &&
      (existingAnswers.some((a) => a.userMessage && participantDeclinesVisual(a.userMessage)) ||
        existingAnswers.some((a) => a.components && a.components.webSearch));
    const blockImageGeneration = shouldBlockImageGeneration({
      existingImageCount,
      imageBudget: turnProtocol.imageGenerationCap,
      message,
      previousReply
    });

    // Deterministic web-search gate, derived from the prompt's own search steps.
    // A prompt with no web step gets budget 0 (search is impossible), and a
    // prompt that explicitly excludes the web also gets 0.
    //
    // `webSearchRemaining` still caps the calls INSIDE a single turn (one reply
    // may request several searches), which was the original 1242 bug.
    const turnSearchPlan = promptSearchPlan(userTest.test.systemPrompt);
    const webSearchBudget = turnProtocol.webBudget;
    const blockWebSearch = existingWebSearchCount >= webSearchBudget;

    // THE unified completion gate. Same function used by completeTest() below,
    // so every path — finish_assessment confirmed, text fallback, auto-complete
    // and a direct /complete — is held to the same standard. When the stage is
    // not ready the tutor cannot close on this turn, and `finalPromptNeeded`
    // tells the enforcement block below to ask the missing question on THIS
    // reply instead of silently stopping.
    const turnAnswers = [
      ...existingAnswers,
      { messageIndex, userMessage: message.trim(), gptResponse: null, components: null }
    ];
    gate = evaluateCompletionGate(turnAnswers, testAttempt.metadata || {}, {
      finalQuestion: turnProtocol ? turnProtocol.finalQuestion : null,
      requiresAcceptance: !!(turnProtocol && turnProtocol.requiresAcceptance),
      imageWaiverAllowed: !!(turnProtocol && turnProtocol.imageWaiverAllowed),
      imageStages: (turnProtocol && turnProtocol.imageStages) || []
    });

    const testContext = {
      userId: user.id,
      companyId: user.companyId,
      source: 'test_message',
      blockImageGeneration,
      blockWebSearch,
      // Per-turn budget consumed by executeTool: one search per turn, and none
      // once the prompt's search steps are used up.
      webSearchRemaining: blockWebSearch ? 0 : 1,
      searchStepsInPrompt: webSearchBudget,
      searchForbiddenByPrompt: turnSearchPlan.forbidsSearch
    };
    if (blockImageGeneration) {
      log.info({ msg: 'Image generation gated for this turn (visual already exists, no revision requested)', existingImageCount, testAttemptId: testAttempt.id, messageIndex });
    }
    if (blockWebSearch) {
      log.info({
        msg: 'Web search gated for this turn',
        used: existingWebSearchCount,
        budget: webSearchBudget,
        forbiddenByPrompt: turnSearchPlan.forbidsSearch,
        testAttemptId: testAttempt.id,
        messageIndex
      });
    }

    // Choose the tool set: when the hard per-attempt cap is reached, remove
    // generate_image entirely; otherwise keep it and let executeTool apply the
    // soft gate above so a blocked call returns guidance rather than an image.
    // Tools the prompt does not define — or whose prompt-defined budget is
    // already spent — are not even OFFERED to the model. This is the airtight
    // guarantee behind "no web search / no image when the prompt does not ask
    // for it": the model cannot call a tool that is absent from its tool list.
    const webBudgetExhausted = existingWebSearchCount >= turnProtocol.webBudget;
    const imageBudgetExhausted = existingImageCount >= turnProtocol.imageGenerationCap;
    // A search must only be offered when its own stage is due. Otherwise the
    // model can call web_search on any turn and fire the alternatives search
    // before the intervening stages (live API run 1401: the second search ran
    // before the episode/focus/idea/who-else and the web stage then stuck).
    const nextSearchOrdinal = existingWebSearchCount;
    const nextWebEntryIndex = buildStageTimeline(turnProtocol)
      .findIndex(e => e.kind === 'web' && e.webOrdinal === nextSearchOrdinal);
    let searchStageDue = true;
    try {
      const dueBeforeReply = nextDueQuestion(turnProtocol, turnAnswers);
      searchStageDue = !dueBeforeReply || nextWebEntryIndex === -1 ||
        dueBeforeReply.order >= nextWebEntryIndex;
    } catch (e) {
      searchStageDue = true;
    }
    let toolsForTurn = defaultTools();
    if (turnProtocol.webBudget === 0 || webBudgetExhausted || !searchStageDue) {
      toolsForTurn = toolsForTurn.filter(t => t.function?.name !== 'web_search');
    }
    if (turnProtocol.imageGenerationCap === 0 || imageBudgetExhausted ||
        existingImageCount >= MAX_IMAGE_GENERATIONS_PER_ATTEMPT) {
      toolsForTurn = toolsForTurn.filter(t => t.function?.name !== 'generate_image');
    }
    // Image generation is SERVER-OWNED (maybeServerImage). The model is never
    // offered generate_image, so it cannot create a visual before consent or a
    // requested revision (live API run 1403 generated the validation visual on
    // the stronger-action answer, before the brief was agreed).
    toolsForTurn = toolsForTurn.filter(t => t.function?.name !== 'generate_image');
    if (!searchStageDue) {
      log.info({
        msg: 'Web search not offered: its stage is not due yet',
        searchStep: nextSearchOrdinal,
        webEntryIndex: nextWebEntryIndex,
        testAttemptId: testAttempt.id,
        messageIndex
      });
    }

    // Server-owned tools (inverted tool control).
    // 1) Image: if the participant consented (or asked a specified revision),
    //    generate it here instead of trusting the model to call the tool.
    // 2) Web: when the model is about to ask a search stage's after-search
    //    question without searching, the server runs the search and summarises
    //    the real results. The model can no longer skip the tool.
    let serverImage = null;
    try {
      serverImage = await maybeServerImage({
        plan: turnProtocol,
        existingAnswers,
        existingImageCount,
        message,
        previousReply,
        systemPrompt: userTest.test.systemPrompt,
        testContext
      });
    } catch (e) {
      log.warn({ msg: 'Server-owned image generation failed; falling back to the model', error: e.message, testAttemptId: testAttempt.id, messageIndex });
    }

    let chatResult;
    if (serverImage) {
      chatResult = {
        gptResponse: serverImage.reply,
        content: serverImage.reply,
        toolOutputs: [serverImage.toolOutput]
      };
      log.info({ msg: 'Image generated by server on a consent/revision turn', testAttemptId: testAttempt.id, messageIndex });
    } else {
      try {
        chatResult = await runChatWithTools({
          messages: conversationHistory,
          temperature: 0.7,
          tools: toolsForTurn,
          context: testContext
        });
      } catch (err) {
        // The turn never produced a reply: remove the placeholder TestAnswer so a
        // retry starts from a clean index. No user GPTMessage was written this
        // turn, so the model history cannot accumulate duplicates.
        try {
          await prisma.testAnswer.deleteMany({
            where: { id: answerRow.id, gptResponse: null }
          });
        } catch (cleanupErr) {
          log.warn({ msg: 'Failed to clean up aborted turn row', error: cleanupErr.message });
        }
        throw err;
      }
    }
    gptResponse = chatResult.gptResponse || chatResult.content;
    toolOutputs = chatResult.toolOutputs || [];

    // Reactive server-owned web search: only when the model is about to ask a
    // search stage's AFTER-search question without having searched. This keeps
    // the prompt's intervening stages (problem, idea, usage) intact — the
    // earlier pre-emptive version searched too early and skipped them (test 24).
    if (!serverImage &&
        !(toolOutputs || []).some(t => t.name === 'web_search' && t.output && !t.output.blocked)) {
      const webStages = turnProtocol.webStages || [];
      const searches = existingWebSearchCount;
      if (searches < webStages.length) {
        const stage = webStages[searches];
        const asksAfterSearchQuestion = stage && stage.question &&
          closingQuestionMatches(String(gptResponse || ''), stage.question);
        // Do not run the search while an EARLIER checkpoint is still due. A model
        // can jump from the episode straight to the alternatives question; the
        // old code then fired the second search before focus/idea/who-else, and
        // the cursor later left the web stage permanently "unsearched" because
        // the search row was behind the cursor (live API run 1400).
        let dueBeforeSearch = null;
        try {
          dueBeforeSearch = nextDueQuestion(turnProtocol, [
            ...existingAnswers,
            { messageIndex, userMessage: message.trim(), gptResponse: null, components: null }
          ]);
        } catch (e) {
          dueBeforeSearch = null;
        }
        const webEntryIndex = buildStageTimeline(turnProtocol)
          .findIndex(e => e.kind === 'web' && e.webOrdinal === searches);
        const searchStageIsDue = !dueBeforeSearch || webEntryIndex === -1 ||
          dueBeforeSearch.order >= webEntryIndex;
        if (asksAfterSearchQuestion && !searchStageIsDue) {
          log.warn({
            msg: 'Web search deferred: an earlier checkpoint is still due',
            searchStep: searches,
            dueKind: dueBeforeSearch && dueBeforeSearch.kind,
            dueTag: dueBeforeSearch && dueBeforeSearch.specTag,
            dueOrder: dueBeforeSearch && dueBeforeSearch.order,
            webEntryIndex,
            testAttemptId: testAttempt.id,
            messageIndex
          });
        }
        if (asksAfterSearchQuestion && searchStageIsDue) {
          try {
            const query = buildServerSearchQuery({ answers: existingAnswers, message });
            const search = await executeTool('web_search', { query }, {
              ...testContext,
              blockWebSearch: false,
              webSearchRemaining: 1
            });
            if (search && !search.error && !search.blocked) {
              toolOutputs = [...(toolOutputs || []), { name: 'web_search', output: search }];
              const summaryResult = await runChatWithTools({
                messages: [
                  ...conversationHistory,
                  {
                    role: 'system',
                    content: `PUBLIC SEARCH RESULTS (already run by the system; do NOT call any tool):\n${JSON.stringify(search).slice(0, 6000)}\n\nWrite a short source summary with 2-3 links, distinguish facts from vendor claims, and end with exactly this question: "${stage.question}". Do not ask any other question.`
                  }
                ],
                temperature: 0.4,
                tools: [],
                context: { ...testContext, blockWebSearch: true, webSearchRemaining: 0 }
              });
              const summary = summaryResult.gptResponse || summaryResult.content;
              if (summary) gptResponse = summary;
              log.info({ msg: 'Web search run by server when the model skipped it', query: query.slice(0, 80), testAttemptId: testAttempt.id, messageIndex });
            }
          } catch (e) {
            log.warn({ msg: 'Server-owned web search failed; keeping the model reply', error: e.message, testAttemptId: testAttempt.id, messageIndex });
          }
        }
      }
    }

    // Check if GPT indicates completion. The decision logic lives in the pure,
    // side-effect-free `evaluateCompletionDecision` (module scope) so it can be
    // unit-tested against the exact reply/tool shapes that previously caused
    // premature closure. It keeps the finish_assessment TWO-STEP protocol as the
    // primary, language-independent signal and the localized closing-formula list
    // as a best-effort text fallback, then applies the unified `gate` above as
    // the authoritative server-side check.
    const participantAnswerCount = testAttempt.gptMessages.filter(m => m.role === 'user').length + 1; // + current message
    const turnComponents = buildComponentsFromToolOutputs(toolOutputs);
    sequence = sequenceProgress(turnProtocol, [
      ...existingAnswers,
      { userMessage: message.trim(), components: turnComponents }
    ]);

    decision = evaluateCompletionDecision({
      gptResponse,
      toolOutputs,
      participantAnswerCount,
      protocol: gate,
      sequenceAllowed: sequence.allowed
    });
    const finishConfirmed = decision.finishConfirmed;
    const producedImageThisTurn = decision.producedImageThisTurn;
    let completionTrigger = decision.trigger;
    shouldComplete = decision.shouldComplete;

    // DETERMINISTIC COMPLETION. The model's finish signal is an optimization,
    // not the authority: a model that drifts after the final answer (live run
    // 1385 asked an earlier question instead of closing) must not stall the
    // test. When every checkpoint is consumed, the deterministic gate is ready
    // and the participant has just given a substantive final answer, the
    // assessment is over.
    const turnDue = (() => {
      try { return nextDueQuestion(turnProtocol, turnAnswers); } catch (e) { return null; }
    })();
    const deterministicReady = !turnDue && gate && gate.allowed === true &&
      sequence && sequence.allowed === true && isCompleteFinalAction(message);
    if (deterministicReady) {
      if (!shouldComplete) {
        log.info({
          msg: 'Completion accepted by deterministic checkpoint gate',
          testAttemptId: testAttempt.id,
          messageIndex
        });
      }
      shouldComplete = true;
      if (!completionTrigger || completionTrigger === 'keyword_fallback') {
        completionTrigger = 'deterministic_ready';
      }
    }

    // Set when the completion audit flags something AFTER the final answer has
    // already been given. The server then closes instead of reopening an earlier
    // stage (see the audit block below).
    let auditOverride = null;
    // Set when the AI final-answer audit passed, so `completeTest` can reuse it.
    let finalAnswerAudit = null;

    if (decision.blockReason && !deterministicReady) {
      log.warn({
        msg: 'Completion blocked by server-side guard',
        trigger: completionTrigger,
        blockReason: decision.blockReason,
        participantAnswerCount,
        producedImageThisTurn,
        testAttemptId: testAttempt.id,
        messageIndex
      });
    }

    // Completion audit (prose-stage safety net): some prompt stages are prose
    // ("ask for a concrete episode", "ask who must approve") and have no exact
    // question checkpoint, so the model can skip them. Before accepting
    // completion, verify the required stages are present; if not, ask for the
    // first missing one instead of ending the test.
    if (shouldComplete && supervisor.supervisorEnabled()) {
      try {
        const auditTranscript = buildSupervisorTranscript(
          [...existingAnswers, { messageIndex, userMessage: message.trim(), gptResponse, components: turnComponents }],
          ''
        );
        const audit = await supervisor.auditCompletion({
          prompt: userTest.test.systemPrompt,
          plan: turnProtocol,
          transcript: auditTranscript,
          language: turnProtocol.language || 'en',
          // Only the sub-questions the engine gates: the audit must not demand
          // extractor artifacts the cursor never enforced.
          stages: requiredAuditStages(turnProtocol),
          context: {
            userId: user.id,
            companyId: user.companyId,
            source: 'test_completion_audit',
            endpoint: 'supervisor'
          }
        });
        if (audit && audit.complete === false) {
          const finalAlreadyAnswered = gate && Number(gate.finalAnswerIndex) >= 0;
          if (deterministicReady && finalAlreadyAnswered) {
            // The deterministic engine already owns every required checkpoint
            // and the final answer is in: going back now would reopen a closed
            // stage (the tester's "earlier question after the final answer").
            // Record the audit result for quality and close.
            auditOverride = audit;
            log.warn({
              msg: 'Completion audit found items after the final answer; closing without reopening an earlier stage',
              missing: audit.missing,
              testAttemptId: testAttempt.id,
              messageIndex
            });
          } else {
            shouldComplete = false;
            const missingQ = audit.nextQuestion || sequenceContinuePrompt(
              { mandatoryWebMissing: 0, mandatoryImageMissing: 0, missingMandatedQuestion: null },
              turnProtocol.language || 'en'
            );
            gptResponse = enforceFinalQuestion(String(gptResponse || ''), missingQ);
            log.warn({
              msg: 'Completion blocked by supervisor completion audit',
              missing: audit.missing,
              testAttemptId: testAttempt.id,
              messageIndex
            });
          }
        }
      } catch (e) {
        log.warn({
          msg: 'Completion audit failed; proceeding with the deterministic gate',
          error: e.message,
          testAttemptId: testAttempt.id
        });
      }
    }

    // Final-answer quality gate (AI). The deterministic rules accept any
    // substantive-sounding message, so a clarification ("where do I find it?")
    // or a vague intention ("I'll talk to someone and see how it goes") could
    // close the assessment. Ask the supervisor whether the participant's LAST
    // message actually answers the FINAL question's objective; if not, re-ask
    // it instead of completing.
    if (shouldComplete && supervisor.supervisorEnabled() &&
        !(turnComponents && (turnComponents.imageUrl || turnComponents.webSearch)) &&
        turnProtocol && turnProtocol.finalQuestion) {
      try {
        // Judge the participant message the gate treats as the final answer
        // (the answer to the closing question), not a later confirmation turn.
        const faIdx = gate ? Number(gate.finalAnswerIndex) : -1;
        const faRow = Number.isFinite(faIdx) && faIdx >= 0
          ? turnAnswers.find(r => Number(r.messageIndex) === faIdx)
          : null;
        // Cumulative: a final answer split across messages is judged as a whole.
        const cumulativeFinal = Number.isFinite(faIdx) && faIdx >= 0
          ? buildCumulativeAnswer(turnAnswers, { stageQuestion: turnProtocol.finalQuestion, includeIndex: faIdx })
          : '';
        const finalAnswerMessage = cumulativeFinal || (faRow && faRow.userMessage) || message;
        const fa = await supervisor.auditFinalAnswer({
          finalQuestion: turnProtocol.finalQuestion,
          participantMessage: finalAnswerMessage,
          language: turnProtocol.language || 'en',
          context: {
            userId: user.id,
            companyId: user.companyId,
            source: 'test_final_answer_audit',
            endpoint: 'supervisor'
          }
        });
        if (fa && fa.ok === false) {
          shouldComplete = false;
          decision.blockReason = 'final_answer_incomplete';
          const reply = stripPrematureCompletion(String(gptResponse || ''));
          gptResponse = enforceFinalQuestion(reply, turnProtocol.finalQuestion);
          log.warn({
            msg: 'Completion blocked: final answer does not answer the objective',
            reason: fa.reason,
            testAttemptId: testAttempt.id,
            messageIndex
          });
        } else if (fa && fa.ok === true && !fa.skipped) {
          finalAnswerAudit = { ok: true, at: new Date().toISOString(), messageIndex };
        }
      } catch (e) {
        log.warn({
          msg: 'Final-answer audit failed; proceeding with the deterministic gate',
          error: e.message,
          testAttemptId: testAttempt.id,
          messageIndex
        });
      }
    }

    // Cache a PASSED completion audit on the attempt so the subsequent
    // /complete call does not re-run the (nondeterministic) audit and block a
    // completion the live path already accepted (live test 24, attempt 1346).
    if (shouldComplete && supervisor.supervisorEnabled()) {
      try {
        const metadata = {
          ...(testAttempt.metadata || {}),
          completionAudit: {
            complete: true,
            at: new Date().toISOString(),
            messageIndex,
            ...(auditOverride ? { overridden: true, missing: auditOverride.missing } : {})
          },
          ...(finalAnswerAudit ? { finalAnswerAudit } : {})
        };
        await prisma.testAttempt.update({ where: { id: testAttempt.id }, data: { metadata } });
        testAttempt.metadata = metadata;
      } catch (e) {
        log.warn({ msg: 'Failed to cache the completion audit', error: e.message, testAttemptId: testAttempt.id });
      }
    }

    if (shouldComplete) {
      log.info({
        msg: 'Completion signal accepted',
        trigger: completionTrigger,
        participantAnswerCount,
        producedImageThisTurn,
        closureEvidence: finishConfirmed
          ? toolOutputs.find(t => t.name === 'finish_assessment' && t.output && t.output.status === 'assessment_finished_confirmed')?.output?.closureEvidence
          : undefined
      });
      await persistCompletionTrigger(testAttempt, completionTrigger, { participantAnswerCount, messageCount: messageIndex });

      // If GPT decided to complete, mark it in the DB immediately
      await prisma.testAttempt.update({
        where: { id: testAttempt.id },
        data: { isCompleted: true }
      });
    }
  }

  // Persist assistant message
  // Clean up gptResponse to remove raw URLs that are already in components
  let cleanedGptResponse = gptResponse;
  // `let`: the objective check below may attach components.objectiveOk = false so
  // the stage stays due. Always reset to avoid stale state.
  let components = attachImageLabel(
    buildComponentsFromToolOutputs(toolOutputs),
    turnProtocol,
    priorImageCount,
    optionalImageSkipped
  );
  
  if (components && components.imageUrl) {
    const url = components.imageUrl;
    // Skip regex cleaning for data URIs (base64/SVG) — they're never in GPT text
    if (!url.startsWith('data:')) {
      const escapedUrl = url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const mdImageRegex = new RegExp(`!\\[.*?\\]\\(${escapedUrl}\\)`, 'g');
      cleanedGptResponse = cleanedGptResponse.replace(mdImageRegex, '');
      const rawUrlRegex = new RegExp(escapedUrl, 'g');
      cleanedGptResponse = cleanedGptResponse.replace(rawUrlRegex, '');
    }
    cleanedGptResponse = cleanedGptResponse.replace(new RegExp(String.fromCharCode(10) + '{2,}', 'g'), String.fromCharCode(10, 10)).trim();
  }

  // Defense-in-depth: strip internal evaluation JSON / broken data-URI links /
  // hardcoded English completion boilerplate that some models emit verbatim.
  // This runs AFTER the completion-keyword detection above, so removing
  // "This test is now complete." does not disable the keyword_fallback path.
  const preSanitizeLen = (cleanedGptResponse || '').length;
  cleanedGptResponse = sanitizeAssistantText(cleanedGptResponse);
  if (cleanedGptResponse.length !== preSanitizeLen) {
    log.warn({
      msg: 'Assistant text sanitized before persistence',
      testAttemptId: testAttempt.id,
      messageIndex,
      originalLength: preSanitizeLen,
      cleanedLength: cleanedGptResponse.length
    });
  }

  // A visual already exists (this turn or earlier): the model must not claim it
  // was not generated. The prompt-side VISUAL STATE note is the first guard;
  // this deterministic strip is the backstop (live API run 1408).
  const hasExistingVisual = priorImageCount > 0 || !!(components && components.imageUrl);
  if (hasExistingVisual) {
    const withoutDenial = stripFalseVisualDenial(cleanedGptResponse, true);
    if (withoutDenial !== cleanedGptResponse) {
      cleanedGptResponse = withoutDenial;
      log.warn({
        msg: 'False visual-denial sentence removed from the reply',
        testAttemptId: testAttempt.id,
        messageIndex
      });
    }
  }

  // Image generation is server-owned: strip a false "I can't generate" claim
  // before the model asks for consent (live QA B run 1447).
  if (turnProtocol && turnProtocol.imageGenerationCap > 0) {
    const withoutRefusal = stripFalseGenerationRefusal(cleanedGptResponse);
    if (withoutRefusal !== cleanedGptResponse) {
      cleanedGptResponse = withoutRefusal;
      log.info({
        msg: 'False image-generation refusal removed from the reply',
        testAttemptId: testAttempt.id,
        messageIndex
      });
    }
  }

  // Supervisor (the "net"): one cheap LLM review of the draft against the
  // prompt/plan. It can only propose a minimal TEXT fix; the deterministic
  // blocks below still enforce exact questions, acceptance and tools, and the
  // completion gate remains authoritative. Fails open on any API/parse error.
  // Disable with TEST_SUPERVISOR_ENABLED=false.
  if (!shouldComplete &&
      !(components && (components.webSearch || components.imageUrl)) &&
      supervisor.supervisorEnabled()) {
    // The question the participant is answering: the first checkpoint that was
    // due BEFORE this message. (Adding the message gives the NEXT due question
    // the draft may ask.)
    const dueForAnswer = nextDueQuestion(turnProtocol, existingAnswersOfTurn);
    const dueForSupervisor = nextDueQuestion(turnProtocol, [
      ...existingAnswersOfTurn,
      { messageIndex, userMessage: message.trim(), gptResponse: null, components: null }
    ]);
    // The supervisor must NOT correct a reply that asks for the comparison
    // criterion (or requests the search) while the web stage's search has not
    // run yet: its "due question" would be the after-search question, and
    // forcing it skipped the search entirely (deployed UI run, attempt 1373,
    // messageIndex 8: the supervisor replaced a legitimate criterion question
    // with the post-search decision question). The deterministic cursor and the
    // server-owned search handle that stage once the search has run.
    const awaitingWebSearch = dueForSupervisor &&
      dueForSupervisor.kind === 'web' && !dueForSupervisor.question;
    // PART A (draft correction) is suppressed while a web search is still
    // pending, but PART B (did the participant's answer meet its question's
    // objective) must still run — the answer stage is independent of the next due
    // step. Skipping it here let a vague cost answer through unanswered.
    const canReviewDraft = !!dueForSupervisor && !awaitingWebSearch;
    const canValidateAnswer = !!dueForAnswer;
    // Cumulative answer to the question being answered: the in-flight message
    // plus any earlier partials the objective check flagged for the same stage.
    const cumulativeAnswerText = (() => {
      const prior = dueForAnswer
        ? buildCumulativeAnswer(existingAnswersOfTurn, { stageQuestion: dueForAnswer.question, specTag: dueForAnswer.specTag })
        : '';
      return [prior, String(message || '').trim()].filter(Boolean).join('\n');
    })();
    if (canReviewDraft || canValidateAnswer) {
      const review = await supervisor.reviewReply({
        // The compiled plan owns the conversation language. Detecting it from
        // the draft/system prompt made test 24 (English instructions, Italian
        // questions) flip to English inside an Italian conversation.
        language: (turnProtocol && turnProtocol.language) ||
          detectLanguageOrDefault(userTest.test.systemPrompt, 'en'),
        prompt: userTest.test.systemPrompt,
        plan: turnProtocol,
        transcript: buildSupervisorTranscript(existingAnswersOfTurn, message),
        draftReply: cleanedGptResponse,
        dueStage: dueForSupervisor || null,
        answerStage: dueForAnswer || null,
        // Judge the CUMULATIVE answer to this question (a complete answer split
        // across consecutive messages counts as one answer), not only the latest.
        answerText: cumulativeAnswerText,
        context: {
          userId: user.id,
          companyId: user.companyId,
          source: 'test_supervisor',
          endpoint: 'supervisor'
        }
      });
      if (review.answerOk === false && dueForAnswer && dueForAnswer.question &&
          dueForAnswer.kind !== 'image-consent') {
        // The participant's answer did not meet the objective of the question it
        // was answering: DO NOT advance. Guide toward the objective and keep the
        // stage due (components.objectiveOk = false makes nextDueQuestion treat
        // this answer as not answering the stage).
        let guide = (review.correctedReply && String(review.correctedReply).trim())
          ? review.correctedReply
          : cleanedGptResponse;
        // Deterministically end on the ANSWER STAGE question. The supervisor must
        // not advance (nor drift to the next due question) while the objective is
        // unmet: without this, the guidance could re-ask the following question
        // and the participant could never satisfy the current one.
        //
        // When the supervisor supplies a TARGETED follow-up for a PARTIAL answer,
        // keep it: forcing the whole question back made the tutor repeat the
        // entire question even though the participant had already answered part
        // of it (tester run: Elisa QA Split Retest, Tests A/C). Every other case
        // — an off-topic answer that supplied no concrete content, or a missing/
        // empty follow-up — falls back to the prompt's full question verbatim,
        // which is what re-tests an unrelated answer.
        if (dueForAnswer && dueForAnswer.question) {
          const guideText = String(guide || '').trim();
          const laterQs = laterStageQuestions(turnProtocol, dueForAnswer.order);
          const drifted = laterQs.some((q) => guideText && foldText(guideText).includes(foldText(q)));
          // A targeted follow-up is safe only for a MAIN question stage when the
          // participant actually supplied something concrete (numbers/dates/
          // amounts). Server-owned sub-questions (and image consent) are always
          // re-asked verbatim: their exact wording is what the engine checks.
          const answerKind = String(review.answerKind || '').toLowerCase();
          // A targeted follow-up is used for a partial answer — either it
          // contains concrete specifics (numbers/dates) OR the supervisor
          // classifies it as "incomplete" (it addresses the subject but misses a
          // part, even without numbers, e.g. "I'd measure the share of readers
          // ..." missing only the threshold). An "off-topic" answer always gets
          // the full question verbatim.
          const targeted = dueForAnswer && dueForAnswer.kind === 'question' &&
            answerKind !== 'off-topic' &&
            (hasConcreteAnswerContent(cumulativeAnswerText) || answerKind === 'incomplete');
          const guideHasFullQ = guideText && foldText(guideText).includes(foldText(dueForAnswer.question));
          if (targeted && guideText && /\?/.test(guideText) && !drifted && !guideHasFullQ) {
            guide = trimExtraQuestions(guideText);
          } else if (targeted) {
            // The guidance merely repeated the whole question: keep any
            // acknowledgement but ask only the final (missing) clause.
            const clause = lastQuestionClause(dueForAnswer.question);
            if (clause) {
              const base = stripQuestionSentences(guideText);
              guide = base ? `${base}\n\n${clause}` : clause;
            } else {
              guide = enforceFinalQuestion(guideText, dueForAnswer.question);
            }
          } else {
            guide = enforceFinalQuestion(guideText, dueForAnswer.question);
          }
        }
        cleanedGptResponse = guide;
        components = {
          ...(components || {}),
          objectiveOk: false,
          // Remember WHICH question this partial answer was for, so the next turn
          // can accumulate consecutive partials for the same question.
          objectiveStage: dueForAnswer
            ? { order: dueForAnswer.order, specTag: dueForAnswer.specTag || null, question: dueForAnswer.question || null }
            : null
        };
        objectiveFailedThisTurn = true;
        log.warn({
          msg: 'Answer did not meet the question objective; guiding instead of advancing',
          answerIssue: review.answerIssue,
          answerOrder: dueForAnswer && dueForAnswer.order,
          nextOrder: dueForSupervisor && dueForSupervisor.order,
          testAttemptId: testAttempt.id,
          messageIndex
        });
      } else if (review.answerOk !== false && review.dueAlreadyMet === true &&
                 dueForSupervisor && dueForSupervisor.kind === 'question' &&
                 dueForSupervisor.question) {
        // GLOBAL OBJECTIVE TRACKING. The participant already provided what the
        // DUE stage asks for (often proactively, in the same message that
        // answered the previous stage). Mark that stage satisfied and move on
        // to the next due step instead of asking the same thing again.
        const satisfied = Array.isArray(components && components.satisfiedStages)
          ? components.satisfiedStages.slice() : [];
        if (!satisfied.includes(dueForSupervisor.order)) satisfied.push(dueForSupervisor.order);
        components = { ...(components || {}), satisfiedStages: satisfied };
        let newDue = null;
        try {
          newDue = nextDueQuestion(turnProtocol, [
            ...existingAnswersOfTurn,
            { messageIndex, userMessage: message.trim(), gptResponse: null, components }
          ]);
        } catch (e) { newDue = null; }

        if (newDue && newDue.kind === 'web') {
          // The next step is a web stage: run the server-owned search now and
          // present the results with its after-search question.
          const webStage = (turnProtocol.webStages || [])[webSearchesBeforeTurn];
          if (webStage && webStage.question) {
            let searchDone = false;
            try {
              const langName = LANGUAGE_NAMES[turnProtocol.language] || 'English';
              const query = buildServerSearchQuery({ answers: existingAnswersOfTurn, message });
              const search = await executeTool('web_search', { query }, {
                userId: user.id,
                companyId: user.companyId,
                blockWebSearch: false,
                webSearchRemaining: 1
              });
              if (search && !search.error && !search.blocked) {
                const summaryResult = await runChatWithTools({
                  messages: [
                    { role: 'system', content: `You are shorTutor. Write in ${langName}.` },
                    ...(Array.isArray(testAttempt.gptMessages) ? testAttempt.gptMessages.slice(-6).map(m => ({ role: m.role, content: m.content })) : []),
                    { role: 'user', content: message.trim() },
                    {
                      role: 'system',
                      content: `PUBLIC SEARCH RESULTS (already run by the system; do NOT call any tool):\n${JSON.stringify(search).slice(0, 6000)}\n\nWrite a short source summary with 2-3 links, distinguish facts from vendor claims, and end with exactly this question: "${webStage.question}". Do not ask any other question.`
                    }
                  ],
                  temperature: 0.4,
                  tools: [],
                  context: { userId: user.id, companyId: user.companyId, blockWebSearch: true, webSearchRemaining: 0 }
                });
                const summary = summaryResult.gptResponse || summaryResult.content;
                if (summary) cleanedGptResponse = summary;
                components = {
                  ...(components || {}),
                  ...(buildComponentsFromToolOutputs([{ name: 'web_search', output: search }]) || {})
                };
                searchDone = true;
              }
            } catch (e) {
              log.warn({ msg: 'Server search for a pre-satisfied stage failed', error: e.message, testAttemptId: testAttempt.id, messageIndex });
            }
            if (!searchDone) cleanedGptResponse = enforceFinalQuestion(cleanedGptResponse, webStage.question);
          }
        } else if (newDue && newDue.question) {
          cleanedGptResponse = enforceFinalQuestion(cleanedGptResponse, newDue.question);
        }
        log.info({
          msg: 'Due stage already satisfied by earlier conversation; skipped',
          skippedOrder: dueForSupervisor.order,
          nextOrder: newDue && newDue.order,
          nextKind: newDue && newDue.kind,
          testAttemptId: testAttempt.id,
          messageIndex
        });
      } else if (canReviewDraft && !review.ok && review.correctedReply) {
        cleanedGptResponse = review.correctedReply;
        log.info({
          msg: 'Supervisor corrected the draft reply',
          violations: review.violations,
          dueOrder: dueForSupervisor.order,
          testAttemptId: testAttempt.id,
          messageIndex
        });
      }
    }
  }

  // Deterministic visual-confirmation guarantee: the participant MUST be asked
  // to accept or revise every freshly generated visual before the assessment
  // moves on. The system-prompt instruction alone is not reliable (production
  // runs showed image bubbles submitted WITHOUT the question), so if this turn
  // produced an image and the reply does not end in a question, the server
  // appends the localized "Accept or revise?" prompt itself. This runs after
  // sanitize and before persistence, so the live reply, the replayed history
  // and the stored TestAnswer all stay identical. The completion guard already
  // blocks closure on image turns; this makes the visible protocol symmetric.
  // It appends ONLY when the model asked no accept/revise question at all: the
  // semantic asksVisualAcceptOrRevise check (not just "ends with ?") prevents
  // stacking a second identical question on top of the model's own phrasing.
  if (components && components.imageUrl) {
    // Authoritative language: the compiled plan, not the model's draft. An
    // English draft must never turn the acceptance question English inside a
    // non-English conversation.
    const visualLang = (turnProtocol && turnProtocol.language) ||
      detectLanguageOrDefault(userTest.test.systemPrompt, 'en');
    // Append/replace with the accept-or-revise prompt whenever the model did
    // NOT ask it — even if it asked some OTHER question (QA B/C: the image turn
    // jumped straight to the stakeholder / validation question, so the old
    // "ends with ?" check skipped the acceptance prompt entirely). The required
    // prompt becomes the turn's only question, so the order is deterministic.
    const acceptance = enforceAcceptanceReply({ reply: cleanedGptResponse, language: visualLang });
    if (acceptance.changed) {
      cleanedGptResponse = acceptance.reply;
      log.info({
        msg: 'Visual accept/revise prompt enforced by server on image turn',
        language: visualLang,
        testAttemptId: testAttempt.id,
        messageIndex
      });
    }
  }

  // Deterministic web-search follow-up guarantee: a reply that presents search
  // results must not leave the participant without a question. The question
  // comes from the test's OWN prompt, for the search step this turn belongs to
  // (step index = searches already shown), so a prompt with two research stages
  // (context evidence, then alternatives) is followed in order.
  //
  // The server no longer stacks a question on top of one the model already
  // asked: that is what put the alternatives question after the context search
  // (the reviewer's "solution-choice question too early") and what appended
  // "What to change?" on tests 21-23. A question is added only when the reply
  // asks nothing at all, or when it has already jumped to a LATER stage (pilot /
  // validation / next action) and therefore skipped this step's question.
  //
  // Runs after sanitize and before persistence, so the live reply, the replayed
  // history and the stored TestAnswer all stay identical. Guarded with
  // !imageUrl: on a combined search+image turn the visual accept/revise protocol
  // is authoritative.
  if (components && components.webSearch && !components.imageUrl) {
    const replyText = String(cleanedGptResponse || '').trim();
    const followUpDecision = chooseWebSearchFollowUp({
      systemPrompt: userTest.test.systemPrompt,
      replyText,
      searchesShown: webSearchesBeforeTurn
    });

    if (followUpDecision.stageQuestion) {
      // STRICT: the prompt defines the exact question this search stage must
      // end on. Enforce it verbatim, replacing any variant/extra question the
      // model produced (never two questions in a turn). This is what makes the
      // order of questions follow the prompt deterministically.
      const enforced = enforceFinalQuestion(replyText, followUpDecision.stageQuestion);
      if (enforced !== replyText) {
        cleanedGptResponse = enforced;
        log.info({
          msg: 'Web-search stage question enforced verbatim from the test prompt',
          searchStep: followUpDecision.stageIndex,
          testAttemptId: testAttempt.id,
          messageIndex
        });
      }
    } else if (followUpDecision.needed) {
      const searchLang = (turnProtocol && turnProtocol.language) ||
        detectLanguageOrDefault(userTest.test.systemPrompt, 'en');
      const followUp = WEB_SEARCH_FOLLOWUP_PROMPTS[searchLang] || WEB_SEARCH_FOLLOWUP_PROMPTS.en;
      cleanedGptResponse = replyText ? `${replyText}\n\n${followUp}` : followUp;
      log.info({
        msg: 'Web-search follow-up added from the generic fallback',
        reason: followUpDecision.reason,
        searchStep: followUpDecision.stageIndex,
        searchStepsInPrompt: followUpDecision.searchStepsInPrompt,
        language: searchLang,
        testAttemptId: testAttempt.id,
        messageIndex
      });
    }
  }

  // Server-driven question cursor (the inversion). The model no longer decides
  // the next step: the server computes which prompt question is DUE and, if the
  // model asks a LATER stage's question while an earlier one is still unanswered,
  // replaces it with the due question. Tool turns keep their own protocol (the
  // web follow-up / visual acceptance blocks above already own those), and a
  // completion turn is left alone. This is what makes the full stage order
  // deterministic across any prompt (QA A/B/C: skipped feasibility/validation).
  if (!shouldComplete && !objectiveFailedThisTurn && !(components && (components.webSearch || components.imageUrl))) {
    const cursorAnswers = [
      ...existingAnswersOfTurn,
      { messageIndex, userMessage: message.trim(), gptResponse: null, components }
    ];
    const cursorResult = enforceStageCursor({ plan: turnProtocol, answers: cursorAnswers, draftReply: cleanedGptResponse });
    if (cursorResult.changed) {
      cleanedGptResponse = cursorResult.reply;
      log.info({
        msg: 'Stage question enforced by server cursor',
        dueOrder: cursorResult.due ? cursorResult.due.order : null,
        matchedOrder: cursorResult.matched,
        dueQuestion: cursorResult.due ? cursorResult.due.question : null,
        testAttemptId: testAttempt.id,
        messageIndex
      });
    }
  }

  // Deterministic final-question guarantee. This is driven by the STAGE, not
  // by whether the model happened to try to close: the previous version only
  // fired when a completion signal was blocked, so an accept turn answered with
  // a passive "Grazie, visual accettato." left the participant with no question
  // and a stalled test. Now the server asks the missing question whenever the
  // protocol says it is due and the model's own reply did not ask anything.
  //
  // Visual protocol → the localized FINAL_VALIDATION_PROMPT ("chi / quando /
  // riscontro"). Generic protocol → a neutral one-detail prompt, so custom
  // tests with no visual are held to the same "no close on a bare ack" rule
  // without inventing stages their prompt never defined.
  //
  // The generic branch only fires once the conversation is actually AT a
  // closing stage (a bare acknowledgement after a question, or the model tried
  // to close without ever asking), so a custom prompt's opening statement is
  // never interrupted. Skips image and web-search turns too.
  const closingStageNeedsPrompt = shouldEnforceClosingQuestion(gate, {
    isManualFinish,
    components,
    blockReason: decision.blockReason
  });

  if (closingStageNeedsPrompt && !objectiveFailedThisTurn) {
    const replyText = String(cleanedGptResponse || '').trim();
    const attemptsFinalClose = turnProtocol && turnProtocol.finalQuestion
      ? closingQuestionMatches(replyText, turnProtocol.finalQuestion)
      : false;
    // Recompute after this turn's objective/cursor updates: the earlier
    // snapshot can still count the just-answered sub-question as pending and
    // emit a generic "some steps are missing" prompt even when the next due
    // stage is the final question (tester run 1751).
    const currentRows = [
      ...existingAnswersOfTurn,
      { messageIndex, userMessage: message.trim(), gptResponse: null, components }
    ];
    let currentSequence = sequence;
    let dueNow = null;
    try { if (turnProtocol) currentSequence = sequenceProgress(turnProtocol, currentRows); } catch (e) { /* keep */ }
    try { if (turnProtocol) dueNow = nextDueQuestion(turnProtocol, currentRows); } catch (e) { dueNow = null; }
    const sequenceIncomplete = !!(currentSequence && !currentSequence.allowed);

    // With an incomplete sequence, act ONLY when the model actually tries to
    // close. Ordinary mid-flow turns must not be interrupted with the
    // "next missing element" prompt.
    if (!sequenceIncomplete || attemptsFinalClose) {
      const finalLang = (turnProtocol && turnProtocol.language) ||
        detectLanguageOrDefault(userTest.test.systemPrompt, 'en');
      const promptSet = gate.visual && !userTest.test.isCustom
        ? FINAL_VALIDATION_PROMPTS
        : FINAL_DETAIL_PROMPTS;
      // If the prompt's stage sequence is not complete, ask for the next missing
      // element instead of the final question.
      const finalPrompt = sequenceIncomplete
        ? ((dueNow && dueNow.question) ? dueNow.question : sequenceContinuePrompt(currentSequence, finalLang))
        : ((turnProtocol && turnProtocol.finalQuestion)
          ? turnProtocol.finalQuestion
          : (promptSet[finalLang] || promptSet.en));
      const enforced = enforceFinalQuestion(replyText, finalPrompt);
      if (enforced !== replyText) {
        cleanedGptResponse = enforced;
        log.info({
          msg: 'Final question enforced by server at the required stage',
          language: finalLang,
          stage: gate.stage,
          reason: gate.reason,
          visualProtocol: gate.visual,
          usedPromptQuestion: !!(turnProtocol && turnProtocol.finalQuestion),
          sequenceIncomplete,
          attemptsFinalClose,
          testAttemptId: testAttempt.id,
          messageIndex
        });
      }
    }
  }

  // A revision request without details ("Revise", "Modifica") must be met with
  // "what do you want to change?", not a blind regeneration. This runs LAST so
  // the stage cursor cannot replace it with the next stage's question (live QA B
  // run 1446: "Revise" was answered with the recipient question).
  if (!shouldComplete && priorImageCount > 0 && participantRequestsRevisionWithoutDetails(message)) {
    const changeLang = (turnProtocol && turnProtocol.language) || 'en';
    const changePrompt = VISUAL_CHANGE_DETAIL_PROMPTS[changeLang] || VISUAL_CHANGE_DETAIL_PROMPTS.en;
    if (!tutorAskedWhatToChange(cleanedGptResponse)) {
      cleanedGptResponse = enforceFinalQuestion(cleanedGptResponse, changePrompt);
      log.info({
        msg: 'Asked what to change for a detail-less revision request',
        testAttemptId: testAttempt.id,
        messageIndex
      });
    }
  }

  // One focused question per turn: a reply that asks several questions is
  // trimmed to a single substantive question. Search/image turns keep their
  // own protocol, and a completion turn is left alone.
  if (!shouldComplete && !(components && (components.webSearch || components.imageUrl))) {
    const trimmed = trimExtraQuestions(cleanedGptResponse);
    if (trimmed !== cleanedGptResponse) {
      cleanedGptResponse = trimmed;
      log.info({ msg: 'Extra questions trimmed to one focused question', testAttemptId: testAttempt.id, messageIndex });
    }
  }

  // Never announce the end while the assessment continues: a reply that says
  // "Report in preparazione." / "the assessment is complete" but still asks a
  // question reads as a broken page (attempts 1382, 1390).
  if (!shouldComplete) {
    const withoutPremature = stripPrematureCompletion(cleanedGptResponse);
    if (withoutPremature !== cleanedGptResponse) {
      cleanedGptResponse = withoutPremature;
      log.info({ msg: 'Premature completion wording removed from a live turn', testAttemptId: testAttempt.id, messageIndex });
    }
  }

  // On the closing turn the reply must not still contain a stray question: the
  // model may have drifted into re-asking something before the formula.
  if (shouldComplete) {
    const withoutQuestions = stripQuestionSentences(cleanedGptResponse);
    if (withoutQuestions !== cleanedGptResponse) {
      cleanedGptResponse = withoutQuestions;
      log.info({ msg: 'Dangling question removed from the closing reply', testAttemptId: testAttempt.id, messageIndex });
    }
  }

  // Deterministic closing-formula guarantee: when this turn completes the
  // assessment, the exact formula the prompt mandates must appear verbatim.
  // Runs after completion detection and after every question-enforcement block,
  // so the formula is always the last thing the participant reads.
  if (shouldComplete && turnProtocol && turnProtocol.closingFormula) {
    const replyText = String(cleanedGptResponse || '').trim();
    if (!replyText.toLowerCase().includes(turnProtocol.closingFormula.toLowerCase())) {
      cleanedGptResponse = replyText ? `${replyText}\n\n${turnProtocol.closingFormula}` : turnProtocol.closingFormula;
      log.info({ msg: 'Closing formula enforced from the test prompt', testAttemptId: testAttempt.id, messageIndex });
    }
  }

  // Safety net: never persist an EMPTY assistant reply while the assessment is
  // still running. An empty model turn (tool-only, or fully sanitized) previously
  // reached the participant as a generic processing error and wasted a turn
  // (tester run: Elisa QA, Test C). Re-ask the question the participant is
  // currently answering, so the conversation always continues with guidance.
  if (!shouldComplete && !(components && (components.webSearch || components.imageUrl)) &&
      !String(cleanedGptResponse || '').trim()) {
    let fallbackDue = null;
    try { fallbackDue = nextDueQuestion(turnProtocol, existingAnswersOfTurn); } catch (e) { fallbackDue = null; }
    const fallbackQuestion = (fallbackDue && fallbackDue.question) ||
      (turnProtocol && turnProtocol.finalQuestion) || '';
    if (fallbackQuestion) {
      cleanedGptResponse = enforceFinalQuestion('', fallbackQuestion);
      log.warn({ msg: 'Empty assistant reply replaced by the due question', testAttemptId: testAttempt.id, messageIndex });
    }
  }

  // Persist the participant turn and the reply together. Keeping the user row
  // next to a successful assistant reply is what makes a failed turn atomic:
  // no orphan user message can pollute the model history.
  await prisma.gPTMessage.create({
    data: {
      testAttemptId: testAttempt.id,
      role: 'user',
      content: message.trim()
    }
  });

  await prisma.gPTMessage.create({
    data: {
      testAttemptId: testAttempt.id,
      role: 'assistant',
      content: cleanedGptResponse
    }
  });

  // Update the single TestAnswer row created for this turn with the GPT response
  // and components. Patch by primary key (answerRow.id), never by messageIndex,
  // so a reply/image can never be broadcast onto any other row.
  await prisma.testAnswer.update({
    where: {
      id: answerRow.id
    },
    data: {
      gptResponse: cleanedGptResponse,
      components: components ? components : undefined
    }
  });

  // Update message count
  const newMessageCount = testAttempt.messageCount + 1;
  await prisma.testAttempt.update({
    where: { id: testAttempt.id },
    data: { messageCount: newMessageCount }
  });

  // Audit + fallback state for the stage machine, on the existing JSON column
  // (no migration). `completeTest` recomputes the gate from the rows; this
  // record makes the closing decision explainable and survives component loss.
  await persistProtocolState(testAttempt, [
    ...existingAnswersOfTurn,
    {
      messageIndex,
      userMessage: message.trim(),
      gptResponse: cleanedGptResponse,
      components
    }
  ], userTest.test.systemPrompt, turnProtocol);

  // ✅ AUTO-COMPLETE: If GPT detected completion, run evaluation synchronously
  // so the report is ready before /message returns and /complete returns instantly.
  if (shouldComplete) {
    log.info('Completing test synchronously');
    let evaluationResult = null;
    let completedReportId = null;
    try {
      const completeResult = await completeTest({
        user,
        userTestId,
        requestId,
        allowEarlyClose: isManualFinish
      });
      evaluationResult = completeResult.evaluation || null;
      completedReportId = completeResult.reportId || null;
    } catch (err) {
      if (err instanceof ConflictError || err.status === 409) {
        log.info('Completion already handled');
      } else if (err.code === 'COMPLETION_NOT_READY') {
        // The unified gate in completeTest disagreed with the live decision
        // (e.g. a bare acknowledgement reached the closing turn). Revert the
        // completed flag and let the conversation continue instead of
        // returning a "completed" response with no report.
        log.warn({ msg: 'Synchronous completion refused by protocol gate', reason: err.details });
        shouldComplete = false;
        try {
          await prisma.testAttempt.update({
            where: { id: testAttempt.id },
            data: { isCompleted: false }
          });
        } catch (revertErr) {
          log.warn({ msg: 'Failed to revert completed flag', error: revertErr.message });
        }
      } else {
        log.error({ err }, 'Error in synchronous completion');
      }
    }
    if (shouldComplete) {
      return {
        testAttemptId: testAttempt.id,
        gptResponse: cleanedGptResponse,
        messageCount: newMessageCount,
        isCompleted: true,
        suggestedCompletion: true,
        components,
        evaluation: evaluationResult,
        reportId: completedReportId
      };
    }
  }

  return {
    testAttemptId: testAttempt.id,
    gptResponse: cleanedGptResponse,
    messageCount: newMessageCount,
    isCompleted: shouldComplete,
    suggestedCompletion: shouldComplete,
    components
  };
}

// ---------------------------------------------------------------------------
// Evaluation scoring calibration
// ---------------------------------------------------------------------------
// The evaluator used to receive only the six dimension names, so the model
// defaulted to the same "reasonable" integers for very different participants
// (seven archived reports shared exactly 80/70/85/75/90/80). These behavioural
// anchors, the evidence requirement and the system-side duplicate check below
// make the scores follow the participant's actual answers instead of a template.
const CKPI_DIMENSIONS = ['simplification', 'originality', 'feasibility', 'criticalThinking', 'proactivity', 'impact'];

const EVALUATION_SCORING_RUBRIC = `
SCORING METHOD (mandatory). Score each dimension independently, using these behavioural anchors:
- simplification (clarity of framing): 90-100 = problem, who is affected, goal and solution stated by the participant in their own words, with no contradiction; 75-89 = the same with one vague or missing element; 60-74 = goal or solution clear but the problem generic; 40-59 = repeats the tutor's framing without adding specifics; 0-39 = no problem or goal.
- originality (participant contribution): 90-100 = a non-obvious idea, or a distinct adaptation, that is not present in the tutor's suggestions; 75-89 = an own idea with at least one specific element; 60-74 = an own idea that is generic or a minor variation; 40-59 = selects or confirms a tutor proposal and motivates it; 0-39 = no contribution.
- feasibility (constraints and resources): 90-100 = names the main constraint, the time/cost/resources AND the smallest check; 75-89 = names the constraint and one resource, but not the check; 60-74 = a generic constraint only; 40-59 = no constraint, only optimism; 0-39 = absent.
- criticalThinking (assumptions and evidence): 90-100 = uses sources to confirm or challenge a hypothesis, separates evidence from inference and says what remains open; 75-89 = interprets the sources with one gap; 60-74 = cites or summarises sources without interpreting them; 40-59 = accepts claims without evidence; 0-39 = absent.
- proactivity (concrete validation action): 90-100 = concrete action, who/channel, deadline, observable feedback and a decision criterion; 75-89 = action and who, but missing the deadline or the feedback; 60-74 = a generic "I would test it"; 40-59 = intention only; 0-39 = absent.
- impact (repeatable benefit relative to effort): 90-100 = quantified or clearly bounded repeatable benefit set against the effort; 75-89 = qualitative repeatable benefit with some basis; 60-74 = a broad benefit claim; 40-59 = a vague benefit; 0-39 = absent.

CALIBRATION: use the whole 0-100 range. Do not default to a fixed pattern such as 80/70/85/75/90/80. A score above 80 requires specific, non-generic evidence. Short answers, generic confirmations and answers that merely repeat the tutor belong in the 40-70 range.

EVIDENCE: for every dimension, "evidence" must contain a short verbatim fragment (3-15 words) copied from the PARTICIPANT's own messages that justifies the score. Never quote the tutor, the sources or yourself. If no such fragment exists, the score must be below 40 and the evidence must be "".

REASONING: write one line per dimension: "<dimension>: <score> - <why this band>". Do not write a generic paragraph.
`;

// Human-readable note appended on the stricter second evaluation pass. It is
// additive: the first result is kept if the second pass fails.
function buildEvaluationCorrection({ untraceableEvidence, duplicateVector }) {
  const notes = [];
  if (untraceableEvidence) {
    notes.push('CORRECTION: the "evidence" values were not verbatim fragments from the participant. Re-read the conversation and copy the participant\'s own words (3-15 words) for each dimension. If no fragment exists, score that dimension below 40 and use "".');
  }
  if (duplicateVector) {
    notes.push('CALIBRATION CHECK: another participant with different evidence received exactly these six scores. Re-examine this conversation and adjust the scores where the evidence differs. Keep the same scores only where the evidence is genuinely equivalent.');
  }
  return notes.length ? '\n\n' + notes.join('\n\n') : '';
}

function ckpiVectorKey(scores) {
  return CKPI_DIMENSIONS.map(key => Number(scores && scores[key]) || 0).join('/');
}

// Accent/punctuation-insensitive normalisation for quote matching.
function normalizeQuoteText(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * Counts how many of the six evidence quotes really occur in the participant's
 * own messages. Quotes shorter than 12 normalised characters are ignored, so a
 * generic word cannot pass as evidence.
 */
function countTraceableEvidence(evaluation, answers) {
  const evidence = evaluation && evaluation.evidence;
  if (!evidence || typeof evidence !== 'object') return 0;
  const haystack = normalizeQuoteText((answers || []).map(a => a.userMessage).join(' \n '));
  return CKPI_DIMENSIONS.filter(key => {
    const quote = normalizeQuoteText(evidence[key]);
    return quote.length >= 12 && haystack.includes(quote);
  }).length;
}

/**
 * True when the exact six-score vector is a repeat: either it is the same as
 * the immediately preceding report, or it already appears twice in the recent
 * window. The check is deliberately NOT limited to the same test: the archived
 * template vector was shared by test 17 and test 18, so a per-test window
 * missed it. Only the numbers are compared — never participant content.
 */
async function hasRecentVectorReuse({ userTestId, scores, window = 30 }) {
  if (!scores) return false;
  const key = ckpiVectorKey(scores);
  const reports = await prisma.report.findMany({
    where: userTestId ? { userTestId: { not: userTestId } } : undefined,
    orderBy: { id: 'desc' },
    take: window,
    select: { kpis: true }
  });
  const vectorOf = (report) => {
    const components = report && report.kpis && report.kpis.components;
    return components ? ckpiVectorKey(components) : null;
  };
  const immediate = reports.length > 0 && vectorOf(reports[0]) === key;
  const matches = reports.filter(report => vectorOf(report) === key).length;
  return immediate || matches >= 2;
}

/**
 * Complete the test and generate report
 */
async function completeTest({ user, userTestId, requestId, allowEarlyClose = false }) {
  const log = logger.child({ requestId, userTestId, component: 'completeTest' });

  const userTest = await prisma.userTest.findFirst({
    where: {
      id: parseInt(userTestId),
      userId: user.id
    },
    include: {
      test: true,
      report: true, // Include existing report
      attempts: {
        orderBy: { createdAt: 'desc' },
        take: 1,
        include: {
          // Explicit chronology: Postgres has no guaranteed row order without
          // ORDER BY. Empirically ~62% of completed attempts had their answers
          // delivered to the evaluator in a scrambled order, which is why
          // reports sometimes misstate "who proposed what, when".
          answers: { orderBy: { messageIndex: 'asc' } },
          gptMessages: { orderBy: { createdAt: 'asc' } }
        }
      }
    }
  });

  if (!userTest || userTest.attempts.length === 0) {
    throw new Error('Test attempt not found');
  }

  // ✅ IDEMPOTENCY CHECK: If already completed and report exists, return it immediately
  if (userTest.status === 'COMPLETED' && userTest.report) {
    log.info('Test already completed. Returning existing report.');
    return {
      message: 'Test already completed',
      evaluation: {
        overallScore: userTest.report.kpis.final,
        summary: userTest.report.summary,
        simplification: userTest.report.kpis.components?.simplification ?? 0,
        originality: userTest.report.kpis.components?.originality ?? userTest.report.kpis.components?.creativity ?? 0,
        feasibility: userTest.report.kpis.components?.feasibility ?? 0,
        criticalThinking: userTest.report.kpis.components?.criticalThinking ?? 0,
        proactivity: userTest.report.kpis.components?.proactivity ?? 0,
        impact: userTest.report.kpis.components?.impact ?? 0,
        // Legacy alias kept for backward compatibility with older consumers
        creativity: userTest.report.kpis.components?.creativity ?? userTest.report.kpis.components?.originality ?? 0,
        strengths: userTest.report.kpis.strengths,
        improvements: userTest.report.kpis.improvements,
        confidence: userTest.report.kpis.evaluationMetadata?.confidence ?? null
      },
      reportId: userTest.report.id
    };
  }

  const testAttempt = userTest.attempts[0];

  // SERVER-SIDE COMPLETION GUARD (authoritative): refuse to close a test / build
  // a report when the participant has not actually submitted any answer. This
  // blocks the "test completed with 0 participant answers" cases seen in the DB
  // (including the standalone /complete path) while leaving every legitimate
  // completion flow untouched (auto/manual always follow at least one answer).
  const participantAnswerCount = (testAttempt.gptMessages || []).filter(m => m.role === 'user').length;
  if (participantAnswerCount < 1) {
    log.warn({
      msg: 'Completion blocked by guard: no participant answers recorded',
      participantAnswerCount,
      testAttemptId: testAttempt.id
    });
    throw new ValidationError(
      'The test cannot be closed before you have provided at least one answer.',
      'INSUFFICIENT_PARTICIPANT_ANSWERS'
    );
  }

  // THE unified protocol gate. Every path funnels through this function —
  // finish_assessment confirmed, text fallback, the FE's "Generate Your Report"
  // button and a direct POST /complete — so all of them are held to the same
  // standard and none can bypass the final question. Recomputed from the
  // persisted rows (not from the model's claim), and `allowEarlyClose` is set
  // only for the explicit "finish my test" escape hatch.
  //
  // A direct /complete call must never be able to end an assessment that the
  // server has not already accepted as finished: either the auto path marked
  // the attempt completed / persisted a completion trigger, or the participant
  // explicitly finished. This closes the "POST /complete ends the test with a
  // single answer" hole.
  const completionAccepted = testAttempt.isCompleted === true ||
    !!(testAttempt.metadata && testAttempt.metadata.completionTrigger);
  // Attempts completed by a pre-gate build have no completionTrigger. Let them
  // still generate their missing report instead of stranding them forever.
  const legacyCompleted = testAttempt.isCompleted === true &&
    !(testAttempt.metadata && testAttempt.metadata.completionTrigger);

  if (!allowEarlyClose && !completionAccepted) {
    log.warn({
      msg: 'Completion blocked by unified protocol gate: not signalled',
      testAttemptId: testAttempt.id
    });
    const err = new ValidationError(
      'The assessment is still in progress: the closing question has not been asked and answered.',
      { stage: 'in_progress', reason: 'completion_not_signalled' }
    );
    err.code = 'COMPLETION_NOT_READY';
    throw err;
  }

  if (!allowEarlyClose && !legacyCompleted) {
    const completionProtocol = resolveRuntimePlan(userTest.test);
    const protocolGate = evaluateCompletionGate(testAttempt.answers || [], testAttempt.metadata || {}, {
      finalQuestion: completionProtocol.finalQuestion,
      requiresAcceptance: !!completionProtocol.requiresAcceptance,
      imageWaiverAllowed: !!completionProtocol.imageWaiverAllowed,
      imageStages: completionProtocol.imageStages || []
    });
    if (!protocolGate.allowed) {
      log.warn({
        msg: 'Completion blocked by unified protocol gate',
        stage: protocolGate.stage,
        reason: protocolGate.reason,
        finalQuestionIndex: protocolGate.finalQuestionIndex,
        finalAnswerIndex: protocolGate.finalAnswerIndex,
        testAttemptId: testAttempt.id
      });
      const err = new ValidationError(
        'The assessment cannot be completed yet: the closing question has not been asked and answered.',
        { stage: protocolGate.stage, reason: protocolGate.reason }
      );
      // ValidationError always carries code VALIDATION_ERROR; tag the specific
      // reason so the caller can distinguish a protocol refusal from bad input.
      err.code = 'COMPLETION_NOT_READY';
      throw err;
    }

    // Full stage-sequence gate: even with a valid closing question answered,
    // the prompt's mandatory research/image stages and its minimum number of
    // question turns must be consumed. This is what a direct /complete call can
    // no longer bypass (BUG-010).
    const sequenceState = sequenceProgress(completionProtocol, testAttempt.answers || []);
    if (!sequenceState.allowed) {
      log.warn({
        msg: 'Completion blocked by sequence gate',
        mandatoryWebMissing: sequenceState.mandatoryWebMissing,
        mandatoryImageMissing: sequenceState.mandatoryImageMissing,
        answersCount: sequenceState.answersCount,
        minAnswers: sequenceState.minAnswers,
        testAttemptId: testAttempt.id
      });
      const err = new ValidationError(
        'The assessment cannot be completed yet: some prompt stages are still missing.',
        { stage: 'sequence_incomplete', reason: 'sequence_incomplete' }
      );
      err.code = 'COMPLETION_NOT_READY';
      throw err;
    }

    // Completion audit (prose-stage safety net): a direct /complete must also
    // prove that the prompt's prose-described stages (problem episode, idea,
    // recipient...) are present, not just the exact questions and tools.
    // A PASSED live audit is cached on the attempt metadata; never re-run (and
    // potentially contradict) it here.
    const auditCached = testAttempt.metadata &&
      testAttempt.metadata.completionAudit &&
      testAttempt.metadata.completionAudit.complete === true;
    if (auditCached) {
      log.info({ msg: 'Completion audit already passed on the live path; skipping', testAttemptId: testAttempt.id });
    } else if (supervisor.supervisorEnabled()) {
      try {
        const audit = await supervisor.auditCompletion({
          prompt: userTest.test.systemPrompt,
          plan: completionProtocol,
          transcript: buildSupervisorTranscript(testAttempt.answers || [], ''),
          language: completionProtocol.language || 'en',
          stages: requiredAuditStages(completionProtocol),
          context: {
            userId: user.id,
            companyId: userTest.companyId,
            source: 'test_completion_audit',
            endpoint: 'supervisor'
          }
        });
        if (audit && audit.complete === false) {
          log.warn({
            msg: 'Completion blocked by supervisor completion audit',
            missing: audit.missing,
            testAttemptId: testAttempt.id
          });
          const err = new ValidationError(
            'The assessment cannot be completed yet: some required stages are missing.',
            { missing: audit.missing }
          );
          err.code = 'COMPLETION_NOT_READY';
          throw err;
        }
      } catch (e) {
        if (e && e.code === 'COMPLETION_NOT_READY') throw e;
        log.warn({
          msg: 'Completion audit failed; proceeding with the deterministic gate',
          error: e.message,
          testAttemptId: testAttempt.id
        });
      }
    }

    // Final-answer quality gate (AI): a direct /complete must not bypass the
    // check that the participant's closing answer actually answers the final
    // question's objective (not a clarification or a vague intention). A PASSED
    // live audit is cached on the attempt metadata; never re-run it here.
    const faCached = testAttempt.metadata &&
      testAttempt.metadata.finalAnswerAudit &&
      testAttempt.metadata.finalAnswerAudit.ok === true;
    if (!faCached && supervisor.supervisorEnabled() && completionProtocol.finalQuestion) {
      const allAnswers = testAttempt.answers || [];
      const finalIdx = Number(protocolGate.finalAnswerIndex);
      const finalRow = Number.isFinite(finalIdx) && finalIdx >= 0
        ? allAnswers.find(a => Number(a.messageIndex) === finalIdx)
        : [...allAnswers].reverse().find(a => a.userMessage && String(a.userMessage).trim());
      // Cumulative: a final answer split across messages is judged as a whole.
      const cumulativeFinal = Number.isFinite(finalIdx) && finalIdx >= 0
        ? buildCumulativeAnswer(allAnswers, { stageQuestion: completionProtocol.finalQuestion, includeIndex: finalIdx })
        : '';
      try {
        const fa = await supervisor.auditFinalAnswer({
          finalQuestion: completionProtocol.finalQuestion,
          participantMessage: cumulativeFinal || (finalRow ? finalRow.userMessage : ''),
          language: completionProtocol.language || 'en',
          context: {
            userId: user.id,
            companyId: userTest.companyId,
            source: 'test_final_answer_audit',
            endpoint: 'supervisor'
          }
        });
        if (fa && fa.ok === false) {
          log.warn({
            msg: 'Completion blocked: final answer does not answer the objective',
            reason: fa.reason,
            testAttemptId: testAttempt.id
          });
          const err = new ValidationError(
            'The assessment cannot be completed yet: the closing question has not been answered concretely.',
            { stage: 'final_answer_incomplete', reason: 'final_answer_incomplete' }
          );
          err.code = 'COMPLETION_NOT_READY';
          throw err;
        }
      } catch (e) {
        if (e && e.code === 'COMPLETION_NOT_READY') throw e;
        log.warn({
          msg: 'Final-answer audit failed; proceeding with the deterministic gate',
          error: e.message,
          testAttemptId: testAttempt.id
        });
      }
    }
  } else if (allowEarlyClose) {
    log.info({
      msg: 'Protocol gate bypassed by explicit manual finish',
      testAttemptId: testAttempt.id
    });
  } else {
    log.info({
      msg: 'Protocol gate bypassed for a legacy completed attempt',
      testAttemptId: testAttempt.id
    });
  }

  // Record the trigger for audit if no earlier path already did (e.g. a direct
  // /complete call that was not preceded by the auto/manual signals).
  if (!testAttempt.metadata?.completionTrigger) {
    await persistCompletionTrigger(testAttempt, 'complete_endpoint', { participantAnswerCount });
  }

  // ✅ LOCKING MECHANISM: Try to mark as COMPLETED immediately to prevent concurrent evaluations
  // If status is already COMPLETED, another process beat us to it.
  const completedAtOnLock = new Date();
  try {
    const updatedUserTest = await prisma.userTest.updateMany({
      where: { 
        id: userTest.id,
        status: { not: 'COMPLETED' } // Only update if not already completed
      },
      data: {
        status: 'COMPLETED',
        completedAt: completedAtOnLock
      }
    });

    if (updatedUserTest.count === 0) {
      log.warn('Lock acquisition failed - test already being processed');
      throw new ConflictError('Test evaluation already in progress', 'ALREADY_COMPLETED');
    }

    // The object loaded at the start of this function predates the update, so
    // its completedAt is still null. Mirror the timestamp we just wrote;
    // otherwise the report's totalTime is always null.
    userTest.status = 'COMPLETED';
    userTest.completedAt = completedAtOnLock;

    log.info('Lock acquired. Proceeding with evaluation.');
  } catch (err) {
    // A COMPLETED userTest with NO report is a stale lock left by an
    // interrupted evaluation (e.g. a transient DB/API failure). Without this
    // recovery the "Generate Your Report" retry polled forever and never
    // generated the report (live test 24, userTest 2342).
    const completedAtMs = userTest.completedAt ? new Date(userTest.completedAt).getTime() : 0;
    // Recover immediately when the attempt is already completed but the report
    // is missing: the lock is just a flag and the report generation for a
    // finished attempt is safe to retry (e.g. after a transient DB error).
    const staleLock = userTest.status === 'COMPLETED' && !userTest.report &&
      (testAttempt.isCompleted === true ||
        (completedAtMs > 0 && (Date.now() - completedAtMs > 60 * 1000)));

    if (staleLock) {
      log.warn(
        { completedAt: userTest.completedAt },
        'Recovering a completed test with no report (stale evaluation lock)'
      );
      // Fall through and run the evaluation below.
    } else {
      // If update fails because of the 'where' clause or explicit error, it means it's already COMPLETED or being processed
      log.warn('Test already being processed. Polling for report...');

      // Polling mechanism to wait for the other process to finish evaluation and create the report
      let finalUserTest;
      const maxPollAttempts = 15;
      const pollInterval = 500;

      for (let i = 0; i < maxPollAttempts; i++) {
        finalUserTest = await prisma.userTest.findUnique({
          where: { id: userTest.id },
          include: { report: true }
        });

        if (finalUserTest?.report) {
          log.info({ pollAttempts: i + 1 }, 'Report found after polling');
          return {
            message: 'Test completed',
            evaluation: {
              overallScore: finalUserTest.report.kpis.final,
              summary: finalUserTest.report.summary,
              simplification: finalUserTest.report.kpis.components?.simplification ?? 0,
              originality: finalUserTest.report.kpis.components?.originality ?? finalUserTest.report.kpis.components?.creativity ?? 0,
              feasibility: finalUserTest.report.kpis.components?.feasibility ?? 0,
              criticalThinking: finalUserTest.report.kpis.components?.criticalThinking ?? 0,
              proactivity: finalUserTest.report.kpis.components?.proactivity ?? 0,
              impact: finalUserTest.report.kpis.components?.impact ?? 0,
              // Legacy alias kept for backward compatibility with older consumers
              creativity: finalUserTest.report.kpis.components?.creativity ?? finalUserTest.report.kpis.components?.originality ?? 0,
              strengths: finalUserTest.report.kpis.strengths,
              improvements: finalUserTest.report.kpis.improvements,
              confidence: finalUserTest.report.kpis.evaluationMetadata?.confidence ?? null
            },
            reportId: finalUserTest.report.id
          };
        }

        if (i < maxPollAttempts - 1) {
          await new Promise(resolve => setTimeout(resolve, pollInterval));
        }
      }

      const error = new Error('Test evaluation is taking longer than expected. Please wait a moment.');
      error.status = 409; // Still a conflict, but we tried polling
      throw error;
    }
  }

  // Mark attempt as completed
  await prisma.testAttempt.update({
    where: { id: testAttempt.id },
    data: { isCompleted: true }
  });

  // Chronological conversation for the evaluator. Two safeguards:
  //   1. Defensive sort by messageIndex (in addition to the Prisma orderBy above)
  //      so the evaluator prompt is always in the actual conversation order.
  //   2. Per-exchange tool-activity markers so the evaluator can see exactly
  //      where a web search / fetch / image / chart was produced instead of
  //      inferring (and mis-inferring) chronology from reply text alone.
  const orderedAnswers = [...testAttempt.answers].sort((a, b) => a.messageIndex - b.messageIndex);
  const conversationSummary = orderedAnswers
    .map((a, i) => {
      let line = `Exchange ${i + 1}:\nUser: ${a.userMessage}\nGPT: ${a.gptResponse || 'N/A'}`;
      const tools = [];
      if (a.components && a.components.webSearch) tools.push('web_search');
      if (a.components && a.components.webSummary) tools.push('web_fetch');
      if (a.components && a.components.imageUrl) tools.push('image_generation');
      if (a.components && a.components.chartSpec) tools.push('chart_generation');
      if (tools.length > 0) {
        line += `\n[Assistant tool activity in this turn (happened AFTER the participant's message above): ${tools.join(', ')}]`;
      }
      return line;
    })
    .join('\n\n');

  const systemPrompt = userTest.test.systemPrompt || 'No specific assessment criteria provided.';

  // Participant-language resolution: prefer the admin-declared Test
  // settings.language; otherwise detect from the participant's own messages
  // during the conversation. Using the participant's language for the report
  // summary is what stops the dashboard Change KPI box from mixing Italian and
  // English copy for the same user.
  const participantMessages = orderedAnswers
    .map(a => a.userMessage)
    .filter(m => typeof m === 'string' && m.trim())
    .join('\n');
  const declaredLanguage = String(userTest.test?.settings?.language || '').toLowerCase();
  const participantLanguage = (declaredLanguage || detectLanguageOrDefault(participantMessages, 'en'));

  const evaluationPrompt = `You are an evaluator. Use the following assessment criteria to evaluate the user's responses.

ASSESSMENT CRITERIA:
${systemPrompt}

Based on the conversation below, score the user on each of the 6 dimensions and provide detailed analysis.
${EVALUATION_SCORING_RUBRIC}

HARD LANGUAGE CONSTRAINT: The participant conducted this assessment in language code \`${participantLanguage}\` (ISO 639-1). You MUST write every free-text field — "summary", "reasoning", "strengths" (each array item), "improvements" (each array item), "problem_summary", "problem_topic", "solution_summary", "solution_topic" — in that SAME language. Do NOT switch to English (or any other language) for stylistic reasons. Numeric fields (the 6 scores, "confidence") are language-agnostic integers.
GENDER-NEUTRAL: If the participant's gender is not evident from the conversation, use gender-neutral wording (for example the participant's name, or a neutral noun such as "chi ha partecipato" / "the participant"). Never assume "la partecipante" or "il partecipante".
ATTRIBUTION RULE (critical): credit ideas, reasoning and actions to the participant ONLY when the participant states them in their own words. Never attribute the tutor's suggestions, summaries, questions or examples to the participant. If the participant merely accepted, confirmed or repeated a tutor proposal, describe it as accepted/adopted rather than originated, and score originality accordingly (the rubric's "selects or confirms a tutor proposal" band).

CHRONOLOGY RULE (critical): the exchanges below are already sorted in the actual order in which they occurred (Exchange 1 is the earliest). Within each exchange, the participant's "User:" message happened FIRST and the assistant's "GPT:" reply — plus any "[Assistant tool activity …]" marker (web_search, web_fetch, image_generation, chart_generation) — happened AFTER. Never invert this order in the summary, reasoning, strengths or improvements. For example, if a web_search marker appears in Exchange 3 and the participant proposed a solution in Exchange 4, the search clearly preceded the proposal; do not say the participant's idea came before the search.

CONVERSATION:
${conversationSummary}

Return ONLY valid JSON with these exact keys:
{
  "simplification": <0-100>,
  "originality": <0-100>,
  "feasibility": <0-100>,
  "criticalThinking": <0-100>,
  "proactivity": <0-100>,
  "impact": <0-100>,
  "evidence": {
    "simplification": "<verbatim fragment of the participant's own words>",
    "originality": "<verbatim fragment>",
    "feasibility": "<verbatim fragment>",
    "criticalThinking": "<verbatim fragment>",
    "proactivity": "<verbatim fragment>",
    "impact": "<verbatim fragment>"
  },
  "summary": "<detailed paragraph>",
  "strengths": ["strength1", "strength2", ...],
  "improvements": ["improvement1", "improvement2", ...],
  "reasoning": "<rationale for scores>",
  "confidence": <0-100>,
  "problem_summary": "<what problem the user addressed>",
  "solution_summary": "<what solution the user proposed>",
  "problem_cluster": "<category slug e.g. INTERNAL_COMM>",
  "solution_cluster": "<category slug e.g. PROCESS_OPTIMIZATION>",
  "problem_key": "<stable slug>",
  "problem_topic": "<human-readable title>",
  "solution_key": "<stable slug>",
  "solution_topic": "<human-readable title>"
}

IMPORTANT: All scores must be integers between 0 and 100.`;

  let evaluationResult;
  let evaluationAttempts = 0;
  const maxRetries = 2;
  let correctionNote = '';
  let evidenceTraceable = null;
  let duplicateVector = false;
  // A valid first result is never discarded because the stricter second pass
  // failed (network/parse error): the report falls back to the last good score.
  let lastValidEvaluation = null;

  // OPENAI_EVAL_MODEL allows overriding the evaluation model via env; otherwise follow the system-wide configured model.
  const evaluationModel = process.env.OPENAI_EVAL_MODEL || getActiveModel();
  while (evaluationAttempts < maxRetries) {
    try {
      evaluationAttempts++;
      log.info({ attempt: evaluationAttempts, maxRetries }, 'Starting evaluation attempt');

      evaluationResult = await evaluateAnswer({
        model: evaluationModel,
        messages: [
          { role: 'system', content: 'You are an objective evaluator. Return only valid JSON with all required fields.' },
          { role: 'user', content: evaluationPrompt + correctionNote }
        ],
        temperature: 0.3,
        max_tokens: 2000,
        context: { userId: user.id, companyId: user.companyId, source: 'test_evaluation' }
      });

      // Validate, normalize, and compute overallScore
      evaluationResult = validateAndNormalizeEvaluation(evaluationResult);
      lastValidEvaluation = evaluationResult;

      // Two quality signals that catch the generic-template result:
      //   - the evidence quotes are not traceable to the participant's words;
      //   - the exact six-score vector repeats a recent report (any test).
      // Either one earns ONE stricter re-score. This is not an error: if the
      // second pass still looks generic, the second result is kept rather than
      // zeroing a valid evaluation.
      evidenceTraceable = countTraceableEvidence(evaluationResult, orderedAnswers);
      duplicateVector = await hasRecentVectorReuse({
        userTestId: userTest.id,
        scores: evaluationResult
      });

      log.info({
        attempt: evaluationAttempts,
        ckpi: {
          simplification: evaluationResult.simplification,
          originality: evaluationResult.originality,
          feasibility: evaluationResult.feasibility,
          criticalThinking: evaluationResult.criticalThinking,
          proactivity: evaluationResult.proactivity,
          impact: evaluationResult.impact
        },
        overallScore: evaluationResult.overallScore,
        confidence: evaluationResult.confidence || 'N/A',
        evidenceTraceable,
        duplicateVector,
        messageCount: testAttempt.messageCount
      }, 'Evaluation scored');

      const needsStricterPass = evidenceTraceable < 4 || duplicateVector;
      if (needsStricterPass && evaluationAttempts < maxRetries) {
        correctionNote = buildEvaluationCorrection({
          untraceableEvidence: evidenceTraceable < 4,
          duplicateVector
        });
        log.warn({
          attempt: evaluationAttempts,
          evidenceTraceable,
          duplicateVector
        }, 'Evaluation looked generic; retrying once with stricter scoring instructions');
        continue;
      }

      break; // Success, exit retry loop

    } catch (err) {
      log.warn({ err, attempt: evaluationAttempts }, 'Evaluation attempt failed');
      
      if (evaluationAttempts >= maxRetries) {
        if (lastValidEvaluation) {
          // The stricter pass failed, but an earlier pass produced a valid
          // evaluation: keep it instead of zeroing the report.
          log.warn({ maxRetries }, 'Stricter evaluation pass failed; keeping the last valid result.');
          evaluationResult = lastValidEvaluation;
        } else {
          // Final fallback after all retries failed — use 0/null to avoid polluting averages
          log.warn({ maxRetries }, 'All attempts failed. Using zeroed fallback evaluation.');
          evaluationResult = {
          simplification: 0,
          originality: 0,
          feasibility: 0,
          criticalThinking: 0,
          proactivity: 0,
          impact: 0,
          // `summary` is a required non-null column: a null here made
          // prisma.report.create() reject the row and the participant saw
          // "Failed to complete assessment" after a finished conversation.
          summary: 'Automated evaluation unavailable: the conversation is recorded, but the scores could not be computed.',
          strengths: [],
          improvements: [],
          reasoning: null,
          confidence: 0,
          problem_summary: null,
          solution_summary: null,
          problem_cluster: null,
          solution_cluster: null,
          problem_key: null,
          problem_topic: null,
          solution_key: null,
          solution_topic: null,
          overallScore: 0
          };
        }
      } else {
        // Wait before retry (exponential backoff)
        const waitTime = Math.pow(2, evaluationAttempts) * 500; // 1s, 2s
        log.info({ waitTime }, 'Retrying evaluation');
        await new Promise(resolve => setTimeout(resolve, waitTime));
      }
    }
  }

  // Save KPIs to attempt
  await prisma.testAttempt.update({
    where: { id: testAttempt.id },
    data: {
      kpis: {
        final: evaluationResult.overallScore,
        components: {
          simplification: evaluationResult.simplification,
          originality: evaluationResult.originality,
          feasibility: evaluationResult.feasibility,
          criticalThinking: evaluationResult.criticalThinking,
          proactivity: evaluationResult.proactivity,
          impact: evaluationResult.impact,
          creativity: evaluationResult.originality
        }
      }
    }
  });

  // Create or update report
  const existingReport = await prisma.report.findUnique({
    where: { userTestId: userTest.id }
  });

  // Calculate total time if available
  const totalTime = userTest.startedAt && userTest.completedAt
    ? Math.round((new Date(userTest.completedAt) - new Date(userTest.startedAt)) / 1000)
    : null;

  const reportData = {
    // Never persist a null summary (required column): an all-zero fallback
    // evaluation used to abort the whole completion at report creation.
    summary: (evaluationResult.summary && String(evaluationResult.summary).trim()) ||
      'Automated evaluation unavailable: the conversation is recorded, but the scores could not be computed.',
    kpis: {
      final: evaluationResult.overallScore,
      components: {
        simplification: evaluationResult.simplification,
        originality: evaluationResult.originality,
        feasibility: evaluationResult.feasibility,
        criticalThinking: evaluationResult.criticalThinking,
        proactivity: evaluationResult.proactivity,
        impact: evaluationResult.impact,
        creativity: evaluationResult.originality
      },
      strengths: evaluationResult.strengths,
      improvements: evaluationResult.improvements,
      evaluationMetadata: {
        confidence: evaluationResult.confidence,
        reasoning: evaluationResult.reasoning,
        evaluatedAt: new Date().toISOString(),
        messageCount: testAttempt.messageCount,
        evaluationAttempts: evaluationAttempts,
        modelVersion: evaluationModel,
        scoringVersion: 'ckpi-v2',
        evidenceTraceable: evidenceTraceable,
        duplicateVector: duplicateVector
      }
    },
    detailedAnalysis: {
      messageCount: testAttempt.messageCount,
      totalTime: totalTime,
      conversationSummary: conversationSummary.substring(0, 5000),
      evaluationConfidence: evaluationResult.confidence,
      evaluationReasoning: evaluationResult.reasoning,
      problem_summary: evaluationResult.problem_summary || null,
      solution_summary: evaluationResult.solution_summary || null,
      problem_cluster: evaluationResult.problem_cluster || null,
      solution_cluster: evaluationResult.solution_cluster || null,
      problem_key: evaluationResult.problem_key || null,
      problem_topic: evaluationResult.problem_topic || null,
      solution_key: evaluationResult.solution_key || null,
      solution_topic: evaluationResult.solution_topic || null
    }
  };

  if (existingReport) {
    await prisma.report.update({
      where: { id: existingReport.id },
      data: reportData
    });
  } else {
    await prisma.report.create({
      data: {
        // Use the relation instead of the bare scalar: it is valid for both the
        // checked and unchecked create inputs, so a future nullable field cannot
        // turn this into "Argument `userTest` is missing".
        userTest: { connect: { id: userTest.id } },
        ...reportData
      }
    });
  }

  // Extract team problems and solutions from evaluation (fire-and-forget).
  // Personal profiles extract into their own PersonalProfile scope.
  if ((userTest.companyId || userTest.personalProfileId) && evaluationResult) {
    teamService.extractFromEvaluation(evaluationResult, userTest.companyId, user.id, userTest.personalProfileId)
      .catch(err => log.warn({ err }, 'Failed to extract team problems'));
  }

  // Sync report embeddings for RAG (fire-and-forget, additive — never touches source data)
  if (userTest.companyId || userTest.personalProfileId) {
    const { ensureReportEmbeddings } = require('./embeddingService');
    ensureReportEmbeddings(userTest.companyId, userTest.personalProfileId)
      .then((res) => {
        if (res && (res.created || res.updated)) {
          log.info({ created: res.created, updated: res.updated }, 'Report embeddings synced');
        }
      })
      .catch(err => log.warn({ err }, 'Failed to sync report embeddings'));
  }

  // Update user test status with completion time. Reuse the timestamp written by
  // the lock so completedAt and totalTime describe the same moment.
  const completedAt = userTest.completedAt || new Date();
  await prisma.userTest.update({
    where: { id: userTest.id },
    data: {
      status: 'COMPLETED',
      completedAt: completedAt,
      totalTime: totalTime
    }
  });

  return {
    message: 'Test completed successfully',
    evaluation: evaluationResult,
    reportId: existingReport?.id
  };
}

/**
 * Validate and normalize evaluation results
 * Ensures all 6 CKPI scores are within 0-100 range and computes overallScore as their average.
 */
function validateAndNormalizeEvaluation(evaluation) {
  if (!evaluation || typeof evaluation !== 'object') {
    throw new Error('Invalid evaluation result: not an object');
  }

  const clampScore = (score, fieldName) => {
    if (typeof score !== 'number' || isNaN(score)) {
      logger.warn({ fieldName, score }, 'Invalid score, defaulting to 0');
      return 0;
    }
    return Math.max(0, Math.min(100, Math.round(score)));
  };

  const ckpiKeys = CKPI_DIMENSIONS;

  const components = {};
  for (const key of ckpiKeys) {
    components[key] = clampScore(evaluation[key], key);
  }

  // Compute overallScore as the average of all 6 CKPI dimensions
  const overallScore = Math.round(
    ckpiKeys.reduce((sum, key) => sum + components[key], 0) / ckpiKeys.length
  );

  const validated = {
    simplification: components.simplification,
    originality: components.originality,
    feasibility: components.feasibility,
    criticalThinking: components.criticalThinking,
    proactivity: components.proactivity,
    impact: components.impact,
    overallScore,
    // Legacy alias for backward compatibility
    creativity: components.originality,
    summary: typeof evaluation.summary === 'string' && evaluation.summary.trim()
      ? evaluation.summary.trim()
      : null,
    strengths: Array.isArray(evaluation.strengths) && evaluation.strengths.length > 0
      ? evaluation.strengths.filter(s => typeof s === 'string' && s.trim()).slice(0, 5)
      : [],
    improvements: Array.isArray(evaluation.improvements) && evaluation.improvements.length > 0
      ? evaluation.improvements.filter(i => typeof i === 'string' && i.trim()).slice(0, 5)
      : [],
    reasoning: typeof evaluation.reasoning === 'string' && evaluation.reasoning.trim()
      ? evaluation.reasoning.trim()
      : null,
    confidence: clampScore(evaluation.confidence || 0, 'confidence'),
    // Kept only so the caller can verify that the scores are grounded in the
    // participant's own words. It is not written verbatim to the report.
    evidence: evaluation.evidence && typeof evaluation.evidence === 'object'
      ? evaluation.evidence
      : null,
    problem_summary: typeof evaluation.problem_summary === 'string' && evaluation.problem_summary.trim()
      ? evaluation.problem_summary.trim()
      : null,
    solution_summary: typeof evaluation.solution_summary === 'string' && evaluation.solution_summary.trim()
      ? evaluation.solution_summary.trim()
      : null,
    problem_cluster: typeof evaluation.problem_cluster === 'string' && evaluation.problem_cluster.trim()
      ? evaluation.problem_cluster.trim()
      : null,
    solution_cluster: typeof evaluation.solution_cluster === 'string' && evaluation.solution_cluster.trim()
      ? evaluation.solution_cluster.trim()
      : null,
    problem_key: typeof evaluation.problem_key === 'string' && evaluation.problem_key.trim()
      ? evaluation.problem_key.trim()
      : null,
    problem_topic: typeof evaluation.problem_topic === 'string' && evaluation.problem_topic.trim()
      ? evaluation.problem_topic.trim()
      : null,
    solution_key: typeof evaluation.solution_key === 'string' && evaluation.solution_key.trim()
      ? evaluation.solution_key.trim()
      : null,
    solution_topic: typeof evaluation.solution_topic === 'string' && evaluation.solution_topic.trim()
      ? evaluation.solution_topic.trim()
      : null
  };

  const adjusted = ckpiKeys.some(key => evaluation[key] !== validated[key]);
  if (adjusted) {
    const originalScores = ckpiKeys.reduce((o, key) => { o[key] = evaluation[key]; return o; }, {});
    const validatedScores = ckpiKeys.reduce((o, key) => { o[key] = validated[key]; return o; }, { overallScore });
    logger.warn({ original: originalScores, validated: validatedScores }, 'CKPI scores were adjusted');
  }

  return validated;
}

/**
 * Adds a short localized purpose caption to a generated image ("optional
 * scenario" vs "visual to review") so two separate visuals are not read as a
 * repeat of the same one.
 */
function attachImageLabel(components, protocol, priorImageCount = 0, optionalSkipped = false) {
  if (!components || !components.imageUrl) return components;
  const imageStages = (protocol && protocol.imageStages) || [];
  if (!imageStages.length) return components;
  // Map this image to its stage: the (prior + 1)-th image stage, skipping an
  // optional stage that was declined or already passed without producing its
  // image. Without the skip, a declined postcard made the required validation
  // visual inherit the "optional" caption (deployed E2E test 24, attempt 1368).
  const prior = Math.max(0, Number(priorImageCount) || 0);
  let idx = 0;
  let consumed = 0;
  for (let s = 0; s < imageStages.length; s++) {
    if (optionalSkipped && imageStages[s].optional) continue;
    if (consumed === prior) { idx = s; break; }
    consumed += 1;
    idx = s;
  }
  const label = imageStages[idx] && imageStages[idx].label;
  if (label) components.imageLabel = label;
  return components;
}

/**
 * Build frontend-friendly components from tool outputs
 */
function buildComponentsFromToolOutputs(toolOutputs = []) {
  if (!toolOutputs || toolOutputs.length === 0) return null;
  const result = {
    chartSpecs: [] // Support multiple charts
  };
  for (const t of toolOutputs) {
    if (t.name === 'generate_image' && t.output?.url) {
      result.imageUrl = t.output.url;
      result.imageSize = t.output.size;
    }
    if (t.name === 'generate_chart_spec' && t.output && !t.output.blocked) {
      result.chartSpecs.push(t.output);
    }
    if (t.name === 'web_fetch' && t.output && !t.output.blocked) {
      result.webSummary = t.output;
    }
    if (t.name === 'web_search' && t.output && !t.output.blocked) {
      result.webSearch = t.output;
    }
  }

  // Cleanup empty arrays or objects
  if (result.chartSpecs.length === 0) delete result.chartSpecs;
  
  return Object.keys(result).length ? result : null;
}

/**
 * Text-completion fallback phrases. The finish_assessment two-step protocol is
 * always the primary, language-independent signal; this list is a best-effort
 * catch for prompts that conclude purely in text (the seeded prompts mandate an
 * exact visible closing sentence). Entries are stored accent-folded and
 * lowercase because the reply is folded the same way before matching, and the
 * list covers the seeded closing formula in every supported language so a
 * translation by the model cannot leave the test open. It is ignored whenever
 * the reply is still awaiting the participant, and the unified protocol gate
 * still has the final say.
 */
const COMPLETION_KEYWORDS = [
  // English (canonical seeded formula)
  'assessment is now complete',
  'completed the assessment',
  'finished the assessment',
  'end of the assessment',
  'assessment is complete',
  'concluded the assessment',
  'generating your report',
  'generated your report',
  'here is your report',
  'here is your final evaluation',
  'your test is complete',
  'this test is now complete',
  'you have completed the',
  'your results have been recorded',
  'shortest is now complete',
  'test is now complete',
  'the assessment is finished',
  'completed all the steps',
  'completed all the requirements',
  'closing the assessment',
  'conclude the assessment',
  'proceed to close',
  'i will now close',
  // Italian
  'hai completato il shortest',
  'hai completato il test',
  'hai completato il percorso',
  'i tuoi risultati sono stati registrati',
  'risultati sono stati registrati',
  'questo test e ora completo',
  'questo test e completo',
  'il test e ora completo',
  'il test e completo',
  'completato tutti i passi',
  'completato tutti i passaggi',
  'chiudere l assessment',
  'chiudere lassessment',
  'concludere l assessment',
  'concludere lassessment',
  'procedo a chiudere',
  'procedero a chiudere',
  'procediamo con la chiusura',
  'chiudo l assessment',
  'concludo l assessment',
  'concludo il percorso',
  'valutazione completata',
  // French
  'vous avez termine le shortest',
  'vous avez termine le test',
  'vos resultats ont ete enregistres',
  'ce test est maintenant termine',
  'ce test est termine',
  // Spanish
  'has completado el shortest',
  'has completado el test',
  'tus resultados han sido registrados',
  'esta prueba ha finalizado',
  'esta prueba esta completa',
  'el test ha finalizado',
  // German
  'du hast den shortest abgeschlossen',
  'du hast den test abgeschlossen',
  'deine ergebnisse wurden gespeichert',
  'dieser test ist jetzt abgeschlossen',
  'der test ist abgeschlossen'
];

/**
 * Pure, side-effect-free completion evaluator (extracted so it can be
 * unit-tested against the exact reply/tool shapes that previously caused
 * premature closure).
 *
 * Signals, in priority order:
 *   1. finish_assessment TWO-STEP confirmed (primary, language-independent).
 *   2. English keyword fallback (only when the reply is not awaiting input).
 *
 * Authoritative guard — a positive signal is DOWNGRADED to not-complete when:
 *   a. the participant has contributed fewer than one answer;
 *   b. the reply still asks an open question. A pending decision can be a bare
 *      trailing "?" OR a question immediately followed by a short directive
 *      ("...o modificarlo? Rispondi Accetta oppure Modifica"); the old
 *      trailing-`?`-only check missed the second shape, which is exactly how the
 *      test closed right after showing a visual before the participant accepted
 *      it. We therefore also treat a "?" anywhere in the FINAL line as pending;
 *   c. THIS turn generated a new visual the participant has not yet
 *      accepted/modified (the "closed right after showing one image" case);
 *   d. the unified protocol gate (`protocol`, produced by
 *      evaluateCompletionGate) says the conversation has not reached the
 *      closing stage. That is the SAME check completeTest() applies, so
 *      finish_assessment confirmed, the text fallback and a direct /complete
 *      can never disagree about whether the assessment is finished.
 *
 * Manual finish ("finish my test") never routes through here, so an explicit
 * participant decision to close always works, even on an image turn.
 */
function evaluateCompletionDecision({ gptResponse, toolOutputs = [], participantAnswerCount = 0, protocol = null, sequenceAllowed = true }) {
  const finishConfirmed = toolOutputs.some(t =>
    t.name === 'finish_assessment' && t.output && t.output.status === 'assessment_finished_confirmed'
  );

  const normalizedReply = String(gptResponse || '').trim();
  const lastReplyLine = normalizedReply.split(/\n+/).filter(Boolean).pop() || '';
  const responseAsksQuestion = /\?\s*$/.test(normalizedReply) || /\?/.test(lastReplyLine);

  // Accent-folded so the localized closing formulas match regardless of how the
  // model types them ("è" vs "e", "completé" vs "complete").
  const foldedReply = normalizedReply
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  const textCompletionSignal = !responseAsksQuestion &&
    COMPLETION_KEYWORDS.some(keyword => foldedReply.includes(keyword));

  const producedImageThisTurn = toolOutputs.some(t =>
    t.name === 'generate_image' && t.output && t.output.url
  );

  let shouldComplete = finishConfirmed || textCompletionSignal;
  const trigger = finishConfirmed ? 'finish_assessment_confirmed' : 'keyword_fallback';

  let blockReason = null;
  if (shouldComplete) {
    if (participantAnswerCount < 1) {
      blockReason = 'no_participant_answer';
    } else if (responseAsksQuestion) {
      blockReason = 'pending_open_question';
    } else if (producedImageThisTurn) {
      blockReason = 'pending_visual_confirmation';
    } else if (protocol && protocol.allowed !== true) {
      // THE unified stage gate (see evaluateCompletionGate). One check covers
      // the visual protocol (image → accept → final question → substantive
      // answer) and the generic one (question asked → substantive answer), so
      // finish_assessment confirmed and the text fallback are held to exactly
      // the same standard as completeTest().
      blockReason = protocol.reason || 'completion_not_ready';
    } else if (sequenceAllowed !== true) {
      // The model tried to close before the prompt's stages were consumed.
      blockReason = 'sequence_incomplete';
    }
    if (blockReason) shouldComplete = false;
  }

  return {
    shouldComplete,
    trigger,
    blockReason,
    finishConfirmed,
    responseAsksQuestion,
    producedImageThisTurn,
    participantAnswerCount,
    stage: protocol ? protocol.stage : null
  };
}

// Heartbeat — called by frontend during active test to keep it alive
async function heartbeat({ userTestId, userId }) {
  const userTest = await prisma.userTest.findFirst({
    where: { id: userTestId, userId, status: 'IN_PROGRESS' },
    include: { attempts: { orderBy: { createdAt: 'desc' }, take: 1 } }
  });
  if (!userTest) return { found: false };
  const attempt = userTest.attempts[0];
  if (!attempt) return { found: true, completed: false };

  // Touch the attempt to keep it alive
  await prisma.testAttempt.update({
    where: { id: attempt.id },
    data: {}
  });

  return { found: true, completed: false };
}

module.exports = {
  startTestConversation,
  handleUserMessage,
  completeTest,
  heartbeat,
  evaluateCompletionDecision,
  evaluateCompletionGate,
  shouldEnforceClosingQuestion,
  isSubstantiveFinalAnswer,
  isDeferredAnswer,
  isCompleteFinalAction,
  participantRequestsRevisionWithoutDetails,
  isDecisionAnswer,
  isDecisionQuestion,
  isConfirmationAnswer,
  participantConsentsToVisual,
  participantAcceptsVisual,
  isVisualTurnMessage,
  asksVisualAcceptOrRevise,
  replyAsksComparisonQuestion,
  replyAsksQuestion,
  replyAsksLaterStageQuestion,
  extractRequiredFollowUpQuestion,
  promptSearchPlan,
  chooseWebSearchFollowUp,
  normalizePromptQuestion,
  replyCoversQuestion,
  participantRequestsVisualRevision,
  shouldBlockImageGeneration,
  pruneIncompleteParticipantTurns,
  sequenceProgress,
  participantDeclinesVisual,
  sequenceContinuePrompt,
  buildQuestionCheckpoints,
  summarizeProtocol,
  buildStageTimeline,
  replyAsksCheckpoint,
  nextDueQuestion,
  enforceStageCursor,
  pickImageLabel,
  buildVisualStateNote,
  maybeServerImage,
  stripFalseVisualDenial,
  hasConcreteAnswerContent,
  lastQuestionClause,
  enforceAcceptanceReply,
  countTraceableEvidence,
  ckpiVectorKey,
  buildEvaluationCorrection,
  hasRecentVectorReuse
};
