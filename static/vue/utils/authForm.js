// Checks shared by the sign-in window and the page for a new password.

export const isEmail = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);

/** What is wrong with a new password, empty when nothing. It is typed once, the field can show it. */
export function newPasswordError(password, t) {
  if (!password) return t('auth.missingPassword');
  return password.length < 8 ? t('auth.passwordTooShort') : '';
}

export function focusFirstError(form) {
  form?.querySelector('[aria-invalid="true"]')?.focus();
}
