const { prisma } = require('../../utils/prismaClient');
const { ValidationError, NotFoundError } = require('../../utils/errors');
const crypto = require('crypto');
const { compileTestPlan, normalizePlan, validatePlan } = require('../testProtocol');
const { compilePlanWithAI } = require('../testPlanAI');

/**
 * Simplified Test Service
 * - Single system prompt per test
 * - No complex phase structure
 * - Easy test creation
 */

async function createTest(data) {
  const { title, description, systemPrompt, status = 'DRAFT', createdById } = data;
  
  if (!title || !systemPrompt) {
    throw new Error('Title and system prompt are required');
  }

  if (systemPrompt.trim().length < 50) {
    throw new Error('System prompt must be at least 50 characters long');
  }

  // Create test with single system prompt
  const test = await prisma.test.create({
    data: {
      title: title.trim(),
      description: description?.trim() || null,
      systemPrompt: systemPrompt.trim(),
      status,
      createdById,
      settings: {} // Empty settings for now
    },
    include: {
      createdBy: {
        select: { id: true, name: true, email: true }
      }
    }
  });

  return test;
}

async function getAllTests({ page = 1, limit = 10, status, search }) {
  const skip = (parseInt(page) - 1) * parseInt(limit);
  const where = { deletedAt: null };
  
  if (status) {
    where.status = status;
  }
  
  if (search) {
    where.OR = [
      { title: { contains: search, mode: 'insensitive' } },
      { description: { contains: search, mode: 'insensitive' } }
    ];
  }
  
  const [tests, total] = await Promise.all([
    prisma.test.findMany({
      where,
      skip,
      take: parseInt(limit),
      include: { 
        createdBy: {
          select: { id: true, name: true, email: true }
        },
        _count: {
          select: {
            companyAssignments: true,
            userAssignments: true
          }
        }
      },
      orderBy: { createdAt: 'desc' }
    }),
    prisma.test.count({ where })
  ]);
  
  return { 
    tests, 
    total, 
    page: parseInt(page), 
    limit: parseInt(limit),
    totalPages: Math.ceil(total / parseInt(limit))
  };
}

async function getTestById(id) {
  const test = await prisma.test.findUnique({
    where: { id: parseInt(id), deletedAt: null },
    include: { 
      createdBy: {
        select: { id: true, name: true, email: true }
      },
      companyAssignments: {
        include: { 
          company: {
            select: { id: true, name: true }
          }
        }
      },
      _count: {
        select: {
          userAssignments: true,
          testAttempts: true
        }
      }
    }
  });

  if (!test) {
    throw new Error('Test not found');
  }

  return test;
}

async function updateTest(id, data) {
  const { title, description, systemPrompt, status, settings } = data;

  const existing = await prisma.test.findUnique({
    where: { id: parseInt(id), deletedAt: null },
    select: { id: true, systemPrompt: true, settings: true }
  });
  if (!existing) throw new NotFoundError('Test not found');

  const updateData = {};

  if (title) updateData.title = title.trim();
  if (description !== undefined) updateData.description = description?.trim() || null;
  if (systemPrompt) {
    if (systemPrompt.trim().length < 50) {
      throw new Error('System prompt must be at least 50 characters long');
    }
    updateData.systemPrompt = systemPrompt.trim();
  }
  if (status) updateData.status = status;

  const promptChanged = !!systemPrompt && systemPrompt.trim() !== existing.systemPrompt;
  const nextSettings = { ...(existing.settings || {}), ...(settings || {}) };
  if (promptChanged) {
    // The reviewed/approved plan belonged to the old prompt: remove it so the
    // runtime cannot execute a stale plan. The admin recompiles and re-approves.
    delete nextSettings.protocolPlan;
    delete nextSettings.protocolPlanMeta;
    delete nextSettings.protocolApproval;
  }
  if (settings || promptChanged) updateData.settings = nextSettings;

  const test = await prisma.test.update({
    where: { id: parseInt(id), deletedAt: null },
    data: updateData,
    include: {
      createdBy: {
        select: { id: true, name: true, email: true }
      },
      _count: {
        select: {
          companyAssignments: true,
          userAssignments: true
        }
      }
    }
  });

  return test;
}

async function deleteTest(id) {
  // Soft delete
  const test = await prisma.test.update({ 
    where: { id: parseInt(id) }, 
    data: { deletedAt: new Date() },
    include: {
      _count: {
        select: {
          userAssignments: true
        }
      }
    }
  });

  return {
    message: 'Test deleted successfully',
    deletedTest: test
  };
}

