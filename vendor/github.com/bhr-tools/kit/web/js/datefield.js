// A day field that looks the same in every browser and theme: a text field
// that reads "Mon 28 Dec 2026" and accepts typing ("28/12", "2026-12-28",
// "today", "tomorrow", "+3"), and a button opening a month calendar in a
// popover (a sheet on phones). The value is an ISO day, or '' when empty.
//
// timeField is its companion for a time of day ("14:30", typed "9h30", "930",
// "2pm", or picked in a list of quarter hours). Put one next to the other for
// a date and time; never a native <input type=date|time> (they follow the
// browser's locale and look different everywhere).
//
// Both stay minimal: no shortcut days (Today, Next week…), typing covers them.

import { h, icon } from './dom.js';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const pad = (n) => String(n).padStart(2, '0');
const iso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const fromIso = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const valid = (y, m, d) => { const x = new Date(y, m - 1, d); return x.getFullYear() === y && x.getMonth() === m - 1 && x.getDate() === d; };

/** "Mon 28 Dec 2026" (the year only when it is not this one's). */
export function dayText(day, today = iso(new Date())) {
  if (!day) return '';
  const d = fromIso(day);
  const text = `${WEEKDAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()].slice(0, 3)}`;
  return day.slice(0, 4) === today.slice(0, 4) ? text : `${text} ${day.slice(0, 4)}`;
}

const WEEKDAYS_FR = ['dim', 'lun', 'mar', 'mer', 'jeu', 'ven', 'sam'];

/**
 * Reads a typed day: ISO, d/m or d/m/y (also with - or .), "today",
 * "tomorrow", "+N" days, a weekday ("fri", "vendredi"), or what dayText
 * writes. A day without a year, or a weekday, is the next one to come — or,
 * with `past`, the last one gone (for fields about the past: searches, logs).
 * Returns an ISO day, or null when it is not a day.
 */
