// Suggestions under a text field: typing (or a click) opens a panel of the existing values
// that match (the prefix ones first), so that a value is reused instead of
// typed again under a variant (Focus's projects, the CV's types). The field
// stays free: a new value is kept as typed. Arrows move, Enter picks, Escape
// or a click elsewhere closes. Styles: css/overlay.css (.kit-suggest).

import { h, clear } from './dom.js';

/** The values containing the query, prefix matches first, then by name. */
export function rankSuggestions(values, query) {
  const q = query.trim().toLowerCase();
  if (!q) return [...values];
  const rank = (v) => (v.toLowerCase().startsWith(q) ? 0 : 1);
  return values.filter((v) => v.toLowerCase().includes(q))
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

/**
 * Wires the panel to `input`.
 *   values()        the existing values (strings)
 *   title(typed)    the panel's header ('Types', 'Matching types'…)
 *   newLabel(typed) the entry of a value not in the list ('New type “x”'); none if omitted
 *   empty           the text of an empty list
 *   onChoose(value) a value was picked (the field already holds it)
 * Returns { open, close, isOpen, destroy }.
 */
export function attachSuggest(input, { values, title = () => '', newLabel = null, empty = 'Nothing yet: type a value', onChoose = () => {} }) {
  const panel = h('div', { class: 'kit-suggest', hidden: true, attrs: { role: 'listbox' } });
  let items = [];
  let active = -1;

  function place() {
    const r = input.getBoundingClientRect();
    const margin = 8;
    panel.style.left = `${r.left}px`;
    panel.style.minWidth = `${Math.min(r.width, 320)}px`;
    const below = window.innerHeight - r.bottom - margin;
    const height = panel.offsetHeight;
    panel.style.top = height > below && r.top - height - 6 > margin ? `${r.top - height - 6}px` : `${r.bottom + 6}px`;
  }

  function highlight(i) {
    active = i;
    panel.querySelectorAll('.kit-suggest-item').forEach((el, j) => {
      el.classList.toggle('active', j === i);
      if (j === i) el.scrollIntoView({ block: 'nearest' });
    });
  }

  function close() {
    if (panel.hidden) return;
    panel.hidden = true;
    panel.remove();
    active = -1;
  }

  function choose(i) {
    const entry = items[i];
    if (!entry) return;
    close();
    if (input.value !== entry.value) {
      input.value = entry.value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    onChoose(entry.value);
  }

  function open() {
    const typed = input.value.trim();
    const all = values();
    items = rankSuggestions(all, typed).map((v) => ({ value: v }));
    const known = all.some((v) => v.toLowerCase() === typed.toLowerCase());
    if (typed && newLabel && !known) items.push({ value: typed, label: newLabel(typed), isNew: true });
    if (!items.length && !typed) { close(); return; }
    clear(panel,
      h('div', { class: 'kit-suggest-header' }, title(typed)),
      items.length ? null : h('div', { class: 'kit-suggest-empty' }, empty),
      ...items.map((entry, i) => h('button', {
        type: 'button',
        class: ['kit-suggest-item', entry.isNew && 'new', entry.value === typed && 'current'],
        tabIndex: -1,
        attrs: { role: 'option' },
        // The focus stays in the field: the choice happens on click.
        onpointerdown: (e) => e.preventDefault(),
        onclick: () => choose(i),
      }, h('span', {}, entry.label || entry.value))));
    if (panel.hidden) { panel.hidden = false; document.body.append(panel); }
    place();
    highlight(typed && items.length && !items[0].isNew ? 0 : -1);
  }

  const onInput = (e) => { if (e.isTrusted !== false) open(); };
  const onClick = () => { if (panel.hidden) open(); };
  const onBlur = () => setTimeout(close, 0);
  const onKey = (e) => {
    const isOpen = !panel.hidden;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!isOpen) open();
      else if (items.length) highlight((active + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length);
    } else if (e.key === 'Enter' && isOpen && active >= 0) {
      e.preventDefault(); // pick, without submitting the dialog
      e.stopImmediatePropagation();
      choose(active);
    } else if (e.key === 'Escape' && isOpen) {
      e.preventDefault(); // close the panel, not the dialog or the view
      e.stopImmediatePropagation();
      close();
    } else if (e.key === 'Tab') close();
  };
  const onScroll = (e) => { if (!panel.hidden && !panel.contains(e.target)) place(); };
  input.addEventListener('input', onInput);
  input.addEventListener('click', onClick);
  input.addEventListener('blur', onBlur);
  input.addEventListener('keydown', onKey, true); // before the field's own Enter (a dialog's submit)
  window.addEventListener('scroll', onScroll, true);
  window.addEventListener('resize', close);
  input.setAttribute('autocomplete', 'off');

  return {
    open, close,
    isOpen: () => !panel.hidden,
    destroy() {
      close();
      input.removeEventListener('input', onInput);
      input.removeEventListener('click', onClick);
      input.removeEventListener('blur', onBlur);
      input.removeEventListener('keydown', onKey, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', close);
    },
  };
}