async function assignTestToCompany({ testId, companyId, assignedById }) {
  // Check if test exists
  const test = await prisma.test.findUnique({
    where: { id: parseInt(testId), deletedAt: null }
  });

  if (!test) {
    throw new Error('Test not found');
  }

  // Check if company exists
  const company = await prisma.company.findUnique({
    where: { id: parseInt(companyId), deletedAt: null }
  });

  if (!company) {
    throw new Error('Company not found');
  }

  // Check if already assigned
  const existing = await prisma.companyTest.findUnique({
    where: {
      companyId_testId: {
        companyId: parseInt(companyId),
        testId: parseInt(testId)
      }
    }
  });

  if (existing) {
    throw new Error('Test already assigned to this company');
  }

  // Create company assignment
  const assignment = await prisma.companyTest.create({
    data: { 
      testId: parseInt(testId), 
      companyId: parseInt(companyId), 
      assignedById: parseInt(assignedById) 
    },
    include: { 
      test: {
        select: { id: true, title: true, status: true }
      }, 
      company: {
        select: { id: true, name: true }
      },
      assignedBy: {
        select: { id: true, name: true, email: true }
      }
    }
  });

  // Create UserTest for all users in the company
  const companyUsers = await prisma.user.findMany({
    where: { 
      companyId: parseInt(companyId),
      deletedAt: null,
      role: 'USER' // Only assign to regular users
    }
  });

  if (companyUsers.length > 0) {
    // We now allow multiple assignments of the same test to the same user.
    // Each assignment will be treated as a new, independent test instance.
    await prisma.userTest.createMany({
      data: companyUsers.map(user => ({
        userId: user.id,
        testId: parseInt(testId),
        companyId: parseInt(companyId),
        status: 'ASSIGNED',
        source: 'manager'
      }))
    });
  }

  return {
    assignment,
    usersAssigned: companyUsers.length,
    message: `Test assigned to ${company.name} (${companyUsers.length} users)`
  };
}

/**
 * Remove a test assignment from a company.
 *
 * Data-safe by design:
 * - Deletes the company-level assignment (CompanyTest).
 * - Deletes only the user assignments that were never started (status 'ASSIGNED'),
 *   so those cards disappear from employees' dashboards.
 * - Everything that is IN_PROGRESS or COMPLETED is intentionally kept, together
 *   with all its attempts, chat messages and reports. Nothing is hard-deleted and
 *   the Test record itself is untouched.
 *
 * Both deletes run in a single transaction so the assignment can never end up
 * removed without its pending cards.
 */
async function unassignTestFromCompany({ testId, companyId }) {
  const tid = parseInt(testId, 10);
  const cid = parseInt(companyId, 10);

  if (Number.isNaN(tid) || Number.isNaN(cid)) {
    throw new ValidationError('testId and companyId must be numbers');
  }

  const existing = await prisma.companyTest.findUnique({
    where: {
      companyId_testId: {
        companyId: cid,
        testId: tid
      }
    }
  });

  if (!existing) {
    throw new NotFoundError('Test is not assigned to this company');
  }

  const [, removedUserTests] = await prisma.$transaction([
    prisma.companyTest.delete({ where: { id: existing.id } }),
    prisma.userTest.deleteMany({
      where: {
        companyId: cid,
        testId: tid,
        status: 'ASSIGNED'
      }
    })
  ]);

  return {
    message: 'Test unassigned from company',
    removedAssignments: removedUserTests.count
  };
}

/**
 * Assign a test to ALL Personal (individual) profiles at once. Idempotent:
 * ensures the PersonalTest pool row exists and backfills UserTest rows for
 * personal profiles that do not have this test yet (e.g. profiles created
 * after a previous assignment). This is what the admin "Assign Personal"
 * flag calls.
 */
async function assignTestToPersonalProfiles({ testId, assignedById }) {
  const tid = parseInt(testId, 10);
  const test = await prisma.test.findUnique({ where: { id: tid }, select: { id: true, deletedAt: true } });
  if (!test || test.deletedAt) {
    throw new NotFoundError('Test not found');
  }

  await prisma.personalTest.upsert({
    where: { testId: tid },
    update: {},
    create: { testId: tid, assignedById: parseInt(assignedById) }
  });

  const profiles = await prisma.personalProfile.findMany({
    where: { user: { deletedAt: null } },
    select: { id: true, userId: true }
  });
  if (!profiles.length) return { assignment: true, usersAssigned: 0 };

  const userIds = profiles.map(p => p.userId);
  const existing = await prisma.userTest.findMany({
    where: { testId: tid, userId: { in: userIds } },
    select: { userId: true }
  });
  const existingSet = new Set(existing.map(e => e.userId));
  const toCreate = profiles
    .filter(p => !existingSet.has(p.userId))
    .map(p => ({
      userId: p.userId,
      testId: tid,
      companyId: null,
      personalProfileId: p.id,
      status: 'ASSIGNED',
      source: 'manager'
    }));

  if (toCreate.length) {
    await prisma.userTest.createMany({ data: toCreate });
  }

  return { assignment: true, usersAssigned: toCreate.length };
}

