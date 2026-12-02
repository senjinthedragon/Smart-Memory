// Fake of SillyTavern's /scripts/extensions/shared.js.
import { host } from './host.mjs';

export const ConnectionManagerRequestService = {
  async sendRequest(profileId, messages, limit) {
    const prompt = Array.isArray(messages) ? messages.map((m) => m.content).join('\n') : messages;
    host.modelCalls.push({ kind: 'profile', profileId, prompt, limit });
    return { content: await host.model(String(prompt ?? ''), { profileId, limit }) };
  },
};

export function isWebLlmSupported() {
  return false;
}

export async function generateWebLlmChatPrompt() {
  return '';
}
