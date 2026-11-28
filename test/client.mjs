/**
 * Client-half checks: load `client.js` the way the browser module loader does and
 * drive the registered settings page with a stubbed Host.
 *
 * The client half is a classic script that talks to `window.__ModuleLoader__`, so
 * this harness provides that global plus the platform seed modules it requires.
 * It renders nothing — the component is invoked as a plain function with mocked
 * React hooks, which is enough to catch wiring mistakes without a DOM.
 *
 * Usage: `node test/client.mjs`
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = await readFile(path.join(here, '..', 'client.js'), 'utf8');

let passed = 0;
const failures = [];

/**
 * @param {string} label - check name.
 * @param {() => unknown | Promise<unknown>} body - the check.
 */
async function check(label, body) {
  try {
    await body();
    passed += 1;
    process.stdout.write(`ok   ${label}\n`);
  } catch (error) {
    failures.push([label, error]);
    process.stdout.write(`FAIL ${label}: ${error?.message ?? error}\n`);
  }
}

// Evaluate the script the way a classic <script> tag would: with `window`,
// `document` and `require` in scope, then run the factory it registered.
let registration;
const documentStub = {
  querySelector: () => null,
  createElement: () => ({ dataset: {}, textContent: '' }),
  head: { appendChild: () => {} },
};
globalThis.document = documentStub;
const windowStub = {
  addEventListener: () => {},
  removeEventListener: () => {},
  __ModuleLoader__: {
    load: (entry) => {
      registration = entry;
    },
  },
};

/** Minimal React substitute: the component only needs hooks and createElement. */
function createReactStub() {
  return {
    createElement: (type, props, ...children) => ({ type, props, children }),
    createContext: (value) => ({ value, Provider: Symbol('Provider') }),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useContext: (context) => (context && context.value !== undefined ? context.value : undefined),
  };
}

const reactStub = createReactStub();
const required = [];
const requireStub = (specifier) => {
  required.push(specifier);
  if (specifier === 'react') return reactStub;
  if (specifier === 'react/jsx-runtime') return { jsx: () => ({}), jsxs: () => ({}) };
  if (specifier === '@deepseek-ai/dsh-client-ui-primitives') return { Switch: () => ({ type: 'Switch' }), Button: () => ({}) };
  throw new Error(`unexpected require(${specifier})`);
};

const runner = new Function('window', 'document', 'require', source);
runner(windowStub, documentStub, requireStub);
assert.ok(registration, 'client.js must call window.__ModuleLoader__.load');

const exportsObject = registration.factory(requireStub);

await check('registers under the package name', () => {
  assert.equal(registration.id, 'dsh-feishu-plugin');
});

await check('exports the Cordis plugin shape', () => {
  assert.equal(typeof exportsObject.apply, 'function');
  assert.deepEqual(exportsObject.inject, ['slots']);
  assert.equal(exportsObject.name, 'feishu');
});

await check('requires only platform seed modules', () => {
  for (const specifier of required) {
    assert.ok(
      ['react', 'react/jsx-runtime', '@deepseek-ai/dsh-client-ui-primitives'].includes(specifier),
      `client.js must not require ${specifier}; declare it in dsh.client.external instead`,
    );
  }
});

await check('registers a settings.section with its own id', () => {
  const registrations = [];
  const effects = [];
  const ctx = {
    effect: (body) => {
      const dispose = body();
      effects.push(dispose);
      return dispose;
    },
    slots: {
      inject: (key, register) => {
        registrations.push(key);
        register();
      },
      register: (options, component) => {
        registrations.push({ options, component });
        return () => {};
      },
    },
  };
  exportsObject.apply(ctx);
  assert.deepEqual(registrations[0], 'settings.section');
  const registrationCall = registrations.find((entry) => entry && entry.options);
  assert.ok(registrationCall, 'expected a slot registration');
  assert.equal(registrationCall.options.name, 'settings.section');
  assert.equal(registrationCall.options.id, 'feishu');
  assert.equal(registrationCall.options.order, 42);
  assert.equal(registrationCall.options.label(), '飞书');
  assert.equal(typeof registrationCall.component, 'function');
  // The component must render its loading state without throwing, using stubbed hooks.
  const tree = registrationCall.component();
  assert.ok(tree, 'component must render an element tree');
  // apply registered its resources through one effect and returned cleanup.
  assert.equal(effects.length, 1);
  assert.equal(typeof effects[0], 'function');
});

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n`);
if (failures.length > 0) {
  for (const [label, error] of failures) {
    process.stdout.write(`\n--- ${label}\n${error?.stack ?? error}\n`);
  }
  process.exitCode = 1;
}
