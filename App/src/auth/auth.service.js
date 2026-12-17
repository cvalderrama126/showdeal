const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const { authenticator } = require("otplib");
const { prisma } = require("../db/prisma");
const { isSha256Hash, bcryptHash } = require("./password-migration.service");
const { setIfNotExistsWithTTL } = require("../utils/redis.client");
const { parseYmdDate, getLatestCredential, mergeAdditional } = require("../utils/common");
const { encryptAES, decryptAES } = require("../utils/crypto.utils");
const { getOnboardingState } = require("./onboarding");
const { Prisma } = require("@prisma/client");

const OTP_REPLAY_TTL_SECONDS = 60;
const MAX_FAILED_LOGIN_ATTEMPTS = Number.parseInt(process.env.MAX_FAILED_LOGIN_ATTEMPTS || "3", 10);
const ACCOUNT_LOCK_MINUTES = Number.parseInt(process.env.ACCOUNT_LOCK_MINUTES || "15", 10);

function isOtpReplayStrictMode() {
  const raw = String(process.env.OTP_REPLAY_STRICT || "").trim().toLowerCase();
  if (raw === "true" || raw === "1" || raw === "yes") return true;
  if (raw === "false" || raw === "0" || raw === "no") return false;
  return process.env.NODE_ENV === "production";
}

// OTP secret encryption key derived from OTP_ENCRYPTION_KEY env var.
// Falls back to JWT_SECRET so existing deployments don't break.
// In production, set OTP_ENCRYPTION_KEY to a dedicated 64-char hex random string.
function getOtpEncryptionKey() {
  const isProduction = process.env.NODE_ENV === "production";
  const dedicatedKey = process.env.OTP_ENCRYPTION_KEY || "";
  if (isProduction) {
    return dedicatedKey;
  }
  const key = dedicatedKey || process.env.JWT_SECRET || "";
  return key;
}

const OTP_SECRET_PREFIX = "enc:v1:";

function createOtpEncryptionError() {
  const err = new Error('OTP_SECRET_ENCRYPTION_FAILED');
  err.status = 503;
  return err;
}

function encryptOtpSecret(plainSecret) {
  if (!plainSecret) return plainSecret;
  const key = getOtpEncryptionKey();
  if (!key) throw createOtpEncryptionError();
  try {
    return OTP_SECRET_PREFIX + encryptAES(plainSecret, key);
  } catch {
    throw createOtpEncryptionError();
  }
}

function decryptOtpSecret(storedSecret) {
  if (!storedSecret) return storedSecret;
  if (!storedSecret.startsWith(OTP_SECRET_PREFIX)) return storedSecret; // Plaintext (legacy)
  const key = getOtpEncryptionKey();
  if (!key) return null;
  try {
    return decryptAES(storedSecret.slice(OTP_SECRET_PREFIX.length), key);
  } catch {
    return null; // Corrupt or wrong key – treat as missing
  }
}

function buildOtpReplayKey(userId, otp) {
  return `otp:used:${String(userId)}:${String(otp)}`;
}

function toJwtSafe(value) {
  if (typeof value === "bigint") return value.toString();
  return value;
}

function getJwtConfig() {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error("JWT_SECRET is missing in .env");

  // ✅ JWT SECRET HARDENING (Security: prevent weak secrets)
  validateJwtSecret(secret, "JWT_SECRET");

  return { secret, expiresIn: process.env.JWT_EXPIRES_IN || "8h" };
}

function getChallengeConfig() {
  const secret = process.env.JWT_CHALLENGE_SECRET || process.env.JWT_SECRET;
  if (!secret) throw new Error("JWT_CHALLENGE_SECRET (or JWT_SECRET) missing in .env");

  // ✅ JWT SECRET HARDENING (Security: prevent weak secrets)
  validateJwtSecret(secret, "JWT_CHALLENGE_SECRET");

  return { secret, expiresIn: process.env.JWT_CHALLENGE_EXPIRES_IN || "5m" };
}

