import type { ReactNode, SVGProps } from 'react'

type IconProps = SVGProps<SVGSVGElement> & { size?: number }

function Icon(props: IconProps & { children: ReactNode }) {
  const { size = 16, children, ...rest } = props
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false" {...rest}>{children}</svg>
}

export function IconPlusOutline16(props: IconProps) {
  return <Icon {...props}><path d="M8 3v10M3 8h10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></Icon>
}

export function IconTrashOutline16(props: IconProps) {
  return <Icon {...props}><path d="M3.5 5h9M6 5V3.5h4V5m-5.5 0 .5 8h6l.5-8M6.5 7.5v3M9.5 7.5v3" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" /></Icon>
}

export function IconChevronDownOutline14(props: IconProps) {
  return <Icon {...props}><path d="m4 6 4 4 4-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></Icon>
}

export function GithubReviewerGlyph(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M8.3 13.5H4A1.5 1.5 0 0 1 2.5 12V3.5A1.5 1.5 0 0 1 4 2h7a1.5 1.5 0 0 1 1.5 1.5v4M5 5.5h5M5 8h3.5M9.4 11.5l1.8 1.8 3.2-3.7" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </Icon>
  )
}
