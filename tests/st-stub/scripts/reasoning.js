// Fake of SillyTavern's /scripts/reasoning.js: one <think> template.
export const reasoning_templates = [{ name: 'think', prefix: '<think>', suffix: '</think>' }];

export function parseReasoningFromString(text, _options, template) {
  const value = String(text ?? '');
  const start = value.indexOf(template.prefix);
  const end = value.indexOf(template.suffix);
  if (start !== 0 || end < 0) return null;
  return {
    reasoning: value.slice(template.prefix.length, end),
    content: value.slice(end + template.suffix.length),
  };
}
