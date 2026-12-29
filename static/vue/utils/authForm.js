// Checks shared by the sign-in window and the page for a new password.

export const isEmail = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);

/** Key of the text saying what is wrong with a new password, empty when nothing. It is typed once, the field can show it. */
export function newPasswordError(password) {
  if (!password) return 'auth.missingPassword';
  return password.length < 8 ? 'auth.passwordTooShort' : '';
}

export function focusFirstError(form) {
  form?.querySelector('[aria-invalid="true"]')?.focus();
}
