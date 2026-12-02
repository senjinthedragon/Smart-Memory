// Fake of SillyTavern's /scripts/popup.js. Every popup is confirmed.
export const POPUP_TYPE = { TEXT: 1, CONFIRM: 2, INPUT: 3, DISPLAY: 4 };
export async function callGenericPopup() {
  return true;
}
