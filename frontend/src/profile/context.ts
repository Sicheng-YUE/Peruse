import { createContext, useContext } from 'react'
import type { ProfileClient } from './types'

/** 未提供时为 null：论文库的画像状态条不渲染，画像页显示“不可用” */
export const ProfileApiContext = createContext<ProfileClient | null>(null)

export const useProfileApi = (): ProfileClient | null => useContext(ProfileApiContext)
