/**
 * An authenticator code as people type it: six digits, optionally split in the middle by a space
 * or a hyphen ("123 456"), the way apps show it. The form strips the separator before checking.
 * Used as the `pattern` of every authenticator-code field, with `maxlength={7}`.
 */
export const TOTP_PATTERN = '[0-9]{3}[ \\-]?[0-9]{3}';

/** Shown by the browser when the field does not match. */
export const TOTP_HINT = 'Six digits, with or without a space in the middle';
