import type { ApiMode } from '../api'
import { HttpGuideClient } from './http'
import type { GuideClient } from './types'

export async function createGuideClient(_mode: ApiMode): Promise<GuideClient> {
  return new HttpGuideClient()
}
