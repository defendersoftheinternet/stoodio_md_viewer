import { Crepe, CrepeFeature } from '@milkdown/crepe';
import {
  toggleStrongCommand,
  toggleEmphasisCommand,
  toggleInlineCodeCommand,
  toggleLinkCommand,
  wrapInHeadingCommand,
  wrapInBulletListCommand,
  wrapInOrderedListCommand,
  wrapInBlockquoteCommand,
  createCodeBlockCommand,
  insertImageCommand,
  orderedListSchema,
  listItemSchema
} from '@milkdown/preset-commonmark';
import {
  toggleStrikethroughCommand,
  insertTableCommand,
  addColBeforeCommand,
  addColAfterCommand,
  addRowBeforeCommand,
  addRowAfterCommand,
  deleteSelectedCellsCommand
} from '@milkdown/preset-gfm';
import { callCommand, $prose, $markSchema, $command } from '@milkdown/utils';
import { toggleMark } from '@milkdown/prose/commands';
import { editorViewCtx, parserCtx } from '@milkdown/core';
import { Plugin, PluginKey, EditorState } from '@milkdown/prose/state';
import { Decoration, DecorationSet } from '@milkdown/prose/view';
import { DOMSerializer } from '@milkdown/prose/model';
import { EditorView as CodeMirrorView } from '@codemirror/view';
import { stoodioCodeTheme } from './editor/code-theme.js';
import { renderMermaidPreview, getMermaidSvg, prerenderMermaid } from './editor/mermaid-preview.js';
import { calloutPlugin, calloutSerializerConfig, CALLOUT_RE, CALLOUT_TYPES } from './editor/callouts.js';
import '@fontsource/open-sans/latin-400.css';
import '@fontsource/open-sans/latin-600.css';
import '@fontsource/open-sans/latin-700.css';
import '@milkdown/crepe/theme/common/style.css';
import '@milkdown/crepe/theme/frame.css';
import './styles/core.css';
import './styles/themes/index.css';

// Custom plugin to fix ordered list numbering
// This addresses a bug where new list items don't get proper sequential numbers
const fixOrderedListPlugin = $prose((ctx) => {
  return new Plugin({
    key: new PluginKey('STOODIO_FIX_LIST_ORDER'),
    appendTransaction: (transactions, _oldState, newState) => {
      // Skip if no meaningful changes
      if (!transactions.some(tr => tr.docChanged)) return null;

      const orderedListType = orderedListSchema.type(ctx);
      const listItemType = listItemSchema.type(ctx);

      let tr = newState.tr;
      let needDispatch = false;

      // Find all ordered lists and update their item labels
      newState.doc.descendants((node, pos) => {
        if (node.type === orderedListType) {
          let itemIndex = 0;
          node.forEach((child, offset) => {
            if (child.type === listItemType) {
              const expectedLabel = `${itemIndex + 1}.`;
              const itemPos = pos + offset + 1;

              if (child.attrs.label !== expectedLabel || child.attrs.listType !== 'ordered') {
                tr = tr.setNodeMarkup(itemPos, undefined, {
                  ...child.attrs,
                  label: expectedLabel,
                  listType: 'ordered'
                });
                needDispatch = true;
              }
              itemIndex++;
            }
          });
        }
        return true; // Continue traversing
      });

      return needDispatch ? tr.setMeta('addToHistory', false) : null;
    }
  });
});

// Custom underline mark (not standard markdown - uses <u> HTML tags)
const underlineSchema = $markSchema('underline', () => ({
  parseDOM: [
    { tag: 'u' },
    { style: 'text-decoration', getAttrs: (value) => value === 'underline' && null }
  ],
  toDOM: () => ['u', 0],
  parseMarkdown: {
    match: () => false, // No standard markdown for underline
    runner: () => {},
  },
  toMarkdown: {
    match: (mark) => mark.type.name === 'underline',
    runner: () => {
      // Underline mark is stripped in markdown output (text content preserved)
    },
  },
}));

const toggleUnderlineCommand = $command('ToggleUnderline', (ctx) => () =>
  toggleMark(underlineSchema.type(ctx))
);

// Image paste and drag-drop plugin
const clipboardImagePlugin = $prose(() => {
  return new Plugin({
    key: new PluginKey('STOODIO_CLIPBOARD_IMAGE'),
    props: {
      handlePaste(view, event) {
        const items = event.clipboardData?.items;
        if (!items) return false;

        for (const item of items) {
          if (item.type.startsWith('image/')) {
            event.preventDefault();
            const file = item.getAsFile();
            if (!file) continue;

            (async () => {
              try {
                const buffer = await file.arrayBuffer();
                if (!window.electronAPI?.saveImage) return;
                const result = await window.electronAPI.saveImage({
                  buffer: Array.from(new Uint8Array(buffer)),
                  fileName: `paste-${Date.now()}.png`
                });
                const imageType = view.state.schema.nodes.image;
                if (imageType) {
                  const node = imageType.create({ src: result.src, alt: '' });
                  view.dispatch(view.state.tr.replaceSelectionWith(node));
                }
              } catch (err) {
                console.error('Failed to paste image:', err);
              }
            })();
            return true;
          }
        }
        return false;
      },
      handleDrop(view, event) {
        const files = event.dataTransfer?.files;
        if (!files || files.length === 0) return false;

        const imageFile = Array.from(files).find(f => f.type.startsWith('image/'));
        if (!imageFile) return false;

        event.preventDefault();
        (async () => {
          try {
            const buffer = await imageFile.arrayBuffer();
            if (!window.electronAPI?.saveImage) return;
            const result = await window.electronAPI.saveImage({
              buffer: Array.from(new Uint8Array(buffer)),
              fileName: imageFile.name || `drop-${Date.now()}.png`
            });
            const pos = view.posAtCoords({ left: event.clientX, top: event.clientY });
            if (pos) {
              const imageType = view.state.schema.nodes.image;
              if (imageType) {
                const node = imageType.create({ src: result.src, alt: '' });
                view.dispatch(view.state.tr.insert(pos.pos, node));
              }
            }
          } catch (err) {
            console.error('Failed to drop image:', err);
          }
        })();
        return true;
      }
    }
  });
});

// Find & Replace plugin. Search state lives in the editor state and
// highlights are decorations, so ProseMirror's document model stays in
// sync and replacements go through transactions (making them undoable).
const findPluginKey = new PluginKey('STOODIO_FIND');
const emptyFindState = { query: '', matchCase: false, matches: [], index: -1 };