export function parseDay(text, today = iso(new Date()), { past = false } = {}) {
  const t = text.trim().toLowerCase();
  if (!t) return null;
  const base = fromIso(today);
  const add = (n) => { const d = new Date(base); d.setDate(d.getDate() + n); return iso(d); };
  if (t === 'today' || t === "aujourd'hui") return today;
  if (t === 'tomorrow' || t === 'demain') return add(1);
  if (t === 'yesterday' || t === 'hier') return add(-1);
  const w = t.replace(/\.$/, '');
  if (/^[a-z]{3,}$/.test(w)) {
    let k = WEEKDAYS.findIndex((name, i) => w.slice(0, 3) === name.toLowerCase() && ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'][i].startsWith(w));
    if (k < 0) k = WEEKDAYS_FR.findIndex((name, i) => w.slice(0, 3) === name && ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'][i].startsWith(w));
    if (k >= 0) {
      const ahead = (k - base.getDay() + 7) % 7 || 7;
      return past ? add(ahead - 7) : add(ahead);
    }
  }
  let m = t.match(/^\+(\d{1,3})$/);
  if (m) return add(Number(m[1]));
  m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return valid(+m[1], +m[2], +m[3]) ? iso(new Date(+m[1], +m[2] - 1, +m[3])) : null;
  m = t.match(/^(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{2,4}))?$/);
  let day; let month; let year = null;
  if (m) {
    [day, month] = [+m[1], +m[2]];
    if (m[3]) year = m[3].length === 2 ? 2000 + +m[3] : +m[3];
  } else {
    m = t.match(/^(?:[a-z]{3,}\.?\s+)?(\d{1,2})\s+([a-zéû]{3,})\.?(?:\s+(\d{4}))?$/);
    if (!m) return null;
    const k = MONTHS.findIndex((name) => name.toLowerCase().startsWith(m[2].slice(0, 3)));
    const fr = ['jan', 'fév', 'mar', 'avr', 'mai', 'jui', 'jui', 'aoû', 'sep', 'oct', 'nov', 'déc'].indexOf(m[2].slice(0, 3));
    if (k < 0 && fr < 0) return null;
    [day, month] = [+m[1], (k >= 0 ? k : fr) + 1];
    if (m[3]) year = +m[3];
  }
  if (year === null) {
    year = base.getFullYear();
    const candidate = iso(new Date(year, month - 1, day));
    if (!past && candidate < today) year++;
    if (past && candidate > today) year--;
  }
  return valid(year, month, day) ? iso(new Date(year, month - 1, day)) : null;
}

/**
 * dateField({ value, onChange, optional, past, placeholder, label, disabled })
 * → { el, input, value }. Typing is read on Enter or when the field is left;
 * ↑ / ↓ move by a day. `optional` lets the field be emptied ("Clear" in the
 * calendar); `past` reads a day typed without its year as the last one gone.
 */
export function dateField({ value = '', onChange, optional = true, past = false, placeholder = 'No date', label = 'Day', disabled = false } = {}) {
  let day = value || '';
  const input = h('input', { class: 'input date-input', value: dayText(day), placeholder, disabled, autocomplete: 'off', spellcheck: false, attrs: { 'aria-label': label } });
  const set = (next, notify = true) => {
    const changed = next !== day;
    day = next;
    input.value = dayText(day);
    input.classList.remove('invalid');
    if (changed && notify) onChange?.(day);
  };
  const commit = () => {
    // The text shown is not read again: "Thu 22 Oct" (this year, no year
    // written) would become next year's.
    if (input.value === dayText(day)) return;
    if (!input.value.trim()) return optional ? set('') : set(day);
    const parsed = parseDay(input.value, iso(new Date()), { past });
    if (parsed) set(parsed);
    else input.classList.add('invalid');
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); commit(); }
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      const d = fromIso(day || iso(new Date()));
      d.setDate(d.getDate() + (e.key === 'ArrowUp' ? -1 : 1));
      set(iso(d));
    }
  });
  input.addEventListener('blur', commit);
  input.addEventListener('focus', () => input.select());
  const button = h('button', {
    type: 'button', class: 'icon-button date-button', title: 'Pick a day', disabled, attrs: { 'aria-label': 'Pick a day' },
    // overlay.js needs a browser: loaded on first use, so parseDay runs in Node.
    onclick: async () => {
      const { openPopover, closePopover } = await import('./overlay.js');
      openPopover(el, monthCalendar(day, (picked) => { set(picked); closePopover(); input.focus(); }, optional),
        { title: label, className: 'date-popover' });
    },
  }, icon('calendar'));
  const el = h('span', { class: 'date-field' }, input, button);
  return {
    el,
    input,
    get value() {
      // A day typed but not yet read (the form is sent with Enter).
      if (input.value.trim() && dayText(day) !== input.value) commit();
      return day;
    },
    set value(next) { set(next || '', false); },
  };
}

/** Month grid, Monday first; onPick(iso | ''). */
export function monthCalendar(selected, onPick, optional = true) {
  const today = iso(new Date());
  const start = fromIso(selected || today);
  let year = start.getFullYear();
  let month = start.getMonth();
  const title = h('span', { class: 'cal-title' });
  const grid = h('div', { class: 'cal-grid', attrs: { role: 'grid' } });
  const render = () => {
    title.textContent = `${MONTHS[month]} ${year}`;
    const offset = (new Date(year, month, 1).getDay() + 6) % 7;
    const cells = [];
    for (let i = 0; i < 42; i++) {
      const d = new Date(year, month, 1 - offset + i);
      const day = iso(d);
      cells.push(h('button', {
        type: 'button',
        class: ['cal-day', d.getMonth() !== month && 'outside', day === today && d.getMonth() === month && 'today', day === selected && 'selected'],
        attrs: { 'aria-label': dayText(day, today), 'aria-pressed': String(day === selected) },
        onclick: () => onPick(day),
      }, String(d.getDate())));
    }
    grid.replaceChildren(...['M', 'T', 'W', 'T', 'F', 'S', 'S'].map((l) => h('span', { class: 'cal-weekday' }, l)), ...cells);
  };
  const shift = (n) => { month += n; year += Math.floor(month / 12); month = ((month % 12) + 12) % 12; render(); };
  render();
  return h('div', { class: 'cal' },
    h('div', { class: 'cal-head' },
      title,
      h('span', { class: 'cal-nav' },
        h('button', { type: 'button', class: 'icon-button', title: 'Previous month', attrs: { 'aria-label': 'Previous month' }, onclick: () => shift(-1) }, icon('chevronLeft')),
        h('button', { type: 'button', class: 'icon-button', title: 'Next month', attrs: { 'aria-label': 'Next month' }, onclick: () => shift(1) }, icon('chevronRight')))),
    grid,
    optional ? h('div', { class: 'cal-foot' }, h('button', { type: 'button', class: 'button', onclick: () => onPick('') }, 'Clear')) : null);
}

