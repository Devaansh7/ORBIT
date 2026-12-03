// Shows "Sign in" or "Owner · Sign out" in the menu.
fetch('/api/me').then((r) => r.json()).then((me) => {
  const a = document.getElementById('authLink');
  if (!a) return;
  if (!me.private) return a.remove(); // open mode: no sign-in needed
  if (me.owner) {
    a.textContent = '👑 Owner · Sign out';
    a.href = '/logout';
  }
}).catch(() => {});

// Install support: register the service worker (needs HTTPS or localhost).
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
