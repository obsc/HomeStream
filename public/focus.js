// A mouse click leaves focus on the button, and Chrome outlines it on the next key press. Drop it, so that only Tab
// shows the outline and later keys don't press the button again. Text boxes, dropdowns and sliders keep their focus.
document.addEventListener('click', (e) => {
  if (!e.detail) return; // Enter, Space or a script, not the mouse
  const el = document.activeElement;
  if (el && el.matches('button, a, summary, [role="button"], input[type="checkbox"], input[type="radio"]')) el.blur();
}, true);
