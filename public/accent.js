'use strict';
// Loaded in the head of the host pages, before they draw: use the accent of the last profile opened in this browser.
try {
  const accent = localStorage.getItem('hs.accent');
  if (accent) document.documentElement.dataset.accent = accent;
} catch { /* storage disabled: keep the default */ }
