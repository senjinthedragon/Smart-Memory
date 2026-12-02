// Fake of SillyTavern's /scripts/tokenizers.js: four characters per token.
export async function getTokenCountAsync(text) {
  return Math.ceil(String(text ?? '').length / 4);
}
