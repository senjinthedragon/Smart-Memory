// Fake of SillyTavern's /scripts/macros.js.
export const MacrosParser = {
  registered: new Map(),
  registerMacro(name, value) {
    this.registered.set(name, value);
  },
  unregisterMacro(name) {
    this.registered.delete(name);
  },
};
