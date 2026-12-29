// Anything typed by a client must go through this before it is put into HTML (e.g. the `html` of a dialog).
export function escapeHtml(value) {
  return String(value || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function normalizeText(value) {
  return (value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

// Massage names are stored in Slovak (backend). For the EN UI, translate the
// couple of Slovak words that appear in them so customers see English.
export function formatServiceName(name, locale) {
  if (locale !== 'en' || !name) {
    return name || '';
  }
  return name
    .replace(/mas\u00e1\u017e/g, 'massage')
    .replace(/Mas\u00e1\u017e/g, 'Massage')
    .replace(/syst\u00e9m/gi, 'system');
}

export const phoneHref = (number) => `tel:${String(number).replace(/[^+\d]/g, '')}`;
