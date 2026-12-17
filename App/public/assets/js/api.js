/* public/assets/js/api.js */

(function (global) {
  const API_BASE = "";
  const LEGACY_SESSION_KEY = "showdeal_session";
  let csrfTokenCache = "";
  let csrfTokenPromise = null;
  let csrfEpoch = 0;
  let sessionState = null;
  let currentUserPromise = null;
  let sessionEpoch = 0;

  function getSession() {
    return sessionState;
  }

  function getToken() {
    return "";
  }

  function setSession(session) {
    const user = session?.user && typeof session.user === "object"
      ? {
          user: String(session.user.user || ""),
          name: String(session.user.name || ""),
          roleName: String(session.user.roleName || ""),
        }
      : null;

    sessionState = session
      ? {
          user,
          firstLogin: session.firstLogin === true,
          createdAt: Number.isFinite(session.createdAt) ? session.createdAt : Date.now(),
        }
      : null;
    sessionEpoch += 1;
    currentUserPromise = null;
  }

  function clearSession() {
    sessionState = null;
    sessionEpoch += 1;
    currentUserPromise = null;
    csrfTokenCache = "";
    csrfTokenPromise = null;
    csrfEpoch += 1;
    try {
      localStorage.removeItem(LEGACY_SESSION_KEY);
    } catch (error) {
      console.warn("Could not clear the legacy session cache.", error);
    }
  }

  function getCurrentUser() {
    if (sessionState?.user) return Promise.resolve(sessionState.user);
    if (currentUserPromise) return currentUserPromise;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);
    const requestEpoch = sessionEpoch;
    const requestPromise = fetch(API_BASE + "/auth/me", {
      credentials: "include",
      signal: controller.signal,
    })
      .then(async (res) => {
        const payload = await res.json().catch(() => ({}));
        if (requestEpoch !== sessionEpoch) return null;
        if (res.status === 401) return null;
        if (!res.ok || payload?.ok !== true || !payload?.user) {
          throw new Error(payload?.error || "CURRENT_USER_UNAVAILABLE");
        }
        setSession({ user: payload.user });
        return sessionState.user;
      })
      .catch((error) => {
        if (error?.name === "AbortError") {
          throw new Error("CURRENT_USER_REQUEST_TIMEOUT");
        }
        throw error;
      })
      .finally(() => {
        clearTimeout(timeoutId);
        if (currentUserPromise === requestPromise) currentUserPromise = null;
      });

    currentUserPromise = requestPromise;
    return requestPromise;
  }

  function getAuthHeaders(headers = {}) {
    return { ...headers };
  }

  async function getCsrfToken() {
    if (csrfTokenCache) return csrfTokenCache;
    if (csrfTokenPromise) return csrfTokenPromise;
    const requestEpoch = csrfEpoch;
    const pending = (async () => {
    const res = await fetch(API_BASE + "/auth/csrf-token", {
      method: "GET",
      credentials: "include",
    });

    const payload = await res.json().catch(() => ({}));
    if (!res.ok || !payload?.csrfToken) {
      throw { status: res.status, ...payload, error: payload?.error || "CSRF_TOKEN_UNAVAILABLE" };
    }
    if (requestEpoch !== csrfEpoch) throw { status: 401, error: "SESSION_CHANGED" };

    csrfTokenCache = String(payload.csrfToken);
    return csrfTokenCache;
    })();
    csrfTokenPromise = pending;
    try {
      return await pending;
    } finally {
      if (csrfTokenPromise === pending) csrfTokenPromise = null;
    }
  }

  async function request(path, { method = "GET", body = null, headers = {} } = {}, retriedCsrf = false) {
    const isFormData = typeof FormData !== "undefined" && body instanceof FormData;
    const normalizedMethod = String(method || "GET").toUpperCase();
    const needsCsrf = ["POST", "PUT", "PATCH", "DELETE"].includes(normalizedMethod);
    const nextHeaders = getAuthHeaders(headers);

    if (!isFormData && body !== null) {
      const hasContentType = Object.keys(nextHeaders).some(
        (key) => key.toLowerCase() === "content-type"
      );
      if (!hasContentType) {
        nextHeaders["Content-Type"] = "application/json";
      }
    }

    if (needsCsrf && path !== "/auth/login" && path !== "/auth/otp/verify") {
      nextHeaders["X-CSRF-Token"] = await getCsrfToken();
    }

    const res = await fetch(API_BASE + path, {
      method: normalizedMethod,
      headers: nextHeaders,
      credentials: "include",
      body: body
        ? (isFormData ? body : JSON.stringify(body))
        : null,
    });

    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { ok: false, error: "INVALID_JSON_RESPONSE", raw: text };
    }

    if (res.status === 401) {
      clearSession();
      throw { status: 401, ...data };
    }

    if (res.status === 403 && data?.error === "CSRF_TOKEN_INVALID" && needsCsrf) {
      csrfTokenCache = "";
      // This response is emitted before the operation runs. Never retry other
      // failures: a bid/upload may already have been committed in those cases.
      if (!retriedCsrf) return request(path, { method, body, headers }, true);
    }

    if (!res.ok || (data && data.ok === false)) {
      throw { status: res.status, ...data };
    }

    return data;
  }

  global.SD_API = {
    getSession,
    getToken,
    getCurrentUser,
    getAuthHeaders,
    setSession,
    clearSession,
    request,
  };

  try {
    localStorage.removeItem(LEGACY_SESSION_KEY);
  } catch (error) {
    console.warn("Could not clear the legacy session cache.", error);
  }
})(window);
