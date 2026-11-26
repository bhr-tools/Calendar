// Calendar's key table, run by the kit (keys.js): Escape, dialogs and fields
// first, then these bindings. The ? help is built from it.

import { initKeys as kitKeys } from '/kit/js/keys.js';
import { SNAP } from './views/grid.js';

export function initKeys(app) {
  const remove = () => {
    const ev = app.selectedEvent();
    if (ev) app.deleteEvent(ev);
  };
  // Pairs are one line of the help, run by their hidden halves.
  const table = () => [
    { keys: ['h', 'l'], label: 'Previous / next period', group: 'Navigation' },
    { keys: ['h', 'ArrowLeft'], hidden: true, run: () => app.shift(-1) },
    { keys: ['l', 'ArrowRight'], hidden: true, run: () => app.shift(1) },
    { keys: ['t'], label: 'Today', group: 'Navigation', run: () => app.goToday() },
    { keys: ['d', 'w', 'm'], label: '3 days / week / month view', group: 'Navigation' },
    { keys: ['d'], hidden: true, run: () => app.setView('day') },
    { keys: ['w'], hidden: true, run: () => app.setView('week') },
    { keys: ['m'], hidden: true, run: () => app.setView('month') },
    { keys: ['g'], label: 'Go to a date', group: 'Navigation', run: () => app.goToDate() },
    { keys: ['j', 'k'], label: 'Next / previous event', group: 'Navigation' },
    { keys: ['j', 'ArrowDown'], hidden: true, run: () => app.moveSelection(1) },
    { keys: ['k', 'ArrowUp'], hidden: true, run: () => app.moveSelection(-1) },
    { keys: ['/'], label: 'Search', group: 'Navigation', run: () => app.openSearch() },
    { keys: ['Tab'], label: 'Advanced search (in the search)', group: 'Navigation' },
    { keys: ['Escape'], label: 'Close, leave a field, clear selection', group: 'Navigation', helpKeys: ['Esc'], run: () => app.select(null) },

    { keys: ['Drag'], label: 'Create, move or resize', group: 'Mouse' },
    { keys: ['Ctrl+Drag'], label: 'Copy the event', group: 'Mouse' },

    { keys: ['a'], label: 'New event on the focused day', group: 'Events', run: () => app.newEvent() },
    { keys: ['q'], label: 'Quick add in one line', group: 'Events', run: () => app.openQuickAdd() },
    { keys: ['Enter', 'e'], label: 'Open the selected event', group: 'Events', run: () => app.openSelected() },
    { keys: ['x', 'Delete'], label: 'Delete', group: 'Events', run: remove },
    { keys: ['u'], label: 'Undo', group: 'Events', run: () => app.undos.run() },
    { keys: ['y', 'p'], label: 'Copy / paste on the focused day', group: 'Events' },
    { keys: ['y'], hidden: true, run: () => app.copySelected() },
    { keys: ['p'], hidden: true, run: () => app.paste() },
    { keys: ['J', 'K'], label: 'Move 15 minutes later / earlier', group: 'Events' },
    { keys: ['J'], hidden: true, run: () => app.nudge({ minutes: SNAP }) },
    { keys: ['K'], hidden: true, run: () => app.nudge({ minutes: -SNAP }) },
    { keys: ['L', 'H'], label: 'Move one day later / earlier', group: 'Events' },
    { keys: ['L'], hidden: true, run: () => app.nudge({ days: 1 }) },
    { keys: ['H'], hidden: true, run: () => app.nudge({ days: -1 }) },
    { keys: ['+', '-'], label: 'Lengthen / shorten by 15 minutes', group: 'Events' },
    { keys: ['+', '='], hidden: true, run: () => app.nudge({ resize: SNAP }) },
    { keys: ['-'], hidden: true, run: () => app.nudge({ resize: -SNAP }) },

    { keys: ['C-Enter'], label: 'Save', group: 'Editor' },
  ];
  app.keyTable = table;
  kitKeys({ table, onMode: () => app.renderStatus() });
}