// ✅ JWT SECRET VALIDATION (Security: enforce strong secrets)
function validateJwtSecret(secret, envVarName) {
  if (typeof secret !== "string" || secret.length < 32) {
    throw new Error(`${envVarName} must be at least 32 characters long`);
  }

  // Check for common weak patterns
  const weakPatterns = [
    /^password/i,
    /^secret/i,
    /^token/i,
    /^key/i,
    /^123456/,
    /^abcdef/i,
    /password$/i,
    /secret$/i,
  ];

  for (const pattern of weakPatterns) {
    if (pattern.test(secret)) {
      throw new Error(`${envVarName} contains weak patterns. Use a cryptographically secure random string`);
    }
  }

  // Check entropy (basic check for repeated characters)
  const uniqueChars = new Set(secret).size;
  const entropyRatio = uniqueChars / secret.length;
  if (entropyRatio < 0.7) {
    throw new Error(`${envVarName} has low entropy. Use a cryptographically secure random string`);
  }

  // Additional validation: should contain mix of character types
  const hasLower = /[a-z]/.test(secret);
  const hasUpper = /[A-Z]/.test(secret);
  const hasDigit = /\d/.test(secret);
  const hasSpecial = /[^a-zA-Z\d]/.test(secret);

  const charTypeCount = [hasLower, hasUpper, hasDigit, hasSpecial].filter(Boolean).length;
  if (charTypeCount < 3) {
    throw new Error(`${envVarName} should contain a mix of lowercase, uppercase, digits, and special characters`);
  }
}

function sha256Hex(value) {
  return crypto.createHash("sha256").update(String(value), "utf8").digest("hex");
}

function todayUtcYmd() {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  const d = String(now.getUTCDate()).padStart(2, "0");
  return new Date(`${y}-${m}-${d}T00:00:00.000Z`);
}

function otpInfo(additional) {
  const otp = additional?.otp;
  const rawSecret = typeof otp?.secret === "string" ? otp.secret : null;
  const secret = rawSecret ? decryptOtpSecret(rawSecret) : null;
  const enabled = otp?.enabled === true;  // SOLO si está explícitamente habilitado
  const required = otp?.required === true;
  const issuer = typeof otp?.issuer === "string" ? otp.issuer : "ShowDeal";
  const label = typeof otp?.label === "string" ? otp.label : null;
  return { enabled, required, secret, issuer, label };
}

function getLoginSecurityInfo(additional) {
  const loginSecurity = additional?.login_security;
  const failedAttemptsRaw = Number.parseInt(String(loginSecurity?.failed_attempts ?? "0"), 10);
  const failedAttempts = Number.isFinite(failedAttemptsRaw) && failedAttemptsRaw > 0 ? failedAttemptsRaw : 0;

  const lockedUntilText = typeof loginSecurity?.locked_until === "string"
    ? loginSecurity.locked_until
    : null;
  const lockedUntilDate = lockedUntilText ? new Date(lockedUntilText) : null;
  const isValidLockDate = lockedUntilDate && Number.isFinite(lockedUntilDate.getTime());

  return {
    failedAttempts,
    lockedUntil: isValidLockDate ? lockedUntilDate : null,
  };
}

function isAccountLocked(additional) {
  const { lockedUntil } = getLoginSecurityInfo(additional);
  if (!lockedUntil) return false;
  return lockedUntil.getTime() > Date.now();
}

async function registerFailedLoginAttempt(user) {
  const now = new Date();
  const security = getLoginSecurityInfo(user.additional);
  const nextAttempts = security.failedAttempts + 1;
  const shouldLock = nextAttempts >= Math.max(1, MAX_FAILED_LOGIN_ATTEMPTS);
  const lockedUntil = shouldLock
    ? new Date(now.getTime() + Math.max(1, ACCOUNT_LOCK_MINUTES) * 60 * 1000)
    : null;

  const nextAdditional = mergeAdditional(user.additional, {
    login_security: {
      failed_attempts: nextAttempts,
      locked_until: lockedUntil ? lockedUntil.toISOString() : null,
      last_failed_at: now.toISOString(),
    },
  });

  if (!(await updateAdditionalIfUnchanged(user, nextAdditional))) throw authStateConflict();

  return {
    failedAttempts: nextAttempts,
    lockedUntil,
    locked: shouldLock,
  };
}

async function clearFailedLoginState(user) {
  const security = getLoginSecurityInfo(user.additional);
  if (!security.failedAttempts && !security.lockedUntil) return;

  const nextAdditional = mergeAdditional(user.additional, {
    login_security: {
      failed_attempts: 0,
      locked_until: null,
      last_success_at: new Date().toISOString(),
    },
  });

  if (!(await updateAdditionalIfUnchanged(user, nextAdditional))) throw authStateConflict();
}

