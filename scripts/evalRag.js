/**
 * Evaluation harness for the RAG retrieval pipeline.
 * Runs a golden-question set against searchSimilarReports and reports metrics:
 *  - retrieval@k: does the top-k contain a relevant report?
 *  - average precision / recall per question
 *
 * Golden questions are a sample; relevance is judged by whether retrieved
 * summaries share topic tokens with the question. This is a lightweight proxy —
 * replace with human-labeled relevance for production evaluation.
 *
 * Usage: node scripts/evalRag.js [companyId]
 */
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();
const { searchSimilarReports } = require('../services/embeddingService');

const GOLDEN_QUESTIONS = [
  { q: 'Which problems are most frequent in the team?', topics: ['problem', 'frequent'] },
  { q: 'What solutions can we implement to improve feasibility?', topics: ['solution', 'feasibility'] },
  { q: 'How is our team doing on proactivity?', topics: ['proactivity', 'ckpi'] },
  { q: 'What are the main areas of improvement for our people?', topics: ['improvement', 'ckpi'] },
  { q: 'Which strengths should we leverage as a team?', topics: ['strength', 'ckpi'] },
  { q: 'What did the team discuss in their last assessments?', topics: ['conversation'] },
  { q: 'How is critical thinking trending across the company?', topics: ['critical', 'ckpi'] }
];

function isRelevant(summary, topics) {
  const s = String(summary || '').toLowerCase();
  return topics.some(t => s.includes(t));
}

async function runEval(companyId) {
  console.log(`Evaluating RAG retrieval${companyId ? ` for company ${companyId}` : ' (all companies)'}...\n`);

  let totalPrecisionAt5 = 0;
  let hitsAt1 = 0;
  let hitsAt5 = 0;
  let total = 0;

  for (const { q, topics } of GOLDEN_QUESTIONS) {
    total += 1;
    const results = await searchSimilarReports(companyId || null, q, { limit: 5, rerank: false }).catch(() => []);

    const relFlags = results.map(r => isRelevant(r.summary, topics));
    const hits = relFlags.filter(Boolean).length;
    const precisionAt5 = results.length ? hits / results.length : 0;

    if (relFlags[0]) hitsAt1 += 1;
    if (hits > 0) hitsAt5 += 1;
    totalPrecisionAt5 += precisionAt5;

    console.log(`Q: ${q}`);
    console.log(`  relevant@1=${relFlags[0] ? 'Y' : 'N'}  precision@5=${(precisionAt5 * 100).toFixed(0)}%  (${hits}/${results.length} relevant)`);
    results.slice(0, 2).forEach(r => console.log(`    - [${r.type}] ${String(r.summary).slice(0, 100)}... (score ${(r.score * 100).toFixed(0)}%)`));
    console.log('');
  }

  console.log('=== SUMMARY ===');
  console.log(`Questions: ${total}`);
  console.log(`Hits@1: ${hitsAt1}/${total} (${((hitsAt1 / total) * 100).toFixed(0)}%)`);
  console.log(`Hits@5: ${hitsAt5}/${total} (${((hitsAt5 / total) * 100).toFixed(0)}%)`);
  console.log(`Mean Precision@5: ${((totalPrecisionAt5 / total) * 100).toFixed(1)}%`);
  await prisma.$disconnect();
}

const companyArg = process.argv[2] ? parseInt(process.argv[2]) : null;
runEval(companyArg).catch(err => {
  console.error('Eval failed:', err);
  prisma.$disconnect();
  process.exit(1);
});