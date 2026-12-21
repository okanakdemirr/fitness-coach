// iOS can leave the page's viewport short or shifted after the keyboard closes (WebKit bugs
// 297779 and 300523). Everything fixed to the bottom then floats above the edge of the screen.
// Once no field is in use, nudge iOS into measuring again; if it does not, move the fixed
// elements down by the remaining gap (--bottom-gap).

const SETTLE = 300; // the keyboard's closing animation
const tallest = new Map(); // full height seen per width, as the phone can be turned

const typing = () => document.activeElement?.matches('input, textarea, select, [contenteditable]') ?? false;

// How far the bottom of the screen is below the point where `bottom: 0` lands
function bottomGap() {
  const { visualViewport: view, innerWidth, innerHeight } = window;
  if (!view || view.scale > 1.01) return 0;
  // In the browser the toolbars change the height on purpose, so only the installed app compares it
  const full = navigator.standalone
    ? Math.min(window.screen.height, Math.max(tallest.get(innerWidth) || 0, innerHeight))
    : innerHeight;
  tallest.set(innerWidth, full);
  const gap = Math.round(view.offsetTop + full - innerHeight);
  return gap > 2 ? gap : 0;
}

// Scrolling makes iOS measure again; a short page first has to become scrollable
function nudge() {
  const app = document.getElementById('app');
  const { scrollX, scrollY } = window;
  app.style.minHeight = `${document.documentElement.scrollHeight + window.innerHeight}px`;
  window.scrollTo(scrollX, scrollY + 1);
  app.style.minHeight = '';
  window.scrollTo(scrollX, scrollY);
}

export function initViewport() {
  // Only iOS has this property, and only iOS has the bug
  if (!('standalone' in navigator) || !window.visualViewport) return;
  const root = document.documentElement;
  let timer = null;
  let nudged = false;

  const setGap = (gap) => {
    if (gap) root.style.setProperty('--bottom-gap', `${gap}px`);
    else root.style.removeProperty('--bottom-gap');
  };
  const settle = () => {
    if (typing()) return;
    const gap = bottomGap();
    if (gap && !nudged) {
      nudged = true;
      nudge();
      check();
      return;
    }
    if (!gap) nudged = false;
    setGap(gap);
  };
  const check = () => {
    clearTimeout(timer);
    timer = setTimeout(settle, SETTLE);
  };

  bottomGap(); // remember the full height before the first keyboard
  document.addEventListener('focusin', () => {
    if (!typing()) return;
    nudged = false;
    setGap(0);
  });
  document.addEventListener('focusout', check);
  document.addEventListener('visibilitychange', check);
  window.addEventListener('hashchange', check);
  window.addEventListener('resize', check);
  window.visualViewport.addEventListener('resize', check);
  window.visualViewport.addEventListener('scroll', check);
}
