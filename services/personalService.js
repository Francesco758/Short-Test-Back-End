/**
 * Personal (individual) profiles.
 *
 * A Personal user is a normal User with a 1:1 PersonalProfile row and no
 * company. Personal tests are scoped by PersonalProfile, not by a fake Company,
 * so company-scoped data and the Observatory stay clean.
 */
const { prisma } = require('../utils/prismaClient');

async function getPersonalProfile(userId) {
  if (!userId) return null;
  return prisma.personalProfile.findUnique({ where: { userId } });
}

async function ensurePersonalProfile(userId, displayName) {
  if (!userId) return null;
  return prisma.personalProfile.upsert({
    where: { userId },
    update: displayName ? { displayName } : {},
    create: { userId, displayName: displayName || null }
  });
}

/** True when the authenticated user (loaded with personalProfile) is personal. */
function isPersonalUser(user) {
  return !!(user && user.personalProfile);
}

module.exports = {
  getPersonalProfile,
  ensurePersonalProfile,
  isPersonalUser
};