'use strict';

/**
 * Deterministic helpers for grouping report problems/solutions into canonical
 * categories ("clusters").
 *
 * Rationale: each report stores an AI-generated `problem_key` / `problem_topic`
 * (and solution equivalents) in `Report.detailedAnalysis`. The same underlying
 * problem can end up with slightly different generated keys across reports,
 * which previously split one issue across multiple cards. These helpers merge
 * equivalent categories by a stable, normalized key WITHOUT any DB writes, so
 * they are safe to run against a production database.
 *
 * `genId` intentionally mirrors the slug algorithm used by the admin
 * `assignClusters` job so that read-time grouping matches any persisted
 * `clusterId` values (no drift between the two).
 */

function genId(topic) {
  if (!topic) return null;
  return String(topic)
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/[\s-]+/g, '_')
    .replace(/^_|_$/g, '')
    .substring(0, 100) || null;
}

/**
 * Resolve the canonical aggregation key for a problem/solution.
 * Priority: explicit clusterId (from TeamProblem/TeamSolution) -> normalized
 * topic -> raw generated key. Returns null when there is nothing to group by.
 */
function canonicalAggKey({ clusterId, topic, rawKey } = {}) {
  if (clusterId) return clusterId;
  const normalized = genId(topic);
  if (normalized) return normalized;
  return rawKey || null;
}

module.exports = { genId, canonicalAggKey };
