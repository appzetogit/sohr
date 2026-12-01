// In-hotel ordering session (room / table QR) + best-effort live GPS.
//
// A scanned QR (/food/user/hotel?r=&s=&sig=) is exchanged for a short-lived
// hotelSessionToken that the cart sends with calculate/create order. The token
// is only meaningful for the restaurant it was issued for.

export const HOTEL_SESSION_KEY = "food_hotel_session"
// sessionStorage key holding the path to return to after login (QR scanned while logged out).
export const POST_LOGIN_REDIRECT_KEY = "food_post_login_redirect"

const safeParse = (raw) => {
  try {
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

/** Returns { token, restaurantId, restaurantName, spotLabel, expiresAt } or null when missing/expired. */
export function getHotelSession() {
  if (typeof window === "undefined") return null
  let session = null
  try {
    session = safeParse(localStorage.getItem(HOTEL_SESSION_KEY))
  } catch {
    return null
  }
  if (!session?.token || !session?.restaurantId) return null
  const expiresAt = Number(session.expiresAt)
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    clearHotelSession()
    return null
  }
  return session
}

export function setHotelSession({ token, restaurantId, restaurantName, spotLabel, expiresInSeconds }) {
  const seconds = Number(expiresInSeconds)
  const session = {
    token: String(token || ""),
    restaurantId: String(restaurantId || ""),
    restaurantName: restaurantName || "",
    spotLabel: spotLabel || "",
    expiresAt: Date.now() + (Number.isFinite(seconds) && seconds > 0 ? seconds : 4 * 60 * 60) * 1000,
  }
  try {
    localStorage.setItem(HOTEL_SESSION_KEY, JSON.stringify(session))
    window.dispatchEvent(new Event("hotelSessionChanged"))
  } catch {
    // storage unavailable — session simply won't persist
  }
  return session
}

export function clearHotelSession() {
  try {
    localStorage.removeItem(HOTEL_SESSION_KEY)
    window.dispatchEvent(new Event("hotelSessionChanged"))
  } catch {
    // ignore
  }
}

/** Hotel session only if it was issued for one of the given restaurant ids (ignores empty ids). */
export function getHotelSessionForRestaurant(...restaurantIds) {
  const session = getHotelSession()
  if (!session) return null
  const ids = restaurantIds.filter(Boolean).map((id) => String(id))
  return ids.includes(String(session.restaurantId)) ? session : null
}

/**
 * Best-effort live GPS fix. Resolves { latitude, longitude, accuracy } or null
 * (no permission, unsupported, timeout). Never rejects, never blocks long.
 */
export function getLiveLocation({ timeoutMs = 4000, maximumAgeMs = 60000 } = {}) {
  return new Promise((resolve) => {
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      resolve(null)
      return
    }
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    // Hard cap in case the browser never calls back (e.g. permission prompt left open).
    const timer = setTimeout(() => finish(null), timeoutMs + 500)
    try {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          const { latitude, longitude, accuracy } = pos?.coords || {}
          if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
            finish(null)
            return
          }
          finish({ latitude, longitude, accuracy: Number.isFinite(accuracy) ? accuracy : undefined })
        },
        () => finish(null),
        { enableHighAccuracy: true, timeout: timeoutMs, maximumAge: maximumAgeMs },
      )
    } catch {
      finish(null)
    }
  })
}

/** Remember where to go after login (used when a hotel QR is scanned while logged out). */
export function setPostLoginRedirect(path) {
  try {
    sessionStorage.setItem(POST_LOGIN_REDIRECT_KEY, String(path || ""))
  } catch {
    // ignore
  }
}

/** Returns and clears the stored post-login path (only same-app /food/user paths), or null. */
export function consumePostLoginRedirect() {
  try {
    const path = sessionStorage.getItem(POST_LOGIN_REDIRECT_KEY)
    sessionStorage.removeItem(POST_LOGIN_REDIRECT_KEY)
    if (path && path.startsWith("/food/user/") && !path.startsWith("//")) return path
  } catch {
    // ignore
  }
  return null
}
