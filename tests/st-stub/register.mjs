// Loaded with `node --import` before the tests. Two jobs:
//
// 1. Redirect every import that leaves the extension folder (SillyTavern's own
//    modules, reached through ../../../ paths) to the fake module of the same
//    name in this folder. Extension code is loaded unchanged.
// 2. Provide the few browser globals extension code touches at call time.
//
// With this in place the tier modules run under plain Node, so their real
// control flow can be tested with a fake chat and a fake model.

import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const stubDir = path.dirname(fileURLToPath(import.meta.url));
const extRoot = path.resolve(stubDir, '..', '..');

registerHooks({
  resolve(specifier, context, nextResolve) {
    const parent = context.parentURL?.startsWith('file:') ? fileURLToPath(context.parentURL) : '';
    if (specifier.startsWith('../') && path.dirname(parent) === extRoot) {
      const target = path.resolve(extRoot, specifier);
      if (!target.startsWith(extRoot + path.sep)) {
        const tail = specifier.replace(/^(\.\.\/)+/, '');
        return { url: pathToFileURL(path.join(stubDir, tail)).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
});

// A stand-in for jQuery objects and DOM nodes: every property is a function
// that returns the same stand-in, so chains like $('#x').val(1).on(...) run
// without a document. It reads as an empty string or 0 where a value is used.
function inert() {
  const fn = function () {
    return proxy;
  };
  const proxy = new Proxy(fn, {
    get(_target, prop) {
      if (prop === Symbol.toPrimitive) return () => '';
      if (prop === 'length') return 0;
      if (prop === 'then') return undefined; // not a promise
      if (prop === Symbol.iterator) return function* () {};
      return proxy;
    },
    apply() {
      return proxy;
    },
  });
  return proxy;
}

// jQuery(fn) registers a ready handler. There is no document to become ready,
// so the handlers are collected and a test runs them when it wants the
// extension initialised (see startExtension in host.mjs).
globalThis.__stReadyHandlers = [];
const inertRoot = inert();
globalThis.$ = globalThis.jQuery = new Proxy(inertRoot, {
  apply(_target, _thisArg, args) {
    if (typeof args[0] === 'function') globalThis.__stReadyHandlers.push(args[0]);
    return inertRoot;
  },
});
globalThis.toastr = { info() {}, success() {}, warning() {}, error() {}, clear() {} };
globalThis.document = {
  querySelector: () => null,
  querySelectorAll: () => [],
  getElementById: () => null,
  createElement: () => inert(),
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent() {},
  body: inert(),
};
