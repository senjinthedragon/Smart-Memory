// Fake of SillyTavern's /scripts/chats.js. Hiding marks the messages the way
// SillyTavern does (is_system) and records the call.
import { host } from '../host.mjs';

export async function hideChatMessageRange(start, end, unhide) {
  host.hidden.push({ start, end, unhide });
  for (let i = start; i <= end && i < host.chat.length; i++) {
    if (host.chat[i]) host.chat[i].is_system = !unhide;
  }
}