function normalizeUserRecord(row) {
  if (!row) return null;

  const login = row.user || row.user_1 || row.login || null;
  const roleName = row.r_role?.role || row.role || null;
  const roleAdditional = row.r_role?.additional || row.role_additional || null;
  const isAdmin = roleAdditional?.is_admin === true;
  const roleLabel = String(roleName || "").trim().toLowerCase();
  const isAuctioneer = roleAdditional?.is_auctioneer === true || roleLabel.includes("auctioneer");

  return {
    ...row,
    login,
    roleName,
    isAdmin,
    isAuctioneer,
  };
}

function buildUserPayload(row) {
  const user = normalizeUserRecord(row);
  if (!user) return null;

  return {
    id_user: user.id_user,
    user: user.login,
    name: user.name,
    roleName: user.roleName,
  };
}

function getTokenVersion(additional) {
  const raw = additional?.token_version;
  const parsed = Number.parseInt(String(raw ?? "0"), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function bumpTokenVersion(additional) {
  const current = getTokenVersion(additional);
  return mergeAdditional(additional, {
    token_version: current + 1,
  });
}

async function findUserByLogin(user) {
  const row = await prisma.r_user.findFirst({
    where: {
      user_1: user,
    },
    include: {
      r_role: {
        select: {
          role: true,
          additional: true,
        },
      },
    },
  });

  return normalizeUserRecord(row);
}

async function findUserById(id_user) {
  const row = await prisma.r_user.findUnique({
    where: {
      id_user: BigInt(String(id_user)),
    },
    include: {
      r_role: {
        select: {
          role: true,
          additional: true,
        },
      },
    },
  });

  return normalizeUserRecord(row);
}

function signJwt(payload) {
  const { secret, expiresIn } = getJwtConfig();
  return jwt.sign(payload, secret, { expiresIn });
}

function signUserSession(user, { stage, amr = ["pwd"] } = {}) {
  return signJwt({
    sub: toJwtSafe(user.id_user),
    login: user.login,
    companyId: toJwtSafe(user.id_company),
    roleId: toJwtSafe(user.id_role),
    roleName: user.roleName,
    isAdmin: user.isAdmin === true,
    isAuctioneer: user.isAuctioneer === true,
    tokenVersion: getTokenVersion(user.additional),
    amr,
    ...(stage ? { stage } : {}),
  });
}

function signChallenge(payload) {
  const { secret, expiresIn } = getChallengeConfig();
  return jwt.sign(payload, secret, { expiresIn });
}

function authStateConflict() {
  const error = new Error("AUTH_STATE_CHANGED");
  error.status = 409;
  return error;
}

async function updateAdditionalIfUnchanged(user, additional, data = {}) {
  const result = await prisma.r_user.updateMany({
    where: {
      id_user: user.id_user,
      is_active: true,
      additional: { equals: user.additional == null ? Prisma.AnyNull : user.additional },
      ...(data.authentication ? { authentication: { equals: user.authentication } } : {}),
    },
    data: { ...data, additional },
  });
  return result.count === 1;
}

function verifyChallenge(token) {
  const { secret } = getChallengeConfig();
  return jwt.verify(token, secret);
}

async function verifyPassword(plainPassword, storedPassword) {
  const stored = String(storedPassword || "");
  if (!stored) return false;

  if (/^\$2[aby]\$\d{2}\$/.test(stored)) {
    return bcrypt.compare(String(plainPassword || ""), stored);
  }

  const inputHash = sha256Hex(plainPassword);
  return inputHash === stored.toLowerCase();
}

/**
 * Verify password with automatic migration from SHA256 to bcrypt
 * @param {string} plainPassword - Plain text password
 * @param {string} storedPassword - Stored password hash
 * @param {bigint} userId - User ID for migration
 * @returns {Promise<boolean>} True if password is valid
 */
async function verifyPasswordWithMigration(plainPassword, storedPassword, userId) {
  const stored = String(storedPassword || "");
  if (!stored) return false;

  const allowLegacySha256 =
    process.env.ALLOW_LEGACY_SHA256_LOGIN === '1';

  // If already bcrypt, just verify
  if (/^\$2[aby]\$\d{2}\$/.test(stored)) {
    return bcrypt.compare(String(plainPassword || ""), stored);
  }

  // If SHA256, verify and migrate
  if (isSha256Hash(stored)) {
    if (!allowLegacySha256) {
      return false;
    }

    const inputHash = sha256Hex(plainPassword);
    const isValid = inputHash === stored.toLowerCase();

    if (isValid && userId) {
      // Migrate password to bcrypt in background
      try {
        const newHash = await bcryptHash(plainPassword);

        // Update user password in database
        const user = await prisma.r_user.findUnique({
          where: { id_user: userId },
          select: { authentication: true }
        });

        if (user && user.authentication && Array.isArray(user.authentication)) {
          const updatedCredentials = user.authentication.map(cred => {
            if (cred && typeof cred === 'object' && cred.password === stored) {
              return {
                ...cred,
                password: newHash,
                migrated_from_sha256: true,
                migrated_at: new Date().toISOString()
              };
            }
            return cred;
          });

          await prisma.r_user.update({
            where: { id_user: userId },
            data: {
              authentication: updatedCredentials,
              upd_at: new Date()
            }
          });

          console.log(`Password automatically migrated for user ID: ${userId}`);
        }
      } catch (error) {
        console.error('Error migrating password during login:', error);
        // Don't fail login if migration fails, just log it
      }
    }

    return isValid;
  }

  // Fallback for unknown hash format
  return false;
}

async function login({ user, password }) {
  if (!user || !password) {
    return { ok: false, status: 400, error: "user and password are required" };
  }

  const dbUser = await findUserByLogin(user);

  if (!dbUser || dbUser.is_active !== true) {
    return { ok: false, status: 401, error: "Invalid credentials" };
  }

  if (isAccountLocked(dbUser.additional)) {
    return {
      ok: false,
      status: 423,
      error: "ACCOUNT_LOCKED",
      code: "ACCOUNT_LOCKED",
    };
  }

  const cred = getLatestCredential(dbUser.authentication);
  if (!cred?.password) {
    return { ok: false, status: 500, error: "User has no password in authentication JSONB" };
  }

  const isValidPassword = await verifyPasswordWithMigration(password, cred.password, dbUser.id_user);
  if (!isValidPassword) {
    const loginFailure = await registerFailedLoginAttempt(dbUser);
    if (loginFailure.locked) {
      return {
        ok: false,
        status: 423,
        error: "ACCOUNT_LOCKED",
        code: "ACCOUNT_LOCKED",
      };
    }
    return { ok: false, status: 401, error: "Invalid credentials" };
  }

  await clearFailedLoginState(dbUser);

  // Expiración password
  const exp = parseYmdDate(cred.expired);
  if (exp) {
    const today = todayUtcYmd();
    if (today.getTime() > exp.getTime()) {
      return {
        ok: false,
        status: 403,
        error: "Password expired",
        code: "PASSWORD_EXPIRED",
        requireChange: true,
        user: {
          email: typeof dbUser?.additional?.email === "string" ? dbUser.additional.email : null,
        },
      };
    }
  }

  // If OTP is enabled, always require OTP challenge.
  const otp = otpInfo(dbUser.additional);
  const firstLogin = dbUser.additional?.first_login === true;
  const otpSetupRequired = getOnboardingState(dbUser.additional).otpSetupRequired;

  if (otp.enabled) {
    const challengeToken = signChallenge({
      sub: toJwtSafe(dbUser.id_user),
      login: dbUser.login,
      stage: "OTP_REQUIRED",
      tokenVersion: getTokenVersion(dbUser.additional),
    });

    return {
      ok: true,
      status: 200,
      data: {
        requireOtp: true,
        firstLogin,
        challengeToken,
        user: buildUserPayload(dbUser),
      },
    };
  }

  const effectiveOtpSetupRequired = otpSetupRequired;
  const token = signUserSession(dbUser, {
    stage: effectiveOtpSetupRequired ? "OTP_SETUP_REQUIRED" : undefined,
  });

  return {
    ok: true,
    status: 200,
    data: {
      requireOtp: false,
      firstLogin,
      otpSetupRequired: effectiveOtpSetupRequired,
      token,
      user: buildUserPayload(dbUser),
    },
  };
}

async function verifyOtp({ challengeToken, otp }) {
  if (!challengeToken || !otp) {
    return { ok: false, status: 400, error: "challengeToken and otp are required" };
  }

  let payload;
  try {
    payload = verifyChallenge(challengeToken);
  } catch {
    return { ok: false, status: 401, error: "Invalid challengeToken" };
  }

  if (payload?.stage !== "OTP_REQUIRED" || !payload?.sub) {
    return { ok: false, status: 401, error: "Invalid challengeToken stage" };
  }

  const u = await findUserById(payload.sub);
  if (!u || u.is_active !== true) return { ok: false, status: 401, error: "Unauthorized" };
  if (getTokenVersion({ token_version: payload.tokenVersion }) !== getTokenVersion(u.additional)) {
    return { ok: false, status: 401, error: "OTP_CHALLENGE_REVOKED" };
  }

  const otpCfg = otpInfo(u.additional);
  if (!otpCfg.enabled || !otpCfg.secret) {
    return { ok: false, status: 400, error: "TOTP not enabled for this user" };
  }

  const isValid = authenticator.check(String(otp), otpCfg.secret);
  if (!isValid) return { ok: false, status: 401, error: "Invalid OTP" };

  const replayKey = buildOtpReplayKey(u.id_user, otp);
  const canUseOtp = await setIfNotExistsWithTTL(replayKey, "1", OTP_REPLAY_TTL_SECONDS);
  if (canUseOtp === false) {
    return { ok: false, status: 401, error: "OTP replay detected" };
  }
  if (canUseOtp !== true) {
    if (isOtpReplayStrictMode()) {
      return { ok: false, status: 503, error: "MFA service temporarily unavailable" };
    }
    console.warn("OTP replay cache unavailable; continuing OTP verification in non-strict mode.");
  }

  const firstLogin = u.additional?.first_login === true;

  const token = signJwt({
    sub: toJwtSafe(u.id_user),
    login: u.login,
    companyId: toJwtSafe(u.id_company),
    roleId: toJwtSafe(u.id_role),
    roleName: u.roleName,
    isAdmin: u.isAdmin === true,
    isAuctioneer: u.isAuctioneer === true,
    amr: ["pwd", "totp"],
    tokenVersion: getTokenVersion(u.additional),
  });

  return {
    ok: true,
    status: 200,
    data: {
      token,
      firstLogin,
      user: buildUserPayload(u),
    },
  };
}

async function otpSetup({ id_user, issuer = "ShowDeal" }) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
  const u = await findUserById(id_user);
  if (!u || u.is_active !== true) return { ok: false, status: 401, error: "Unauthorized" };

  const current = otpInfo(u.additional);
  if (current.enabled) return { ok: false, status: 409, error: "OTP_ALREADY_ENABLED" };
  if (u.additional?.otp?.secret && !current.secret) {
    return { ok: false, status: 503, error: "OTP_SECRET_UNAVAILABLE" };
  }
  // Reloading or reopening setup must keep the authenticator's pending key.
  const secret = current.secret || authenticator.generateSecret();
  const setupIssuer = current.secret ? current.issuer : issuer;
  const label = `${setupIssuer}:${u.login}`;
  const otpauthUrl = authenticator.keyuri(u.login, setupIssuer, secret);
  const data = { issuer: setupIssuer, label, secret, otpauth_url: otpauthUrl };
  if (current.secret && current.required &&
      u.additional.otp.secret.startsWith(OTP_SECRET_PREFIX) &&
      u.additional.otp.otpauth_url === otpauthUrl) {
    return { ok: true, status: 200, data };
  }

  const nextAdditional = mergeAdditional(u.additional, {
    otp: {
      ...(u.additional?.otp || {}),
      type: "totp",
      enabled: false,
      required: true,
      secret: encryptOtpSecret(secret),
      issuer: setupIssuer,
      label,
      otpauth_url: otpauthUrl,
    },
  });

  if (!(await updateAdditionalIfUnchanged(u, nextAdditional))) continue;

  return {
    ok: true,
    status: 200,
    data,
  };
  }
  return { ok: false, status: 409, error: "OTP_SETUP_CONFLICT" };
}

