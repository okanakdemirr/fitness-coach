// Turns notifications from the FitCoach server on and off for this device
import { api, isSignedIn } from './sync.js';
import { store } from './store.js';

export const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
export const pushEnabled = () => pushSupported() && Notification.permission === 'granted' && store.get('pushOn', false);

const keyBytes = (key) => Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));

async function subscribe() {
  const registration = await navigator.serviceWorker.ready;
  const { key } = await api('/push/key', null, { method: 'GET' });
  const wanted = keyBytes(key);
  let sub = await registration.pushManager.getSubscription();
  // A subscription made for another server key cannot receive our messages
  const current = sub && new Uint8Array(sub.options.applicationServerKey || []);
  if (sub && String(current) !== String(wanted)) {
    await sub.unsubscribe();
    sub = null;
  }
  sub ||= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: wanted });
  const { endpoint, keys } = sub.toJSON();
  await api('/push/subscribe', { endpoint, keys, lang: navigator.language?.startsWith('tr') ? 'tr' : 'en' });
}

// Must be called from a tap: iOS only then shows the permission question
export async function enablePush() {
  if (await Notification.requestPermission() !== 'granted') return false;
  await subscribe();
  store.set('pushOn', true);
  return true;
}

export async function disablePush() {
  store.set('pushOn', false);
  const registration = await navigator.serviceWorker.getRegistration();
  const sub = await registration?.pushManager.getSubscription();
  if (!sub) return;
  try { await api('/push/unsubscribe', { endpoint: sub.endpoint }); } catch { /* the server drops it on the next send */ }
  await sub.unsubscribe();
}

// Browsers may replace a subscription at any time, so report the current one on every start
export function refreshPush() {
  if (isSignedIn() && pushEnabled()) subscribe().catch(err => console.warn('Push refresh failed:', err));
}