function escapeRegExp(string) {
  return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function computeFindMatches(doc, query, matchCase) {
  if (!query) return [];
  const matches = [];
  const regex = new RegExp(escapeRegExp(query), matchCase ? 'g' : 'gi');

  doc.descendants((node, pos) => {
    if (!node.isText) return true;
    let match;
    regex.lastIndex = 0;
    while ((match = regex.exec(node.text)) !== null) {
      matches.push({ from: pos + match.index, to: pos + match.index + match[0].length });
      if (match.index === regex.lastIndex) regex.lastIndex++;
    }
    return true;
  });

  return matches;
}

const findHighlightPlugin = $prose(() => new Plugin({
  key: findPluginKey,
  state: {
    init: () => emptyFindState,
    apply(tr, value, _oldState, newState) {
      const meta = tr.getMeta(findPluginKey);

      if (meta?.type === 'clear') {
        return emptyFindState;
      }

      if (meta?.type === 'search') {
        const matches = computeFindMatches(newState.doc, meta.query, meta.matchCase);
        return {
          query: meta.query,
          matchCase: meta.matchCase,
          matches,
          index: matches.length ? 0 : -1
        };
      }

      if (meta?.type === 'step' && value.matches.length) {
        const index = (value.index + meta.dir + value.matches.length) % value.matches.length;
        return { ...value, index };
      }

      // A replace transaction: recompute and land on the next match
      // after the replacement, so repeated Replace walks forward.
      if (meta?.type === 'replaced' && value.query) {
        const matches = computeFindMatches(newState.doc, value.query, value.matchCase);
        let index = matches.findIndex(m => m.from >= meta.pos);
        if (index === -1) index = matches.length ? 0 : -1;
        return { ...value, matches, index };
      }

      // Any other edit while a search is active: keep results fresh
      if (tr.docChanged && value.query) {
        const matches = computeFindMatches(newState.doc, value.query, value.matchCase);
        const index = matches.length
          ? Math.min(Math.max(value.index, 0), matches.length - 1)
          : -1;
        return { ...value, matches, index };
      }

      return value;
    }
  },
  props: {
    decorations(state) {
      const { matches, index } = findPluginKey.getState(state);
      if (!matches.length) return null;
      return DecorationSet.create(state.doc, matches.map((m, i) =>
        Decoration.inline(m.from, m.to, {
          class: i === index ? 'find-highlight-current' : 'find-highlight'
        })
      ));
    }
  }
}));

// Focus + Typewriter writing modes
let focusModeEnabled = false;
let typewriterModeEnabled = false;
let typewriterScrollRaf = null;
const writingModesPluginKey = new PluginKey('STOODIO_WRITING_MODES');

function scrollCursorToCenter(view) {
  if (!typewriterModeEnabled || isSourceMode || !view) return;

  const container = document.querySelector('.editor-container');
  if (!container) return;

  let coords;
  try {
    coords = view.coordsAtPos(view.state.selection.head);
  } catch {
    return;
  }
  if (!coords) return;

  const containerRect = container.getBoundingClientRect();
  const cursorMid = (coords.top + coords.bottom) / 2;
  const targetMid = containerRect.top + containerRect.height / 2;
  const delta = cursorMid - targetMid;
  if (Math.abs(delta) < 1) return;
  container.scrollTop += delta;
}

function scheduleTypewriterScroll(view) {
  if (!typewriterModeEnabled) return;
  if (typewriterScrollRaf) cancelAnimationFrame(typewriterScrollRaf);
  typewriterScrollRaf = requestAnimationFrame(() => {
    typewriterScrollRaf = null;
    scrollCursorToCenter(view);
  });
}

function dispatchWritingModeMeta(meta) {
  withEditorView((view) => {
    view.dispatch(view.state.tr.setMeta(writingModesPluginKey, meta));
  });
}

const writingModesPlugin = $prose(() => new Plugin({
  key: writingModesPluginKey,
  state: {
    init: () => ({ focus: focusModeEnabled, typewriter: typewriterModeEnabled }),
    apply(tr, value) {
      const meta = tr.getMeta(writingModesPluginKey);
      if (!meta) return value;
      return {
        focus: typeof meta.focus === 'boolean' ? meta.focus : value.focus,
        typewriter: typeof meta.typewriter === 'boolean' ? meta.typewriter : value.typewriter
      };
    }
  },
  props: {
    decorations(state) {
      const mode = writingModesPluginKey.getState(state);
      if (!mode?.focus) return null;

      const { $from } = state.selection;
      if ($from.depth < 1) return null;

      // Top-level block containing the cursor (paragraph, heading, list, etc.)
      const from = $from.before(1);
      const to = $from.after(1);
      return DecorationSet.create(state.doc, [
        Decoration.node(from, to, { class: 'focus-active' })
      ]);
    }
  },
  view(editorView) {
    scheduleTypewriterScroll(editorView);
    return {
      update(view, prevState) {
        const selectionChanged = !prevState.selection.eq(view.state.selection);
        const docChanged = !prevState.doc.eq(view.state.doc);
        if (selectionChanged || docChanged) {
          scheduleTypewriterScroll(view);
        }
      }
    };
  }
}));

function setFocusModeEnabled(enabled, persistToMain = false) {
  focusModeEnabled = Boolean(enabled);
  document.body.classList.toggle('focus-mode', focusModeEnabled);
  const checkbox = document.getElementById('settings-focus-mode');
  if (checkbox) checkbox.checked = focusModeEnabled;
  dispatchWritingModeMeta({ focus: focusModeEnabled });
  if (persistToMain && window.electronAPI?.setFocusMode) {
    window.electronAPI.setFocusMode(focusModeEnabled);
  }
}

function setTypewriterModeEnabled(enabled, persistToMain = false) {
  typewriterModeEnabled = Boolean(enabled);
  document.body.classList.toggle('typewriter-mode', typewriterModeEnabled);
  const checkbox = document.getElementById('settings-typewriter-mode');
  if (checkbox) checkbox.checked = typewriterModeEnabled;
  dispatchWritingModeMeta({ typewriter: typewriterModeEnabled });
  withEditorView((view) => {
    requestAnimationFrame(() => scheduleTypewriterScroll(view));
  });
  if (persistToMain && window.electronAPI?.setTypewriterMode) {
    window.electronAPI.setTypewriterMode(typewriterModeEnabled);
  }
}

// Welcome document, shown only on the very first launch.
// New documents otherwise start empty (with an editor placeholder).
const welcomeContent = `# Welcome to Stoodio MD

A minimal markdown editor with live preview.

## Features

- **Bold** and *italic* text
- Headings (H1-H6)
- Lists (bullet, numbered, task)
- Code blocks with syntax highlighting
- Links and images
- Tables
- And more...

## Numbered List Example

1. First item
2. Second item
3. Third item

## Getting Started

Start typing to edit this document, or use **File > Open** to open an existing markdown file.

### Keyboard Shortcuts

| Action | Shortcut |
|--------|----------|
| Save | ⌘S |
| Open | ⌘O |
| Bold | ⌘B |
| Italic | ⌘I |
| Heading 1 | ⌘1 |
| Heading 2 | ⌘2 |

---

Happy writing!
`;

let crepe = null;
let currentContent = '';
let isSourceMode = false;
let isPopoverOpen = false;
let currentSidebarTab = 'outline';

// Tab state
let tabs = [];  // Array of { id, path, name, content, isModified, scrollPos }
let activeTabId = null;
let tabIdCounter = 0;

function generateTabId() {
  return `tab-${++tabIdCounter}`;
}

// Get the active tab object
function getActiveTab() {
  return tabs.find(t => t.id === activeTabId);
}

// Create a new tab
function createTab(path = null, content = '', switchTo = true) {
  // Check if file is already open
  if (path) {
    const existingTab = tabs.find(t => t.path === path);
    if (existingTab) {
      if (switchTo) switchTab(existingTab.id);
      return existingTab;
    }
  }

  const name = path ? path.split('/').pop() : 'Untitled';
  const tab = {
    id: generateTabId(),
    path,
    name,
    content,
    isModified: false,
    scrollPos: 0,
    editorState: null // captured ProseMirror state (doc + undo history + cursor)
  };

  tabs.push(tab);

  if (switchTo) {
    switchTab(tab.id);
  } else {
    renderTabs();
  }

  return tab;
}

// Run a callback with the live ProseMirror view; returns its result
function withEditorView(fn) {
  if (!crepe) return null;
  let result = null;
  crepe.editor.action((ctx) => {
    result = fn(ctx.get(editorViewCtx), ctx);
  });
  return result;
}

// Capture the active editor state (document, undo history, selection)
function captureEditorState() {
  return withEditorView((view) => view.state);
}

// Swap a previously captured state back into the live view
function restoreEditorState(state) {
  withEditorView((view) => view.updateState(state));
}

// Create a fresh editor state from markdown (new tab in the same view).
// Returns false if the markdown couldn't be parsed into a document.
function setEditorContent(markdown) {
  const ok = withEditorView((view, ctx) => {
    let doc = null;
    try {
      if (markdown) {
        doc = ctx.get(parserCtx)(markdown);
      }
    } catch (err) {
      console.error('Failed to parse markdown for tab:', err);
      return false;
    }

    // Empty markdown parses to nothing; start from a valid empty doc
    if (!doc) {
      doc = view.state.schema.topNodeType.createAndFill();
    }
    if (!doc) return false;

    // Let appendTransaction plugins (e.g. Crepe's trailing paragraph after a
    // final code block) settle now, outside undo history, so the first
    // keystroke or click doesn't register as an edit to the freshly loaded file.
    const fresh = EditorState.create({ doc, plugins: view.state.plugins });
    const { state } = fresh.applyTransaction(fresh.tr.setMeta('addToHistory', false));
    view.updateState(state);
    return true;
  });
  return ok === true;
}

// Switch to a tab. The editor view persists across switches — each tab
// keeps its own EditorState, so undo history and cursor survive.
async function switchTab(tabId) {
  if (tabId === activeTabId) return;

  // Searching is per-document; close the panel rather than show stale results
  if (isFindPanelOpen) hideFindPanel();

  // Save current tab state
  const currentTab = getActiveTab();
  if (currentTab && crepe) {
    currentTab.content = getMarkdown();
    currentTab.editorState = isSourceMode ? null : captureEditorState();
    const editorEl = document.querySelector('.milkdown .ProseMirror');
    currentTab.scrollPos = editorEl?.scrollTop || 0;
  }

  activeTabId = tabId;
  const newTab = getActiveTab();

  if (newTab) {
    if (!crepe || isSourceMode) {
      // No live editor to swap into (first tab, or leaving source mode):
      // fall back to a full init
      await initEditor(newTab.content);
    } else if (newTab.editorState) {
      restoreEditorState(newTab.editorState);
      updateOutline();
    } else if (setEditorContent(newTab.content)) {
      updateOutline();
    } else {
      // Parse failed — rebuild the editor outright rather than show nothing
      await initEditor(newTab.content);
    }

    // Restore scroll position after a short delay
    setTimeout(() => {
      const editorEl = document.querySelector('.milkdown .ProseMirror');
      if (editorEl) editorEl.scrollTop = newTab.scrollPos;
    }, 50);

    // Update UI (fall back to the tab name so renamed-but-unsaved
    // documents keep their chosen name in the title bar)
    updateFilename(newTab.path || newTab.name);
    renderTabs();
    updateWordCount();

    // Notify main process of active tab change
    if (window.electronAPI?.setActiveTabInfo) {
      window.electronAPI.setActiveTabInfo({
        path: newTab.path,
        name: newTab.name,
        isModified: newTab.isModified
      });
    }
  }
}

// Close a tab
async function closeTab(tabId) {
  const tabIndex = tabs.findIndex(t => t.id === tabId);
  if (tabIndex === -1) return;

  const tab = tabs[tabIndex];
  if (tab.id === activeTabId) {
    tab.content = getMarkdown();
  }

  // Prompt to save if modified
  if (tab.isModified) {
    const shouldClose = await confirmCloseTab(tab);
    if (!shouldClose) return;
  }

  // Remove the tab
  tabs.splice(tabIndex, 1);

  // Handle closing active tab
  if (tabId === activeTabId) {
    if (tabs.length === 0) {
      // Create new untitled tab if closing last tab
      createTab();
    } else {
      // Switch to adjacent tab
      const newIndex = Math.min(tabIndex, tabs.length - 1);
      switchTab(tabs[newIndex].id);
    }
  } else {
    renderTabs();
  }
}

async function confirmCloseAllTabs() {
  const activeTab = getActiveTab();
  if (activeTab) {
    activeTab.content = getMarkdown();
  }

  for (const tab of tabs) {
    if (!tab.isModified) continue;
    const shouldClose = await confirmCloseTab(tab);
    if (!shouldClose) return false;
  }

  return true;
}

// Confirm close for modified tab
async function confirmCloseTab(tab) {
  if (!window.electronAPI?.confirmClose) {
    // Fallback to browser confirm
    return confirm(`Save changes to "${tab.name}" before closing?`);
  }

  const result = await window.electronAPI.confirmClose(tab.name);
  if (result === 'save') {
    return saveTab(tab);
  } else if (result === 'discard') {
    return true;
  }
  return false; // Cancel
}

// Save a specific tab without relying on the main process' active file state.
async function saveTab(tab) {
  if (!tab) return;

  const isActive = tab.id === activeTabId;
  if (isActive) {
    tab.content = getMarkdown();
  }

  if (window.electronAPI?.saveTabContent) {
    const result = await window.electronAPI.saveTabContent({
      path: tab.path,
      content: tab.content,
      defaultName: tab.name,
      isActive
    });

    if (!result?.success) return false;

    tab.isModified = false;
    if (result.path) {
      tab.path = result.path;
      tab.name = result.path.split('/').pop();
    }

    renderTabs();
    if (isActive) {
      updateFilename(tab.path);
      window.electronAPI.setActiveTabInfo?.({
        path: tab.path,
        name: tab.name,
        isModified: false
      });
    }
    return true;
  }

  return false;
}

// Save the active tab
async function saveActiveTab() {
  return saveTab(getActiveTab());
}

// Mark active tab as modified
function markTabModified() {
  const tab = getActiveTab();
  if (tab && !tab.isModified) {
    tab.isModified = true;
    renderTabs();

    if (window.electronAPI?.setActiveTabInfo) {
      window.electronAPI.setActiveTabInfo({
        path: tab.path,
        name: tab.name,
        isModified: true
      });
    }
  }
}

// Mark active tab as saved (not modified)
function markTabSaved(newPath = null) {
  const tab = getActiveTab();
  if (tab) {
    tab.isModified = false;
    if (newPath) {
      tab.path = newPath;
      tab.name = newPath.split('/').pop();
    }
    renderTabs();
    updateFilename(tab.path);

    if (window.electronAPI?.setActiveTabInfo) {
      window.electronAPI.setActiveTabInfo({
        path: tab.path,
        name: tab.name,
        isModified: false
      });
    }
  }
}

// Render the tab bar
function renderTabs() {
  const container = document.getElementById('tabs-container');
  if (!container) return;

  container.innerHTML = tabs.map(tab => `
    <div class="tab ${tab.id === activeTabId ? 'active' : ''} ${tab.isModified ? 'modified' : ''}"
         data-tab-id="${tab.id}">
      <span class="tab-name">${escapeHtml(tab.name)}</span>
      <button class="tab-close" data-tab-id="${tab.id}" title="Close">×</button>
    </div>
  `).join('');

  attachTabListeners();
}

// Attach click listeners to tabs
function attachTabListeners() {
  const container = document.getElementById('tabs-container');
  if (!container) return;

  // Tab click (switch)
  container.querySelectorAll('.tab').forEach(tabEl => {
    tabEl.addEventListener('click', (e) => {
      if (e.target.closest('.tab-close')) return;
      const tabId = tabEl.dataset.tabId;
      switchTab(tabId);
    });
  });

  // Close button click
  container.querySelectorAll('.tab-close').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const tabId = btn.dataset.tabId;
      closeTab(tabId);
    });
  });
}

