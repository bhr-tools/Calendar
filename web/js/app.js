// Calendar web app: state, actions and orchestration of the views.

import { api, ApiError, onUnauthorized } from './api.js';
import { h, icon, isMobile } from './dom.js';
import {
  MINUTE, MONTHS, MONTHS_SHORT, addDays, addMonths, dayLabel, hhmm, hydrate, isoDate, longDayLabel,
  parseISO, todayISO, weekStart, wireTimes,
} from './dates.js';
import { closePopover, confirmDialog, openMenu, openModal, toast, topModal } from '/kit/js/overlay.js';
import { renderGrid } from './views/grid.js';
import { renderMonth } from './views/month.js';
import { openDraftForm, openEditor } from './views/editor.js';
import { openAdvancedSearch } from './views/search.js';
import { renderSidebar } from './views/sidebar.js';
import { initKeys } from './keys.js';
import { createLock } from '/kit/js/lock.js';
import { monthCalendar } from '/kit/js/datefield.js';
import { createUndo } from '/kit/js/undo.js';
import { openHelp } from '/kit/js/help.js';
import { tabBar } from '/kit/js/tabbar.js';
import { parseQuickAdd } from './quickadd.js';

// Same order as the server: consecutive colors differ in hue.
const COLORS = ['pine', 'rose', 'iris', 'gold', 'foam', 'love'];
const POLL = 60_000; // reload from the server, for changes made on other devices
const $ = (id) => document.getElementById(id);

// Per-device preferences; the app works without them (private windows).
const prefs = {
  get(key, fallback) {
    try {
      return localStorage.getItem(`calendar.${key}`) ?? fallback;
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(`calendar.${key}`, value);
    } catch { /* not persisted */ }
  },
};

class App {
  constructor() {
    this.state = {
      view: prefs.get('view', isMobile() ? 'day' : 'week'), // day (three days) | week | month
      anchor: todayISO(), // the focused day
      today: todayISO(),
      calendars: [],
      events: [], // hydrated occurrences of the loaded range
      loaded: null, // { from, to } days, to exclusive
      selected: null, // key of the selected occurrence
      clipboard: null, // copied occurrence (y)
    };
    this.viewEl = null;
    this.loadId = 0;
    this.queue = Promise.resolve(); // serializes keyboard edits
    this.lockScreen = createLock({ appName: 'Calendar', onUnlocked: () => this.afterLogin() });
    // u undoes. An event deleted then created again by an undo gets a new
    // name: older entries follow it through `renamed`.
    this.undos = createUndo({ toast });
    this.renamed = new Map(); // "calendar/name" → name
  }

  /** The current name of an event an undo entry refers to. */
  liveName(calendarId, name) {
    while (this.renamed.has(`${calendarId}/${name}`)) name = this.renamed.get(`${calendarId}/${name}`);
    return name;
  }

  /** Puts an event back as it was (times, title…): the undo of an edit. */
  async restoreEvent(old, scope) {
    const body = { ...this.payload(old), scope, recurrence_id: old.recurrence_id || '' };
    if (old.restoreRule !== undefined) body.rrule = old.restoreRule;
    // After the keyboard moves still on their way (nudge), in order.
    const ok = await (this.queue = this.queue.then(() => this.run(() => api.events.update(old.calendar_id, this.liveName(old.calendar_id, old.name), body))));
    if (!ok) return false;
    await this.reload({ force: true });
    return true;
  }

  /** Records how to undo an edit of e, when it can be undone. */
  recordEdit(label, old, scope, { quiet = false } = {}) {
    if (old.recurring && scope !== 'this') return null; // a whole series: not kept
    return this.undos.push({ label, undo: () => this.restoreEvent(old, scope) }, { quiet });
  }

