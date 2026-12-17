(function () {
  const FIRST_LOGIN_OTP_SETUP_KEY = "showdeal_first_login_otp_setup";
  let firstLoginOtpSetup = null;
  let firstLoginModal = null;
  let otpSubmitting = false;
  let passwordSubmitting = false;
  let resolveOnboarding;
  window.SD_ONBOARDING_PENDING = true;
  window.SD_ONBOARDING_READY = new Promise((resolve) => { resolveOnboarding = resolve; });

  function getSession() {
    return window.SD_API?.getSession?.() || null;
  }

  function safeText(id, value) {
    const el = document.getElementById(id);
    if (el) el.textContent = value;
  }

  async function paintUser() {
    let user = getSession()?.user;
    if (!user && window.SD_API?.getCurrentUser) {
      user = await window.SD_API.getCurrentUser();
    }

    safeText("uiUserName", user?.name || user?.user || "Usuario");
    safeText("uiUserLogin", user?.user || "—");
    safeText("uiUserRole", user?.roleName || "Usuario");
  }

  function bindLogout() {
    const btn = document.getElementById("logoutBtn"); // usa el mismo ID en todas
    if (!btn) return;

    btn.addEventListener("click", function (e) {
      e.preventDefault();
      if (window.sdLogout) return window.sdLogout("/index.html");

      window.SD_API?.clearSession?.();
      window.location.replace("/index.html");
    });
  }

  async function checkFirstLogin() {
    setOnboardingPending(true);
    document.getElementById("otpSetupSection").style.display = "none";
    document.getElementById("passwordSection").style.display = "none";
    showOnboardingMessage("Comprobando la configuración de tu cuenta...", false);
    try {
      const response = await fetch("/auth/onboarding", { credentials: "include" });
      const state = await response.json();
      if (!response.ok || state?.ok !== true) throw new Error(state?.error || "No se pudo comprobar tu cuenta.");
      window.firstLoginContext = {
        requirePasswordChange: state.requirePasswordChange === true,
        otpSetupRequired: state.otpSetupRequired === true,
      };
      window.history.replaceState({}, document.title, window.location.pathname);
      if (!state.otpSetupRequired && !state.requirePasswordChange) {
        clearFirstLoginOtpSetup();
        for (const id of ["otpSecret", "otpCode", "newPassword", "confirmPassword"]) {
          const input = document.getElementById("firstLoginModal").querySelector(`#${id}`);
          if (input) input.value = "";
        }
        setOnboardingPending(false);
        if (firstLoginModal) firstLoginModal.hide();
        resolveOnboarding();
        return;
      }
      firstLoginModal.show();
      if (state.otpSetupRequired) {
        firstLoginOtpSetup = await fetchFirstLoginOtpSetup();
        showOtpSetupSection(firstLoginOtpSetup);
      } else {
        showPasswordSection();
      }
      showOnboardingMessage("", false);
    } catch (error) {
      firstLoginModal.show();
      showOnboardingMessage(error.message, true);
    }
  }

  function setOnboardingPending(pending) {
    window.SD_ONBOARDING_PENDING = pending;
    for (const element of [document.querySelector(".sd-menu"), document.getElementById("appContent")]) {
      if (element) element.inert = pending;
    }
  }

  function showOnboardingMessage(message, retry) {
    const status = document.getElementById("firstLoginStatus");
    const messages = {
      "Invalid OTP": "Código inválido. Ingresa el código actual de la cuenta que acabas de agregar al autenticador.",
      OTP_SECRET_UNAVAILABLE: "No se pudo recuperar la clave OTP. Solicita el restablecimiento de tu configuración.",
      OTP_ALREADY_ENABLED: "OTP ya está configurado. Cierra sesión e ingresa de nuevo con tu autenticador.",
      CSRF_TOKEN_INVALID: "La validación de seguridad expiró. Pulsa Reintentar y vuelve a ingresar el código.",
      OTP_SETUP_CONFLICT: "La configuración cambió en otra sesión. Pulsa Reintentar para recuperar el registro vigente.",
      AUTH_STATE_CHANGED: "Tu cuenta cambió en otra sesión. Pulsa Reintentar para comprobar su estado antes de continuar.",
    };
    if (status) {
      status.textContent = messages[message] || message;
      status.hidden = !message;
      status.className = retry ? "alert alert-danger" : "alert alert-info";
    }
    document.getElementById("firstLoginRetry").hidden = !retry;
  }

  function showOtpSetupSection(otpSetup) {
    document.getElementById("otpSetupSection").style.display = "block";
    document.getElementById("passwordSection").style.display = "none";
    
    // Set secret value
    document.getElementById("firstLoginModal").querySelector("#otpSecret").value = otpSetup.secret;
    
    const qrImg = document.getElementById("otpQrCode");
    if (qrImg) {
      qrImg.src = `/auth/otp/qrcode?t=${Date.now()}`;
    }
    
  }

  function normalizeOtpCode(value) {
    return String(value || "").replace(/\D/g, "").slice(0, 6);
  }

  function bindOtpNormalizer(input) {
    if (!input) return;
    input.addEventListener("input", () => {
      const normalized = normalizeOtpCode(input.value);
      if (input.value !== normalized) input.value = normalized;
    });
    input.addEventListener("paste", () => {
      window.setTimeout(() => {
        input.value = normalizeOtpCode(input.value);
      }, 0);
    });
  }

  async function handleOtpValidation(ev) {
    ev.preventDefault();
    if (otpSubmitting) return;

    const codeInput = ev.currentTarget.querySelector("#otpCode");
    const code = normalizeOtpCode(codeInput?.value);
    if (codeInput) codeInput.value = code;
    
    if (!/^\d{6}$/.test(code)) {
      showOnboardingMessage("Ingresa un código de 6 dígitos.", false);
      return;
    }

    const btn = ev.target.querySelector('button[type="submit"]');
    if (btn) btn.disabled = true;
    otpSubmitting = true;

    try {
      const resp = await fetch("/auth/otp/enable", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": await getCsrfToken(),
        },
        credentials: "include",
        body: JSON.stringify({ otp: code }),
      });

      const data = await resp.json();

      if (!resp.ok || data.ok !== true) throw new Error(data.error || "No se pudo validar el código.");
      clearFirstLoginOtpSetup();
      await checkFirstLogin();
    } catch (err) {
      showOnboardingMessage(err.message, ["CSRF_TOKEN_INVALID", "OTP_SETUP_CONFLICT", "AUTH_STATE_CHANGED"].includes(err.message));
    } finally {
      otpSubmitting = false;
      if (btn) btn.disabled = false;
    }
  }

  function showPasswordSection() {
    document.getElementById("otpSetupSection").style.display = "none";
    document.getElementById("passwordSection").style.display = "block";
    document.getElementById("newPassword").focus();
  }

  async function handlePasswordChange(ev) {
    ev.preventDefault();
    if (passwordSubmitting) return;

    const password = document.getElementById("newPassword")?.value || "";
    const confirm = document.getElementById("confirmPassword")?.value || "";

    if (password !== confirm) {
      alert("Las contraseñas no coinciden.");
      return;
    }

    if (password.length < 8) {
      alert("La contraseña debe tener al menos 8 caracteres.");
      return;
    }

    const btn = ev.target.querySelector('button[type="submit"]');
    if (btn) btn.disabled = true;
    passwordSubmitting = true;

    try {
      const resp = await fetch("/auth/password/setup-first-login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": await getCsrfToken(),
        },
        credentials: "include",
        body: JSON.stringify({ newPassword: password }),
      });

      const data = await resp.json();

      if (!resp.ok || data.ok !== true) throw new Error(data.error || "No se pudo cambiar la contraseña.");
      await checkFirstLogin();
    } catch (err) {
      showOnboardingMessage(err.message, ["CSRF_TOKEN_INVALID", "OTP_SETUP_CONFLICT", "AUTH_STATE_CHANGED"].includes(err.message));
    } finally {
      passwordSubmitting = false;
      if (btn) btn.disabled = false;
    }
  }

  document.addEventListener("DOMContentLoaded", function () {
    paintUser().catch((error) => {
      console.warn("Could not load the current user profile.", error);
    });
    bindLogout();
    const element = document.getElementById("firstLoginModal");
    if (!element) {
      setOnboardingPending(false);
      resolveOnboarding();
      return;
    }
    firstLoginModal = new bootstrap.Modal(element, { backdrop: "static", keyboard: false });
    element.addEventListener("hide.bs.modal", (event) => {
      if (window.SD_ONBOARDING_PENDING) event.preventDefault();
    });
    document.getElementById("firstLoginForm").addEventListener("submit", handlePasswordChange);
    const otpForm = document.getElementById("otpValidationForm");
    bindOtpNormalizer(otpForm.querySelector("#otpCode"));
    otpForm.addEventListener("submit", handleOtpValidation);
    document.getElementById("firstLoginRetry").addEventListener("click", checkFirstLogin);
    document.getElementById("firstLoginLogout").addEventListener("click", async () => {
      if (window.sdLogout) return window.sdLogout("/index.html");
      await fetch("/auth/logout", { method: "POST", credentials: "include" });
      window.location.replace("/index.html");
    });
    document.getElementById("copySecretBtn").addEventListener("click", async () => {
      const input = element.querySelector("#otpSecret");
      try {
        await navigator.clipboard.writeText(input.value);
      } catch {
        input.select();
        showOnboardingMessage("Selecciona y copia la clave para agregarla a tu autenticador.", false);
      }
    });
    checkFirstLogin();
  });

  function clearFirstLoginOtpSetup() {
    firstLoginOtpSetup = null;
    sessionStorage.removeItem(FIRST_LOGIN_OTP_SETUP_KEY);
  }

  async function fetchFirstLoginOtpSetup() {
    const response = await fetch("/auth/otp/setup", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CSRF-Token": await getCsrfToken(),
      },
      credentials: "include",
      body: "{}",
    });

    const payload = await response.json().catch(() => ({}));
    if (!response.ok || payload?.ok !== true) throw new Error(payload?.error || "No se pudo preparar OTP.");

    const data = payload || {};
    if (!data?.secret) throw new Error("No se recibió la clave de configuración OTP.");

    return {
      secret: String(data.secret),
    };
  }

  async function getCsrfToken() {
    const response = await fetch("/auth/csrf-token", {
      method: "GET",
      credentials: "include",
    });

    const payload = await response.json().catch(() => ({}));
    if (!response.ok || !payload?.csrfToken) {
      throw new Error(payload?.error || "CSRF_TOKEN_UNAVAILABLE");
    }

    return String(payload.csrfToken);
  }
})();