async function bulkAssignTests({ testIds, companyIds = [], assignToPersonal = false, assignedById }) {
  const results = {
    successful: 0,
    failed: 0,
    errors: []
  };

  const targetCompanyIds = [...new Set((Array.isArray(companyIds) ? companyIds : []).map(c => parseInt(c, 10)).filter(Number.isFinite))];
  let personalAssigned = false;

  if (assignToPersonal) {
    // Personal assigns go through the PersonalTest pool, not a company.
    personalAssigned = true;
  }

  for (const testId of testIds) {
    for (const companyId of targetCompanyIds) {
      try {
        await assignTestToCompany({ 
          testId: parseInt(testId), 
          companyId: parseInt(companyId), 
          assignedById: parseInt(assignedById) 
        });
        results.successful++;
      } catch (err) {
        results.failed++;
        results.errors.push({ testId, companyId, error: err.message });
      }
    }

    if (assignToPersonal) {
      try {
        await assignTestToPersonalProfiles({
          testId: parseInt(testId),
          assignedById: parseInt(assignedById)
        });
        results.successful++;
      } catch (err) {
        results.failed++;
        results.errors.push({ testId, scope: 'personal', error: err.message });
      }
    }
  }

  return {
    ...results,
    personalAssigned,
    totalAttempted: testIds.length * (targetCompanyIds.length + (assignToPersonal ? 1 : 0)),
    message: `Bulk assignment completed: ${results.successful} successful, ${results.failed} failed`
  };
}

async function getCustomTest() {
  return prisma.test.findFirst({
    where: { isCustom: true, deletedAt: null },
    include: {
      createdBy: { select: { id: true, name: true, email: true } },
      _count: { select: { companyAssignments: true, userAssignments: true } }
    }
  });
}

async function createCustomTest(data) {
  const existing = await prisma.test.findFirst({ where: { isCustom: true, deletedAt: null } });
  if (existing) {
    throw new Error('Custom test already exists. Delete it before creating a new one.');
  }
  const { title, description, systemPrompt, createdById } = data;
  if (!title || !systemPrompt) {
    throw new Error('Title and system prompt are required');
  }
  if (systemPrompt.trim().length < 50) {
    throw new Error('System prompt must be at least 50 characters long');
  }
  return prisma.test.create({
    data: {
      title: title.trim(),
      description: description?.trim() || null,
      systemPrompt: systemPrompt.trim(),
      status: 'ACTIVE',
      isCustom: true,
      createdById,
      settings: {}
    },
    include: {
      createdBy: { select: { id: true, name: true, email: true } }
    }
  });
}

async function updateCustomTest(data) {
  const existing = await prisma.test.findFirst({ where: { isCustom: true, deletedAt: null } });
  if (!existing) {
    throw new Error('Custom test not found');
  }
  const updateData = {};
  if (data.title) updateData.title = data.title.trim();
  if (data.description !== undefined) updateData.description = data.description?.trim() || null;
  if (data.systemPrompt) {
    if (data.systemPrompt.trim().length < 50) {
      throw new Error('System prompt must be at least 50 characters long');
    }
    updateData.systemPrompt = data.systemPrompt.trim();
  }
  if (data.status) updateData.status = data.status;

  const promptChanged = !!data.systemPrompt && data.systemPrompt.trim() !== existing.systemPrompt;
  const nextSettings = { ...(existing.settings || {}), ...(data.settings || {}) };
  if (promptChanged) {
    // A changed prompt invalidates the reviewed/approved plan so a stale plan
    // can never be executed by the runtime.
    delete nextSettings.protocolPlan;
    delete nextSettings.protocolPlanMeta;
    delete nextSettings.protocolApproval;
  }
  if (data.settings || promptChanged) updateData.settings = nextSettings;

  return prisma.test.update({
    where: { id: existing.id },
    data: updateData,
    include: {
      createdBy: { select: { id: true, name: true, email: true } },
      _count: { select: { companyAssignments: true, userAssignments: true } }
    }
  });
}