// Navigate to next tab
function nextTab() {
  if (tabs.length <= 1) return;
  const currentIndex = tabs.findIndex(t => t.id === activeTabId);
  const nextIndex = (currentIndex + 1) % tabs.length;
  switchTab(tabs[nextIndex].id);
}

// Navigate to previous tab
function prevTab() {
  if (tabs.length <= 1) return;
  const currentIndex = tabs.findIndex(t => t.id === activeTabId);
  const prevIndex = (currentIndex - 1 + tabs.length) % tabs.length;
  switchTab(tabs[prevIndex].id);
}

// Find & Replace state (match data itself lives in the find plugin's state)
let isFindPanelOpen = false;

// File tree icons (SVG)
const folderIcon = `<svg class="file-tree-icon folder" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
  <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
</svg>`;

const fileIcon = `<svg class="file-tree-icon markdown" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
  <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
  <polyline points="14 2 14 8 20 8"></polyline>
</svg>`;

const chevronIcon = `<svg class="file-tree-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
  <polyline points="9 18 15 12 9 6"></polyline>
</svg>`;

// Command registry - maps command names to Milkdown actions
const formatCommands = {
  bold: () => callCommand(toggleStrongCommand.key),
  italic: () => callCommand(toggleEmphasisCommand.key),
  underline: () => callCommand(toggleUnderlineCommand.key),
  strike: () => callCommand(toggleStrikethroughCommand.key),
  code: () => callCommand(toggleInlineCodeCommand.key),
  link: () => callCommand(toggleLinkCommand.key)
};

const paragraphCommands = {
  h1: () => callCommand(wrapInHeadingCommand.key, 1),
  h2: () => callCommand(wrapInHeadingCommand.key, 2),
  h3: () => callCommand(wrapInHeadingCommand.key, 3),
  h4: () => callCommand(wrapInHeadingCommand.key, 4),
  h5: () => callCommand(wrapInHeadingCommand.key, 5),
  h6: () => callCommand(wrapInHeadingCommand.key, 6),
  paragraph: () => null, // No direct command available
  bullet: () => callCommand(wrapInBulletListCommand.key),
  ordered: () => callCommand(wrapInOrderedListCommand.key),
  quote: () => callCommand(wrapInBlockquoteCommand.key),
  codeblock: () => callCommand(createCodeBlockCommand.key)
};

const tableCommands = {
  insert: () => callCommand(insertTableCommand.key, { row: 3, col: 3 }),
  addRowBefore: () => callCommand(addRowBeforeCommand.key),
  addRowAfter: () => callCommand(addRowAfterCommand.key),
  addColBefore: () => callCommand(addColBeforeCommand.key),
  addColAfter: () => callCommand(addColAfterCommand.key),
  deleteSelected: () => callCommand(deleteSelectedCellsCommand.key)
};

// ============================================
// Diagrams (mermaid code blocks)
// ============================================

function isMermaidLanguage(language) {
  return (language || '').trim().toLowerCase() === 'mermaid';
}

function collectMermaidSources(doc) {
  const sources = [];
  doc.descendants((node) => {
    if (node.type.name === 'code_block' && isMermaidLanguage(node.attrs.language)) {
      sources.push(node.textContent);
    }
  });
  return sources;
}

// Code block previews only re-render when their text changes, so after a theme
// switch we pre-render diagrams in the new colors, then ask ProseMirror to
// rebuild its node views. No transaction is dispatched, so the document isn't
// marked as modified and undo history is untouched.
let diagramRefreshToken = 0;
async function refreshDiagramsForTheme() {
  if (!crepe) return;
  let view = null;
  crepe.editor.action((ctx) => { view = ctx.get(editorViewCtx); });
  if (!view) return;

  const sources = collectMermaidSources(view.state.doc);
  if (sources.length === 0) return;

  const token = ++diagramRefreshToken;
  await prerenderMermaid(sources);
  if (token !== diagramRefreshToken || view.isDestroyed) return;

  // A changed nodeViews prop forces ProseMirror to redraw the document.
  view.setProps({
    nodeViews: { ...view.props.nodeViews, __stoodioRedraw: () => ({ dom: document.createElement('span') }) }
  });
}

// Clicking a rendered diagram opens its source for editing.
function setupDiagramEditing() {
  const editorEl = document.getElementById('editor');
  if (!editorEl) return;

  editorEl.addEventListener('mousedown', (e) => {
    const preview = e.target.closest('.milkdown-code-block .preview');
    if (!preview) return;
    const block = preview.closest('.milkdown-code-block');
    if (!block?.querySelector('.codemirror-host.hidden')) return;

    e.preventDefault();
    block.classList.add('is-editing');
    const cm = CodeMirrorView.findFromDOM(block.querySelector('.cm-editor'));
    if (cm) {
      cm.focus();
      cm.dispatch({ selection: { anchor: cm.state.doc.length } });
    }
  });

  editorEl.addEventListener('focusout', (e) => {
    const block = e.target.closest?.('.milkdown-code-block.is-editing');
    if (block && !block.contains(e.relatedTarget)) {
      block.classList.remove('is-editing');
    }
  });
}

function isTrailingParagraphOnly(doc, prevDoc) {
  if (!prevDoc || doc.childCount !== prevDoc.childCount + 1) return false;
  const last = doc.lastChild;
  if (last.type.name !== 'paragraph' || last.content.size > 0) return false;
  return doc.content.cut(0, doc.content.size - last.nodeSize).eq(prevDoc.content);
}

