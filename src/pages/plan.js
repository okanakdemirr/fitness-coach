// One workout plan in detail: when it repeats, its note and every exercise. Opened as #/plan?id=<template id>
import { store } from '../store.js';
import { escapeHtml, formatDate, formatDuration, formatSet, plural, categoryColor } from '../utils.js';
import { getLastPerformance, suggestWeight } from '../analytics.js';
import { formatRepeat, nextPlanned } from '../schedule.js';
import { showExerciseProgress } from '../exerciseProgress.js';
import { startWorkoutFrom, formatTarget, suggestionLine, showTemplateEditor } from './workout.js';

export const planLink = (id) => `#/plan?id=${encodeURIComponent(id)}`;

const BACK = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M15 18l-6-6 6-6"/></svg>';

export function planPage(container) {
  render(container, new URLSearchParams(window.location.hash.split('?')[1] || '').get('id'));
}

function render(container, id) {
  container.onDataChange = () => render(container, id);
  const plan = store.getTemplates().find(t => t.id === id);
  if (!plan) {
    container.innerHTML = `
      <header class="page-header">
        <a href="#/workout" class="icon-btn" aria-label="Back to workouts">${BACK}</a>
        <h1 class="page-title">Workout</h1>
      </header>
      <div class="empty-state compact">
        <p class="empty-title">This workout no longer exists</p>
        <p>It was deleted here or on another device.</p>
      </div>
    `;
    return;
  }

  const workouts = store.getWorkouts();
  const unit = store.getSettings().weightUnit;
  const active = store.getActiveWorkout();
  const last = workouts.find(w => w.templateId === id);
  const next = nextPlanned(plan, workouts);
  const sets = plan.exercises.reduce((sum, ex) => sum + (ex.targetSets || 1), 0);

  container.innerHTML = `
    <header class="page-header">
      <button class="icon-btn" id="plan-back" aria-label="Back">${BACK}</button>
      <h1 class="page-title plan-title">${escapeHtml(plan.name)}</h1>
      <button class="link-btn" id="plan-edit">Edit</button>
    </header>

    <dl class="card plan-facts mb-16">
      <div><dt>Repeats</dt><dd>${formatRepeat(plan) || 'No fixed day'}</dd></div>
      ${next ? `<div><dt>Next</dt><dd>${escapeHtml(next)}</dd></div>` : ''}
      <div><dt>Last done</dt><dd>${last ? `${escapeHtml(formatDate(last.date))}, ${formatDuration(last.startTime, last.endTime)}` : 'Not yet'}</dd></div>
      <div><dt>Contains</dt><dd>${plural(plan.exercises.length, 'exercise')}, ${plural(sets, 'set')}</dd></div>
    </dl>

    <button class="btn btn-primary btn-lg btn-block mb-24" id="plan-start">${active ? 'Resume current workout' : 'Start workout'}</button>

    ${plan.notes ? `<p class="coach-note plan-text mb-24">${escapeHtml(plan.notes)}</p>` : ''}

    <div class="section-header"><h2 class="section-title">Exercises</h2></div>
    <ol class="plan-exercises">
      ${plan.exercises.map((ex, i) => {
        const prev = getLastPerformance(workouts, ex.name);
        return `
        <li>
          <div class="plan-exercise-head">
            <span class="cat-dot" style="background:${categoryColor(ex.category)}"></span>
            <span class="plan-exercise-name">${escapeHtml(ex.name)}</span>
          </div>
          <div class="plan-exercise-target">${escapeHtml(formatTarget(ex) || plural(ex.targetSets || 1, 'set'))}</div>
          ${ex.plan?.note ? `<p class="plan-exercise-note">${escapeHtml(ex.plan.note)}</p>` : ''}
          ${prev && ex.plan?.type !== 'timed' ? `<button class="link-btn plan-exercise-last" data-i="${i}">Last time ${escapeHtml(prev.map(s => formatSet(s, { separator: ' × ', unit })).join(', '))}</button>` : ''}
          ${suggestionLine(suggestWeight(workouts, ex, plan.name, unit), unit)}
        </li>`;
      }).join('')}
    </ol>
  `;

  container.querySelector('#plan-back').addEventListener('click', () => {
    if (window.history.length > 1) window.history.back();
    else window.location.hash = '#/workout';
  });
  container.querySelector('#plan-edit').addEventListener('click', () => {
    showTemplateEditor(container, plan, () => render(container, id));
    window.scrollTo(0, 0);
  });
  container.querySelector('#plan-start').addEventListener('click', () => {
    if (!store.getActiveWorkout()) startWorkoutFrom({ name: plan.name, exercises: plan.exercises, templateId: plan.id });
    window.location.hash = '#/workout';
  });
  container.querySelectorAll('.plan-exercise-last').forEach(btn =>
    btn.addEventListener('click', () => showExerciseProgress(plan.exercises[btn.dataset.i].name)));
}
