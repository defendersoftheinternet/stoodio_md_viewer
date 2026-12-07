// GitHub-style alert callouts:
//
//   > [!NOTE]
//   > Useful information.
//
// The document is left untouched (it round-trips as plain blockquotes); this
// plugin only decorates matching blockquotes, hides the [!TYPE] marker unless
// the cursor is on it, and adds a titled header.
import { $prose } from '@milkdown/utils';
import { remarkStringifyOptionsCtx } from '@milkdown/core';
import { Plugin, PluginKey } from '@milkdown/prose/state';
import { Decoration, DecorationSet } from '@milkdown/prose/view';

export const CALLOUT_TYPES = {
  note: 'Note',
  tip: 'Tip',
  important: 'Important',
  warning: 'Warning',
  caution: 'Caution'
};

// Matches the marker plus the whitespace/newline that separates it from the body
export const CALLOUT_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*\n?/i;

const ICONS = {
  note: '<circle cx="8" cy="8" r="6.25"/><path d="M8 7.25v4"/><circle cx="8" cy="4.9" r=".5" fill="currentColor"/>',
  tip: '<path d="M5.75 12.5h4.5M6.5 14.5h3M8 1.75a4.5 4.5 0 0 0-2.6 8.17c.4.3.6.74.6 1.2v.38h4v-.38c0-.46.2-.9.6-1.2A4.5 4.5 0 0 0 8 1.75Z"/>',
  important: '<path d="M2.25 3.25a1.5 1.5 0 0 1 1.5-1.5h8.5a1.5 1.5 0 0 1 1.5 1.5v6.5a1.5 1.5 0 0 1-1.5 1.5H7l-3 2.5v-2.5h-.25a1.5 1.5 0 0 1-1.5-1.5Z"/><path d="M8 4.5v2.75"/><circle cx="8" cy="9.1" r=".5" fill="currentColor"/>',
  warning: '<path d="M7.13 2.3a1 1 0 0 1 1.74 0l5.6 9.95a1 1 0 0 1-.87 1.5H2.4a1 1 0 0 1-.87-1.5Z"/><path d="M8 6v3.25"/><circle cx="8" cy="11.25" r=".5" fill="currentColor"/>',
  caution: '<path d="M5.4 1.75h5.2l3.65 3.65v5.2l-3.65 3.65H5.4L1.75 10.6V5.4Z"/><path d="M8 4.75v3.75"/><circle cx="8" cy="10.75" r=".5" fill="currentColor"/>'
};

function titleWidget(type) {
  return () => {
    const el = document.createElement('span');
    el.className = 'callout-title';
    el.contentEditable = 'false';
    el.innerHTML = `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[type]}</svg><span>${CALLOUT_TYPES[type]}</span>`;
    return el;
  };
}

function buildDecorations(state) {
  const { doc, selection } = state;
  const decorations = [];

  doc.descendants((node, pos) => {
    if (node.type.name !== 'blockquote') return true;

    const first = node.firstChild;
    const firstInline = first?.firstChild;
    if (!first?.isTextblock || !firstInline?.isText) return true;

    const match = CALLOUT_RE.exec(firstInline.text);
    if (!match) return true;

    const type = match[1].toLowerCase();
    const start = pos + 2; // blockquote open + paragraph open
    let end = start + match[0].length;
    // A hard break right after the marker would leave a blank first line
    if (!/\n$/.test(match[0]) && doc.nodeAt(end)?.type.name === 'hardbreak') end += 1;

    const editingMarker = selection.from <= end && selection.to >= start;

    decorations.push(
      Decoration.node(pos, pos + node.nodeSize, { class: `callout callout-${type}` }),
      Decoration.widget(start, titleWidget(type), {
        side: -1,
        key: `callout-${type}`,
        ignoreSelection: true
      }),
      Decoration.inline(start, end, {
        class: editingMarker ? 'callout-marker callout-marker-editing' : 'callout-marker'
      })
    );
    return true;
  });

  return DecorationSet.create(doc, decorations);
}

const calloutKey = new PluginKey('stoodio-callouts');

export const calloutPlugin = $prose(() => new Plugin({
  key: calloutKey,
  state: {
    init: (_, state) => buildDecorations(state),
    apply: (tr, value, _old, state) =>
      tr.docChanged || tr.selectionSet ? buildDecorations(state) : value
  },
  props: {
    decorations: (state) => calloutKey.getState(state)
  }
}));

/**
 * Milkdown escapes "[" when serializing, which would save `> [!NOTE]` as
 * `> \[!NOTE]` and break the alert on GitHub. Keep the marker literal when it
 * opens a paragraph inside a blockquote.
 */
export function calloutSerializerConfig(ctx) {
  ctx.update(remarkStringifyOptionsCtx, (prev) => {
    const baseText = prev.handlers?.text;
    return {
      ...prev,
      handlers: {
        ...prev.handlers,
        text: (node, parent, state, info) => {
          const out = baseText ? baseText(node, parent, state, info) : state.safe(node.value, info);
          if (parent?.type === 'paragraph' && parent.children?.[0] === node && state.stack.includes('blockquote')) {
            return out.replace(/^\\\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/i, '[!$1]');
          }
          return out;
        }
      }
    };
  });
}
