/** Peruse 2.2 · 1.5px 极细单色线性矢量图标，替代彩色系统 Emoji */

export type AdaptiveIconName =
  | 'compass'
  | 'sigma'
  | 'dumbbell'
  | 'trend'
  | 'sliders'
  | 'alert'
  | 'shield'
  | 'tree'
  | 'flow'
  | 'variable'
  | 'table'
  | 'image'
  | 'book'
  | 'spark'
  | 'pin'
  | 'plus'
  | 'arrow-right'

export function AdaptiveIcon({
  name,
  size = 14,
  className,
}: {
  name: AdaptiveIconName
  size?: number
  className?: string
}) {
  const props = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.6,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    className: className ? `xw-ico ${className}` : 'xw-ico',
    'aria-hidden': true as const,
  }

  switch (name) {
    case 'compass':
      return (
        <svg {...props}>
          <circle cx="12" cy="12" r="9" />
          <polygon points="15.5 8.5 13.5 13.5 8.5 15.5 10.5 10.5 15.5 8.5" />
        </svg>
      )
    case 'sigma':
      return (
        <svg {...props}>
          <path d="M18 5H6l6 7-6 7h12" />
        </svg>
      )
    case 'dumbbell':
      return (
        <svg {...props}>
          <line x1="5" y1="8" x2="19" y2="8" />
          <circle cx="8" cy="8" r="2" />
          <circle cx="17" cy="8" r="2" />
          <line x1="5" y1="16" x2="19" y2="16" />
          <circle cx="6" cy="16" r="2" />
          <circle cx="14" cy="16" r="2" />
        </svg>
      )
    case 'trend':
      return (
        <svg {...props}>
          <polyline points="3 7 10 11 15 10 21 17" />
          <polyline points="16 17 21 17 21 12" />
        </svg>
      )
    case 'sliders':
      return (
        <svg {...props}>
          <line x1="4" y1="7" x2="20" y2="7" />
          <circle cx="9" cy="7" r="2" />
          <line x1="4" y1="17" x2="20" y2="17" />
          <circle cx="15" cy="17" r="2" />
        </svg>
      )
    case 'alert':
      return (
        <svg {...props}>
          <circle cx="12" cy="12" r="9" />
          <line x1="12" y1="8" x2="12" y2="12.5" />
          <line x1="12" y1="16" x2="12.01" y2="16" />
        </svg>
      )
    case 'shield':
      return (
        <svg {...props}>
          <path d="M12 3l7 3v5c0 4.5-3 8.5-7 10-4-1.5-7-5.5-7-10V6l7-3z" />
          <polyline points="9 12 11 14 15 10" />
        </svg>
      )
    case 'tree':
      return (
        <svg {...props}>
          <circle cx="6" cy="6" r="2.2" />
          <circle cx="18" cy="10" r="2.2" />
          <circle cx="18" cy="18" r="2.2" />
          <path d="M6 8.2V18h9.8" />
          <path d="M6 10h9.8" />
        </svg>
      )
    case 'flow':
      return (
        <svg {...props}>
          <rect x="3" y="4" width="6" height="6" rx="1.5" />
          <rect x="15" y="14" width="6" height="6" rx="1.5" />
          <path d="M9 7h4a2 2 0 0 1 2 2v5" />
        </svg>
      )
    case 'variable':
      return (
        <svg {...props}>
          <path d="M7 6l10 12" />
          <path d="M17 6L7 18" />
        </svg>
      )
    case 'table':
      return (
        <svg {...props}>
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <line x1="3" y1="10" x2="21" y2="10" />
          <line x1="9" y1="10" x2="9" y2="20" />
        </svg>
      )
    case 'image':
      return (
        <svg {...props}>
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <circle cx="8.5" cy="9.5" r="1.5" />
          <path d="M21 16l-5-5-6 6-3-3-4 4" />
        </svg>
      )
    case 'book':
      return (
        <svg {...props}>
          <path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v16H6.5A2.5 2.5 0 0 0 4 21.5z" />
          <path d="M8 7h8" />
          <path d="M8 11h6" />
        </svg>
      )
    case 'spark':
      return (
        <svg {...props}>
          <path d="M12 3l1.9 5.6L19.5 10.5l-5.6 1.9L12 18l-1.9-5.6-5.6-1.9 5.6-1.9L12 3z" />
        </svg>
      )
    case 'pin':
      return (
        <svg {...props}>
          <path d="M12 21s6-5.3 6-10.5a6 6 0 1 0-12 0C6 15.7 12 21 12 21z" />
          <circle cx="12" cy="10.5" r="2" />
        </svg>
      )
    case 'plus':
      return (
        <svg {...props}>
          <line x1="12" y1="5" x2="12" y2="19" />
          <line x1="5" y1="12" x2="19" y2="12" />
        </svg>
      )
    case 'arrow-right':
      return (
        <svg {...props}>
          <line x1="5" y1="12" x2="19" y2="12" />
          <polyline points="13 6 19 12 13 18" />
        </svg>
      )
  }
}

export function widgetIconName(widgetId: string): AdaptiveIconName {
  switch (widgetId) {
    case 'equation_lab':
      return 'sigma'
    case 'metric_gap':
      return 'dumbbell'
    case 'slope_chart':
      return 'trend'
    case 'ablation_lab':
      return 'sliders'
    case 'failure_anatomy':
      return 'alert'
    case 'clinical_cohort':
      return 'shield'
    case 'taxonomy_debate':
      return 'tree'
    case 'modules':
      return 'flow'
    case 'symbols':
      return 'variable'
    default:
      return 'compass'
  }
}

export function archetypeIconName(archetypeId: string): AdaptiveIconName {
  switch (archetypeId) {
    case 'math_arch':
      return 'sigma'
    case 'benchmark_empirical':
      return 'dumbbell'
    case 'clinical_corpus':
      return 'shield'
    case 'system_ablation':
      return 'sliders'
    case 'survey_opinion':
      return 'tree'
    default:
      return 'book'
  }
}
