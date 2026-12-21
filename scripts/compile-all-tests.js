#!/usr/bin/env node
'use strict';

/**
 * Protocol compile check (CI gate).
 *
 * Compiles EVERY non-deleted test prompt into the runtime protocol and reports
 * any prompt the engine cannot turn into a valid ordered plan. This is what
 * makes "the test page follows any prompt" enforceable as a regression gate:
 * when a new prompt is added, CI fails if it cannot be compiled, instead of the
 * failure appearing mid-assessment.
 *
 * Usage:
 *   node scripts/compile-all-tests.js            # human-readable, exit 1 on error
 *   node scripts/compile-all-tests.js --json     # machine-readable
 *   node scripts/compile-all-tests.js --strict   # warnings also fail
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { prisma } = require('../utils/prismaClient');
const { compileTestPlan } = require('../services/testProtocol');

const argv = process.argv.slice(2);
const asJson = argv.includes('--json');
const strict = argv.includes('--strict');

(async () => {
  const tests = await prisma.test.findMany({
    where: { deletedAt: null },
    select: { id: true, title: true, systemPrompt: true },
    orderBy: { id: 'asc' }
  });

  const results = tests.map((t) => {
    const plan = compileTestPlan(t.systemPrompt);
    return {
      id: t.id,
      title: t.title,
      stages: plan.stages.map((s) => s.kind),
      questions: plan.stages.filter((s) => s.question).length,
      proseStages: plan.stages.filter((s) => s.prose).length,
      mandated: plan.mandatedQuestions.length,
      webBudget: plan.webBudget,
      imageBudget: plan.imageBudget,
      imageGenerationCap: plan.imageGenerationCap,
      revisionAllowed: !!plan.revisionAllowed,
      requiresAcceptance: !!plan.requiresAcceptance,
      finalQuestion: plan.finalQuestion,
      ok: plan.validation.ok,
      errors: plan.validation.errors,
      warnings: plan.validation.warnings
    };
  });

  const failed = results.filter((r) => !r.ok);
  const warned = results.filter((r) => r.ok && r.warnings.length);
  const exitCode = failed.length || (strict && warned.length) ? 1 : 0;

  if (asJson) {
    console.log(JSON.stringify({ total: results.length, failed: failed.length, warned: warned.length, results }, null, 2));
  } else {
    console.log(`Protocol compile check — ${results.length} test(s)\n`);
    for (const r of results) {
      const mark = !r.ok ? 'FAIL' : (r.warnings.length ? 'WARN' : ' OK ');
      console.log(`[${mark}] #${r.id} ${r.title}`);
      console.log(`       stages=${r.stages.join(',')} questions=${r.questions} mandated=${r.mandated} web=${r.webBudget} img=${r.imageBudget} genCap=${r.imageGenerationCap} revision=${r.revisionAllowed} acceptance=${r.requiresAcceptance}`);
      if (r.finalQuestion) console.log(`       final="${String(r.finalQuestion).slice(0, 90)}"`);
      r.errors.forEach((e) => console.log(`       ERROR: ${e}`));
      r.warnings.forEach((w) => console.log(`       warn:  ${w}`));
    }
    console.log(`\n${results.length - failed.length}/${results.length} compiled cleanly; ${failed.length} error(s), ${warned.length} warning(s).`);
  }

  await prisma.$disconnect();
  process.exit(exitCode);
})().catch(async (err) => {
  console.error(err);
  try { await prisma.$disconnect(); } catch (_) { /* ignore */ }
  process.exit(1);
});