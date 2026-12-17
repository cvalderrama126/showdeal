(function () {
  const LOGIN_URL = "/index.html";

  function setKickReason(reason, extra) {
    try {
      sessionStorage.setItem("sd_guard_kick_reason", reason);
      if (extra) sessionStorage.setItem("sd_guard_kick_extra", String(extra));
      sessionStorage.setItem("sd_guard_kick_time", new Date().toISOString());
    } catch {}
  }

  function kick(reason, extra) {
    setKickReason(reason, extra);

    window.SD_API?.clearSession();

    window.location.replace(LOGIN_URL + "?kick=1");
  }

  async function verifyWithBackend() {
    try {
      return !!(await window.SD_API?.getCurrentUser());
    } catch (error) {
      console.warn("Could not verify the current session.", error);
      return false;
    }
  }

  async function guard() {
    // Solo aplica si estás en home
    if (!location.pathname.endsWith("/home.html")) return;

    const ok = await verifyWithBackend();
    if (!ok) return kick("BACKEND_REJECTED_TOKEN");

  }

  document.addEventListener("DOMContentLoaded", guard);
})();