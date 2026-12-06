// The --ltx/--no-ltx flag for automations: tag or untag the LTX admission exemption.
import { RuntimeClientError } from '../runtime/connection/types'

export function getLtxFlag(flags: Map<string, string | boolean>): boolean | undefined {
  const ltxFlag = flags.get('ltx')
  const noLtxFlag = flags.get('no-ltx')
  if (typeof ltxFlag === 'string') {
    throw new RuntimeClientError('invalid_argument', '--ltx does not take a value')
  }
  if (typeof noLtxFlag === 'string') {
    throw new RuntimeClientError('invalid_argument', '--no-ltx does not take a value')
  }
  const ltx = ltxFlag === true
  const noLtx = noLtxFlag === true
  if (ltx && noLtx) {
    throw new RuntimeClientError('invalid_argument', 'Use either --ltx or --no-ltx, not both.')
  }
  if (ltx) {
    return true
  }
  if (noLtx) {
    return false
  }
  return undefined
}
