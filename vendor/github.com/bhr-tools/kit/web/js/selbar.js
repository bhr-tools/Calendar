// The bar of group actions shown at the bottom while rows are selected (with
// select.js), as GetDone's: "3 selected", the actions, a close button that
// clears the selection. In select mode (phones: a tap selects instead of
// opening) it shows even with nothing selected, with the actions disabled.
// body.selecting is set while it shows. Styles: css/overlay.css.

import { h, icon } from './dom.js';

/**
 * actions: [{ label, run(button), hint?, icon?, danger? }]; onClear() clears
 * the selection (and leaves select mode). Returns { el, update(count, { selecting, prompt }) }.
 */
export function selectionBar({ actions, onClear, noun = 'selected' }) {
  const count = h('span', { class: 'selection-count' });
  const buttons = actions.map((a) => h('button', {
    type: 'button', class: ['selection-action', a.danger && 'danger'], title: a.hint ? `${a.label} (${a.hint})` : a.label,
    attrs: { 'aria-label': a.label }, onclick: (e) => a.run(e.currentTarget),
  }, a.icon ? icon(a.icon) : null, h('span', { class: 'selection-label' }, a.label)));
  const el = h('div', { class: 'selection-bar', hidden: true, attrs: { role: 'toolbar', 'aria-label': 'Selection' } },
    count, h('div', { class: 'selection-actions' }, buttons),
    h('button', { type: 'button', class: 'icon-button selection-close', title: 'Clear the selection (Esc)', attrs: { 'aria-label': 'Clear the selection' }, onclick: () => onClear() }, icon('close')));
  document.body.append(el);
  return {
    el,
    update(n, { selecting = false, prompt = 'Tap rows to select' } = {}) {
      const shown = n > 0 || selecting;
      el.hidden = !shown;
      document.body.classList.toggle('selecting', shown);
      count.textContent = n ? `${n} ${noun}` : prompt;
      for (const b of buttons) b.disabled = !n;
    },
    destroy() { el.remove(); document.body.classList.remove('selecting'); },
  };
}