async function deleteCustomTest() {
  const existing = await prisma.test.findFirst({ where: { isCustom: true, deletedAt: null } });
  if (!existing) {
    throw new Error('Custom test not found');
  }
  await prisma.test.update({
    where: { id: existing.id },
    data: { deletedAt: new Date() }
  });
  return true;
}

// Stable, order-preserving view of a compiled plan used for the approval hash.
// Only the fields the runtime actually enforces are included, so cosmetic
// changes to the parse metadata never invalidate an approval.
function canonicalPlan(plan) {
  return {
    version: plan.version,
    language: plan.language,
    opening: plan.opening,
    closingFormula: plan.closingFormula,
    stages: (plan.stages || []).map(s => ({
      kind: s.kind,
      question: s.question || null,
      objective: s.objective || null,
      prose: !!s.prose,
      optional: !!s.optional,
      conditional: !!s.conditional,
      condition: s.condition || null,
      templateKey: s.templateKey || null,
      subQuestions: Array.isArray(s.subQuestions) ? s.subQuestions : [],
      exact: !!s.instructed
    })),
    finalQuestion: plan.finalQuestion,
    mandatedQuestions: plan.mandatedQuestions,
    mandatoryWebBudget: plan.mandatoryWebBudget,
    mandatoryImageCount: plan.mandatoryImageCount,
    minAnswers: plan.minAnswers,
    revisionAllowed: plan.revisionAllowed,
    requiresAcceptance: plan.requiresAcceptance,
    webBudget: plan.webBudget,
    imageBudget: plan.imageBudget,
    imageGenerationCap: plan.imageGenerationCap,
    forbidsWeb: plan.forbidsWeb,
    forbidsImage: plan.forbidsImage
  };
}

function planHash(plan) {
  return crypto.createHash('sha256').update(JSON.stringify(canonicalPlan(plan))).digest('hex').slice(0, 32);
}

/**
 * The plan stored on the test (admin-compiled/edited), if any, else the
 * prompt-derived heuristic plan. Always runs validation so the preview shows an
 * editable, enforceable plan.
 */
async function loadProtocolPlan(test) {
  const stored = test.settings && test.settings.protocolPlan;
  if (stored && stored.hasStructure === true && Array.isArray(stored.stages) && stored.stages.length > 0) {
    const validation = validatePlan(stored);
    return { plan: stored, source: (test.settings.protocolPlanMeta && test.settings.protocolPlanMeta.source) || 'stored', validation, stored: true };
  }
  const compiled = compileTestPlan(test.systemPrompt);
  return { plan: compiled, source: 'heuristic', validation: compiled.validation, stored: false };
}

/**
 * Compile a test's prompt into the protocol the runtime will enforce, plus the
 * approval state. Read-only; safe to call from the admin preview.
 */
async function getTestProtocol(id) {
  const test = await prisma.test.findUnique({
    where: { id: parseInt(id), deletedAt: null },
    select: { id: true, title: true, systemPrompt: true, settings: true }
  });
  if (!test) throw new NotFoundError('Test not found');
  const loaded = await loadProtocolPlan(test);
  const plan = loaded.plan;
  const hash = planHash(plan);
  const approval = (test.settings && test.settings.protocolApproval) || null;
  return {
    testId: test.id,
    title: test.title,
    plan,
    validation: loaded.validation,
    source: loaded.source,
    stored: loaded.stored,
    meta: (test.settings && test.settings.protocolPlanMeta) || null,
    hash,
    approval,
    approved: !!(approval && approval.hash === hash)
  };
}

/**
 * Compile the prompt with the AI compiler (heuristic fallback), store the result
 * as the editable draft, and invalidate any previous approval. The admin then
 * reviews/edits and confirms.
 */
