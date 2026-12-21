/**
 * Lightweight, dependency-free language detection for the short strings that
 * show up in participant messages and test prompts. Returns one of the ISO
 * codes our TRANSLATIONS object supports ('en','it','fr','es','de'). Falls back
 * to 'en' when no reliable signal exists.
 *
 * The goal is NOT perfect NLP accuracy; it is to give the evaluator and
 * summary prompts a stable, participant-matching language so the Change KPI
 * box does not mix Italian and English copy for the same user.
 */

const SUPPORTED = ['en', 'it', 'fr', 'es', 'de'];

const STOPWORDS = {
  it: ['il','lo','la','gli','le','un','una','di','che','è','sono','ha','hai','hanno','non','con','per','tra','fra','dove','quando','come','quale','cosa','perché','perche','anche','molto','può','fare','questo','questa','questi','queste','essere','avere','ho','nostro','vostra'],
  fr: ['le','la','les','un','une','des','du','je','tu','il','elle','nous','vous','ils','elles','est','sont','ai','as','avons','avez','ont','ce','cette','ces','qui','que','quoi','où','comment','pourquoi','très','tres','avec','dans','faire'],
  es: ['el','la','los','las','un','una','y','o','pero','porque','qué','que','cómo','como','dónde','donde','cuándo','cuando','quién','quien','cuál','cual','es','son','está','están','muy','con','para','por','sin','sobre','hacer'],
  de: ['der','die','das','ein','eine','und','oder','aber','denn','weil','dass','nicht','kein','keine','ist','sind','hat','habe','hast','haben','sehr','mit','für','fur','auf','bei','nach','von','aus','durch','machen'],
  en: ['the','and','is','are','of','to','in','that','it','for','with','as','on','be','by','this','from','or','an','i','you','your','we','they','have','has','had','will','would','can','about','what','how','when','where','why']
};

function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}'’\s]/gu, ' ')
    .split(/\s+/)
    .map(w => w.replace(/['’]/g, ''))
    .filter(w => w.length >= 2);
}

/**
 * Returns the most likely ISO code among SUPPORTED for the given text.
 * Uses stop-word hit-count per language; ties resolve in favour of
 * non-English so short Italian/Spanish/French/German inputs do not fall
 * through to 'en' just because of shared words like "no", "si", "a".
 */
function detectLanguage(text) {
  const tokens = tokenize(text);
  if (tokens.length < 2) return null;
  const scores = {};
  for (const lang of SUPPORTED) {
    const set = new Set(STOPWORDS[lang]);
    let hits = 0;
    for (const t of tokens) if (set.has(t)) hits++;
    scores[lang] = hits;
  }
  let best = null;
  let bestScore = 0;
  for (const lang of ['it', 'fr', 'es', 'de', 'en']) { // prefer non-English on tie
    if (scores[lang] > bestScore) {
      best = lang;
      bestScore = scores[lang];
    }
  }
  // Require at least 2 stop-word hits to trust the detection; otherwise
  // return null so callers can apply their own default.
  return bestScore >= 2 ? best : null;
}

/**
 * Convenience wrapper that always returns one of SUPPORTED.
 */
function detectLanguageOrDefault(text, fallback = 'en') {
  return detectLanguage(text) || (SUPPORTED.includes(fallback) ? fallback : 'en');
}

module.exports = { detectLanguage, detectLanguageOrDefault, SUPPORTED };
