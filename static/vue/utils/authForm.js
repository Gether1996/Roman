// Checks shared by the sign-in window and the page for a new password.

export const isEmail = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);

/** Errors of a new password typed twice (keys: password, confirm). */
export function newPasswordErrors(password, confirm, t) {
  const errors = {};
  if (!password) errors.password = t('auth.missingPassword');
  else if (password.length < 8) errors.password = t('auth.passwordTooShort');
  else if (!confirm) errors.confirm = t('auth.missingField');
  else if (password !== confirm) errors.confirm = t('auth.passwordMismatch');
  return errors;
}

export function focusFirstError(form) {
  form?.querySelector('[aria-invalid="true"]')?.focus();
}
