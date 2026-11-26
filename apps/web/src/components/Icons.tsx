// SPDX-License-Identifier: GPL-3.0-or-later
import type { SVGProps } from 'react'

type IconProps = SVGProps<SVGSVGElement> & { size?: number }

function Icon({ size = 16, children, ...rest }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...rest}
    >
      {children}
    </svg>
  )
}

export function HomeIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M2.5 7.2 8 2.5l5.5 4.7V13.5h-4v-3.5h-3v3.5h-4z" />
    </Icon>
  )
}

export function DocIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M4 2.5h5.5L12.5 5.5v8H4z" />
      <path d="M9.5 2.5v3h3" />
      <path d="M6 8h4M6 10.5h3" />
    </Icon>
  )
}

export function NotebookIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <rect x="3" y="2.5" width="10" height="11" rx="1.5" />
      <path d="M6 2.5v11M8.5 6h2.5M8.5 8.5h2.5" />
    </Icon>
  )
}

export function NotesIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <rect x="2.5" y="2.5" width="4.5" height="5" rx="1" />
      <rect x="9" y="2.5" width="4.5" height="7" rx="1" />
      <rect x="2.5" y="9.5" width="4.5" height="4" rx="1" />
      <rect x="9" y="11" width="4.5" height="2.5" rx="1" />
    </Icon>
  )
}

export function BoardIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <rect x="2.5" y="2.5" width="3" height="9" rx="0.8" />
      <rect x="6.5" y="2.5" width="3" height="11" rx="0.8" />
      <rect x="10.5" y="2.5" width="3" height="6.5" rx="0.8" />
    </Icon>
  )
}

export function InboxIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M2.5 9.5 4 3.5h8l1.5 6v4h-11z" />
      <path d="M2.5 9.5h3l1 1.5h3l1-1.5h3" />
    </Icon>
  )
}

export function GitBranchIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <circle cx="5" cy="4" r="1.5" />
      <circle cx="11" cy="5.5" r="1.5" />
      <circle cx="5" cy="12" r="1.5" />
      <path d="M5 5.5v5M5 9.5c0-2 6-1 6-2.5" />
    </Icon>
  )
}

export function LedgerIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M3 4h10M3 8h10M3 12h6" />
      <circle cx="12.5" cy="12" r="1.2" />
    </Icon>
  )
}

export function SettingsIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <circle cx="8" cy="8" r="2.2" />
      <path d="M8 2.2v1.6M8 12.2v1.6M2.2 8h1.6M12.2 8h1.6M3.9 3.9l1.1 1.1M11 11l1.1 1.1M12.1 3.9 11 5M5 11l-1.1 1.1" />
    </Icon>
  )
}

export function SearchIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <circle cx="7" cy="7" r="4.2" />
      <path d="m10.2 10.2 3.3 3.3" />
    </Icon>
  )
}

export function SidebarToggleIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <rect x="2.5" y="3" width="11" height="10" rx="1.5" />
      <path d="M6.2 3v10" />
    </Icon>
  )
}

export function SunMoonIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <circle cx="8" cy="8" r="3.5" />
      <path d="M8 2v1M8 13v1M2 8h1M13 8h1M3.8 3.8l.7.7M11.5 11.5l.7.7M12.2 3.8l-.7.7M4.5 11.5l-.7.7" />
    </Icon>
  )
}

export function PinIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M5.5 3h5l-.8 4 1.8 2H4.5l1.8-2zM8 9v4.5" />
    </Icon>
  )
}

export function CloseIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="m4 4 8 8M12 4l-8 8" />
    </Icon>
  )
}

export function WhiteboardIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <rect x="2" y="2.5" width="12" height="9.5" rx="1.5" />
      <path d="M5 14h6M8 12v2" />
      <rect x="4" y="5" width="3.5" height="3" rx="0.5" />
      <circle cx="10.8" cy="8.2" r="1.5" />
    </Icon>
  )
}

export function FilesIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M2.5 4.5a1 1 0 0 1 1-1h3l1.3 1.5h4.7a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1z" />
    </Icon>
  )
}

export function GraphIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <circle cx="4" cy="4.5" r="1.7" />
      <circle cx="12" cy="4.5" r="1.7" />
      <circle cx="8" cy="12" r="1.7" />
      <path d="M5.5 5.4 7.1 10.4M10.5 5.4 8.9 10.4M5.7 4.5h4.6" />
    </Icon>
  )
}
