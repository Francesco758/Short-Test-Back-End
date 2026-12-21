const jwt = require('jsonwebtoken');
const { prisma } = require('../utils/prismaClient');
const personalService = require('../services/personalService');

const SECRET = process.env.JWT_SECRET || 'devsecret';

function sendError(res, status, message, extra = {}) {
  return res.status(status).json({
    error: message,
    ...extra
  });
}

async function authRequired(req, res, next) {
  try {
    const header = req.headers.authorization || req.get('Authorization');
    if (!header) {
      return sendError(res, 401, 'Missing authentication token');
    }

    const [scheme, token] = header.split(' ');
    if (scheme !== 'Bearer' || !token) {
      return sendError(res, 401, 'Invalid authorization header format');
    }

    let payload;
    try {
      payload = jwt.verify(token, SECRET);
    } catch (e) {
      return sendError(res, 401, 'Invalid or expired token');
    }

    const dbUser = await prisma.user.findUnique({
      where: { id: payload.id },
      include: { company: true, personalProfile: true }
    });

    if (!dbUser || dbUser.deletedAt) {
      return sendError(res, 401, 'User not found');
    }

    const { password: _pw, ...safeUser } = dbUser;
    req.user = safeUser;

    return next();
  } catch (err) {
    console.error('authRequired error:', err);
    return sendError(res, 500, 'Authentication error');
  }
}

function requireRole(roles) {
  const required = (Array.isArray(roles) ? roles : [roles])
    .map(r => String(r).toUpperCase());

  return function (req, res, next) {
    if (!req.user) {
      return sendError(res, 401, 'Authentication required');
    }

    const userRole = String(req.user.role || '').toUpperCase();
    if (!required.includes(userRole)) {
      return sendError(res, 403, 'Insufficient permissions', {
        required,
        current: userRole
      });
    }

    return next();
  };
}

// Role-specific middleware
const superAdminOnly = requireRole(['SUPER_ADMIN']);

/**
 * Company-scope middleware.
 *
 * A COMPANY_ADMIN is scoped to their own company. A SUPER_ADMIN may act as any
 * company ("Login As" on the admin Companies page) by sending the target in the
 * `X-Impersonated-Company` header; `req.user.companyId` is then set to that
 * company for the request so every company controller keeps working unchanged.
 * A super admin without a target is refused (never silently falls back to their
 * own/null company).
 */
const companyAdminOnly = [
  requireRole(['COMPANY_ADMIN', 'SUPER_ADMIN']),
  async (req, res, next) => {
    if (req.user?.isGuest) {
      return sendError(res, 403, 'Insufficient permissions');
    }
    const role = String(req.user.role || '').toUpperCase();
    if (role === 'SUPER_ADMIN') {
      const raw = req.get('x-impersonated-company') || req.query.companyId || null;
      if (!raw) {
        return sendError(res, 400, 'No company selected. Use "Login As" on the Companies page.', { code: 'IMPERSONATION_TARGET_REQUIRED' });
      }
      const id = parseInt(raw, 10);
      if (!Number.isFinite(id)) {
        return sendError(res, 400, 'Invalid company id', { code: 'INVALID_IMPERSONATION_TARGET' });
      }
      try {
        const company = await prisma.company.findUnique({ where: { id }, select: { id: true, deletedAt: true } });
        if (!company || company.deletedAt) {
          return sendError(res, 404, 'Company not found', { code: 'IMPERSONATION_TARGET_NOT_FOUND' });
        }
      } catch (e) {
        console.error('companyAdminOnly impersonation lookup failed:', e);
        return sendError(res, 500, 'Could not resolve company');
      }
      req.user.companyId = id;
    } else if (!req.user.companyId) {
      return sendError(res, 403, 'Company account required');
    }
    return next();
  }
];
const adminOnly = requireRole(['SUPER_ADMIN', 'COMPANY_ADMIN']);

/**
 * Observatory access: admins (global view, existing behaviour) plus Personal
 * (individual) profiles, who may open the same global Observatory. Personal
 * users are identified by their PersonalProfile row (see personalService).
 */
async function observatoryAccess(req, res, next) {
  if (!req.user) return sendError(res, 401, 'Authentication required');
  const role = String(req.user.role || '').toUpperCase();
  if (role === 'SUPER_ADMIN' || role === 'COMPANY_ADMIN') return next();
  try {
    if (await personalService.isPersonalUser(req.user)) return next();
  } catch (e) {
    console.error('observatoryAccess error:', e);
  }
  return sendError(res, 403, 'Insufficient permissions', { current: role });
}

// Company tenant isolation middleware
async function requireCompanyAccess(req, res, next) {
  if (!req.user) {
    return sendError(res, 401, 'Authentication required');
  }

  if (req.user.role === 'SUPER_ADMIN') {
    return next(); // Super admin can access all
  }

  if (!req.user.companyId) {
    return sendError(res, 403, 'Company account required');
  }

  // For company admins, ensure they only access their company's data
  req.companyId = req.user.companyId;
  next();
}

module.exports = {
  authRequired,
  requireRole,
  superAdminOnly,
  companyAdminOnly,
  adminOnly,
  observatoryAccess,
  requireCompanyAccess
};