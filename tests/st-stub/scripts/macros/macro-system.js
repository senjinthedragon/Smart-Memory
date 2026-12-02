// Fake of SillyTavern's /scripts/macros/macro-system.js.
export const macros = {
  registry: {
    registerMacro() {},
    unregisterMacro() {},
  },
  category: new Proxy({}, { get: (_target, name) => String(name) }),
};
