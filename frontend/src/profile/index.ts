import type { ApiMode } from '../api'
import { HttpProfileClient } from './http'
import type { ProfileClient } from './types'

export async function createProfileClient(_mode: ApiMode): Promise<ProfileClient> {
  return new HttpProfileClient()
}
