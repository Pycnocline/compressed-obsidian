/** Stable timer owner for vault services and shared protocol code.
 * The main renderer survives popout closure; pure modules also run in Node. */
export const scheduleTimeout = typeof window === "undefined" ? setTimeout : window.setTimeout.bind(window);
export const cancelTimeout = typeof window === "undefined" ? clearTimeout : window.clearTimeout.bind(window);
