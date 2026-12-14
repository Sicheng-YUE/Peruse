import type { SVGProps } from 'react'

export type IconName =
  | 'pdf'
  | 'arxiv'
  | 'docx'
  | 'upload'
  | 'settings'
  | 'back'
  | 'arrow-right'
  | 'zoom-in'
  | 'zoom-out'
  | 'fit-width'
  | 'toc'
  | 'chevron-right'
  | 'chevron-down'
  | 'chevron-left'
  | 'close'
  | 'alert'
  | 'check'
  | 'spinner'
  | 'retry'
  | 'link'
  | 'clock'
  | 'search'
  | 'sun'
  | 'moon'
  | 'book-open'
  | 'plus'
  | 'egress'
  | 'more'
  | 'sidebar'
  | 'expand'
  | 'grid'
  | 'list'

/** 线性图标（1.5px 描边，继承 currentColor），不引图标库 */
const PATHS: Record<IconName, string> = {
  pdf: 'M6 2.75h7.5L18.25 7.5V20a1.25 1.25 0 0 1-1.25 1.25H6A1.25 1.25 0 0 1 4.75 20V4A1.25 1.25 0 0 1 6 2.75ZM13.25 2.75V7.75h5M8 13h8M8 16.5h5',
  arxiv: 'M4 5.5h16M4 12h16M4 18.5h10M17.5 16l3 2.5-3 2.5',
  docx: 'M6 2.75h7.5L18.25 7.5V20a1.25 1.25 0 0 1-1.25 1.25H6A1.25 1.25 0 0 1 4.75 20V4A1.25 1.25 0 0 1 6 2.75ZM13.25 2.75V7.75h5M7.75 12l1.5 5.5 1.75-4.25 1.75 4.25 1.5-5.5',
  upload: 'M12 15.5V4.5M7.5 9 12 4.5 16.5 9M4.75 15v3.25c0 .69.56 1.25 1.25 1.25h12c.69 0 1.25-.56 1.25-1.25V15',
  settings:
    'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2Z',
  back: 'M10 6 4 12l6 6M4.5 12H20',
  'arrow-right': 'M5 12h14M13 6l6 6-6 6',
  'zoom-in': 'M10.5 17.25a6.75 6.75 0 1 0 0-13.5 6.75 6.75 0 0 0 0 13.5ZM20.25 20.25l-4.9-4.9M10.5 7.75v5.5M7.75 10.5h5.5',
  'zoom-out': 'M10.5 17.25a6.75 6.75 0 1 0 0-13.5 6.75 6.75 0 0 0 0 13.5ZM20.25 20.25l-4.9-4.9M7.75 10.5h5.5',
  'fit-width': 'M3.75 12h16.5M7 8.75 3.75 12 7 15.25M17 8.75 20.25 12 17 15.25M3.75 4.75v14.5M20.25 4.75v14.5',
  toc: 'M8.5 6h11.75M8.5 12h11.75M8.5 18h11.75M3.75 6h.5M3.75 12h.5M3.75 18h.5',
  'chevron-right': 'm9 6 6 6-6 6',
  'chevron-down': 'm6 9 6 6 6-6',
  'chevron-left': 'm15 6-6 6 6 6',
  close: 'M6 6l12 12M18 6 6 18',
  alert: 'M12 9v4.5M12 17h.01M10.3 3.9 2.6 17.25A1.95 1.95 0 0 0 4.3 20.2h15.4a1.95 1.95 0 0 0 1.7-2.95L13.7 3.9a1.95 1.95 0 0 0-3.4 0Z',
  check: 'm5 12.5 4.5 4.5L19 7.5',
  spinner: 'M12 3.75a8.25 8.25 0 1 0 8.25 8.25',
  retry: 'M4.75 12a7.25 7.25 0 0 1 12.5-5M19.25 12a7.25 7.25 0 0 1-12.5 5M17.5 3.5V7h-3.5M6.5 20.5V17H10',
  link: 'M10 14a4 4 0 0 0 5.66 0l3.17-3.17a4 4 0 0 0-5.66-5.66l-1.06 1.06M14 10a4 4 0 0 0-5.66 0l-3.17 3.17a4 4 0 0 0 5.66 5.66l1.06-1.06',
  clock: 'M12 20.25a8.25 8.25 0 1 0 0-16.5 8.25 8.25 0 0 0 0 16.5ZM12 7.5V12l3 2',
  search: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14ZM21 21l-4.35-4.35',
  sun: 'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41',
  moon: 'M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79Z',
  'book-open': 'M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2ZM22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7Z',
  plus: 'M12 5v14M5 12h14',
  egress: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM12 11v5M12 8h.01',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  sidebar: 'M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v13a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5ZM15 4v16',
  expand: 'M15 4h5v5M9 20H4v-5M20 4l-6 6M4 20l6-6',
  grid: 'M4 4h6.5v6.5H4ZM13.5 4H20v6.5h-6.5ZM4 13.5h6.5V20H4ZM13.5 13.5H20V20h-6.5Z',
  list: 'M4 6h16M4 12h16M4 18h16',
}

export function Icon({ name, size = 18, className, ...rest }: { name: IconName; size?: number } & SVGProps<SVGSVGElement>) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.65}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={[name === 'spinner' ? 'animate-spin' : '', className ?? ''].join(' ').trim() || undefined}
      {...rest}
    >
      <path d={PATHS[name]} />
    </svg>
  )
}
