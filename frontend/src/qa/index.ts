import type { ApiMode } from '../api'
import { HttpQaClient } from './http'
import type { QaClient } from './types'

export async function createQaClient(_mode: ApiMode): Promise<QaClient> {
  return new HttpQaClient()
}
