import type { SVGProps } from 'react'

/** 画像页专用线性图标，风格同 components/Icon（1.5px 描边，继承 currentColor） */
export type ProfileIconName = 'pin' | 'eye' | 'eye-off' | 'plus' | 'trash' | 'edit' | 'person' | 'library' | 'text' | 'file'

const PATHS: Record<ProfileIconName, string> = {
  pin: 'M9 3.75h6M10 3.75v5.5L7 13.5h10l-3-4.25v-5.5M12 13.5v6.75',
  eye: 'M2.75 12S6 5.75 12 5.75 21.25 12 21.25 12 18 18.25 12 18.25 2.75 12 2.75 12ZM12 14.75a2.75 2.75 0 1 0 0-5.5 2.75 2.75 0 0 0 0 5.5Z',
  'eye-off':
    'M4 4l16 16M9.9 5.95A9.6 9.6 0 0 1 12 5.75c6 0 9.25 6.25 9.25 6.25a16 16 0 0 1-2.6 3.35M6.4 7.4A15.7 15.7 0 0 0 2.75 12S6 18.25 12 18.25a9.3 9.3 0 0 0 4.1-.95M10.05 10.05a2.75 2.75 0 0 0 3.9 3.9',
  plus: 'M12 5v14M5 12h14',
  trash: 'M4.75 6.75h14.5M9.75 6.75V4.75h4.5v2M6.75 6.75l.75 12.5h9l.75-12.5M10 10.5v5.5M14 10.5v5.5',
  edit: 'M4.75 19.25h3.5L18.5 9a2.47 2.47 0 0 0-3.5-3.5L4.75 15.75v3.5ZM13.5 7l3.5 3.5',
  person: 'M12 11.25a3.75 3.75 0 1 0 0-7.5 3.75 3.75 0 0 0 0 7.5ZM4.75 20.25c.6-3.6 3.6-6 7.25-6s6.65 2.4 7.25 6',
  library: 'M4.75 4.75h3.5v14.5h-3.5zM10.25 4.75h3.5v14.5h-3.5zM15.75 5.5l3.3-.9 3.7 13.95-3.3.9z',
  text: 'M4.75 6h14.5M4.75 10.5h14.5M4.75 15h9.5M4.75 19.5h6',
  file: 'M6 2.75h7.5L18.25 7.5V20a1.25 1.25 0 0 1-1.25 1.25H6A1.25 1.25 0 0 1 4.75 20V4A1.25 1.25 0 0 1 6 2.75ZM13.25 2.75V7.75h5',
}

export function ProfileIcon({ name, size = 16, className, ...rest }: { name: ProfileIconName; size?: number } & SVGProps<SVGSVGElement>) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={className}
      {...rest}
    >
      <path d={PATHS[name]} />
    </svg>
  )
}
