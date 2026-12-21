// Stopwatch with laps, shown on the Timer page. Keeps counting when another page is opened.
const watch = { startAt: 0, elapsed: 0, running: false, laps: [] };

const now = () => watch.elapsed + (watch.running ? Date.now() - watch.startAt : 0);

export const stopwatchRunning = () => watch.running;

// Draws into `el`; returns a cleanup function that stops redrawing, not the stopwatch
export function renderStopwatch(el) {
  let raf = null;
  el.innerHTML = `
    <div class="stopwatch-time tabular" id="sw-time" role="timer" aria-live="off"></div>
    <div class="timer-controls">
      <button class="timer-control-btn secondary" id="sw-left"></button>
      <button class="timer-control-btn primary" id="sw-toggle"></button>
    </div>
    <div id="sw-laps"></div>
  `;
  const timeEl = el.querySelector('#sw-time');
  const leftBtn = el.querySelector('#sw-left');
  const toggleBtn = el.querySelector('#sw-toggle');

  function tick() {
    timeEl.textContent = formatStopwatch(now());
    if (watch.running) raf = requestAnimationFrame(tick);
  }

  function render() {
    cancelAnimationFrame(raf);
    const { running } = watch;
    toggleBtn.classList.toggle('paused-state', running);
    toggleBtn.setAttribute('aria-label', running ? 'Pause stopwatch' : 'Start stopwatch');
    toggleBtn.innerHTML = running
      ? '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="4" width="4" height="16" rx="1.5"/><rect x="14" y="4" width="4" height="16" rx="1.5"/></svg>'
      : '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 4.5v15a1 1 0 0 0 1.5.86l12-7.5a1 1 0 0 0 0-1.72l-12-7.5A1 1 0 0 0 7 4.5z"/></svg>';
    leftBtn.textContent = running ? 'Lap' : 'Reset';
    leftBtn.disabled = !running && !watch.elapsed;
    el.querySelector('#sw-laps').innerHTML = lapList();
    tick();
  }

  toggleBtn.addEventListener('click', () => {
    watch.elapsed = now();
    watch.running = !watch.running;
    watch.startAt = Date.now();
    render();
  });
  leftBtn.addEventListener('click', () => {
    if (watch.running) watch.laps.unshift(now());
    else Object.assign(watch, { elapsed: 0, laps: [] });
    render();
  });

  render();
  return () => cancelAnimationFrame(raf);
}

function lapList() {
  const { laps } = watch;
  if (!laps.length) return '';
  const splits = laps.map((t, i) => t - (laps[i + 1] || 0));
  const best = Math.min(...splits);
  const worst = Math.max(...splits);
  const tone = (split) => laps.length < 2 ? '' : split === best ? 'best' : split === worst ? 'worst' : '';
  return `
    <div class="lap-list">
      ${laps.map((t, i) => `
        <div class="lap-row ${tone(splits[i])}">
          <span>Lap ${laps.length - i}</span>
          <span class="tabular">${formatStopwatch(splits[i])}</span>
          <span class="tabular text-muted">${formatStopwatch(t)}</span>
        </div>
      `).join('')}
    </div>
  `;
}

function formatStopwatch(ms) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(Math.floor(ms / 60000))}:${pad(Math.floor(ms / 1000) % 60)}.${pad(Math.floor((ms % 1000) / 10))}`;
}
