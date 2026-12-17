function getOnboardingState(additional, auth = {}) {
  const firstLogin = additional?.first_login === true;
  const otp = additional?.otp || {};
  return {
    otpSetupRequired: auth.stage === "OTP_SETUP_REQUIRED" ||
      ((firstLogin || otp.required === true) && (otp.enabled !== true || !otp.secret)),
    requirePasswordChange: firstLogin,
  };
}

function isOtpOnboardingRoute(req) {
  if (req.baseUrl !== "/auth") return false;
  const route = `${req.method} ${req.path}`;
  return new Set([
    "GET /me", "GET /onboarding", "GET /otp/qrcode",
    "POST /otp/setup", "POST /otp/enable",
  ]).has(route);
}

module.exports = { getOnboardingState, isOtpOnboardingRoute };
