/* Entry point: DOM wiring and boot. */
import { chat, composerDraft, deleteChat, load, loadProviders, newChat, refreshComposerSendState, routeFromHash, saveChats, settings } from './state.js';
import { send, stopRun } from './chat.js';
import { closeMcpEditor, loadMcp, loadMcpList } from './mcp.js';
import { addFiles, clipboardFiles, toggleRecord } from './attachments.js';
import { closePops, closeSettings, exportChat, fillSettings, openModelsModal, openSettings, openSettingsTab } from './settings.js';
import { $, closeLightbox, lbStep, notify, placeNotices, toast } from './util.js';
import { applyCanvasEdit, canvas, canvasWide, indentSelection, loadCanvas, openCanvasEdit, paintCanvasMeta, resetCanvasView, setCanvasOpen, setCanvasType, smartEnter, syncCanvas, toggleCanvasFull, zoomFit, zoomIn, zoomOut, zoomReset } from './canvas.js';
import { renderChatList } from './render.js';
import { closeAlarmEditor, openAlarms, startAlarmRuntime } from './alarms.js';
import { openGallery } from './gallery.js';
import { api, login, serverMode } from './server-api.js';
import { flushServerChats, flushSettingsAndChats, startServerChatSync } from './state.js';


/* ------------------------------- wiring ------------------------------- */
function autoGrow() {
  const t = $('input');
  t.style.height = 'auto';
  t.style.height = Math.min(t.scrollHeight, 220) + 'px';
}

/* --------------------------- sidebar / search --------------------------- */
const setSide = (open) => {
  $('app').classList.toggle('side-collapsed', !open);
  // the toggle is a nav item at the top of the list; swap its meaning in place
  const b = $('sideToggle');
  b.title = open ? 'Collapse navigation' : 'Expand navigation';
  b.querySelector('i').className = open ? 'ri-sidebar-fold-line' : 'ri-sidebar-unfold-line';
  b.querySelector('.nl').textContent = open ? 'Collapse' : 'Expand';
};

$('sideToggle').onclick = () => setSide($('app').classList.contains('side-collapsed'));
$('openSidebar').onclick = () => setSide(true);
$('scrim').onclick = () => setSide(false);

const mobileSidebar = matchMedia('(max-width: 860px)');
mobileSidebar.addEventListener('change', () => setSide(!mobileSidebar.matches && settings.alwaysSidebar));
function closeMobileSidebar() { if (mobileSidebar.matches) setSide(false); }

function openSearch() {
  $('sideNav').classList.add('hidden');
  $('sideSearch').classList.remove('hidden');
  setSide(true);
  $('chatSearch').focus();
}
function closeSearch() {
  $('sideSearch').classList.add('hidden');
  $('sideNav').classList.remove('hidden');
  if ($('chatSearch').value) { $('chatSearch').value = ''; renderChatList(); }
}
$('openSearch').onclick = openSearch;
$('closeSearch').onclick = closeSearch;
$('chatSearch').oninput = renderChatList;

/* ------------------------------- composer ------------------------------- */
$('input').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.isComposing) return;
  const sendMod = settings.enterToSend === false ? (e.ctrlKey || e.metaKey) : !e.shiftKey;
  if (sendMod) { e.preventDefault(); send(); }
});
$('input').addEventListener('input', () => { autoGrow(); refreshComposerSendState(); });
$('input').addEventListener('paste', (e) => {
  const files = clipboardFiles(e.clipboardData);
  if (files.length) { e.preventDefault(); addFiles(files); return; }
  // long pasted text can become an attachment instead of a giant prompt
  const min = Number(settings.pasteAsFile) || 0;
  const text = e.clipboardData?.getData('text') || '';
  if (min > 0 && text.length > min) {
    e.preventDefault();
    addFiles([new File([text], `pasted-${text.length}chars.txt`, { type: 'text/plain' })]);
    toast(`Pasted text attached (${text.length} chars).`, 'ok', 3000);
  }
});
$('btnSend').onclick = send;
$('btnBusySend').onclick = () => {
  const menu = $('busySendMenu');
  const open = menu.classList.contains('hidden');
  menu.classList.toggle('hidden', !open);
  $('btnBusySend').setAttribute('aria-expanded', String(open));
  if (open) menu.querySelector('[data-send-mode="steering"]').focus();
};
$('busySendMenu').onclick = (e) => {
  const option = e.target.closest('[data-send-mode]');
  if (!option) return;
  const mode = option.dataset.sendMode;
  $('busySendMenu').classList.add('hidden');
  $('btnBusySend').setAttribute('aria-expanded', 'false');
  send(mode);
};
document.addEventListener('pointerdown', (e) => {
  if (e.target.closest('#busySendMenu, #btnBusySend')) return;
  $('busySendMenu').classList.add('hidden');
  $('btnBusySend').setAttribute('aria-expanded', 'false');
});
$('btnStop').onclick = () => stopRun();
$('btnAttach').onclick = () => $('filePick').click();
$('btnAudio').onclick = toggleRecord;
$('filePick').onchange = (e) => { addFiles(e.target.files); e.target.value = ''; };