// Initialize the editor
async function initEditor(content = '') {
  console.log('Initializing editor...');
  currentContent = content;
  isSourceMode = false;

  try {
    // Destroy existing editor if any
    if (crepe) {
      await crepe.destroy();
      crepe = null;
    }

    // Hide source area and show editor
    const editorEl = document.getElementById('editor');
    const sourceEl = document.getElementById('source-area');
    const toggleBtn = document.getElementById('toggle-source-btn');
    if (editorEl) editorEl.style.display = 'block';
    if (sourceEl) sourceEl.style.display = 'none';
    toggleBtn?.classList.remove('active');

    crepe = new Crepe({
      root: '#editor',
      defaultValue: content,
      featureConfigs: {
        [CrepeFeature.Placeholder]: {
          text: 'Start writing, or type / for commands',
          mode: 'doc'
        },
        [CrepeFeature.CodeMirror]: {
          theme: stoodioCodeTheme,
          // Diagrams show rendered; the source appears while you edit it
          previewOnlyByDefault: true,
          previewLabel: 'Preview',
          renderPreview: (language, content, apply) =>
            isMermaidLanguage(language) ? renderMermaidPreview(content, apply) : null
        }
      }
    });

    // Add custom plugins
    crepe.editor.use(fixOrderedListPlugin);
    crepe.editor.use(underlineSchema).use(toggleUnderlineCommand);
    crepe.editor.use(clipboardImagePlugin);
    crepe.editor.use(findHighlightPlugin);
    crepe.editor.use(writingModesPlugin);
    crepe.editor.use(calloutPlugin);
    crepe.editor.config(calloutSerializerConfig);

    // A new editor means new schema/plugin instances — editor states
    // captured against the old editor can't be reused
    tabs.forEach(tab => { tab.editorState = null; });

    // Listen for updates
    crepe.on((listener) => {
      listener.updated((ctx, doc, prevDoc) => {
        // Crepe appends an empty paragraph after a final code block or
        // table; that isn't an edit and shouldn't flag the document.
        if (isTrailingParagraphOnly(doc, prevDoc)) return;
        markTabModified();
        if (window.electronAPI) {
          window.electronAPI.documentModified();
        }
        updateOutline();
        updateWordCount();
      });
    });

    await crepe.create();

    // Initial outline
    setTimeout(() => {
      updateOutline();
      updateWordCount();
    }, 100);

    console.log('Editor initialized successfully');
  } catch (error) {
    console.error('Failed to initialize editor:', error);
  }
}

// Update the document outline
function updateOutline() {
  const outlineEl = document.getElementById('outline');
  if (!outlineEl || !crepe) return;

  // Get headings directly from the ProseMirror DOM
  const editorEl = document.querySelector('.milkdown .ProseMirror');
  if (!editorEl) return;

  const headingEls = editorEl.querySelectorAll('h1, h2, h3, h4, h5, h6');

  if (headingEls.length === 0) {
    outlineEl.innerHTML = '<p class="outline-empty">No headings found</p>';
    return;
  }

  // Build outline HTML with unique IDs for each heading
  const html = Array.from(headingEls).map((el, index) => {
    const level = parseInt(el.tagName[1]);
    const text = el.textContent || '';
    return `
      <a href="#" class="outline-item outline-h${level}" data-heading-index="${index}">
        ${escapeHtml(text)}
      </a>
    `;
  }).join('');

  outlineEl.innerHTML = html;

  // Attach click listeners to outline items
  outlineEl.querySelectorAll('.outline-item').forEach(item => {
    item.addEventListener('click', (e) => {
      e.preventDefault();
      const index = parseInt(item.dataset.headingIndex);
      scrollToHeading(index);
    });
  });
}

// Scroll to a heading by its index in the document
function scrollToHeading(index) {
  const editorEl = document.querySelector('.milkdown .ProseMirror');
  if (!editorEl) return;

  const headingEls = editorEl.querySelectorAll('h1, h2, h3, h4, h5, h6');
  const targetHeading = headingEls[index];

  if (targetHeading) {
    targetHeading.scrollIntoView({
      behavior: 'smooth',
      block: 'start'
    });

    // Brief highlight effect
    targetHeading.classList.add('outline-highlight');
    setTimeout(() => {
      targetHeading.classList.remove('outline-highlight');
    }, 1500);
  }
}

// Escape HTML entities
function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

// Get current markdown content
function getMarkdown() {
  if (isSourceMode) {
    const sourceEl = document.getElementById('source-area');
    return sourceEl ? sourceEl.value : '';
  }

  if (crepe) {
    return crepe.getMarkdown();
  }
  return '';
}

// Update the filename in the title bar
function updateFilename(path) {
  const filenameEl = document.getElementById('filename');
  if (filenameEl) {
    if (path) {
      // Extract just the filename from the path
      const filename = path.split('/').pop();
      filenameEl.textContent = filename;
    } else {
      filenameEl.textContent = 'Untitled';
    }
  }
}

// Theme management
// The stored value is the user's *choice*, which may be 'system'.
// 'system' follows the macOS appearance via prefers-color-scheme,
// mapping to the same light/dark pair as src/main/themes.js.
const SYSTEM_THEME = 'system';
const SYSTEM_LIGHT_THEME = 'github';
const SYSTEM_DARK_THEME = 'github-dark';
const systemDarkQuery = window.matchMedia('(prefers-color-scheme: dark)');
let currentTheme = SYSTEM_THEME;

function resolveTheme(choice) {
  if (choice === SYSTEM_THEME) {
    return systemDarkQuery.matches ? SYSTEM_DARK_THEME : SYSTEM_LIGHT_THEME;
  }
  return choice;
}

function setTheme(themeName) {
  currentTheme = themeName;
  const resolved = resolveTheme(themeName);
  const changed = document.documentElement.getAttribute('data-theme') !== resolved;
  document.documentElement.setAttribute('data-theme', resolved);
  if (changed) refreshDiagramsForTheme();

  // Save the choice to localStorage for persistence
  localStorage.setItem('stoodio-theme', themeName);

  const themeSelect = document.getElementById('settings-theme');
  if (themeSelect && themeSelect.value !== themeName) {
    themeSelect.value = themeName;
  }
}

// Re-resolve when the macOS appearance changes while following the system
systemDarkQuery.addEventListener('change', () => {
  if (currentTheme === SYSTEM_THEME) setTheme(SYSTEM_THEME);
});

function loadSavedTheme() {
  const savedTheme = localStorage.getItem('stoodio-theme') || SYSTEM_THEME;
  setTheme(savedTheme);
  return savedTheme;
}

// Word count
let wordCountVisible = true;

function countWordsAndChars(text) {
  const normalized = (text || '').replace(/\s+/g, ' ').trim();
  const words = normalized ? normalized.split(' ').length : 0;
  const characters = (text || '').length;
  return { words, characters };
}

function updateWordCount() {
  const el = document.getElementById('word-count');
  if (!el) return;

  if (!wordCountVisible) {
    el.hidden = true;
    return;
  }

  const { words, characters } = countWordsAndChars(getMarkdown());
  el.hidden = false;
  el.textContent = words === 1 ? `1 word` : `${words} words`;
  el.title = `${words.toLocaleString()} words · ${characters.toLocaleString()} characters`;
}

function setWordCountVisible(visible, persistToMain = false) {
  wordCountVisible = Boolean(visible);
  const checkbox = document.getElementById('settings-word-count');
  if (checkbox) checkbox.checked = wordCountVisible;
  updateWordCount();
  if (persistToMain && window.electronAPI?.setWordCountVisibility) {
    window.electronAPI.setWordCountVisibility(wordCountVisible);
  }
}

// Settings overlay
let isSettingsOpen = false;

function openSettings() {
  const overlay = document.getElementById('settings-overlay');
  if (!overlay) return;

  const themeSelect = document.getElementById('settings-theme');
  const wordCountCheckbox = document.getElementById('settings-word-count');
  const focusCheckbox = document.getElementById('settings-focus-mode');
  const typewriterCheckbox = document.getElementById('settings-typewriter-mode');
  if (themeSelect) themeSelect.value = currentTheme;
  if (wordCountCheckbox) wordCountCheckbox.checked = wordCountVisible;
  if (focusCheckbox) focusCheckbox.checked = focusModeEnabled;
  if (typewriterCheckbox) typewriterCheckbox.checked = typewriterModeEnabled;

  overlay.hidden = false;
  isSettingsOpen = true;
  themeSelect?.focus();
}

function closeSettings() {
  const overlay = document.getElementById('settings-overlay');
  if (!overlay) return;
  overlay.hidden = true;
  isSettingsOpen = false;
}

function setupSettingsUI() {
  const overlay = document.getElementById('settings-overlay');
  const themeSelect = document.getElementById('settings-theme');
  const wordCountCheckbox = document.getElementById('settings-word-count');
  const focusCheckbox = document.getElementById('settings-focus-mode');
  const typewriterCheckbox = document.getElementById('settings-typewriter-mode');

  overlay?.querySelectorAll('[data-settings-close]').forEach((el) => {
    el.addEventListener('click', () => closeSettings());
  });

  themeSelect?.addEventListener('change', () => {
    const nextTheme = themeSelect.value;
    setTheme(nextTheme);
    window.electronAPI?.sendCurrentTheme?.(nextTheme);
  });

  wordCountCheckbox?.addEventListener('change', () => {
    setWordCountVisible(wordCountCheckbox.checked, true);
  });

  focusCheckbox?.addEventListener('change', () => {
    setFocusModeEnabled(focusCheckbox.checked, true);
  });

  typewriterCheckbox?.addEventListener('change', () => {
    setTypewriterModeEnabled(typewriterCheckbox.checked, true);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isSettingsOpen) {
      closeSettings();
      e.preventDefault();
    }
  });
}

