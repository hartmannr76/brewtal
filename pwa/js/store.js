/**
 * Persistent client-side store for paired BrewDial boards and UI preferences.
 * Everything stays on the user's device in localStorage (no user accounts).
 */

const KEY_BOARDS = 'brewdial.pwa.boards.v1';
const KEY_ACTIVE = 'brewdial.pwa.active.v1';
const KEY_UNITS  = 'brewdial.pwa.units.v1';
const KEY_BROKER = 'brewdial.pwa.broker.v1';

export const DEFAULT_BROKER = 'wss://broker.emqx.io:8084/mqtt';

const BOARD_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const BOARD_KEY_RE = /^[A-Za-z0-9_-]{43}$/;

export function isValidBoardId(id) {
  return typeof id === 'string' && BOARD_ID_RE.test(id.trim());
}

export function isValidBoardKey(key) {
  return typeof key === 'string' && BOARD_KEY_RE.test(key.trim());
}

export function isValidBrokerUrl(url) {
  if (typeof url !== 'string' || !url.trim()) return false;
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol === 'wss:') return true;
    if (parsed.protocol === 'ws:') {
      const isHttps = typeof location !== 'undefined' && location.protocol === 'https:';
      const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]';
      return !isHttps || isLocal;
    }
    return false;
  } catch {
    return false;
  }
}

export function getBoards() {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY_BOARDS) || '[]');
    return Array.isArray(raw) ? raw.filter((b) => b && isValidBoardId(b.id)) : [];
  } catch {
    return [];
  }
}

export function saveBoards(boards) {
  localStorage.setItem(KEY_BOARDS, JSON.stringify(boards));
}

export function upsertBoard(id, name, key) {
  const cleanId = (id || '').trim();
  if (!isValidBoardId(cleanId)) return null;
  const cleanKey = typeof key === 'string' ? key.trim() : '';
  const validKey = cleanKey && isValidBoardKey(cleanKey) ? cleanKey : '';
  const boards = getBoards();
  const existing = boards.find((b) => b.id === cleanId);
  if (existing) {
    if (name && name.trim()) existing.name = name.trim();
    if (validKey) existing.key = validKey;
  } else {
    const rec = {
      id: cleanId,
      name: (name && name.trim()) || `Fermenter ${boards.length + 1} (${cleanId.slice(-4)})`,
      addedAt: Date.now(),
    };
    if (validKey) rec.key = validKey;
    boards.push(rec);
  }
  saveBoards(boards);
  setActiveBoardId(cleanId);
  return boards.find((b) => b.id === cleanId);
}

export function removeBoard(id) {
  const boards = getBoards().filter((b) => b.id !== id);
  saveBoards(boards);
  if (getActiveBoardId() === id) {
    setActiveBoardId(boards[0] ? boards[0].id : '');
  }
  return boards;
}

export function getActiveBoardId() {
  return localStorage.getItem(KEY_ACTIVE) || '';
}

export function setActiveBoardId(id) {
  if (id) localStorage.setItem(KEY_ACTIVE, id);
  else localStorage.removeItem(KEY_ACTIVE);
}

export function getUnits() {
  return localStorage.getItem(KEY_UNITS) === 'C' ? 'C' : 'F';
}

export function setUnits(u) {
  localStorage.setItem(KEY_UNITS, u === 'C' ? 'C' : 'F');
}

export function getBroker() {
  const stored = localStorage.getItem(KEY_BROKER);
  return stored && isValidBrokerUrl(stored) ? stored : DEFAULT_BROKER;
}

export function setBroker(url) {
  const v = (url || '').trim();
  if (!v) {
    localStorage.removeItem(KEY_BROKER);
    return true;
  }
  if (!isValidBrokerUrl(v)) return false;
  localStorage.setItem(KEY_BROKER, v);
  return true;
}