async function otpEnable({ id_user, otp, issueSession = false }) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
  const u = await findUserById(id_user);
  if (!u || u.is_active !== true) return { ok: false, status: 401, error: "Unauthorized" };

  const otpCfg = otpInfo(u.additional);
  if (otpCfg.enabled) return { ok: false, status: 409, error: "OTP_ALREADY_ENABLED" };
  const secret = otpCfg.secret;
  if (!secret) return { ok: false, status: 400, error: "No TOTP secret found. Run setup first." };

  const isValid = authenticator.check(String(otp), secret);
  if (!isValid) return { ok: false, status: 401, error: "Invalid OTP" };

  const nextAdditional = mergeAdditional(u.additional, {
    otp: {
      ...((u.additional && typeof u.additional === "object" && u.additional.otp) || {}),
      enabled: true,
      required: true,
    },
  });

  const revokedAdditional = bumpTokenVersion(nextAdditional);
  if (!(await updateAdditionalIfUnchanged(u, revokedAdditional))) continue;

  return {
    ok: true, status: 200,
    data: {
      enabled: true,
      ...(issueSession ? { token: signUserSession({ ...u, additional: revokedAdditional }, { amr: ["pwd", "totp"] }) } : {}),
    },
  };
  }
  return { ok: false, status: 409, error: "OTP_SETUP_CONFLICT" };
}