// Sidebar tab switching
function switchSidebarTab(tabName) {
  currentSidebarTab = tabName;

  // Update tab buttons
  document.querySelectorAll('.sidebar-tab').forEach(tab => {
    tab.classList.toggle('active', tab.dataset.tab === tabName);
  });

  // Update panels
  document.querySelectorAll('.sidebar-panel').forEach(panel => {
    panel.classList.remove('active');
  });

  if (tabName === 'outline') {
    document.getElementById('outline')?.classList.add('active');
  } else if (tabName === 'files') {
    document.getElementById('file-tree')?.classList.add('active');
    refreshFileTree();
  }
}

// Refresh file tree
async function refreshFileTree() {
  const fileTreeEl = document.getElementById('file-tree');
  if (!fileTreeEl || !window.electronAPI) return;

  try {
    const result = await window.electronAPI.getDirectoryContents();

    if (!result.success || result.items.length === 0) {
      fileTreeEl.innerHTML = '<p class="file-tree-empty">No markdown files in current folder</p>';
      return;
    }

    fileTreeEl.innerHTML = renderFileTreeItems(result.items);
    attachFileTreeListeners();
  } catch (err) {
    console.error('Failed to load file tree:', err);
    fileTreeEl.innerHTML = '<p class="file-tree-empty">Failed to load files</p>';
  }
}

// Update active file highlight without refreshing the tree
function updateActiveFileInTree(filePath) {
  const fileTreeEl = document.getElementById('file-tree');
  if (!fileTreeEl) return;

  // Remove active class from all items
  fileTreeEl.querySelectorAll('.file-tree-item.active').forEach(item => {
    item.classList.remove('active');
  });

  // Find and highlight the new active file
  const activeItem = fileTreeEl.querySelector(`.file-tree-item[data-path="${CSS.escape(filePath)}"]`);
  if (activeItem) {
    activeItem.classList.add('active');

    // Auto-expand parent folders to show the active file
    let parent = activeItem.closest('.file-tree-folder-contents');
    while (parent) {
      const folder = parent.closest('.file-tree-folder');
      if (folder && !folder.classList.contains('expanded')) {
        folder.classList.add('expanded');
      }
      parent = folder?.parentElement?.closest('.file-tree-folder-contents');
    }
  }
}

// Render file tree items (folders load contents on demand)
function renderFileTreeItems(items) {
  return items.map(item => {
    if (item.type === 'folder') {
      return `
        <div class="file-tree-folder" data-path="${escapeHtml(item.path)}">
          <div class="file-tree-item">
            ${chevronIcon}
            ${folderIcon}
            <span class="file-tree-name">${escapeHtml(item.name)}</span>
          </div>
          <div class="file-tree-folder-contents"></div>
        </div>
      `;
    } else {
      return `
        <div class="file-tree-item${item.isActive ? ' active' : ''}" data-path="${escapeHtml(item.path)}">
          ${fileIcon}
          <span class="file-tree-name">${escapeHtml(item.name)}</span>
        </div>
      `;
    }
  }).join('');
}

// Attach click listeners to file tree items
function attachFileTreeListeners() {
  const fileTreeEl = document.getElementById('file-tree');
  if (!fileTreeEl) return;

  // File clicks
  fileTreeEl.querySelectorAll('.file-tree-item[data-path]').forEach(item => {
    item.addEventListener('click', async (e) => {
      e.stopPropagation();
      const filePath = item.dataset.path;
      if (filePath && window.electronAPI) {
        await window.electronAPI.openFileFromTree(filePath);
        // Active state is updated via file-opened event
      }
    });
  });

  // Folder clicks (toggle expand and load contents on demand)
  fileTreeEl.querySelectorAll('.file-tree-folder > .file-tree-item').forEach(item => {
    item.addEventListener('click', async (e) => {
      e.stopPropagation();
      const folder = item.closest('.file-tree-folder');
      if (!folder) return;

      const isExpanded = folder.classList.contains('expanded');

      if (!isExpanded) {
        // Expanding - load contents if not already loaded
        const contentsEl = folder.querySelector('.file-tree-folder-contents');
        if (contentsEl && !contentsEl.dataset.loaded && window.electronAPI) {
          const folderPath = folder.dataset.path;
          try {
            const result = await window.electronAPI.getFolderContents(folderPath);
            if (result.success && result.items.length > 0) {
              contentsEl.innerHTML = renderFileTreeItems(result.items);
              contentsEl.dataset.loaded = 'true';
              // Attach listeners to newly added items
              attachFolderContentListeners(contentsEl);
            } else {
              contentsEl.innerHTML = '<div class="file-tree-empty-folder">Empty</div>';
              contentsEl.dataset.loaded = 'true';
            }
          } catch (err) {
            console.error('Failed to load folder contents:', err);
          }
        }
      }

      folder.classList.toggle('expanded');
    });
  });
}

// Attach listeners to dynamically loaded folder contents
function attachFolderContentListeners(contentsEl) {
  // File clicks
  contentsEl.querySelectorAll(':scope > .file-tree-item[data-path]').forEach(item => {
    item.addEventListener('click', async (e) => {
      e.stopPropagation();
      const filePath = item.dataset.path;
      if (filePath && window.electronAPI) {
        await window.electronAPI.openFileFromTree(filePath);
        // Active state is updated via file-opened event
      }
    });
  });

  // Folder clicks
  contentsEl.querySelectorAll(':scope > .file-tree-folder > .file-tree-item').forEach(item => {
    item.addEventListener('click', async (e) => {
      e.stopPropagation();
      const folder = item.closest('.file-tree-folder');
      if (!folder) return;

      const isExpanded = folder.classList.contains('expanded');

      if (!isExpanded) {
        const innerContentsEl = folder.querySelector('.file-tree-folder-contents');
        if (innerContentsEl && !innerContentsEl.dataset.loaded && window.electronAPI) {
          const folderPath = folder.dataset.path;
          try {
            const result = await window.electronAPI.getFolderContents(folderPath);
            if (result.success && result.items.length > 0) {
              innerContentsEl.innerHTML = renderFileTreeItems(result.items);
              innerContentsEl.dataset.loaded = 'true';
              attachFolderContentListeners(innerContentsEl);
            } else {
              innerContentsEl.innerHTML = '<div class="file-tree-empty-folder">Empty</div>';
              innerContentsEl.dataset.loaded = 'true';
            }
          } catch (err) {
            console.error('Failed to load folder contents:', err);
          }
        }
      }

      folder.classList.toggle('expanded');
    });
  });
}

// Toggle Source Mode
function toggleSourceMode(enable) {
  isSourceMode = enable;
  const editorEl = document.getElementById('editor');
  let sourceEl = document.getElementById('source-area');
  const toggleBtn = document.getElementById('toggle-source-btn');

  // Update button state
  if (toggleBtn) {
    if (enable) {
      toggleBtn.classList.add('active');
    } else {
      toggleBtn.classList.remove('active');
    }
  }

  // Create source textarea if it doesn't exist
  if (!sourceEl) {
    sourceEl = document.createElement('textarea');
    sourceEl.id = 'source-area';
    sourceEl.className = 'source-editor';
    sourceEl.spellcheck = false;
    sourceEl.addEventListener('input', () => {
      markTabModified();
      if (window.electronAPI) window.electronAPI.documentModified();
      updateWordCount();
    });

    // Insert after editor
    const container = document.querySelector('.editor-container');
    container.appendChild(sourceEl);
  }

  if (enable) {
    // Switching to source mode
    const content = crepe ? crepe.getMarkdown() : currentContent;
    sourceEl.value = content;
    updateWordCount();

    if (crepe) {
      editorEl.style.display = 'none';
      sourceEl.style.display = 'block';
      sourceEl.focus();
    }
  } else {
    // Switching back to visual mode
    const content = sourceEl.value;
    sourceEl.style.display = 'none';
    editorEl.style.display = 'block';

    // Re-init editor with new content
    initEditor(content);
  }
}

// Generate HTML for export
// Build clean, standalone HTML from the document model (not the live editor
// DOM, which is full of CodeMirror and toolbar markup).
async function buildExportBody() {
  let view = null;
  crepe?.editor.action((ctx) => { view = ctx.get(editorViewCtx); });
  if (!view) return '';

  const container = document.createElement('div');
  container.appendChild(DOMSerializer.fromSchema(view.state.schema).serializeFragment(view.state.doc.content));

  // Code blocks: mermaid → rendered SVG, everything else → plain pre/code
  for (const pre of [...container.querySelectorAll('pre')]) {
    const language = pre.getAttribute('data-language') || '';
    if (isMermaidLanguage(language)) {
      const figure = document.createElement('figure');
      figure.className = 'diagram';
      figure.innerHTML = await getMermaidSvg(pre.textContent);
      pre.replaceWith(figure);
    } else if (language) {
      pre.querySelector('code')?.classList.add(`language-${language}`);
    }
  }

  // GitHub alert callouts
  for (const quote of container.querySelectorAll('blockquote')) {
    const firstText = quote.querySelector(':scope > p')?.firstChild;
    if (firstText?.nodeType !== Node.TEXT_NODE) continue;
    const match = CALLOUT_RE.exec(firstText.textContent);
    if (!match) continue;
    const type = match[1].toLowerCase();
    firstText.textContent = firstText.textContent.slice(match[0].length);
    if (firstText.nextSibling?.nodeName === 'BR' && !firstText.textContent) firstText.nextSibling.remove();
    quote.classList.add('callout', `callout-${type}`);
    const title = document.createElement('p');
    title.className = 'callout-title';
    title.textContent = CALLOUT_TYPES[type];
    quote.prepend(title);
  }

  // Task list items → checkboxes
  for (const li of container.querySelectorAll('li[data-item-type="task"]')) {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.disabled = true;
    box.checked = li.getAttribute('data-checked') === 'true';
    li.classList.add('task');
    li.prepend(box);
  }

  // Images: drop editor-only attributes
  for (const img of container.querySelectorAll('img')) {
    ['ratio', 'caption', 'data-type'].forEach((attr) => img.removeAttribute(attr));
  }

  return container.innerHTML;
}

