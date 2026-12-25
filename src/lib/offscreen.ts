import type { CSSProperties } from 'react'

// Long lists that share their scroll area with other content stay in the page,
// but the browser skips layout and paint for the entries that are scrolled away.
export const OFFSCREEN_CARD: CSSProperties = { contentVisibility: 'auto', containIntrinsicSize: 'auto 150px' }
export const OFFSCREEN_ROW: CSSProperties = { contentVisibility: 'auto', containIntrinsicSize: 'auto 36px' }
