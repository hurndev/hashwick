const NOTIFICATIONS_ENABLED_KEY = 'hashwick.notifications.enabled';
const LAST_NOTIFIED_KEY = 'hashwick.notifications.last';

export function notificationsSupported(): boolean {
  return typeof window !== 'undefined' && 'Notification' in window;
}

export function notificationsEnabled(): boolean {
  if (!notificationsSupported()) return false;
  try {
    return window.localStorage.getItem(NOTIFICATIONS_ENABLED_KEY) === 'true';
  } catch {
    return false;
  }
}

export function setNotificationsEnabled(enabled: boolean): void {
  try {
    window.localStorage.setItem(NOTIFICATIONS_ENABLED_KEY, enabled ? 'true' : 'false');
  } catch {
    // Private-mode storage failures do not affect in-page checkout.
  }
}

export async function requestNotificationPermission(): Promise<NotificationPermission> {
  if (!notificationsSupported()) return 'denied';
  if (Notification.permission !== 'default') return Notification.permission;
  return Notification.requestPermission();
}

/**
 * Fire a local browser notification once per logical event key.
 * Returns false when unsupported, disabled, permission is absent, or already sent.
 */
export function notifyOnce(params: {
  key: string;
  title: string;
  body: string;
  tag?: string;
}): boolean {
  if (!notificationsEnabled() || !notificationsSupported()) return false;
  if (Notification.permission !== 'granted') return false;
  if (document.visibilityState === 'visible') return false;

  try {
    const lastKey = window.localStorage.getItem(LAST_NOTIFIED_KEY);
    if (lastKey === params.key) return false;
    window.localStorage.setItem(LAST_NOTIFIED_KEY, params.key);
    new Notification(params.title, {
      body: params.body,
      tag: params.tag ?? 'hashwick',
    });
    return true;
  } catch {
    return false;
  }
}