async function generateExportHTML() {
  const contentHTML = await buildExportBody();
  const css = getComputedStyle(document.documentElement);
  const v = (name, fallback) => css.getPropertyValue(name).trim() || fallback;

  const themeCSS = `
    :root { color-scheme: ${v('--color-scheme', 'light')}; }
    body {
      font-family: ${v('--font-body', '-apple-system, BlinkMacSystemFont, sans-serif')};
      font-size: ${v('--font-size-base', '16px')};
      line-height: ${v('--line-height-base', '1.6')};
      color: ${v('--text-primary', '#333')};
      background: ${v('--bg-primary', '#fff')};
      max-width: 720px;
      margin: 0 auto;
      padding: 64px 32px 96px;
      -webkit-font-smoothing: antialiased;
      text-rendering: optimizeLegibility;
      font-kerning: normal;
    }
    h1, h2, h3, h4, h5, h6 {
      color: ${v('--heading-color', v('--text-primary', '#333'))};
      font-weight: 650;
      line-height: 1.25;
      letter-spacing: -0.015em;
      margin: 1.8em 0 0.6em;
    }
    body > :first-child { margin-top: 0; }
    h1 { font-size: 2.1em; letter-spacing: -0.025em; padding-bottom: 0.25em; border-bottom: 1px solid ${v('--border-color', '#eee')}; }
    h2 { font-size: 1.55em; letter-spacing: -0.02em; padding-bottom: 0.25em; border-bottom: 1px solid ${v('--border-color', '#eee')}; }
    h3 { font-size: 1.25em; }
    h4 { font-size: 1.05em; }
    h5, h6 { font-size: 0.95em; }
    h6 { color: ${v('--text-secondary', '#777')}; }
    p, ul, ol, blockquote, table, pre, figure { margin: 0 0 1em; }
    a { color: ${v('--link-color', v('--accent-color', '#4183C4'))}; text-decoration: underline; text-decoration-thickness: 1px; text-underline-offset: 0.2em; text-decoration-color: color-mix(in srgb, currentColor 40%, transparent); }
    strong { font-weight: 650; }
    code {
      font-family: ${v('--font-mono', 'ui-monospace, Menlo, monospace')};
      font-size: 0.86em;
      background: ${v('--code-bg', '#f3f4f4')};
      color: ${v('--inline-code-color', 'inherit')};
      padding: 0.15em 0.4em;
      border-radius: 5px;
    }
    pre {
      background: ${v('--code-block-bg', v('--bg-secondary', '#f6f8fa'))};
      border: 1px solid ${v('--border-color', '#eee')};
      padding: 16px 20px;
      border-radius: 10px;
      overflow-x: auto;
      line-height: 1.55;
    }
    pre code { background: none; padding: 0; color: inherit; font-size: 0.85em; }
    blockquote {
      border-left: 3px solid ${v('--quote-bar', v('--border-color-strong', '#ddd'))};
      padding: 0 0 0 1.1em;
      color: ${v('--text-secondary', '#666')};
    }
    blockquote > :last-child { margin-bottom: 0; }
    blockquote.callout { color: inherit; padding: 0.8em 1em 0.8em 1.1em; border-radius: 0 8px 8px 0; border-left-color: var(--c); background: color-mix(in srgb, var(--c) 8%, transparent); }
    .callout-title { color: var(--c); font-weight: 650; margin-bottom: 0.35em; }
    .callout-note { --c: ${v('--callout-note', '#0969da')}; }
    .callout-tip { --c: ${v('--callout-tip', '#1a7f37')}; }
    .callout-important { --c: ${v('--callout-important', '#8250df')}; }
    .callout-warning { --c: ${v('--callout-warning', '#9a6700')}; }
    .callout-caution { --c: ${v('--callout-caution', '#cf222e')}; }
    table { border-collapse: collapse; width: 100%; font-size: 0.95em; font-variant-numeric: tabular-nums; }
    th, td { border-bottom: 1px solid ${v('--border-color', '#eee')}; padding: 0.55em 0.9em; text-align: left; }
    th { font-weight: 650; border-bottom: 2px solid ${v('--border-color-strong', '#ddd')}; }
    hr { border: none; height: 1px; background: ${v('--border-color-strong', '#ddd')}; margin: 2.5em 0; }
    ul, ol { padding-left: 1.6em; }
    li { margin: 0.3em 0; }
    li.task { list-style: none; margin-left: -1.4em; }
    li.task > input { margin: 0 0.5em 0 0; vertical-align: -0.1em; }
    li > p { margin: 0; }
    img { max-width: 100%; height: auto; border-radius: 8px; }
    figure.diagram { text-align: center; }
    figure.diagram svg { max-width: 100%; height: auto; }
    @media print { body { padding: 0; max-width: none; } pre, figure, table, blockquote { break-inside: avoid; } }
  `;

  const fileName = document.getElementById('filename')?.textContent || 'Untitled';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(fileName)}</title>
  <style>
${themeCSS}
  </style>
