import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
let loaded = null
const window = {
  __ModuleLoader__: {
    load(definition) { loaded = definition },
  },
}
const React = {
  createElement(type, props, ...children) { return { type, props, children } },
  useState(initial) { return [typeof initial === 'function' ? initial() : initial, () => {}] },
  useEffect() {},
  useMemo(fn) { return fn() },
  useCallback(fn) { return fn },
  useRef(value) { return { current: value } },
  Fragment: 'Fragment',
}
const context = vm.createContext({ window, document: {}, fetch: async () => ({ ok: true, json: async () => ({}) }), URLSearchParams, AbortController, setTimeout, clearTimeout, console })
vm.runInContext(source, context, { filename: 'client.js' })

assert.ok(loaded, 'client calls window.__ModuleLoader__.load')
assert.equal(loaded.id, 'dsh-artifact-atlas')
const mod = loaded.factory((id) => {
  if (id === 'react') return React
  if (id === 'react-dom') return { createPortal: (node) => node }
  throw new Error(`unexpected require(${id})`)
})
assert.deepEqual(Array.from(mod.inject), ['slots'])

let registration = null
mod.apply({
  slots: {
    inject(name, callback) {
      assert.equal(name, 'conversation.session.header.utilities')
      callback()
    },
    register(options, component) {
      registration = { options, component }
      return () => {}
    },
  },
})
assert.ok(registration)
assert.equal(registration.options.name, 'conversation.session.header.utilities')
assert.equal(registration.options.id, 'artifact-atlas')
assert.equal(registration.options.label, '产物')
assert.equal(typeof registration.component, 'function')
console.log('client.test: OK', registration.options)
