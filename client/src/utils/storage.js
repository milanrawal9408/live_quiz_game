const THEME_KEY = 'livequiz_theme';
const PLAYER_ID_KEY = 'livequiz_player_id';
const PLAYER_NAME_KEY = 'livequiz_player_name';
const QUIZ_CODE_KEY = 'livequiz_quiz_code';
const HOST_SECRET_KEY = 'livequiz_host_secret';

function createUuid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export function getSavedTheme() {
  try {
    const val = localStorage.getItem(THEME_KEY);
    return val === 'light' || val === 'dark' ? val : 'dark';
  } catch {
    return 'dark';
  }
}

export function saveTheme(theme) {
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    // ignore storage errors
  }
}

export function getOrCreatePlayerId() {
  try {
    let id = localStorage.getItem(PLAYER_ID_KEY);
    if (!id) {
      id = createUuid();
      localStorage.setItem(PLAYER_ID_KEY, id);
    }
    return id;
  } catch {
    return createUuid();
  }
}

export function resetPlayerId() {
  const id = createUuid();
  try {
    localStorage.setItem(PLAYER_ID_KEY, id);
  } catch {
    // ignore
  }
  return id;
}

export function getSavedSession() {
  try {
    return {
      playerId: localStorage.getItem(PLAYER_ID_KEY) || '',
      playerName: localStorage.getItem(PLAYER_NAME_KEY) || '',
      quizCode: localStorage.getItem(QUIZ_CODE_KEY) || '9PM-LIVE'
    };
  } catch {
    return { playerId: '', playerName: '', quizCode: '9PM-LIVE' };
  }
}

export function saveSession({ playerId, playerName, quizCode }) {
  try {
    if (playerId) localStorage.setItem(PLAYER_ID_KEY, playerId);
    if (playerName !== undefined) localStorage.setItem(PLAYER_NAME_KEY, playerName);
    if (quizCode !== undefined) localStorage.setItem(QUIZ_CODE_KEY, quizCode);
  } catch {
    // ignore
  }
}

export function clearActiveQuizSession() {
  try {
    localStorage.removeItem(QUIZ_CODE_KEY);
  } catch {
    // ignore
  }
}

export function getSavedHostSecret() {
  try {
    return localStorage.getItem(HOST_SECRET_KEY) || '';
  } catch {
    return '';
  }
}

export function saveHostSecret(secret) {
  try {
    if (secret) {
      localStorage.setItem(HOST_SECRET_KEY, secret);
    } else {
      localStorage.removeItem(HOST_SECRET_KEY);
    }
  } catch {
    // ignore
  }
}
