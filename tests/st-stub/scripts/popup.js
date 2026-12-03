// Fake of SillyTavern's /scripts/popup.js. Every popup is confirmed unless the
// test put a function in host.popup, which then answers instead: 1 for the
// affirmative button, 0 for the negative one, null for a dismissed dialog.
import { host } from '../host.mjs';

export const POPUP_TYPE = { TEXT: 1, CONFIRM: 2, INPUT: 3, DISPLAY: 4 };
export const POPUP_RESULT = { AFFIRMATIVE: 1, NEGATIVE: 0, CANCELLED: null };
export async function callGenericPopup(content, type, inputValue, options) {
  host.popups.push({ content, type, options });
  return host.popup ? host.popup(content, type, options) : POPUP_RESULT.AFFIRMATIVE;
}
