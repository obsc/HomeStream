'use strict';
// Loaded in the head of the host pages, before they draw: use the accent of the last profile opened in this browser.
try {
  const { accent } = JSON.parse(localStorage.getItem('hs.viewer')) || {};
  if (accent) document.documentElement.dataset.accent = accent;
} catch { /* nothing saved: keep the default */ }