  async start() {
    this.bindChrome();
    initKeys(this);
    onUnauthorized(() => this.showLogin());
    setInterval(() => this.tick(), POLL);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') this.tick();
    });
    window.addEventListener('resize', () => this.viewEl?.fit?.());
    await this.boot();
  }

  /** Follows the day and the server while the app stays open. */
  tick() {
    if (!this.authenticated || document.visibilityState !== 'visible') return;
    if (todayISO() !== this.state.today) {
      this.state.today = todayISO();
      this.render();
    }
    this.viewEl?.placeNow?.();
    if (!topModal()) this.reload();
  }

  get authenticated() {
    return this.lockScreen.status.authenticated;
  }

  async boot() {
    try {
      await this.lockScreen.start();
    } catch (err) {
      this.showFatal(err);
    }
  }

  // -------------------------------------------------------------------------
  // Data
  // -------------------------------------------------------------------------

  /** The days shown by the current view: the day view shows the focused day between yesterday and tomorrow. */
  days() {
    const { view, anchor } = this.state;
    if (view === 'day') return [addDays(anchor, -1), anchor, addDays(anchor, 1)];
    const first = view === 'week' ? weekStart(anchor) : weekStart(`${anchor.slice(0, 8)}01`);
    const count = view === 'week' ? 7 : 42;
    return Array.from({ length: count }, (_, i) => addDays(first, i));
  }

  async loadAll() {
    await this.run(async () => {
      this.state.calendars = await api.calendars.list();
    });
    await this.reload({ force: true });
  }

  /** Loads the events around the visible days (a few weeks of margin). */
  async reload({ force = false } = {}) {
    const days = this.days();
    const from = addDays(days[0], -14);
    const to = addDays(days[days.length - 1], 15);
    const loaded = this.state.loaded;
    const covered = loaded && loaded.from <= days[0] && loaded.to > days[days.length - 1];
    if (covered && !force) {
      // Still refresh in the background, without blocking navigation.
      this.fetchEvents(loaded.from, loaded.to);
      return;
    }
    if (!covered) this.render();
    await this.fetchEvents(from, to);
  }

  async fetchEvents(from, to) {
    const id = ++this.loadId;
    try {
      const [calendars, events] = await Promise.all([api.calendars.list(), api.events.list(from, to)]);
      if (id !== this.loadId) return;
      this.state.calendars = calendars;
      this.state.events = events.map(hydrate);
      this.state.loaded = { from, to };
      if (this.state.selected && !this.eventByKey(this.state.selected)) this.state.selected = null;
      this.render();
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) toast(err.message, { type: 'error' });
    }
  }

  /** Runs fn, showing its error as a toast. Returns fn's result or undefined. */
  async run(fn) {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return undefined; // the login dialog is shown
      toast(err.message, { type: 'error' });
      return undefined;
    }
  }

  calendarOf(id) {
    return this.state.calendars.find((c) => c.id === id);
  }

  writableCalendars() {
    return this.state.calendars.filter((c) => !c.source_url);
  }

  /** Where new events go: the last calendar used, else the first one. */
  defaultCalendar() {
    const writable = this.writableCalendars();
    const last = prefs.get('lastCalendar', '');
    return writable.find((c) => c.id === last && !c.hidden) || writable.find((c) => !c.hidden) || writable[0];
  }

  visibleEvents() {
    const hidden = new Set(this.state.calendars.filter((c) => c.hidden).map((c) => c.id));
    return this.state.events.filter((e) => !hidden.has(e.calendar_id));
  }

  eventByKey(key) {
    return this.state.events.find((e) => e.key === key);
  }

  now() {
    return new Date();
  }

  today() {
    return this.state.today;
  }

  /** Visible events of the visible days, in reading order. */
  order() {
    const days = this.days();
    const first = days[0];
    const last = days[days.length - 1];
    return this.visibleEvents()
      .filter((e) => e.endDay >= first && e.startDay <= last)
      .sort((a, b) => a.startDay.localeCompare(b.startDay) || (b.all_day - a.all_day) || (a.start - b.start) || a.title.localeCompare(b.title));
  }

  // -------------------------------------------------------------------------
  // Rendering
  // -------------------------------------------------------------------------

  render() {
    const { view, anchor } = this.state;
    const days = this.days();
    const d = parseISO(anchor);
    let title;
    if (view === 'month') {
      title = [MONTHS[d.getMonth()], h('span', { class: 'muted' }, ` ${d.getFullYear()}`)];
    } else if (view === 'week') {
      const a = parseISO(days[0]);
      const b = parseISO(days[6]);
      title = a.getMonth() === b.getMonth()
        ? [MONTHS[a.getMonth()], h('span', { class: 'muted' }, ` ${a.getFullYear()}`)]
        : [`${MONTHS_SHORT[a.getMonth()]} – ${MONTHS_SHORT[b.getMonth()]}`, h('span', { class: 'muted' }, ` ${b.getFullYear()}`)];
    } else {
      title = isMobile() ? dayLabel(anchor) : longDayLabel(anchor);
    }
    $('view-title').replaceChildren(...[title].flat());
    document.title = view === 'day' ? `${dayLabel(anchor)} · Calendar` : `${MONTHS[d.getMonth()]} ${d.getFullYear()} · Calendar`;
    for (const b of $('view-switch').querySelectorAll('button')) b.classList.toggle('active', b.dataset.view === view);
    this.renderTabs();

    const previous = this.viewEl;
    const scroll = previous?.body?.scrollTop;
    this.viewEl = view === 'month' ? renderMonth(this, days, parseISO(`${anchor.slice(0, 8)}01`).getMonth()) : renderGrid(this, days);
    $('view').replaceChildren(this.viewEl);
    if (view === 'month') {
      this.viewEl.fit();
    } else if (scroll !== undefined && previous?.days === days.length) {
      this.viewEl.body.scrollTop = scroll;
    } else {
      const start = this.state.anchor === this.state.today ? Math.max(0, new Date().getHours() * 60 - 60) : 7 * 60;
      this.viewEl.scrollToTime(start);
    }
    this.viewEl.days = days.length;
    renderSidebar(this, $('calendar-list'));
    this.renderStatus();
  }

  renderStatus(mode) {
    const el = $('status-mode');
    const label = mode || (document.activeElement?.matches?.('input, textarea, select') ? 'INSERT' : 'NORMAL');
    el.textContent = `-- ${label} --`;
    el.className = `status-mode ${label === 'INSERT' ? 'insert' : (label === 'COPY' ? 'copy' : '')}`;
    const order = this.order();
    const index = order.findIndex((e) => e.key === this.state.selected);
    $('status-position').textContent = order.length ? `${index + 1 || '-'} / ${order.length}` : '';
  }

  // -------------------------------------------------------------------------
  // Navigation and selection
  // -------------------------------------------------------------------------

  setView(view, day) {
    this.state.view = view;
    if (day) this.state.anchor = day;
    prefs.set('view', view);
    this.reload();
    this.render();
  }

  setAnchor(day) {
    this.state.anchor = day;
    this.reload();
    this.render();
  }

  /** Moves by one period (day, week or month). */
  shift(direction) {
    const { view, anchor } = this.state;
    this.state.selected = null;
    if (view === 'month') this.setAnchor(addMonths(anchor, direction));
    else this.setAnchor(addDays(anchor, direction * (view === 'week' ? 7 : 1)));
  }

  goToday() {
    this.state.selected = null;
    this.setAnchor(todayISO());
  }

  select(key) {
    this.state.selected = key;
    const e = key && this.eventByKey(key);
    if (e && this.state.view !== 'day' && this.days().includes(e.startDay)) this.state.anchor = e.startDay;
    this.render();
    if (e) this.viewEl?.reveal?.(e);
  }

  /** j / k: next or previous event; from nothing, the next one after now. */
  moveSelection(step) {
    const order = this.order();
    if (!order.length) return;
    let index = order.findIndex((e) => e.key === this.state.selected);
    if (index === -1) {
      const now = new Date();
      index = order.findIndex((e) => e.end > now && e.startDay >= this.state.anchor);
      if (index === -1) index = step > 0 ? 0 : order.length - 1;
      else if (step < 0) index = Math.max(0, index - 1);
    } else {
      index = Math.min(order.length - 1, Math.max(0, index + step));
    }
    this.select(order[index].key);
  }

  selectedEvent() {
    return this.state.selected ? this.eventByKey(this.state.selected) : null;
  }

  // -------------------------------------------------------------------------
  // Event actions
  // -------------------------------------------------------------------------

  /** API payload of an event with the given changes. */
  payload(e, changes = {}) {
    const f = { ...e, ...changes };
    const allDay = f.all_day ?? f.allDay ?? false;
    return {
      calendar_id: f.calendar_id,
      title: f.title || '',
      location: f.location || '',
      notes: f.notes || '',
      all_day: allDay,
      ...wireTimes(allDay, f.start, f.end),
    };
  }

  /**
   * Asks which occurrences of a recurring event an edit or a deletion
   * concerns: this one, this one and the following ones, or all. occurrence:
   * false leaves out "This event" (a new rule or another calendar).
   */
  chooseScope(verb = 'Change', { occurrence = true } = {}) {
    return new Promise((resolve) => {
      let answer = null;
      const pick = (scope) => { answer = scope; modal.close(); };
      const fallback = occurrence ? 'this' : 'following';
      const thisButton = occurrence ? h('button', { type: 'button', class: 'button primary', onclick: () => pick('this') }, 'This event') : null;
      const followingButton = h('button', { type: 'button', class: occurrence ? 'button' : 'button primary', onclick: () => pick('following') }, 'This and following');
      const modal = openModal({
        title: `${verb} a recurring event`,
        className: 'dialog scope-choice',
        body: h('p', { class: 'dialog-message' }, occurrence
          ? 'This event only, this one and the following ones, or every event of the series?'
          : 'This event and the following ones, or every event of the series?'),
        footer: [
          h('button', { type: 'button', class: 'button', onclick: () => modal.close() }, 'Cancel'),
          h('button', { type: 'button', class: 'button', onclick: () => pick('all') }, 'All events'),
          followingButton,
          thisButton,
        ],
        onClose: () => resolve(answer),
      });
      modal.el.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') { ev.preventDefault(); pick(fallback); }
        if (ev.key === 'a') { ev.preventDefault(); pick('all'); }
        if (ev.key === 'f') { ev.preventDefault(); pick('following'); }
      });
      requestAnimationFrame(() => (thisButton || followingButton).focus());
    });
  }

  /**
   * Creates an event. label (text, or a function of the new event) is the
   * toast, with Undo; record: false for the undo of a deletion itself.
   */
  async createEvent(fields, { select = true, label = 'Event created', record = true } = {}) {
    const body = this.payload(fields);
    if (fields.rrule) body.rrule = fields.rrule;
    if (!body.calendar_id) body.calendar_id = this.defaultCalendar()?.id;
    if (!body.calendar_id) {
      toast('Create a calendar first', { type: 'error' });
      return false;
    }
    const created = await this.run(() => api.events.create(body));
    if (!created) return false;
    prefs.set('lastCalendar', body.calendar_id);
    const e = hydrate(created);
    this.state.events.push(e);
    if (select) this.state.selected = e.key;
    this.render();
    if (select) this.viewEl?.reveal?.(e);
    if (record) {
      const { calendar_id: calendarId, name } = created;
      this.undos.push({
        label: typeof label === 'function' ? label(e) : label,
        undo: async () => {
          const ok = await this.run(async () => {
            await api.events.remove(calendarId, this.liveName(calendarId, name), { scope: 'all' });
            return true;
          });
          if (!ok) return false;
          await this.reload({ force: true });
          return true;
        },
      });
    }
    this.reload({ force: true });
    return e;
  }

  /** Saves the editor's fields; asks the scope for recurring events. */
  async saveEvent(e, fields) {
    let scope = 'all';
    if (e.recurring) {
      // A new rule or another calendar is for a series: from here or all.
      const occurrence = !fields.rruleChanged && fields.calendar_id === e.calendar_id;
      scope = await this.chooseScope('Change', { occurrence });
      if (!scope) return false;
    }
    const body = { ...this.payload(fields), scope, recurrence_id: e.recurrence_id || '' };
    if (fields.rruleChanged) body.rrule = fields.rrule;
    const old = { ...e, name: this.liveName(e.calendar_id, e.name) };
    if (fields.rruleChanged) old.restoreRule = e.rrule || '';
    const updated = await this.run(() => api.events.update(e.calendar_id, e.name, body));
    if (!updated) return false;
    // Moved to another calendar: the old one no longer holds it.
    if (fields.calendar_id === e.calendar_id) this.recordEdit('Event saved', old, scope);
    prefs.set('lastCalendar', fields.calendar_id);
    this.state.selected = hydrate(updated).key;
    await this.reload({ force: true });
    return true;
  }

  /** Drop of a drag: moves the event, or copies it with Ctrl. */
  async dropEvent(e, { allDay, start, end }, copy) {
    if (copy) {
      await this.createEvent({ ...e, all_day: allDay, start, end, rrule: '' }, { label: 'Event copied' });
      return;
    }
    let scope = 'all';
    if (e.recurring) {
      scope = await this.chooseScope('Move');
      if (!scope) return;
    }
    const old = { ...e };
    // Optimistic: show the move right away.
    const local = this.eventByKey(e.key);
    if (local) Object.assign(local, hydrate({ ...local, ...wireTimes(allDay, start, end), all_day: allDay }), { key: local.key });
    this.state.selected = e.key;
    this.render();
    const body = { ...this.payload(e, { all_day: allDay, start, end }), scope, recurrence_id: e.recurrence_id || '' };
    const moved = await this.run(() => api.events.update(e.calendar_id, e.name, body));
    if (moved) this.recordEdit('Event moved', old, scope);
    await this.reload({ force: true });
  }

  /** Deletes an event, with Undo for single events. Returns true when done. */
  async deleteEvent(e) {
    if (e.read_only) return false;
    let scope = 'all';
    if (e.recurring) {
      scope = await this.chooseScope('Delete');
      if (!scope) return false;
    }
    const ok = await this.run(async () => {
      await api.events.remove(e.calendar_id, e.name, { scope, recurrenceId: e.recurrence_id || '' });
      return true;
    });
    if (!ok) return false;
    const series = (x) => x.name === e.name && x.calendar_id === e.calendar_id;
    this.state.events = this.state.events.filter((x) => {
      if (scope === 'this') return x.key !== e.key;
      if (scope === 'following') return !series(x) || x.start < e.start;
      return !series(x);
    });
    if (this.state.selected === e.key) this.state.selected = null;
    this.render();
    const label = { this: 'Occurrence deleted', following: 'This and the following events deleted' }[scope] || 'Event deleted';
    if (e.recurring) toast(label); // a series and its exceptions: not kept
    else {
      this.undos.push({
        label,
        undo: async () => {
          const back = await this.createEvent({ ...e, rrule: '' }, { select: false, record: false });
          if (!back) return false;
          this.renamed.set(`${e.calendar_id}/${this.liveName(e.calendar_id, e.name)}`, back.name);
          return true;
        },
      });
    }
    this.reload({ force: true });
    return true;
  }

  async duplicate(e) {
    await this.createEvent({ ...e, rrule: '' }, { label: 'Event duplicated' });
  }

  copySelected() {
    const e = this.selectedEvent();
    if (!e) return;
    this.state.clipboard = e;
    toast(`Copied “${e.title || '(No title)'}”: p pastes it on the focused day`);
  }

  /** p: pastes the copied event on the focused day, at the same time. */
  async paste() {
    const c = this.state.clipboard;
    if (!c) {
      toast('Nothing to paste: copy an event with y first');
      return;
    }
    const day = this.state.anchor;
    let start;
    let end;
    if (c.all_day) {
      start = parseISO(day);
      end = parseISO(addDays(day, Math.round((c.end - c.start) / 86400000)));
    } else {
      start = parseISO(day);
      start.setHours(c.start.getHours(), c.start.getMinutes(), 0, 0);
      end = new Date(start.getTime() + (c.end - c.start));
    }
    const target = this.calendarOf(c.calendar_id)?.source_url ? this.defaultCalendar()?.id : c.calendar_id;
    await this.createEvent({ ...c, calendar_id: target, start, end, rrule: '' }, { label: 'Event pasted' });
  }

  /**
   * Keyboard moves (Shift+J/K/H/L, +/-): shown at once, saved in order. A
   * recurring event only moves this occurrence.
   */
  nudge({ minutes = 0, days = 0, resize = 0 }) {
    const e = this.selectedEvent();
    if (!e || e.read_only) return;
    let start = new Date(e.start);
    let end = new Date(e.end);
    if (days) {
      start.setDate(start.getDate() + days);
      end.setDate(end.getDate() + days);
    }
    if (minutes && !e.all_day) {
      start = new Date(start.getTime() + minutes * MINUTE);
      end = new Date(end.getTime() + minutes * MINUTE);
    }
    if (resize && !e.all_day) {
      end = new Date(Math.max(start.getTime() + 15 * MINUTE, end.getTime() + resize * MINUTE));
    }
    if (start.getTime() === e.start.getTime() && end.getTime() === e.end.getTime()) return;
    // Each step undoes on its own, without a toast for every key press.
    this.recordEdit(resize ? 'Duration changed' : 'Event moved', { ...e }, e.recurring ? 'this' : 'all', { quiet: true });
    Object.assign(e, hydrate({ ...e, ...wireTimes(e.all_day, start, end) }), { key: e.key });
    if (days && this.state.view !== 'day' && this.days().includes(e.startDay)) this.state.anchor = e.startDay;
    this.render();
    this.viewEl?.reveal?.(e);
    const body = { ...this.payload(e), scope: e.recurring ? 'this' : 'all', recurrence_id: e.recurrence_id || '' };
    clearTimeout(this.nudgeReload);
    this.queue = this.queue
      .then(() => api.events.update(e.calendar_id, e.name, body))
      .catch((err) => toast(err.message, { type: 'error' }))
      .then(() => {
        this.nudgeReload = setTimeout(() => this.reload({ force: true }), 800);
      });
  }

  openEvent(e) {
    this.state.selected = e.key;
    this.render();
    openEditor(this, e);
  }

  openSelected() {
    const e = this.selectedEvent();
    if (e) openEditor(this, e);
  }

  /** a: a new event on the focused day, at the next round hour. */
  newEvent() {
    const day = this.state.anchor;
    const start = parseISO(day);
    const now = new Date();
    start.setHours(day === this.state.today ? Math.min(23, now.getHours() + 1) : 9, 0, 0, 0);
    openEditor(this, { allDay: false, all_day: false, start, end: new Date(start.getTime() + 60 * MINUTE), calendar_id: this.defaultCalendar()?.id }, { isNew: true });
  }

  /** The inline form for an event drawn on the grid. */
  openDraft(draft, anchor, onClose) {
    if (!this.writableCalendars().length) {
      onClose?.();
      toast('Create a calendar first', { type: 'error' });
      return;
    }
    openDraftForm(this, draft, anchor, onClose);
  }

  // -------------------------------------------------------------------------
  // Quick add, search, go to date
  // -------------------------------------------------------------------------

  openQuickAdd() {
    if (!this.writableCalendars().length) return toast('Create a calendar first', { type: 'error' });
    const input = h('input', { class: 'quick-input', placeholder: 'Sport tomorrow 18h-19h30 @Gym', autocomplete: 'off', maxLength: 500 });
    const chips = h('div', { class: 'quick-bar' });
    const calendar = h('select', { class: 'input', title: 'Calendar' },
      this.writableCalendars().map((c) => h('option', { value: c.id, selected: c.id === this.defaultCalendar()?.id }, c.name)));
    const preview = () => {
      const r = parseQuickAdd(input.value, { today: this.state.today });
      chips.replaceChildren(...r.tokens.map((t) => h('span', { class: ['token-chip', t.type] }, t.label)), calendar);
      return r;
    };
    input.addEventListener('input', preview);
    preview();
    const submit = async () => {
      const r = preview();
      if (!r.title) return;
      modal.close();
      const e = await this.createEvent({
        calendar_id: calendar.value, title: r.title, location: r.location, notes: '',
        all_day: r.allDay, start: r.start, end: r.end, rrule: r.rrule,
      }, { label: (e) => `Added on ${dayLabel(e.startDay)}${e.all_day ? '' : ` at ${hhmm(e.start)}`}` });
      if (e && !this.days().includes(e.startDay)) this.setAnchor(e.startDay);
    };
    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        submit();
      }
    });
    // On a phone, Cancel and Add at the bottom (hidden on a desktop: Enter, Escape).
    const modal = openModal({
      className: 'quick-add',
      body: [input, chips],
      footer: [
        h('button', { type: 'button', class: 'button', onclick: () => modal.close() }, 'Cancel'),
        h('button', { type: 'button', class: 'button primary', onclick: submit }, 'Add event'),
      ],
    });
  }

  openSearch() {
    const input = h('input', { class: 'picker-input', placeholder: 'Search events', autocomplete: 'off' });
    const list = h('div', { class: 'picker-list' }, h('div', { class: 'picker-empty' }, 'Type to search titles, places and notes'));
    let results = [];
    let active = 0;
    let timer = 0;
    const draw = () => {
      if (!results.length) {
        list.replaceChildren(h('div', { class: 'picker-empty' }, input.value.trim()
          ? ['No upcoming event', h('span', { class: 'key-hint' }, ' · Tab to search past ones too')]
          : 'Type to search titles, places and notes'));
        return;
      }
      list.replaceChildren(...results.map((e, i) => {
        const cal = this.calendarOf(e.calendar_id);
        return h('button', {
          type: 'button',
          class: ['picker-item', i === active && 'active', `cal-${cal?.color || 'pine'}`],
          onclick: () => go(e),
        },
        h('span', { class: 'calendar-dot' }),
        h('span', { class: 'picker-label' }, e.title || '(No title)'),
        h('span', { class: 'picker-meta' }, `${dayLabel(e.startDay)}${e.startDay.slice(0, 4) !== this.state.today.slice(0, 4) ? ` ${e.startDay.slice(0, 4)}` : ''} · ${e.all_day ? 'all day' : hhmm(e.start)}`));
      }));
      list.children[active]?.scrollIntoView({ block: 'nearest' });
    };
    const go = async (e) => {
      modal.close();
      this.state.anchor = e.startDay;
      if (this.state.view === 'month' && !this.days().includes(e.startDay)) this.state.view = 'week';
      await this.reload({ force: true });
      this.select(e.key);
    };
    input.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        const q = input.value.trim();
        results = q ? ((await this.run(() => api.search(q, this.now()))) || []).map(hydrate) : [];
        active = 0;
        draw();
      }, 150);
    });
    input.addEventListener('keydown', (ev) => {
      const down = ev.key === 'ArrowDown' || (ev.ctrlKey && ev.key === 'j');
      const up = ev.key === 'ArrowUp' || (ev.ctrlKey && ev.key === 'k');
      if (down || up) {
        ev.preventDefault();
        if (results.length) active = (active + (down ? 1 : -1) + results.length) % results.length;
        draw();
      } else if (ev.key === 'Enter' && results[active]) {
        ev.preventDefault();
        go(results[active]);
      } else if (ev.key === 'Tab' && !ev.shiftKey) {
        ev.preventDefault();
        advanced();
      }
    });
    const advanced = () => {
      modal.close();
      openAdvancedSearch(this, { query: input.value.trim() });
    };
    const modal = openModal({
      className: 'picker',
      body: [
        h('div', { class: 'picker-search' }, icon('search'), input),
        list,
        h('button', { type: 'button', class: 'picker-footer', onclick: advanced },
          h('span', null, 'Advanced search: past events and filters'), h('kbd', null, 'Tab')),
      ],
    });
  }

  /** Every event with the same title, past ones included. */
  findSameTitle(e) {
    openAdvancedSearch(this, { query: (e.title || '').trim(), exact: true });
  }

  /**
   * g: jumps to a day, typed in words ("15 nov", "next friday", "2027-01-04")
   * or picked in the kit's month calendar, which follows what is typed.
   */
  goToDate() {
    const input = h('input', { class: 'quick-input', placeholder: '15 nov, friday, 2027-01-04', autocomplete: 'off', attrs: { 'aria-label': 'Go to a day' } });
    const hint = h('div', { class: 'quick-bar' });
    const go = (day) => {
      modal.close();
      this.state.selected = null;
      this.setAnchor(day);
    };
    const month = (day) => monthCalendar(day, go, false);
    let calendar = month(this.state.anchor);
    const parse = () => {
      const text = input.value.trim();
      if (!text) return null;
      const r = parseQuickAdd(text, { today: this.state.today });
      return r.title === text ? null : isoDate(r.start);
    };
    input.addEventListener('input', () => {
      const day = parse();
      hint.replaceChildren(day ? h('span', { class: 'token-chip date' }, longDayLabel(day)) : '');
      const next = month(day || this.state.anchor);
      calendar.replaceWith(next);
      calendar = next;
    });
    input.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Enter') return;
      ev.preventDefault();
      const day = parse();
      if (day) go(day);
    });
    const modal = openModal({ className: 'quick-add goto', body: [input, hint, calendar] });
  }

  // -------------------------------------------------------------------------
  // Calendars
  // -------------------------------------------------------------------------

  async toggleCalendar(c) {
    c.hidden = !c.hidden;
    this.render();
    await this.run(() => api.calendars.update(c.id, { hidden: c.hidden }));
  }

  /** Dialog for a new or edited calendar (name, color, feed address). */
  calendarDialog({ title, calendar = null, subscription = false, submitLabel }) {
    return new Promise((resolve) => {
      const name = h('input', { class: 'input', value: calendar?.name || '', placeholder: subscription ? 'School timetable' : 'Personal', maxLength: 100 });
      const url = subscription ? h('input', { class: 'input', value: calendar?.source_url || '', placeholder: 'https://… or webcal://…', autocomplete: 'off' }) : null;
      let color = calendar?.color || COLORS[this.state.calendars.length % COLORS.length];
      const swatches = h('div', { class: 'swatches' });
      const drawSwatches = () => swatches.replaceChildren(...COLORS.map((c) => h('button', {
        type: 'button', class: ['swatch', `cal-${c}`, c === color && 'selected'], title: c,
        onclick: () => { color = c; drawSwatches(); },
      })));
      drawSwatches();
      const error = h('div', { class: 'form-error', hidden: true });
      let answer = null;
      const submit = () => {
        if (url && !url.value.trim()) {
          error.textContent = 'Paste the address of the iCalendar feed';
          error.hidden = false;
          return;
        }
        answer = { name: name.value.trim(), color, url: url?.value.trim() };
        modal.close();
      };
      const modal = openModal({
        title,
        className: 'dialog',
        body: [
          url ? h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Feed address'), url) : null,
          h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Name'), name),
          h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Color'), swatches),
          error,
        ],
        footer: [
          h('button', { type: 'button', class: 'button', onclick: () => modal.close() }, 'Cancel'),
          h('button', { type: 'button', class: 'button primary', onclick: submit }, submitLabel),
        ],
        onClose: () => resolve(answer),
      });
      modal.el.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' && ev.target.tagName === 'INPUT') {
          ev.preventDefault();
          submit();
        }
      });
    });
  }

  async addCalendar(subscription) {
    const answer = await this.calendarDialog({
      title: subscription ? 'Subscribe to a calendar' : 'New calendar',
      subscription,
      submitLabel: subscription ? 'Subscribe' : 'Create',
    });
    if (!answer) return;
    if (subscription) toast('Downloading the calendar…');
    const created = await this.run(() => (subscription
      ? api.calendars.subscribe(answer.name, answer.url, answer.color)
      : api.calendars.create(answer.name || 'Calendar', answer.color)));
    if (!created) return;
    if (created.refresh_error) toast(`Subscribed, but the download failed: ${created.refresh_error}`, { type: 'error' });
    else toast(subscription ? 'Subscribed' : 'Calendar created', { type: 'success' });
    await this.reload({ force: true });
  }

  async editCalendar(c) {
    const answer = await this.calendarDialog({ title: 'Edit calendar', calendar: c, subscription: !!c.source_url, submitLabel: 'Save' });
    if (!answer) return;
    const fields = { name: answer.name || c.name, color: answer.color };
    if (answer.url) fields.url = answer.url;
    const updated = await this.run(() => api.calendars.update(c.id, fields));
    if (updated?.refresh_error && answer.url !== c.source_url) toast(`Saved, but the download failed: ${updated.refresh_error}`, { type: 'error' });
    await this.reload({ force: true });
  }

  async refreshCalendar(c) {
    const updated = await this.run(() => api.calendars.refresh(c.id));
    if (!updated) return;
    if (updated.refresh_error) toast(`Refresh failed: ${updated.refresh_error}`, { type: 'error' });
    else toast('Calendar refreshed', { type: 'success' });
    await this.reload({ force: true });
  }

  exportCalendar(c) {
    const link = h('a', { href: api.calendars.exportURL(c.id), download: `${c.name}.ics` });
    document.body.append(link);
    link.click();
    link.remove();
  }

  importCalendar(c) {
    const input = h('input', { type: 'file', accept: '.ics,text/calendar' });
    input.addEventListener('change', async () => {
      const file = input.files[0];
      if (!file) return;
      const result = await this.run(() => api.calendars.importFile(c.id, file));
      if (!result) return;
      toast(`${result.imported} event${result.imported === 1 ? '' : 's'} imported${result.skipped ? `, ${result.skipped} skipped` : ''}`, { type: 'success' });
      await this.reload({ force: true });
    });
    input.click();
  }

  async deleteCalendar(c) {
    const sub = !!c.source_url;
    const ok = await confirmDialog(sub ? 'Unsubscribe' : 'Delete calendar',
      sub ? `Remove “${c.name}” and its events from this app? The feed itself is not affected.`
        : `Delete “${c.name}” and all its events? This cannot be undone. Export it first to keep a copy.`,
      { okText: sub ? 'Unsubscribe' : 'Delete' });
    if (!ok) return;
    await this.run(() => api.calendars.remove(c.id));
    await this.reload({ force: true });
  }

  // -------------------------------------------------------------------------
  // Connect other apps (CalDAV)
  // -------------------------------------------------------------------------

  /** A read-only field with a copy button. */
  copyField(value) {
    const input = h('input', { class: 'input', value, readOnly: true });
    return h('div', { class: 'copy-field' }, input, h('button', {
      type: 'button', class: 'icon-button', title: 'Copy',
      onclick: async () => {
        try {
          await navigator.clipboard.writeText(value);
          toast('Copied', { type: 'success' });
        } catch {
          input.select();
        }
      },
    }, icon('copy')));
  }

  /**
   * The secret address of a calendar: a read-only .ics feed for apps that
   * subscribe to a URL but cannot log in to CalDAV (Google Calendar, Outlook).
   */
  shareCalendar(c) {
    const body = h('div', { class: 'connect-steps' });
    const change = async (publish) => {
      const updated = await this.run(() => (publish ? api.calendars.publish(c.id) : api.calendars.unpublish(c.id)));
      if (!updated) return;
      c = updated;
      render();
      this.reload({ force: true });
    };
    const render = () => {
      const intro = h('p', null, 'For apps that can subscribe to an address but cannot log in, such as Google Calendar or Outlook. They only read it, and refresh it on their own schedule (Google: every few hours). To edit from another app, use “Connect a calendar app” instead.');
      if (!c.feed_token) {
        body.replaceChildren(intro,
          h('p', null, 'Anyone who knows the address can read this calendar.'),
          h('div', null, h('button', { type: 'button', class: 'button primary', onclick: () => change(true) }, 'Create the address')));
        return;
      }
      const address = `${location.origin}/ics/${c.feed_token}.ics`;
      body.replaceChildren(intro,
        h('div', { class: 'field' }, h('span', { class: 'field-label' }, `Secret address of “${c.name}”`), this.copyField(address)),
        h('p', null, h('strong', null, 'Google Calendar: '), 'calendar.google.com › Other calendars › + › From URL, paste the address. (Importing the .ics file instead makes a one-time copy that never updates.)'),
        h('p', null, 'Keep it private: anyone who knows it can read this calendar. If it leaks, make a new one: the old one stops working.'),
        h('div', { class: 'share-actions' },
          h('button', { type: 'button', class: 'button', onclick: () => change(true) }, 'New address'),
          h('button', { type: 'button', class: 'button ghost danger-text', onclick: () => change(false) }, 'Stop sharing')));
    };
    render();
    openModal({ title: 'Secret address', className: 'dialog', body, autofocus: false });
  }

  async openConnect() {
    const info = await this.run(() => api.info());
    if (!info) return;
    const host = info.server.replace(/^https?:\/\//, '').replace(/\/$/, '');
    openModal({
      title: 'Connect a calendar app',
      className: 'dialog',
      body: h('div', { class: 'connect-steps' },
        h('p', null, 'Your calendars are served over CalDAV: phone and desktop apps read and edit them live, and changes show up everywhere.'),
        h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Server'), this.copyField(host)),
        h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'CalDAV address'), this.copyField(info.caldav_url)),
        h('p', null, h('strong', null, 'iPhone / iPad: '), 'Settings › Apps › Calendar › Calendar Accounts › Add Account › Other › Add CalDAV Account. Server: the address above, user name: anything, password: your Calendar password.'),
        h('p', null, h('strong', null, 'macOS: '), 'Calendar › Settings › Accounts › + › Other CalDAV Account, type “Manual”, same details.'),
        h('p', null, h('strong', null, 'Android: '), 'DAVx⁵ › Login with URL and user name, with the CalDAV address.'),
        h('p', null, h('strong', null, 'Thunderbird: '), 'New calendar › On the network, with the CalDAV address.'),
        h('p', null, h('strong', null, 'Google Calendar, Outlook: '), 'they cannot log in to CalDAV. Give them a read-only secret address instead: calendar menu (⋯) › Secret address.'),
        this.lockScreen.status.no_auth ? h('p', { class: 'form-error' }, 'This instance has no password: set one before exposing it to the internet.') : null),
    });
  }

  // -------------------------------------------------------------------------
  // Help
  // -------------------------------------------------------------------------

  openHelp() {
    if (topModal()?.el.classList.contains('help')) return topModal().close();
    openHelp('Keyboard shortcuts', this.keyTable());
  }

  // -------------------------------------------------------------------------
  // Authentication
  // -------------------------------------------------------------------------

  showLogin() {
    closePopover();
    this.lockScreen.showLogin();
  }

  async afterLogin() {
    document.getElementById('auth-menu').hidden = this.lockScreen.status.no_auth;
    await this.loadAll();
  }

  showFatal(err) {
    const retry = h('button', { type: 'button', class: 'button primary', onclick: () => { modal.close(); this.boot(); } }, 'Retry');
    const modal = openModal({
      title: 'Calendar is unavailable',
      className: 'dialog',
      dismissible: false,
      body: h('p', { class: 'dialog-message' }, err.message),
      footer: retry,
    });
  }

  // -------------------------------------------------------------------------
  // Static chrome (header, sidebar, status bar)
  // -------------------------------------------------------------------------

  // Phones: a tab bar (Days, Week, Month, Calendars) instead of the drawer
  // and the view switch; the sidebar is the Calendars page. A swipe across
  // the view moves by one period.

  selectTab(id) {
    if (id === 'calendars') {
      document.body.classList.add('show-calendars');
      this.renderTabs();
      return;
    }
    const was = document.body.classList.contains('show-calendars');
    document.body.classList.remove('show-calendars');
    if (id !== this.state.view) this.setView(id);
    else if (was) this.renderTabs();
    else this.goToday();
  }

  renderTabs() {
    this.tabs?.setActive(document.body.classList.contains('show-calendars') ? 'calendars' : this.state.view);
  }

  /** The + adds a calendar on the Calendars page, an event elsewhere. */
  fabMenu() {
    if (!document.body.classList.contains('show-calendars')) return this.openQuickAdd();
    openMenu($('fab'), [
      { label: 'New calendar', icon: 'calendar', run: () => this.addCalendar(false) },
      { label: 'Subscribe to a feed (.ics)', icon: 'link', run: () => this.addCalendar(true) },
    ], { title: 'Add' });
  }

  /** Follows a horizontal swipe across the view, then moves by one period. */
  bindPeriodSwipe() {
    const view = $('view');
    let start = null;
    const slide = (x, animate) => {
      view.style.transition = animate ? 'transform 0.18s ease-out, opacity 0.18s' : 'none';
      view.style.transform = x ? `translateX(${x}px)` : '';
      view.style.opacity = x ? String(1 - Math.min(0.5, Math.abs(x) / view.clientWidth)) : '';
    };
    view.addEventListener('touchstart', (e) => {
      const t = e.touches[0];
      // Not from the left edge (the back swipe of pages), not with two fingers.
      start = !isMobile() || e.touches.length !== 1 || t.clientX < 28 ? null : { x: t.clientX, y: t.clientY, dx: 0, horizontal: null };
    }, { passive: true });
    view.addEventListener('touchmove', (e) => {
      if (!start) return;
      // A long press drags an event (kit pointer): no paging then.
      if (document.body.classList.contains('is-dragging')) {
        start = null;
        slide(0, true);
        return;
      }
      const t = e.touches[0];
      const dx = t.clientX - start.x;
      const dy = t.clientY - start.y;
      if (start.horizontal === null) {
        if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
        start.horizontal = Math.abs(dx) > Math.abs(dy) * 1.5;
      }
      if (!start.horizontal) {
        start = null;
        return;
      }
      start.dx = dx;
      slide(dx, false);
    }, { passive: true });
    const end = () => {
      if (!start?.horizontal) {
        start = null;
        return;
      }
      const { dx } = start;
      start = null;
      if (Math.abs(dx) < Math.min(80, view.clientWidth * 0.2)) {
        slide(0, true);
        return;
      }
      const direction = dx < 0 ? 1 : -1;
      slide(-direction * view.clientWidth * 0.4, true);
      setTimeout(() => {
        this.shift(direction);
        slide(direction * view.clientWidth * 0.25, false);
        requestAnimationFrame(() => slide(0, true));
      }, 120);
    };
    view.addEventListener('touchend', end);
    view.addEventListener('touchcancel', () => {
      start = null;
      slide(0, true);
    });
  }

  bindChrome() {
    const setIcon = (id, name) => $(id).prepend(icon(name));
    setIcon('settings-menu', 'more');
    setIcon('add-calendar', 'plus');
    setIcon('search-button', 'search');
    setIcon('prev-button', 'chevronLeft');
    setIcon('next-button', 'chevronRight');
    setIcon('fab', 'plus');
    $('connect-button').append(icon('phone'), h('span', null, 'Connect a calendar app'));

    $('search-button').addEventListener('click', () => this.openSearch());
    this.tabs = tabBar($('tabbar'), [
      { id: 'day', label: 'Days', icon: 'days' },
      { id: 'week', label: 'Week', icon: 'week' },
      { id: 'month', label: 'Month', icon: 'calendar' },
      { id: 'calendars', label: 'Calendars', icon: 'calendars' },
    ], { onSelect: (id) => this.selectTab(id) });
    this.renderTabs();
    this.bindPeriodSwipe();
    $('prev-button').addEventListener('click', () => this.shift(-1));
    $('next-button').addEventListener('click', () => this.shift(1));
    $('today-button').addEventListener('click', () => this.goToday());
    for (const b of $('view-switch').querySelectorAll('button')) {
      b.addEventListener('click', () => this.setView(b.dataset.view));
    }
    $('add-calendar').addEventListener('click', () => openMenu($('add-calendar'), [
      { label: 'New calendar', icon: 'calendar', run: () => this.addCalendar(false) },
      { label: 'Subscribe to a feed (.ics)', icon: 'link', run: () => this.addCalendar(true) },
    ], { title: 'Add' }));
    $('settings-menu').addEventListener('click', () => openMenu($('settings-menu'), [
      { label: 'Connect a calendar app', icon: 'phone', run: () => this.openConnect() },
      { label: 'Keyboard shortcuts', icon: 'search', hint: '?', run: () => this.openHelp() },
    ], { title: 'Settings' }));
    const lock = $('auth-menu');
    lock.append(icon('lock'));
    lock.addEventListener('click', () => this.lockScreen.menu(lock));
    $('connect-button').addEventListener('click', () => this.openConnect());
    $('fab').addEventListener('click', () => this.fabMenu());
    $('status-help').addEventListener('click', () => this.openHelp());
  }
}

const app = new App();
window.addEventListener('DOMContentLoaded', () => app.start());

