// Fake of SillyTavern's /scripts/extensions.js.
import { host } from './host.mjs';

export const extension_settings = host.extension_settings;

export function getContext() {
  return {
    chat: host.chat,
    chatMetadata: host.chatMetadata,
    characters: host.characters,
    groups: host.groups,
    groupId: host.groupId,
    characterId: host.characterId,
    chatId: host.chatId,
    name1: host.name1,
    name2: host.name2,
    maxContext: host.maxContext,
    extensionSettings: host.extension_settings,
    saveMetadata: async () => {
      host.saves.metadata++;
      // A test can make a save take time, or switch chats while it runs.
      if (host.onSaveMetadata) await host.onSaveMetadata();
    },
    saveMetadataDebounced: () => {
      host.saves.metadata++;
    },
    saveSettingsDebounced: () => {
      host.saves.settings++;
    },
  };
}

// Under Node there is no page to put the settings panel in. The browser
// harness (dev/browser-harness) sets host.renderTemplate to get the real one.
export async function renderExtensionTemplateAsync(...args) {
  return host.renderTemplate ? host.renderTemplate(...args) : '';
}