</head>
<body>
${contentHTML}
</body>
</html>`;
}

// Find & Replace functions
function showFindPanel(showReplace = false) {
  const panel = document.getElementById('find-replace-panel');
  const replaceRow = document.getElementById('replace-row');
  const findInput = document.getElementById('find-input');

  if (!panel) return;

  panel.classList.add('show');
  isFindPanelOpen = true;

  // Show/hide replace row
  if (replaceRow) {
    replaceRow.style.display = showReplace ? 'flex' : 'none';
  }

  // Focus find input
  setTimeout(() => {
    findInput?.focus();
    findInput?.select();
  }, 50);

  // If there's selected text in the editor, use it as the search term
  const selectedText = withEditorView((view) => {
    const { from, to } = view.state.selection;
    return from !== to ? view.state.doc.textBetween(from, to, ' ') : '';
  });
  if (selectedText?.trim()) {
    findInput.value = selectedText.trim();
    performFind();
  }
}

function hideFindPanel() {
  const panel = document.getElementById('find-replace-panel');
  if (panel) {
    panel.classList.remove('show');
  }
  isFindPanelOpen = false;
  dispatchFind({ type: 'clear' });
}

// Dispatch a command to the find plugin and return its updated state
function dispatchFind(meta) {
  return withEditorView((view) => {
    view.dispatch(view.state.tr.setMeta(findPluginKey, meta));
    return findPluginKey.getState(view.state);
  });
}

function getFindState() {
  return withEditorView((view) => findPluginKey.getState(view.state));
}

// Scroll the block containing the current match into view, without
// moving the selection (the find input keeps focus)
function scrollToMatch(state) {
  const match = state?.matches[state.index];
  if (!match) return;
  withEditorView((view) => {
    const { node } = view.domAtPos(match.from);
    const el = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });
}

function performFind() {
  const findInput = document.getElementById('find-input');
  const matchCase = document.getElementById('find-match-case')?.checked || false;
  const searchTerm = findInput?.value || '';

  const state = dispatchFind({ type: 'search', query: searchTerm, matchCase });
  if (state?.index >= 0) scrollToMatch(state);
  updateFindCount(state);
}

function updateFindCount(state = getFindState()) {
  const countEl = document.getElementById('find-count');
  if (!countEl) return;

  const total = state?.matches.length || 0;
  countEl.textContent = total === 0 ? '0/0' : `${state.index + 1}/${total}`;
}

function findNext() {
  const state = dispatchFind({ type: 'step', dir: 1 });
  scrollToMatch(state);
  updateFindCount(state);
}

function findPrevious() {
  const state = dispatchFind({ type: 'step', dir: -1 });
  scrollToMatch(state);
  updateFindCount(state);
}

function replaceCurrent() {
  const replaceWith = document.getElementById('replace-input')?.value || '';
  const state = getFindState();
  const match = state?.matches[state.index];
  if (!match) return;

  // A real transaction: undoable, and the find plugin recomputes matches
  withEditorView((view) => {
    const tr = view.state.tr.insertText(replaceWith, match.from, match.to);
    tr.setMeta(findPluginKey, { type: 'replaced', pos: match.from + replaceWith.length });
    view.dispatch(tr);
  });

  const after = getFindState();
  if (after?.index >= 0) scrollToMatch(after);
  updateFindCount(after);
}

function replaceAll() {
  const replaceWith = document.getElementById('replace-input')?.value || '';
  const state = getFindState();
  if (!state?.matches.length) return;

  // One transaction for all replacements (single undo step). Working
  // back-to-front keeps earlier match positions valid.
  withEditorView((view) => {
    let tr = view.state.tr;
    [...state.matches].reverse().forEach(m => {
      tr = tr.insertText(replaceWith, m.from, m.to);
    });
    view.dispatch(tr);
  });

  updateFindCount();
}

// Debounce helper
function debounce(func, wait) {
  let timeout;
  return function executedFunction(...args) {
    const later = () => {
      clearTimeout(timeout);
      func(...args);
    };
    clearTimeout(timeout);
    timeout = setTimeout(later, wait);
  };
}

// Clipboard operations
async function copyAsMarkdown() {
  if (!crepe) return;
  const markdown = crepe.getMarkdown();
  try {
    await navigator.clipboard.writeText(markdown);
  } catch (err) {
    console.error('Failed to copy markdown:', err);
  }
}

async function copyAsHTML() {
  const editorEl = document.querySelector('.milkdown .ProseMirror');
  if (!editorEl) return;
  try {
    const selection = window.getSelection();
    let html;
    if (selection && !selection.isCollapsed) {
      const range = selection.getRangeAt(0);
      const container = document.createElement('div');
      container.appendChild(range.cloneContents());
      html = container.innerHTML;
    } else {
      html = editorEl.innerHTML;
    }
    await navigator.clipboard.writeText(html);
  } catch (err) {
    console.error('Failed to copy HTML:', err);
  }
}

async function pasteAsPlainText() {
  if (!crepe) return;
  try {
    const text = await navigator.clipboard.readText();
    if (!text) return;
    crepe.editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const { state } = view;
      const tr = state.tr.insertText(text);
      view.dispatch(tr);
      return true;
    });
  } catch (err) {
    console.error('Failed to paste as plain text:', err);
  }
}

// Task list toggle
function handleTaskListToggle() {
  if (!crepe) return;
  crepe.editor.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const { state } = view;
    const { $from } = state.selection;

    // Walk up from cursor to find a list_item node
    for (let d = $from.depth; d > 0; d--) {
      const node = $from.node(d);
      if (node.type.name === 'list_item') {
        const pos = $from.before(d);
        const checked = node.attrs.checked;
        // Toggle: null/undefined → false (task unchecked), false/true → null (back to regular)
        const newChecked = (checked === null || checked === undefined) ? false : null;
        const tr = state.tr.setNodeMarkup(pos, null, {
          ...node.attrs,
          checked: newChecked
        });
        view.dispatch(tr);
        return true;
      }
    }

    // Not in a list - wrap in bullet list first
    const bulletAction = callCommand(wrapInBulletListCommand.key);
    bulletAction(ctx);
    return true;
  });
}

// Clear all formatting from selection
function clearFormatting() {
  if (!crepe) return;
  crepe.editor.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const { state } = view;
    const { from, to } = state.selection;
    if (from === to) return false;
    const tr = state.tr.removeMark(from, to);
    view.dispatch(tr);
    return true;
  });
}

// Set up IPC listeners for Electron
function setupElectronListeners() {
  if (!window.electronAPI) {
    console.log('Running in browser mode (no Electron API)');
    loadSavedTheme();
    return;
  }

  // New document (new tab)
  window.electronAPI.onNewDocument(() => {
    createTab();
  });

  // File opened (new tab or switch to existing)
  window.electronAPI.onFileOpened((data) => {
    createTab(data.path, data.content);

    // Handle file tree updates
    if (data.isNewRoot) {
      // New root folder - refresh entire file tree
      if (currentSidebarTab === 'files') {
        refreshFileTree();
      }
    } else {
      // Same root - just update active file highlight
      updateActiveFileInTree(data.path);
    }
  });

  // Request content for save
  window.electronAPI.onRequestContent(() => {
    const content = getMarkdown();
    window.electronAPI.sendContent(content);
  });

  // Toggle sidebar
  window.electronAPI.onToggleSidebar(() => {
    const sidebar = document.getElementById('sidebar');
    sidebar?.classList.toggle('collapsed');
  });

  // Toggle source mode
  window.electronAPI.onToggleSource((enabled) => {
    toggleSourceMode(enabled);
  });

  // Theme change
  window.electronAPI.onThemeChange?.((themeName) => {
    setTheme(themeName);
  });

  // Settings
  window.electronAPI.onOpenSettings?.(() => {
    openSettings();
  });

  window.electronAPI.onWordCountVisibility?.((visible) => {
    setWordCountVisible(visible, false);
  });

  window.electronAPI.onFocusMode?.((enabled) => {
    setFocusModeEnabled(enabled, false);
  });

  window.electronAPI.onTypewriterMode?.((enabled) => {
    setTypewriterModeEnabled(enabled, false);
  });

  // Main-process settings.json is the source of truth in Electron
  if (window.electronAPI.getAppSettings) {
    window.electronAPI.getAppSettings().then((settings) => {
      if (settings?.theme) {
        setTheme(settings.theme);
      } else {
        loadSavedTheme();
      }
      if (typeof settings?.showWordCount === 'boolean') {
        setWordCountVisible(settings.showWordCount, false);
      }
      if (typeof settings?.focusMode === 'boolean') {
        setFocusModeEnabled(settings.focusMode, false);
      }
      if (typeof settings?.typewriterMode === 'boolean') {
        setTypewriterModeEnabled(settings.typewriterMode, false);
      }
      window.electronAPI.sendCurrentTheme?.(currentTheme);
    }).catch(() => {
      const savedTheme = loadSavedTheme();
      window.electronAPI.sendCurrentTheme?.(savedTheme);
    });
  } else {
    const savedTheme = loadSavedTheme();
    window.electronAPI.sendCurrentTheme?.(savedTheme);
  }

  // Fullscreen: traffic lights hide, so the tab bar reclaims their space
  window.electronAPI.onFullScreenChange?.((isFullScreen) => {
    document.body.classList.toggle('fullscreen', isFullScreen);
  });

  // Format commands
  window.electronAPI.onFormat((type) => {
    if (isSourceMode || !crepe) return;

    // Clear formatting - special case
    if (type === 'clear') {
      clearFormatting();
      return;
    }

    const command = formatCommands[type];
    if (command) {
      const action = command();
      if (action) crepe.editor.action(action);
    }
  });

  // Paragraph commands
  window.electronAPI.onParagraph((type) => {
    if (isSourceMode || !crepe) return;

    // Task list toggle - special case
    if (type === 'task') {
      handleTaskListToggle();
      return;
    }

    const command = paragraphCommands[type];
    if (command) {
      const action = command();
      if (action) crepe.editor.action(action);
    }
  });

  // Table commands
  window.electronAPI.onTableCommand?.((type) => {
    if (isSourceMode || !crepe) return;
    const command = tableCommands[type];
    if (command) {
      const action = command();
      if (action) crepe.editor.action(action);
    }
  });

  // Clipboard operations
  window.electronAPI.onCopyAsMarkdown?.(() => {
    copyAsMarkdown();
  });

  window.electronAPI.onCopyAsHTML?.(() => {
    copyAsHTML();
  });

  window.electronAPI.onPastePlainText?.(() => {
    pasteAsPlainText();
  });

  // Image insertion from menu
  window.electronAPI.onInsertImage?.((data) => {
    if (isSourceMode || !crepe) return;
    const action = callCommand(insertImageCommand.key, { src: data.src, alt: data.alt || '', title: data.title || '' });
    if (action) crepe.editor.action(action);
  });

  // Export - prepare for export (exit source mode if needed)
  window.electronAPI.onPrepareForExport?.(() => {
    if (isSourceMode) {
      toggleSourceMode(false);
    }
  });

  // Export - generate HTML
  window.electronAPI.onRequestHtmlExport?.(async () => {
    if (isSourceMode) toggleSourceMode(false);
    const html = await generateExportHTML();
    window.electronAPI.sendHtmlExport(html);
  });

  // Find & Replace
  window.electronAPI.onFind?.(() => {
    showFindPanel(false);
  });

  window.electronAPI.onFindReplace?.(() => {
    showFindPanel(true);
  });

  window.electronAPI.onFindNext?.(() => {
    if (isFindPanelOpen) {
      findNext();
    } else {
      showFindPanel(false);
    }
  });

  window.electronAPI.onFindPrevious?.(() => {
    if (isFindPanelOpen) {
      findPrevious();
    } else {
      showFindPanel(false);
    }
  });

  // Tab navigation
  window.electronAPI.onCloseTab?.(() => {
    const tab = getActiveTab();
    if (tab) closeTab(tab.id);
  });

  window.electronAPI.onNextTab?.(() => {
    nextTab();
  });

  window.electronAPI.onPrevTab?.(() => {
    prevTab();
  });

  window.electronAPI.onNewTab?.(() => {
    createTab();
  });

  window.electronAPI.onRequestCloseApp?.(async () => {
    const canClose = await confirmCloseAllTabs();
    window.electronAPI.sendCloseAppResponse?.(canClose);
  });

  // When save completes successfully
  window.electronAPI.onSaveComplete?.((data) => {
    markTabSaved(data?.path);
  });
}

function closePopover() {
  const container = document.getElementById('filename-container');
  const popover = document.getElementById('filename-popover');
  if (popover) popover.classList.remove('show');
  if (container) container.classList.remove('active');
  isPopoverOpen = false;
}

async function togglePopover(e) {
  const container = document.getElementById('filename-container');
  const popover = document.getElementById('filename-popover');
  const nameInput = document.getElementById('document-name');
  const locationText = document.getElementById('location-text');

  if (!container || !popover) return;
  if (e && e.target.closest('.filename-popover')) return;

  if (!isPopoverOpen) {
    // The active tab is the source of truth for the document name; the main
    // process only supplies the display directory for saved files.
    const tab = getActiveTab();
    const displayName = (tab?.name || 'Untitled').replace(/\.md$/i, '');
    if (nameInput) {
      nameInput.value = displayName;
      nameInput.dataset.original = displayName;
    }

    if (tab?.path && window.electronAPI) {
      try {
        const info = await window.electronAPI.getFileInfo();
        if (locationText) locationText.textContent = info.directory || 'Not Saved';
      } catch (err) {
        console.error('Failed to get file info:', err);
      }
    } else if (locationText) {
      locationText.textContent = 'Not Saved';
    }

    popover.classList.add('show');
    container.classList.add('active');
    isPopoverOpen = true;

    setTimeout(() => {
      nameInput?.focus();
      nameInput?.select();
    }, 50);
  } else {
    closePopover();
  }
}

// DOM event listeners
document.addEventListener('DOMContentLoaded', () => {
  setupSettingsUI();
  setupDiagramEditing();

  // Sidebar tab switching
  document.querySelectorAll('.sidebar-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      switchSidebarTab(tab.dataset.tab);
    });
  });

  // Sidebar resize functionality
  const sidebar = document.getElementById('sidebar');
  const resizer = document.getElementById('sidebar-resizer');

  if (sidebar && resizer) {
    let isResizing = false;
    let startX = 0;
    let startWidth = 0;

    // Load saved width from localStorage
    const savedWidth = localStorage.getItem('stoodio-sidebar-width');
    if (savedWidth) {
      sidebar.style.width = savedWidth + 'px';
    }

    resizer.addEventListener('mousedown', (e) => {
      isResizing = true;
      startX = e.clientX;
      startWidth = sidebar.offsetWidth;

      sidebar.classList.add('resizing');
      resizer.classList.add('active');
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';

      e.preventDefault();
    });

    document.addEventListener('mousemove', (e) => {
      if (!isResizing) return;

      const delta = e.clientX - startX;
      const newWidth = Math.min(400, Math.max(120, startWidth + delta));
      sidebar.style.width = newWidth + 'px';
    });

    document.addEventListener('mouseup', () => {
      if (!isResizing) return;

      isResizing = false;
      sidebar.classList.remove('resizing');
      resizer.classList.remove('active');
      document.body.style.cursor = '';
      document.body.style.userSelect = '';

      // Save width to localStorage
      localStorage.setItem('stoodio-sidebar-width', sidebar.offsetWidth);
    });
  }

  // Source mode toggle button
  const toggleSourceBtn = document.getElementById('toggle-source-btn');
  toggleSourceBtn?.addEventListener('click', () => {
    toggleSourceMode(!isSourceMode);
  });

  // Filename popover logic
  const filenameContainer = document.getElementById('filename-container');
  filenameContainer?.addEventListener('click', (e) => {
    // Cmd+click shows path menu (macOS native behavior)
    if (e.metaKey && window.electronAPI?.showPathMenu) {
      e.preventDefault();
      e.stopPropagation();
      const rect = filenameContainer.getBoundingClientRect();
      window.electronAPI.showPathMenu({
        x: Math.round(rect.left),
        y: Math.round(rect.bottom + 4)
      });
      return;
    }
    togglePopover(e);
  });

  // Right-click on filename shows path hierarchy (macOS native behavior)
  filenameContainer?.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (window.electronAPI?.showPathMenu) {
      window.electronAPI.showPathMenu({
        x: Math.round(e.clientX),
        y: Math.round(e.clientY)
      });
    }
  });

  // Close popover when clicking outside
  document.addEventListener('mousedown', (e) => {
    const container = document.getElementById('filename-container');
    if (isPopoverOpen && container && !container.contains(e.target)) {
      closePopover();
    }
  });

  // Handle renaming actions
  const nameInput = document.getElementById('document-name');

  async function handleRename() {
    const tab = getActiveTab();
    const newName = nameInput.value.trim();
    if (!newName || !window.electronAPI || !tab) return;

    // No change — nothing to commit. Also prevents the blur that follows
    // an Enter commit from renaming a second time.
    if (newName === nameInput.dataset.original) return;

    const result = await window.electronAPI.renameFile(newName);
    if (result.success) {
      // The tab is the source of truth: update it so tab switches, saves,
      // and active-tab-info reports all use the new name/path.
      tab.name = result.newName || newName;
      if (result.newPath) tab.path = result.newPath;
      renderTabs();
      updateFilename(tab.path || tab.name);
      nameInput.dataset.original = tab.name.replace(/\.md$/i, '');
      nameInput.value = nameInput.dataset.original;

      window.electronAPI.setActiveTabInfo?.({
        path: tab.path,
        name: tab.name,
        isModified: tab.isModified
      });

      // The file changed names on disk; reflect it in the file tree
      if (tab.path && currentSidebarTab === 'files') {
        refreshFileTree();
      }
    } else if (result.error) {
      console.error('Rename failed:', result.error);
      nameInput.value = nameInput.dataset.original || '';
    }
  }

  nameInput?.addEventListener('keydown', async (e) => {
    if (e.key === 'Enter') {
      await handleRename();
      closePopover();
    } else if (e.key === 'Escape') {
      // Native behavior: Escape cancels the edit instead of committing it
      nameInput.value = nameInput.dataset.original || '';
      closePopover();
    }
  });

  // Clicking away commits the rename, like the native popover
  nameInput?.addEventListener('blur', async () => {
    if (isPopoverOpen) {
      await handleRename();
    }
  });

  // Handle location picker. Like the native popover, "Where:" is a pop-up
  // menu of common locations plus "Other…"; choosing one moves a saved
  // document there, or saves an unsaved document there.
  const locationPicker = document.getElementById('document-location');
  locationPicker?.addEventListener('click', async () => {
    if (!window.electronAPI?.showLocationMenu) return;

    const tab = getActiveTab();
    if (!tab) return;

    const rect = locationPicker.getBoundingClientRect();
    const choice = await window.electronAPI.showLocationMenu({
      x: Math.round(rect.left),
      y: Math.round(rect.bottom + 4)
    });

    if (!choice || choice.cancelled || !choice.directory) return;

    // Capture current content in case this turns into a first save
    if (tab.id === activeTabId) {
      tab.content = getMarkdown();
    }

    const result = await window.electronAPI.moveDocumentTo({
      directory: choice.directory,
      fileName: tab.name || 'Untitled.md',
      content: tab.content
    });

    if (!result?.success || !result.path) return;

    tab.path = result.path;
    tab.name = result.path.split('/').pop();
    if (result.didSave) tab.isModified = false;
    renderTabs();
    updateFilename(tab.path);

    window.electronAPI.setActiveTabInfo?.({
      path: tab.path,
      name: tab.name,
      isModified: tab.isModified
    });

    // Update the popover in place
    const locationText = document.getElementById('location-text');
    if (locationText) locationText.textContent = result.directory;
    if (nameInput) {
      nameInput.dataset.original = tab.name.replace(/\.md$/i, '');
      nameInput.value = nameInput.dataset.original;
    }

    if (currentSidebarTab === 'files') {
      refreshFileTree();
    }
  });

  // Find & Replace panel listeners
  const findInput = document.getElementById('find-input');
  const replaceInput = document.getElementById('replace-input');
  const matchCaseCheckbox = document.getElementById('find-match-case');
  const findPrevBtn = document.getElementById('find-prev-btn');
  const findNextBtn = document.getElementById('find-next-btn');
  const findCloseBtn = document.getElementById('find-close-btn');
  const replaceBtn = document.getElementById('replace-btn');
  const replaceAllBtn = document.getElementById('replace-all-btn');

  // Find input changes
  const debouncedFind = debounce(performFind, 150);
  findInput?.addEventListener('input', debouncedFind);

  // Match case toggle
  matchCaseCheckbox?.addEventListener('change', performFind);

  // Navigation buttons
  findPrevBtn?.addEventListener('click', findPrevious);
  findNextBtn?.addEventListener('click', findNext);
  findCloseBtn?.addEventListener('click', hideFindPanel);

  // Replace buttons
  replaceBtn?.addEventListener('click', replaceCurrent);
  replaceAllBtn?.addEventListener('click', replaceAll);

  // Keyboard shortcuts in find input
  findInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      if (e.shiftKey) {
        findPrevious();
      } else {
        findNext();
      }
      e.preventDefault();
    } else if (e.key === 'Escape') {
      hideFindPanel();
    }
  });

  // Keyboard shortcuts in replace input
  replaceInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      replaceCurrent();
      e.preventDefault();
    } else if (e.key === 'Escape') {
      hideFindPanel();
    }
  });

  // Global escape to close find panel
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isFindPanelOpen) {
      hideFindPanel();
    }
  });
});

// Initialize
setupElectronListeners();

// Create initial tab. The welcome document appears once, on first launch;
// every other new document starts empty.
if (!localStorage.getItem('stoodio-welcomed')) {
  localStorage.setItem('stoodio-welcomed', 'true');
  createTab(null, welcomeContent);
} else {
  createTab();
}

// New tab button listener
document.getElementById('new-tab-btn')?.addEventListener('click', () => {
  createTab();
});
