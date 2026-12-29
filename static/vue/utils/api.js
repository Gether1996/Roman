export function getCookie(name) {
  const value = `; ${document.cookie}`;
  const parts = value.split(`; ${name}=`);
  if (parts.length === 2) {
    return decodeURIComponent(parts.pop().split(';').shift());
  }
  return '';
}

/** The CSRF cookie comes with every page, but a long-open tab can lose it
 *  (cleared or expired cookies) and every POST would then fail with 403. */
async function csrfToken() {
  if (!getCookie('csrftoken')) {
    await fetch('/', { credentials: 'same-origin', cache: 'no-store' }).catch(() => null);
  }
  return getCookie('csrftoken');
}

const GET_LIMIT = 20000;

/** Reading gives up after 20 s, so the page can say it. Sending never does: it may have been done although the answer has not come.
 *  An own `signal` replaces the limit. */
export async function fetchJSON(url, options = {}) {
  const config = {
    credentials: 'same-origin',
    headers: {
      Accept: 'application/json',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
    ...options,
  };

  const method = (config.method || 'GET').toUpperCase();
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    config.headers['X-CSRFToken'] = await csrfToken();
  } else if (!config.signal && AbortSignal.timeout) {
    config.signal = AbortSignal.timeout(GET_LIMIT);
  }

  const response = await fetch(url, config);
  const contentType = response.headers.get('content-type') || '';
  const data = contentType.includes('application/json')
    ? await response.json()
    : await response.text();

  if (!response.ok) {
    const error = new Error('Request failed');
    error.status = response.status;
    error.data = data;
    throw error;
  }

  return data;
}

/** Every refusal of the server comes in both languages; anything else (an error page, no answer) gets the text of the page. */
export function localizedBackendMessage(data, locale, fallback) {
  return (data && typeof data === 'object' && (locale === 'en' ? data.message_en : data.message_sk)) || fallback;
}
