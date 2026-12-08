/* THE MEDIA GALLERY
   Everything this browser is storing, in one grid: the images, clips and
   documents that tool results carried, and the files that were attached. The
   store keeps metadata apart from the bytes (see media.js), so the list is
   cheap to read and each thumbnail is fetched only when its tile is painted.

   The footer is the honest part: the store is not unbounded, and a part can be
   missing from this grid for a reason the user should be able to read. The
   numbers come from MEDIA_LIMITS, so they cannot drift from the code that
   enforces them. */
import { MEDIA_LIMITS, fmtBytes, mediaDelete, mediaIcon, mediaKind, mediaList, mediaOpen, mediaUrl } from './media.js';
import { $, toast } from './util.js';
import { serverMode } from './server-api.js';

export function openGallery() {
  $('mediaGallery').classList.remove('hidden');
  $('galLimits').textContent = serverMode()
    ? 'Images use compressed previews. Open an image to load the original. The server accepts up to 48 MB per part.'
    : `Each chat keeps up to ${MEDIA_LIMITS.keep} parts or ${fmtBytes(MEDIA_LIMITS.total)}; past that its oldest go first, except the newest ${MEDIA_LIMITS.keepNew}. `
    + `A part is never stored when it is empty, when it is over ${fmtBytes(MEDIA_LIMITS.maxPart)} (${fmtBytes(MEDIA_LIMITS.maxFile)} for an unknown file type), `
    + `or when the browser refuses the write — without IndexedDB the fallback holds ${fmtBytes(MEDIA_LIMITS.local)}. `
    + 'Deleting a part here cannot be undone: chats that showed it keep the reference and say it is gone.';
  renderGallery();
}

export function closeGallery() {
  $('mediaGallery').classList.add('hidden');
}

/* One tile: the picture itself when there is one, its kind's icon otherwise. */
function tile(rec) {
  const kind = mediaKind(rec);
  const el = document.createElement('div');
  el.className = 'gal-tile';
  el.dataset.id = rec.id;
  el.tabIndex = 0;
  el.title = `${rec.name || kind} — ${fmtBytes(rec.bytes)}`;
  if (kind === 'image') {
    const img = document.createElement('img');
    img.className = 'gal-thumb';
    img.loading = 'lazy';
    img.alt = rec.name || 'image';
    mediaUrl(rec.id, { preview: true, info: rec }).then((url) => {
      if (url) img.src = url;
      else el.classList.add('gone');   // pruned: metadata outlived the bytes
    });
    el.append(img);
  } else {
    const icon = document.createElement('i');
    icon.className = `${mediaIcon(kind)} gal-ico`;
    el.append(icon);
  }
  const sub = document.createElement('span');
  sub.className = 'gal-sub';
  sub.textContent = rec.name || kind;
  const when = document.createElement('small');
  when.className = 'gal-when';
  when.textContent = `${fmtBytes(rec.bytes)} · ${rec.src || kind} · ${new Date(rec.ts || Date.now()).toLocaleString()}`;
  el.append(sub, when);
  const x = document.createElement('button');
  x.className = 'gal-x icon-btn round';
  x.dataset.del = rec.id;
  x.title = 'Delete media';
  x.innerHTML = '<i class="ri-close-line"></i>';
  el.append(x);
  return el;
}

async function renderGallery() {
  const rows = await mediaList().catch(() => []);
  const grid = $('galGrid');
  grid.replaceChildren(...rows.map(tile));
  $('galEmpty').classList.toggle('hidden', rows.length > 0);
  const total = rows.reduce((n, r) => n + (r.bytes || 0), 0);
  const chats = new Set(rows.flatMap((r) => String(r.chatId || '').split(' ').filter(Boolean))).size;
  $('galStats').textContent = rows.length
    ? `${rows.length} ${rows.length === 1 ? 'part' : 'parts'} · ${fmtBytes(total)} across ${chats} chat${chats === 1 ? '' : 's'}`
    : 'Empty';
}

$('galRefresh').onclick = () => renderGallery();

$('galGrid').onclick = async (ev) => {
  const del = ev.target.closest('[data-del]');
  if (del) {
    if (!confirm('Delete this part? Chats that showed it will say it is gone.')) return;
    await mediaDelete(del.dataset.del);
    toast('Deleted.');
    renderGallery();
    return;
  }
  const t = ev.target.closest('.gal-tile');
  if (t?.dataset.id) mediaOpen(t.dataset.id);
};

// the grid is a list of buttons in all but markup: Enter/Space opens the tile
$('galGrid').onkeydown = (ev) => {
  if (ev.key !== 'Enter' && ev.key !== ' ') return;
  const t = ev.target.closest?.('.gal-tile');
  if (!t?.dataset.id) return;
  ev.preventDefault();
  mediaOpen(t.dataset.id);
};