async function compileTestProtocol(id, { approvedBy, useAI = true, mode = 'enrich' } = {}) {
  const test = await prisma.test.findUnique({
    where: { id: parseInt(id), deletedAt: null },
    select: { id: true, systemPrompt: true, settings: true }
  });
  if (!test) throw new NotFoundError('Test not found');

  let result;
  if (useAI) {
    result = await compilePlanWithAI(test.systemPrompt, { userId: approvedBy || null, source: 'test_plan_compile', mode });
  } else {
    const compiled = compileTestPlan(test.systemPrompt);
    result = { plan: compiled, validation: compiled.validation, source: 'heuristic' };
  }

  const plan = normalizePlan(result.plan, { prompt: test.systemPrompt });
  const validation = validatePlan(plan);
  const meta = {
    source: result.source || 'heuristic',
    mode: result.mode || mode,
    fallback: !!result.fallback,
    aiError: result.error || null,
    aiValidation: result.aiValidation || null,
    compiledAt: new Date().toISOString(),
    compiledBy: approvedBy || null
  };
  const settings = {
    ...(test.settings || {}),
    protocolPlan: { version: 1, ...plan },
    protocolPlanMeta: meta,
    // A fresh compile must be reviewed again.
    protocolApproval: null
  };
  await prisma.test.update({ where: { id: test.id }, data: { settings } });
  return { testId: test.id, plan, validation, meta, source: result.source || 'heuristic', fallback: !!result.fallback };
}

/**
 * Save an admin-edited plan and invalidate approval. The plan is normalized and
 * validated first; invalid plans are rejected with structured errors.
 */
async function saveTestProtocol(id, { plan, approvedBy } = {}) {
  const test = await prisma.test.findUnique({
    where: { id: parseInt(id), deletedAt: null },
    select: { id: true, systemPrompt: true, settings: true }
  });
  if (!test) throw new NotFoundError('Test not found');
  if (!plan || typeof plan !== 'object') throw new ValidationError('A plan is required');

  const normalized = normalizePlan(plan, { prompt: test.systemPrompt });
  const validation = validatePlan(normalized);
  if (!validation.ok) {
    throw new ValidationError('The edited plan is not valid', validation);
  }
  const settings = {
    ...(test.settings || {}),
    protocolPlan: { version: 1, ...normalized },
    protocolPlanMeta: {
      source: 'edited',
      editedAt: new Date().toISOString(),
      editedBy: approvedBy || null
    },
    protocolApproval: null
  };
  await prisma.test.update({ where: { id: test.id }, data: { settings } });
  return { testId: test.id, plan: normalized, validation, hash: planHash(normalized) };
}

/**
 * Persist the admin's confirmation and make the plan the one the runtime
 * executes. Editing the prompt clears the stored plan (see updateTest), so a
 * stale plan can never run.
 */
async function confirmTestProtocol(id, { approvedBy } = {}) {
  const test = await prisma.test.findUnique({
    where: { id: parseInt(id), deletedAt: null },
    select: { id: true, systemPrompt: true, settings: true }
  });
  if (!test) throw new NotFoundError('Test not found');
  const loaded = await loadProtocolPlan(test);
  if (!loaded.validation.ok) {
    throw new ValidationError('The prompt cannot be compiled into a valid protocol', loaded.validation);
  }
  const plan = loaded.plan;
  const hash = planHash(plan);
  const approval = {
    hash,
    version: 1,
    approvedAt: new Date().toISOString(),
    approvedBy: approvedBy || null
  };
  const meta = (test.settings && test.settings.protocolPlanMeta) || {
    source: loaded.source,
    approvedFromDraft: !loaded.stored
  };
  const settings = {
    ...(test.settings || {}),
    // Confirming the prompt-derived plan also stores it, so the runtime executes
    // exactly the reviewed plan from this point on.
    protocolPlan: { version: 1, ...plan },
    protocolPlanMeta: meta,
    protocolApproval: approval
  };
  await prisma.test.update({ where: { id: test.id }, data: { settings } });
  return { testId: test.id, hash, approval };
}

/**
 * Drop the stored plan so the runtime falls back to the prompt-derived plan.
 */
async function resetTestProtocol(id) {
  const test = await prisma.test.findUnique({
    where: { id: parseInt(id), deletedAt: null },
    select: { id: true, settings: true }
  });
  if (!test) throw new NotFoundError('Test not found');
  const settings = { ...(test.settings || {}) };
  delete settings.protocolPlan;
  delete settings.protocolPlanMeta;
  delete settings.protocolApproval;
  await prisma.test.update({ where: { id: test.id }, data: { settings } });
  return { testId: test.id, reset: true };
}

module.exports = {
  createTest,
  getAllTests,
  getTestById,
  updateTest,
  deleteTest,
  assignTestToCompany,
  unassignTestFromCompany,
  bulkAssignTests,
  getCustomTest,
  createCustomTest,
  updateCustomTest,
  deleteCustomTest,
  getTestProtocol,
  compileTestProtocol,
  saveTestProtocol,
  confirmTestProtocol,
  resetTestProtocol
};
