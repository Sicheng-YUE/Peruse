import { HttpApiClient } from './http'
import type { ApiClient } from './types'

export * from './types'
export { ApiRequestError, isApiRequestError, presentError, toApiError } from './errors'

export type ApiMode = 'http' | 'mock'

export function currentApiMode(): ApiMode {
  return 'http'
}

export async function createApiClient(_mode: ApiMode = 'http'): Promise<ApiClient> {
  return new HttpApiClient()
}
