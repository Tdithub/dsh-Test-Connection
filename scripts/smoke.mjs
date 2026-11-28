// Offline smoke test: load client.js in a VM with a stub module loader and a
// stub React, then exercise apply() and assert the slot registration.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', 'client.js'), 'utf8')

let definition = null
const react = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useMemo: (fn) => fn(),
  useRef: (value) => ({ current: value }),
  useCallback: (fn) => fn,
}
const context = {
  window: {
    __ModuleLoader__: {
      load: (def) => {
        definition = def
      },
    },
  },
  fetch: async () => ({ ok: true, json: async () => ({ at: Date.now(), states: [] }) }),
  setInterval: () => 0,
  clearInterval: () => {},
  console,
  Date,
  Promise,
}
context.globalThis = context
vm.createContext(context)
vm.runInContext(source, context, { filename: 'client.js' })

if (!definition) throw new Error('client.js did not call __ModuleLoader__.load')
const exports = definition.factory((name) => {
  if (name === 'react') return react
  throw new Error('unexpected require: ' + name)
})

const registrations = []
const ctx = {
  slots: {
    inject: (name, fn) => fn(),
    register: (descriptor, component) => {
      registrations.push({ descriptor, component })
      return () => {}
    },
  },
  effect: (fn) => {
    const dispose = fn()
    return typeof dispose === 'function' ? dispose : () => {}
  },
  get: () => undefined,
}
exports.apply(ctx)

console.log('exports:', Object.keys(exports))
console.log('inject:', exports.inject)
for (const item of registrations) {
  console.log('register:', JSON.stringify(item.descriptor), 'component:', typeof item.component)
}
if (!registrations.length) throw new Error('no slot registration')
if (registrations[0].descriptor.name !== 'conversation.input.model.label') throw new Error('wrong slot')
if (typeof registrations[0].component !== 'function') throw new Error('component is not a function')
const rendered = registrations[0].component({ provider: { id: 'p', name: 'P' }, model: { id: 'm', name: 'M' }, placement: 'trigger', selected: true })
if (!rendered || rendered.type !== 'span') throw new Error('dot did not render a span')
console.log('smoke OK')
