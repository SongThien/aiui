function make(tag, className, text) {
  const element = document.createElement(tag);
  element.className = className;
  if (text) element.textContent = text;
  return element;
}

function excerpt(message, fallback) {
  const text = [...(message?.querySelectorAll('.msg-body > .content') || [])]
    .map((part) => part.textContent).join(' ').trim().replace(/\s+/g, ' ');
  return text ? `${text.slice(0, 280)}${text.length > 280 ? '…' : ''}` : fallback;
}

export function createTurnNavigation(thread, jump, save) {
  const panel = make('nav', 'turn-navigation');
  panel.setAttribute('aria-label', 'Chat turns');
  panel.hidden = true;
  const list = make('div', 'turn-navigation-list');
  const preview = make('div', 'turn-navigation-preview');
  preview.id = 'turnNavigationPreview';
  preview.inert = true;
  preview.setAttribute('aria-hidden', 'true');
  const header = make('div', 'turn-navigation-header');
  const heading = make('div', 'turn-navigation-title');
  const body = make('div', 'turn-navigation-excerpt');
  const bookmark = make('button', 'turn-navigation-bookmark');
  bookmark.type = 'button';
  const bookmarkIcon = make('i', 'ri-bookmark-line');
  bookmarkIcon.setAttribute('aria-hidden', 'true');
  bookmark.append(bookmarkIcon);
  header.append(heading, bookmark);
  preview.append(header, body);
  panel.append(list, preview);
  thread.after(panel);

  let chat;
  let entries = [];
  let selected = null;
  let hoverDismissed = false;
  let current = null;
  let tabStop = null;
  let frame = 0;

  function setTabStop(entry) {
    if (tabStop) tabStop.button.tabIndex = -1;
    tabStop = entry;
    if (entry) entry.button.tabIndex = 0;
  }

  function close() {
    if (selected) selected.button.setAttribute('aria-expanded', 'false');
    selected = null;
    preview.inert = true;
    preview.setAttribute('aria-hidden', 'true');
    preview.classList.remove('open', 'moving');
  }

  function positionPreview() {
    if (!selected) return;
    const panelTop = panel.getBoundingClientRect().top;
    const marker = selected.button.getBoundingClientRect();
    const threadRect = thread.getBoundingClientRect();
    const top = Math.max(threadRect.top + 4, Math.min(marker.top, threadRect.bottom - preview.offsetHeight - 4));
    preview.style.top = `${top - panelTop}px`;
  }

  function paintBookmark(entry) {
    const marked = !!chat.turnBookmarks?.includes(entry.id);
    entry.button.classList.toggle('bookmarked', marked);
    if (selected === entry) {
      bookmark.setAttribute('aria-pressed', String(marked));
      bookmark.setAttribute('aria-label', marked ? 'Remove bookmark' : 'Bookmark turn');
      bookmark.title = bookmark.getAttribute('aria-label');
      bookmarkIcon.className = marked ? 'ri-bookmark-fill' : 'ri-bookmark-line';
    }
  }

  function show(entry) {
    if (selected === entry) return;
    if (selected) {
      selected.button.setAttribute('aria-expanded', 'false');
      preview.classList.add('moving');
    }
    selected = entry;
    entry.button.setAttribute('aria-expanded', 'true');
    heading.textContent = entry.title;
    const replies = [...entry.turn.querySelectorAll(':scope > .msg.assistant')];
    const reply = replies.map((message) => excerpt(message, '')).find(Boolean);
    body.textContent = reply || (replies.length ? 'No text in the reply' : 'No reply yet');
    paintBookmark(entry);
    preview.inert = false;
    preview.setAttribute('aria-hidden', 'false');
    positionPreview();
    preview.classList.add('open');
  }

  function navigate(entry) {
    hoverDismissed = true;
    close();
    jump(entry.turn);
  }

  bookmark.onclick = () => {
    if (!selected) return;
    const ids = new Set(chat.turnBookmarks || []);
    if (ids.has(selected.id)) ids.delete(selected.id);
    else ids.add(selected.id);
    chat.turnBookmarks = [...ids];
    paintBookmark(selected);
    save();
  };

  panel.addEventListener('pointerleave', () => {
    if (!panel.contains(document.activeElement)) close();
  });
  panel.addEventListener('focusout', (event) => {
    if (panel.contains(event.relatedTarget)) return;
    close();
    setTabStop(current);
  });
  panel.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && selected) {
      event.stopPropagation();
      selected.button.focus();
      hoverDismissed = true;
      close();
    }
  });
  document.addEventListener('pointerdown', (event) => {
    if (!panel.contains(event.target)) close();
  });
  list.addEventListener('scroll', positionPreview, { passive: true });

  function makeEntry(turn, index) {
    const opening = turn.querySelector(':scope > .msg.user');
    if (!opening?.dataset.mid) return null;
    const title = excerpt(opening, 'Message with attachments');
    const button = make('button', 'turn-navigation-marker');
    button.type = 'button';
    button.setAttribute('aria-label', `Turn ${index + 1}. ${title}`);
    button.setAttribute('aria-controls', preview.id);
    button.setAttribute('aria-expanded', 'false');
    button.tabIndex = -1;
    const entry = { id: opening.dataset.mid, turn, title, button };
    button.addEventListener('pointerenter', (event) => {
      if (event.pointerType !== 'touch' && !hoverDismissed) show(entry);
    });
    button.addEventListener('pointermove', (event) => {
      if (!hoverDismissed || event.pointerType === 'touch' || (!event.movementX && !event.movementY)) return;
      hoverDismissed = false;
      show(entry);
    });
    button.addEventListener('focus', () => { setTabStop(entry); show(entry); });
    button.addEventListener('click', () => navigate(entry));
    button.addEventListener('keydown', (event) => {
      const key = event.key;
      if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(key)) return;
      event.preventDefault();
      const from = entries.indexOf(entry);
      const last = entries.length - 1;
      const to = key === 'Home' ? 0 : key === 'End' ? last : Math.max(0, Math.min(last, from + (key === 'ArrowUp' ? -1 : 1)));
      entries[to].button.focus();
    });
    paintBookmark(entry);
    return entry;
  }

  function sync() {
    cancelAnimationFrame(frame);
    if (panel.hidden) return;
    frame = requestAnimationFrame(() => {
      const { top, height } = thread.getBoundingClientRect();
      panel.style.top = `${thread.offsetTop + height * 0.22}px`;
      panel.style.setProperty('--turn-preview-width', `${thread.clientWidth - 48}px`);
      list.style.maxHeight = `${height * 0.55}px`;
      const guide = top + Math.min(90, height * 0.22);
      const atEnd = thread.scrollHeight - thread.scrollTop - thread.clientHeight <= 4;
      const next = atEnd ? entries.at(-1)
        : entries.findLast((entry) => entry.turn.getBoundingClientRect().top <= guide) || entries[0];
      if (next !== current) {
        current?.button.removeAttribute('aria-current');
        current = next;
        current.button.setAttribute('aria-current', 'location');
        if (!panel.contains(document.activeElement)) setTabStop(current);
        const markerTop = current.button.offsetTop;
        if (markerTop < list.scrollTop) list.scrollTop = markerTop;
        else if (markerTop + current.button.offsetHeight > list.scrollTop + list.clientHeight) {
          list.scrollTop = markerTop + current.button.offsetHeight - list.clientHeight;
        }
      }
      positionPreview();
    });
  }

  function render(nextChat, inner) {
    close();
    hoverDismissed = false;
    current = null;
    setTabStop(null);
    chat = nextChat;
    const userTurns = inner ? [...inner.querySelectorAll(':scope > .turn:has(> .msg.user)')] : [];
    entries = userTurns.map(makeEntry).filter(Boolean);
    panel.hidden = !entries.length;
    thread.classList.toggle('has-turn-navigation', !panel.hidden);
    list.replaceChildren(...entries.map(({ button }) => button));
    sync();
  }

  return { render, sync };
}