/* canvas pane — the model never opens it for you; it only flags the button */
$('btnCanvas').onclick = () => setCanvasOpen(true);
$('canvasClose').onclick = () => {
  if (canvas.editing && canvas.dirty && !confirm('Discard your unsaved canvas edits?')) return;
  canvas.editing = false; canvas.previewing = false; canvas.dirty = false;
  setCanvasOpen(false);
};
$('canvasMode').onclick = () => {
  if (!canvas.editing) return openCanvasEdit();
  if (canvas.previewing) { canvas.previewing = false; syncCanvas(); return; } // back to the editor, draft intact
  if (!canvas.dirty) { canvas.editing = false; syncCanvas(); return; }        // untouched: the saved view
  canvas.previewing = true; syncCanvas();                                     // render the unsaved draft — no discard prompt
};
$('canvasApply').onclick = applyCanvasEdit;
$('canvasType').onchange = (e) => setCanvasType(e.target.value);
$('zoomIn').onclick = zoomIn;
$('zoomOut').onclick = zoomOut;
$('zoomLabel').onclick = zoomReset;
$('zoomFit').onclick = zoomFit;
$('canvasFull').onclick = toggleCanvasFull;
$('canvasReset').onclick = resetCanvasView;
$('canvasRevert').onclick = () => {
  $('canvasCode').value = canvas.loaded;
  canvas.dirty = false;
  $('canvasApply').disabled = true;
  paintCanvasMeta();
};
$('canvasCode').oninput = () => {
  canvas.dirty = $('canvasCode').value !== canvas.loaded;
  $('canvasApply').disabled = !canvas.dirty;
  paintCanvasMeta();
};
$('canvasCode').onkeydown = (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); applyCanvasEdit(); return; }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); applyCanvasEdit(); return; }
  if (e.key === 'Enter' && !e.isComposing) { if (smartEnter(e.target)) e.preventDefault(); return; }
  if (e.key === 'Tab') { if (indentSelection(e.target, e.shiftKey)) e.preventDefault(); }
};
canvasWide.addEventListener('change', () => {
  if (!canvasWide.matches && !canvas.content && !canvas.editing && !canvas.dirty) canvas.open = false;
  syncCanvas();
});

/* ------------------------------ chats / topbar ------------------------------ */
$('newChat').onclick = () => { newChat(); closeMobileSidebar(); };
// the trash in the topbar deletes the chat outright — title, sidebar card and
// canvas go with it, exactly like the sidebar's ✕. (It used to only empty the
// messages, which read as "delete didn't work": the card and title stayed.)
$('clearChat').onclick = () => { if (chat()) deleteChat(chat().id); };
$('exportChat').onclick = () => exportChat();
$('chatTitle').oninput = () => { const c = chat(); if (c) { c.title = $('chatTitle').value || 'Untitled'; renderChatList(); saveChats(); } };

/* --------------------------- modals & popovers --------------------------- */
const openModal = (id) => $(id).classList.remove('hidden');
// the editor popups drop back to "new" when they close, so they never reopen on a stale entry
const closeModal = (id) => {
  if (id === 'mcpEdit') closeMcpEditor();
  if (id === 'alarmEdit') closeAlarmEditor();
  $(id).classList.add('hidden');
};

$('openSettings').onclick = () => { closeMobileSidebar(); openSettings(); };
$('closeSettings').onclick = closeSettings;
$('openModels').onclick = () => { closeMobileSidebar(); openModelsModal(); };
$('openMcp').onclick = () => { openModal('mcp'); loadMcpList().catch(() => {}); };
$('openAlarms').onclick = openAlarms;
$('openGallery').onclick = openGallery;
$('footProvider').onclick = () => { openSettings(); openSettingsTab('providers'); };
$('reloadApp').onclick = async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    if (await flushSettingsAndChats()) {
      location.reload();
      return;
    }
  } catch (error) { toast(error.message, 'err'); }
  button.disabled = false;
};

// [data-close="models"] / [data-close="mcp"] buttons
document.querySelectorAll('[data-close]').forEach((b) => { b.onclick = () => closeModal(b.dataset.close); });
// A click from a text selection that ends outside the sheet can also target the backdrop.
for (const id of ['settings', 'provEdit', 'models', 'mcp', 'mcpEdit', 'alarms', 'alarmEdit', 'mediaGallery']) {
  const modal = $(id);
  let backdropPress = false;
  modal.onpointerdown = (e) => { backdropPress = e.target === modal; };
  modal.onpointerup = (e) => { backdropPress = backdropPress && e.target === modal; };
  modal.onclick = (e) => {
    const dismiss = backdropPress && e.target === modal;
    backdropPress = false;
    if (dismiss) closeModal(id);
  };
}
$('lbClose').onclick = closeLightbox;