async function otpDisable({ id_user }) {
  const u = await findUserById(id_user);
  if (!u || u.is_active !== true) return { ok: false, status: 401, error: "Unauthorized" };

  const nextAdditional = mergeAdditional(u.additional, {
    otp: {
      ...((u.additional && typeof u.additional === "object" && u.additional.otp) || {}),
      enabled: false,
      required: false,
      secret: null,
    },
  });

  const revokedAdditional = bumpTokenVersion(nextAdditional);

  if (!(await updateAdditionalIfUnchanged(u, revokedAdditional))) {
    return { ok: false, status: 409, error: "AUTH_STATE_CHANGED" };
  }

  return { ok: true, status: 200, data: { enabled: false } };
}

async function otpRequire({ id_user }) {
  const u = await findUserById(id_user);
  if (!u || u.is_active !== true) return { ok: false, status: 401, error: "Unauthorized" };

  const nextAdditional = mergeAdditional(u.additional, {
    otp: {
      ...((u.additional && typeof u.additional === "object" && u.additional.otp) || {}),
      type: "totp",
      required: true,
      enabled: false,
    },
  });

  const revokedAdditional = bumpTokenVersion(nextAdditional);

  if (!(await updateAdditionalIfUnchanged(u, revokedAdditional))) {
    return { ok: false, status: 409, error: "AUTH_STATE_CHANGED" };
  }

  return { ok: true, status: 200, data: { required: true, enabled: false } };
}

