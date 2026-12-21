// Loaded into the generated service worker (see vite.config.js): shows notifications sent by the FitCoach server.
self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data.json(); } catch { /* keep the defaults */ }
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    // iOS requires a notification for every push; with the app open its own timer already beeps
    const open = windows.some((c) => c.visibilityState === 'visible');
    await self.registration.showNotification(data.title || 'FitCoach', {
      body: data.body || '',
      tag: data.tag,
      renotify: Boolean(data.tag),
      silent: open,
      icon: 'pwa-192x192.png',
      badge: 'pwa-192x192.png',
      data: { url: data.url || '#/' }
    });
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = new URL(event.notification.data.url, self.registration.scope).href;
  event.waitUntil((async () => {
    const [client] = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (!client) return self.clients.openWindow(url);
    await client.focus();
    return client.navigate(url).catch(() => {});
  })());
});