// ---------------------------------------------------------------------------
// Time of day (Calendar's field)
// ---------------------------------------------------------------------------

const STEP = 15;

/** "14:30" for minutes after midnight (past midnight wraps). */
export function clockText(minutes) {
  if (minutes === null || minutes === undefined) return '';
  const m = ((minutes % 1440) + 1440) % 1440;
  return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
}

/** "45 min", "1h", "1h45", "1 d 2h". */
export function durationLabel(minutes) {
  if (minutes < 60) return `${minutes} min`;
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  const time = hours || rest ? `${hours}h${rest ? pad(rest) : ''}` : '';
  return days ? `${days} d${time ? ` ${time}` : ''}` : time;
}

/** Minutes after midnight of a typed time ("9", "9h", "930", "9:30", "2pm"), or null. */
export function parseTime(text) {
  const m = /^(\d{1,2})(?:[:h.]?(\d{2})?)?\s*(am|pm)?$/i.exec(String(text).trim());
  if (!m) return null;
  let hour = Number(m[1]);
  const min = Number(m[2] || 0);
  const suffix = (m[3] || '').toLowerCase();
  if (suffix === 'pm' && hour < 12) hour += 12;
  if (suffix === 'am' && hour === 12) hour = 0;
  return hour <= 23 && min <= 59 ? hour * 60 + min : null;
}

/**
 * timeField({ value, onChange, optional, after, placeholder, label, disabled })
 * → { el, input, value }. The value is minutes after midnight, or null when
 * `optional` and empty. Focusing it lists the quarter hours; ↑ / ↓ walk
 * through them, Enter or a click picks one, typing works too. With `after`, a
 * function returning a start in minutes, the list starts there and shows
 * durations ("10:00 · 1h45"): picks past midnight are returned as ≥ 1440.
 * onInput(text) follows the text while it is typed or walked with ↑ / ↓.
 * The list is placed against the viewport (below, or above when there is
 * more room), so a dialog or a popover never cuts it.
 */
