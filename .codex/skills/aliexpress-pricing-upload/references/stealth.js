// Stealth init script — LAST RESORT ONLY. Normally you should NOT load this.
//
// Read this before using it:
//
// When you attach to a real Chrome over CDP (the documented flow in SKILL.md),
// the fingerprint is ALREADY clean. Measured on Chrome 150 + agent-browser 0.33:
//   navigator.webdriver         false
//   navigator.plugins           5, and [object PluginArray] (a real PluginArray)
//   window.chrome.loadTimes     native function
//   WebGL vendor                Google Inc. (NVIDIA) / real ANGLE D3D11 renderer
//   CDP Runtime leak probe      false
//
// There is nothing left for a stealth patch to fix, and patching anyway makes
// things WORSE. Every override below is itself detectable: a spoofed getter's
// Function.prototype.toString does not say "[native code]" unless carefully
// masked, and a fake PluginArray fails an Object.prototype.toString check.
// The previous version of this file replaced the genuine window.chrome with
// plain JS stubs and faked navigator.plugins as [1,2,3,4,5] — both are cheaper
// to detect than the signals they were hiding.
//
// So: only load this if check-browser.sh --attached reports a real FAIL you
// cannot fix at the launch layer. Fix the launch first. Always.
//
// Load with:
//   agent-browser --session csp --cdp 9222 \
//     --init-script .claude/skills/aliexpress-pricing-upload/references/stealth.js \
//     open <url>

(() => {
  'use strict';

  // Make a patched function/getter indistinguishable from a native one.
  // Without this, a site calls fn.toString() and sees our JS source.
  const nativeToString = Function.prototype.toString;
  const patched = new WeakMap();

  function masqueradeAsNative(fn, name) {
    patched.set(fn, `function ${name}() { [native code] }`);
    return fn;
  }

  // Install a single toString proxy that reports native source for anything we
  // patched, and defers to the real toString for everything else.
  const proxiedToString = new Proxy(nativeToString, {
    apply(target, thisArg, args) {
      if (patched.has(thisArg)) return patched.get(thisArg);
      return Reflect.apply(target, thisArg, args);
    },
  });
  masqueradeAsNative(proxiedToString, 'toString');
  Function.prototype.toString = proxiedToString;

  // Define an accessor whose getter also survives a toString() probe.
  function defineNativeGetter(obj, prop, getter) {
    masqueradeAsNative(getter, `get ${prop}`);
    Object.defineProperty(obj, prop, { get: getter, configurable: true, enumerable: false });
  }

  // --- 1. navigator.webdriver -------------------------------------------
  // ONLY patch if it is actually true. On the documented CDP-attach flow it is
  // already false, and redefining it then just adds a detectable accessor.
  if (navigator.webdriver === true) {
    defineNativeGetter(Navigator.prototype, 'webdriver', () => false);
  }

  // --- 2. navigator.plugins ---------------------------------------------
  // Deliberately NOT patched. A real Chrome reports a PluginArray; any array or
  // plain-object stand-in fails Object.prototype.toString.call(navigator.plugins)
  // === '[object PluginArray]'. An empty-but-genuine PluginArray is far less
  // suspicious than a fake non-empty one. If plugins.length is 0 you are on a
  // self-launched automation browser — fix that at the launch layer instead.

  // --- 3. window.chrome --------------------------------------------------
  // Deliberately NOT clobbered. Real Chrome's chrome.loadTimes / chrome.csi are
  // native functions; replacing them with JS stubs is a strong bot signal.
  // Only fill in a MISSING chrome object (which real Chrome never lacks).
  if (typeof window.chrome !== 'object' || window.chrome === null) {
    Object.defineProperty(window, 'chrome', {
      value: {},
      writable: true,
      configurable: true,
      enumerable: true,
    });
  }

  // --- 4. Permissions API ------------------------------------------------
  // Only align the notifications mismatch (state 'prompt' while
  // Notification.permission is 'denied' is a headless tell). Everything else
  // passes through untouched so real permission queries keep working.
  if (navigator.permissions && navigator.permissions.query) {
    const realQuery = navigator.permissions.query.bind(navigator.permissions);
    const wrapped = function query(parameters) {
      if (parameters && parameters.name === 'notifications' &&
          typeof Notification !== 'undefined' &&
          Notification.permission === 'denied') {
        return Promise.resolve({
          state: 'prompt',
          name: 'notifications',
          onchange: null,
          addEventListener() {},
          removeEventListener() {},
          dispatchEvent() { return false; },
        });
      }
      return realQuery(parameters);
    };
    masqueradeAsNative(wrapped, 'query');
    navigator.permissions.query = wrapped;
  }

  // --- 5. Headless-only gaps --------------------------------------------
  // Patch only when genuinely absent — on headed real Chrome these are all fine.
  if (navigator.hardwareConcurrency === 0) {
    defineNativeGetter(Navigator.prototype, 'hardwareConcurrency', () => 8);
  }
  if (!navigator.languages || navigator.languages.length === 0) {
    defineNativeGetter(Navigator.prototype, 'languages',
      () => Object.freeze(['zh-CN', 'zh', 'en']));
  }

  // --- 6. Stale automation-framework globals ----------------------------
  // Harmless to remove; present only under old PhantomJS/Selenium stacks.
  for (const k of ['callPhantom', '_phantom', '__phantomas', '__nightmare',
                   '_selenium', '__selenium_evaluate', '__webdriver_evaluate',
                   '__driver_evaluate', '__fxdriver_evaluate']) {
    try { delete window[k]; } catch (_) { /* non-configurable: ignore */ }
  }
})();