document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === '/') { e.preventDefault(); $('input').focus(); return; }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') { e.preventDefault(); newChat(); return; }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if (!$('sideSearch').classList.contains('hidden')) $('chatSearch').focus();
    else openSearch();
    return;
  }
  if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !$('lightbox').classList.contains('hidden')) {
    e.preventDefault();
    lbStep(e.key === 'ArrowLeft' ? -1 : 1);
    return;
  }
  if (e.key !== 'Escape') return;
  // Escape unwinds one layer at a time: lightbox first, then popovers, then the innermost open modal
  if (!$('lightbox').classList.contains('hidden')) return closeLightbox();
  if (document.querySelector('#modelPop:not(.hidden), #reasonPop:not(.hidden), #ctxPop:not(.hidden)')) { closePops(); return; }
  if (!$('alarmEdit').classList.contains('hidden')) return closeModal('alarmEdit');
  if (!$('mcpEdit').classList.contains('hidden')) return closeModal('mcpEdit');
  if (!$('provEdit').classList.contains('hidden')) return closeModal('provEdit');
  if (!$('mcp').classList.contains('hidden')) return closeModal('mcp');
  if (!$('mediaGallery').classList.contains('hidden')) return closeModal('mediaGallery');
  if (!$('alarms').classList.contains('hidden')) return closeModal('alarms');
  if (!$('models').classList.contains('hidden')) return closeModal('models');
  if (!$('settings').classList.contains('hidden')) return closeSettings();
  if (!$('sideSearch').classList.contains('hidden')) return closeSearch();
});

document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => { e.preventDefault(); if (e.dataTransfer?.files?.length) addFiles(e.dataTransfer.files); });

/* On-screen keyboard: Chrome/Android resize the layout viewport for us (see the
   interactive-widget meta tag), so the gap below is 0 there. Other browsers keep
   the layout put and only shrink the visual viewport — expose that gap as --kb so
   the composer, canvas sheet and settings modal lift above the keyboard. */
const vv = window.visualViewport;
if (vv) {
  const setKb = () => {
    /* Only trust the gap when the page isn't zoomed: zooming also makes
       visualViewport.height differ from innerHeight, but that is not a keyboard. */
    const zoomed = Math.abs(vv.scale - 1) > 0.05;
    const gap = Math.round(window.innerHeight - vv.height);
    document.documentElement.style.setProperty('--kb', (!zoomed && gap > 120) ? gap + 'px' : '0px');
  };
  vv.addEventListener('resize', setKb);
  vv.addEventListener('scroll', setKb);
  window.addEventListener('resize', setKb);
}

/* Sticky notices sit just below the header, whose height changes with the layout
   (the mobile header wraps to two rows). util.js measures it whenever a notice is
   shown; keep it in sync when the header reflows for any other reason. */
new ResizeObserver(placeNotices).observe($('topbar'));

/* -------------------------------- boot -------------------------------- */
$('logout').onclick = async () => {
  try {
    if (await flushServerChats() === false) throw new Error('Save the pending chat changes before signing out.');
    await api('auth/logout', 'POST');
    location.reload();
  } catch (error) { toast(error.message, 'err'); }
};

(async () => {
  await login();
  await load(); // applies theme / custom CSS / display prefs through applyUiPrefs()
  // #c=<id> names the conversation: reload or a pasted link lands on it; a
  // missing or unknown id routes to a new chat (routeFromHash renders, too)
  routeFromHash();
  fillSettings();
  setSide(!mobileSidebar.matches && settings.alwaysSidebar);
  loadMcp().catch((err) => notify('MCP servers could not be loaded: ' + err.message, 'err', { id: 'mcp-host', title: 'MCP' }));
  const providersReady = loadProviders().catch((err) => notify('Saved providers could not be loaded: ' + err.message, 'err', { id: 'providers', title: 'Providers' }));
  if (serverMode()) await providersReady;
  loadCanvas().catch((err) => notify('Canvas could not be loaded: ' + err.message, 'err', { id: 'canvas', title: 'Canvas' }));
  startServerChatSync();
  await startAlarmRuntime();
  if (!settings.providers.some((p) => serverMode() ? p.baseUrl : p.apiKey) && !localStorage.getItem('aiui.hello')) {
    localStorage.setItem('aiui.hello', '1');
    setTimeout(() => { openSettings(); toast('Add a provider key (or point at Ollama) to start chatting.'); }, 400);
  }
})().catch((error) => notify(error.message, 'err', { id: 'boot', title: 'Could not start AIUI' }));

export { autoGrow, closeMobileSidebar };