export function timeField({ value = null, onChange, onInput, optional = false, after = null, placeholder = 'No time', label = 'Time', disabled = false } = {}) {
  let minutes = value ?? (optional ? null : 9 * 60);
  const input = h('input', {
    class: 'input time-input', value: clockText(minutes), placeholder: optional ? placeholder : '', disabled,
    autocomplete: 'off', spellcheck: false, inputMode: 'numeric', attrs: { 'aria-label': label },
  });
  const list = h('div', { class: 'time-list', hidden: true });
  let items = [];
  let active = -1;

  const set = (m, notify = true) => {
    const changed = m !== minutes;
    minutes = m;
    input.value = clockText(m);
    input.classList.remove('invalid');
    if (changed && notify) onChange?.(m);
  };
  const options = () => {
    const from = after?.();
    if (from == null) return Array.from({ length: 1440 / STEP }, (_, i) => ({ minutes: i * STEP, label: clockText(i * STEP) }));
    const first = Math.floor(from / STEP) * STEP + STEP;
    return Array.from({ length: 1440 / STEP }, (_, i) => {
      const m = first + i * STEP;
      return { minutes: m, label: clockText(m), meta: durationLabel(m - from) };
    });
  };
  const highlight = (i, scroll = true) => {
    items[active]?.el.classList.remove('active');
    active = Math.max(0, Math.min(items.length - 1, i));
    items[active].el.classList.add('active');
    if (scroll) items[active].el.scrollIntoView({ block: 'nearest' });
  };
  const open = () => {
    if (!list.hidden || disabled) return;
    items = options().map((o, i) => ({
      ...o,
      el: h('div', { class: 'time-option', onmousedown: (ev) => { ev.preventDefault(); pick(i); } },
        h('span', {}, o.label), o.meta ? h('span', { class: 'time-meta' }, o.meta) : null),
    }));
    list.replaceChildren(...items.map((i) => i.el));
    list.hidden = false;
    place();
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', close);
    // Start on the current value, or the nearest quarter after it (9:00 when empty).
    const now = minutes ?? 9 * 60;
    let i = items.findIndex((o) => o.minutes >= now);
    if (i < 0) i = items.findIndex((o) => o.minutes % 1440 >= now % 1440);
    highlight(i < 0 ? 0 : i, false);
    list.scrollTop = Math.max(0, items[active].el.offsetTop - 2 * items[active].el.offsetHeight);
  };
  const place = () => {
    const r = input.getBoundingClientRect();
    const vw = document.documentElement.clientWidth;
    const vh = window.visualViewport?.height ?? window.innerHeight;
    list.style.minWidth = `${r.width}px`;
    list.style.maxHeight = '';
    const below = vh - r.bottom - 12;
    const above = r.top - 12;
    const up = list.offsetHeight > below && above > below;
    list.style.maxHeight = `${Math.min(220, Math.max(up ? above : below, 96))}px`;
    list.style.top = `${up ? r.top - 4 - list.offsetHeight : r.bottom + 4}px`;
    list.style.left = `${Math.max(8, Math.min(r.left, vw - list.offsetWidth - 8))}px`;
  };
  // The list stays against the field: it follows it when something scrolls
  // (focusing the field may scroll its dialog), and closes once it is gone.
  const onScroll = (e) => {
    if (e.target === list) return;
    const r = input.getBoundingClientRect();
    if (r.bottom < 0 || r.top > (window.visualViewport?.height ?? window.innerHeight)) close();
    else place();
  };
  const close = () => {
    list.hidden = true;
    active = -1;
    window.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('resize', close);
  };
  const pick = (i) => { const m = items[i].minutes; close(); set(m); };
  const commit = () => {
    if (!input.value.trim()) return optional ? set(null) : set(minutes);
    const parsed = parseTime(input.value);
    if (parsed === null) input.classList.add('invalid');
    else if (minutes !== null && parsed === minutes % 1440) input.value = clockText(minutes);
    else set(parsed);
  };

  input.addEventListener('focus', () => { input.select(); open(); });
  input.addEventListener('click', open);
  input.addEventListener('blur', () => { close(); commit(); });
  input.addEventListener('input', () => { close(); onInput?.(input.value); });
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      if (list.hidden) open();
      else highlight(active + (ev.key === 'ArrowDown' ? 1 : -1));
      input.value = items[active].label;
      input.select();
      onInput?.(input.value);
    } else if (ev.key === 'Enter') {
      ev.preventDefault();
      if (!list.hidden && items[active]?.label === input.value) pick(active);
      else { close(); commit(); }
    } else if (ev.key === 'Escape' && !list.hidden) {
      // Closes the list only, not the dialog.
      ev.preventDefault();
      ev.stopPropagation();
      close();
      input.value = clockText(minutes);
      input.select();
    }
  });

  const el = h('span', { class: 'time-field' }, input, list);
  return {
    el,
    input,
    get value() {
      if (input.value !== clockText(minutes)) commit();
      return minutes;
    },
    set value(m) { set(m ?? (optional ? null : minutes), false); },
  };
}
