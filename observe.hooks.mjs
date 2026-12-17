import {UUID} from './lib/desktop.mjs'
import {active} from './lib/runtime.mjs'

export function onRequest(_body, ctx) {
  if (!active.current || ctx.agent !== 'codex' || ctx.kind || !['local','magpie-key'].includes(ctx.origin)) return
  if (!UUID.test(ctx.session)) return
  active.current.observe(ctx.session.toLowerCase())
  ctx.report?.('ready')
  // No return value: the original request and the pool's strategy stay intact.
}
