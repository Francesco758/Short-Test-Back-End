/*
 * Universal semantic cluster registry.
 *
 * Purpose: merge semantically-equivalent problem/solution topics (paraphrases of
 * the same underlying issue) into a single canonical cluster, across ALL companies.
 *
 * Production safety:
 *  - READ-ONLY against the Report data — it never mutates or deletes reports.
 *  - Persists the computed mapping into the EXISTING SystemSetting table (a single
 *    key/value row), so it requires ZERO schema migration.
 *  - Fully reversible: deleting the `clusterRegistry.v1` setting reverts behaviour to
 *    the deterministic topic-normalisation fallback with no code change.
 */
const prisma = require('../utils/prismaClient').prisma;
const { generateEmbedding, cosineSimilarity } = require('./embeddingService');
const { genId } = require('../utils/clusterKey');

const SETTING_KEY = 'clusterRegistry.v1';
const SIM_THRESHOLD = Number(process.env.CLUSTER_SIM_THRESHOLD || 0.82);
const CACHE_TTL_MS = 60000;

const BLOCKED = [
  'unknown', 'n/a', 'not applicable', 'not_applicable', 'none', 'unknown problem',
  'unknown solution', 'problem identification', 'business_problem', 'problem_discovery',
  'solution direction', 'solution_direction', 'feasible_direction', 'soluzione non definita',
  'identification of the problem', 'identificazione del problema', 'direction of the solution',
  'direzione della soluzione'
];

function isReal(v) {
  if (!v || typeof v !== 'string') return false;
  return !BLOCKED.includes(v.trim().toLowerCase());
}

let _cache = { at: 0, map: null };

/**
 * Greedy single-pass clustering of distinct topics by embedding cosine similarity.
 * The most frequent topic in each cluster becomes the representative label.
 * @returns {{ clusterId: string, clusterLabel: string }|null}
 */
async function buildClusters(entries, embedCache) {
  // entries: [{ topic, keys:Set<string>, count }]
  if (!entries.length) return {};

  // Ensure every distinct topic has an embedding (cached across the whole run).
  for (const e of entries) {
    if (!embedCache.has(e.topic)) {
      // eslint-disable-next-line no-await-in-loop
      embedCache.set(e.topic, await generateEmbedding(e.topic));
    }
  }

  // Most frequent first so it becomes a cluster representative.
  const ordered = entries.slice().sort((a, b) => b.count - a.count);
  const clusters = []; // { repTopic, repEmbedding, members:[entry...] }

  for (const e of ordered) {
    const emb = embedCache.get(e.topic);
    let target = null;
    let best = SIM_THRESHOLD;
    for (const c of clusters) {
      const sim = cosineSimilarity(emb, c.repEmbedding);
      if (sim >= best) { best = sim; target = c; }
    }
    if (target) target.members.push(e);
    else clusters.push({ repTopic: e.topic, repEmbedding: emb, members: [e] });
  }

  const map = {}; // rawKey -> { clusterId, clusterLabel }
  for (const c of clusters) {
    const clusterId = genId(c.repTopic) || genId(c.members[0]?.keys ? [...c.members[0].keys][0] : null) || ('cl_' + Math.random().toString(36).slice(2, 10));
    for (const m of c.members) {
      for (const key of m.keys) map[key] = { clusterId, clusterLabel: c.repTopic };
    }
  }
  return map;
}

/**
 * Recompute the canonical cluster mapping for every company and persist it.
 * @returns {Promise<{companies:number, problemKeys:number, solutionKeys:number, threshold:number}>}
 */
async function recomputeRegistry() {
  const reports = await prisma.report.findMany({
    select: { detailedAnalysis: true, userTest: { select: { companyId: true } } }
  });

  // company -> type -> topic -> { keys:Set, count }
  const collected = {};
  for (const r of reports) {
    const companyId = r.userTest?.companyId;
    if (!companyId) continue;
    const da = r.detailedAnalysis || {};
    const buckets = collected[companyId] || (collected[companyId] = { problem: {}, solution: {} });

    const pTopic = isReal(da.problem_topic) ? da.problem_topic : isReal(da.problem_cluster) ? da.problem_cluster : null;
    const pKey = isReal(da.problem_key) ? da.problem_key : pTopic ? pTopic.toLowerCase().replace(/\s+/g, '_') : null;
    if (pTopic && pKey) {
      const t = buckets.problem[pTopic] || { keys: new Set(), count: 0 };
      t.keys.add(pKey); t.count += 1; buckets.problem[pTopic] = t;
    }

    const sTopic = isReal(da.solution_topic) ? da.solution_topic : isReal(da.solution_cluster) ? da.solution_cluster : null;
    const sKey = isReal(da.solution_key) ? da.solution_key : sTopic ? sTopic.toLowerCase().replace(/\s+/g, '_') : null;
    if (sTopic && sKey) {
      const t = buckets.solution[sTopic] || { keys: new Set(), count: 0 };
      t.keys.add(sKey); t.count += 1; buckets.solution[sTopic] = t;
    }
  }

  const embedCache = new Map();
  const registry = {};
  let problemKeys = 0, solutionKeys = 0;

  for (const [companyIdStr, buckets] of Object.entries(collected)) {
    const pEntries = Object.entries(buckets.problem).map(([topic, v]) => ({ topic, keys: v.keys, count: v.count }));
    const sEntries = Object.entries(buckets.solution).map(([topic, v]) => ({ topic, keys: v.keys, count: v.count }));
    // eslint-disable-next-line no-await-in-loop
    const problemMap = await buildClusters(pEntries, embedCache);
    // eslint-disable-next-line no-await-in-loop
    const solutionMap = await buildClusters(sEntries, embedCache);
    registry[companyIdStr] = { problem: problemMap, solution: solutionMap };
    problemKeys += Object.keys(problemMap).length;
    solutionKeys += Object.keys(solutionMap).length;
  }

  const payload = { version: 1, threshold: SIM_THRESHOLD, generatedAt: new Date().toISOString(), registry };
  const value = JSON.stringify(payload);

  await prisma.systemSetting.upsert({
    where: { key: SETTING_KEY },
    create: { key: SETTING_KEY, value },
    update: { value }
  });

  _cache = { at: Date.now(), map: registry };

  return { companies: Object.keys(registry).length, problemKeys, solutionKeys, threshold: SIM_THRESHOLD };
}

/** Load the persisted registry (with a short in-memory cache). */
async function loadRegistry() {
  const now = Date.now();
  if (_cache.map && now - _cache.at < CACHE_TTL_MS) return _cache.map;
  try {
    const setting = await prisma.systemSetting.findUnique({ where: { key: SETTING_KEY } });
    const map = setting?.value ? (JSON.parse(setting.value).registry || {}) : {};
    _cache = { at: now, map };
    return map;
  } catch {
    _cache = { at: now, map: {} };
    return {};
  }
}

/**
 * Resolve the canonical cluster for a raw key within a company scope.
 * @returns {Promise<{clusterId:string, clusterLabel:string}|null>}
 */
async function lookupCluster(companyId, type, rawKey) {
  if (!companyId || !type || !rawKey) return null;
  const map = await loadRegistry();
  return map[String(companyId)]?.[type]?.[rawKey] || null;
}

function clearCache() { _cache = { at: 0, map: null }; }

module.exports = { recomputeRegistry, loadRegistry, lookupCluster, clearCache, SETTING_KEY, SIM_THRESHOLD };