async function persistPasswordChange({ user, newPassword }) {
  const newHash = await bcryptHash(newPassword);

  const authentication = Array.isArray(user.authentication) ? user.authentication : [];
  const updatedAuthentication = [
    ...authentication,
    {
      type: "password",
      password: newHash,
      created: todayUtcYmd().toISOString().split("T")[0],
      expired: null,
    },
  ];

  const nextAdditional = mergeAdditional(user.additional, {
    first_login: false,
    login_security: {
      failed_attempts: 0,
      locked_until: null,
      last_password_change_at: new Date().toISOString(),
    },
  });

  const revokedAdditional = bumpTokenVersion(nextAdditional);

  if (!(await updateAdditionalIfUnchanged(user, revokedAdditional, { authentication: updatedAuthentication }))) {
    throw authStateConflict();
  }
  return { ...user, additional: revokedAdditional };
}

async function changePassword({ id_user, currentPassword, newPassword }) {
  const u = await findUserById(id_user);
  if (!u || u.is_active !== true) return { ok: false, status: 401, error: "Unauthorized" };

  const cred = getLatestCredential(u.authentication);
  if (!cred?.password) {
    return { ok: false, status: 500, error: "User has no password in authentication JSONB" };
  }

  // Verify current password
  const isValidPassword = await verifyPasswordWithMigration(currentPassword, cred.password, u.id_user);
  if (!isValidPassword) {
    return { ok: false, status: 401, error: "Current password is incorrect" };
  }

  await persistPasswordChange({ user: u, newPassword });

  return { ok: true, status: 200, data: { passwordChanged: true } };
}

async function changePasswordForced({ id_user, newPassword, issueSession = false, sessionAmr }) {
  const u = await findUserById(id_user);
  if (!u || u.is_active !== true) return { ok: false, status: 401, error: "Unauthorized" };

  const updated = await persistPasswordChange({ user: u, newPassword });

  return {
    ok: true, status: 200,
    data: {
      passwordChanged: true,
      ...(issueSession ? { token: signUserSession(updated, { amr: sessionAmr }) } : {}),
    },
  };
}

module.exports = { login, verifyOtp, otpSetup, otpEnable, otpDisable, otpRequire, changePassword, changePasswordForced, verifyPassword, verifyPasswordWithMigration };
