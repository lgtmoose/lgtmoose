import type { ReactNode } from "react";

/** The shell's icons: 16 px line drawings in the text's colour, hidden from screen readers. */
const PATHS = {
  overview: "M2.5 2.5h4.5v5H2.5zM9 2.5h4.5v3H9zM9 7.5h4.5v6H9zM2.5 9.5h4.5v4H2.5z",
  welcome: "M4 14V2.5M4 3h8.5l-2 3 2 3H4",
  runs: "M8 2a6 6 0 1 0 0 12A6 6 0 0 0 8 2M6.8 5.6v4.8L10.4 8z",
  findings: "M8 2.5 14 13H2zM8 6.5v3M8 11.2v.1",
  learnings:
    "M8 4v9.5M8 4C6.5 2.8 4.5 2.5 2 2.8v9.7c2.5-.3 4.5 0 6 1M8 4c1.5-1.2 3.5-1.5 6-1.2v9.7c-2.5-.3-4.5 0-6 1",
  repos: "M3.5 11.5V3.5a1 1 0 0 1 1-1h8v9h-7.5a1.5 1.5 0 0 0 0 3h7.5v-3",
  usage: "M2.5 2.5v11h11M5.5 11V8.5M8.5 11V5M11.5 11V7",
  acceptance: "M2.5 8.5 5.5 11.5 11 5M8 11.5 13.5 5.5",
  contributors:
    "M6 7.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5M1.5 13.5c0-2.5 2-4 4.5-4s4.5 1.5 4.5 4M10.5 2.8a2.5 2.5 0 0 1 0 4.4M12 9.8c1.5.5 2.5 1.8 2.5 3.7",
  settings: "M2 4.5h6.5M12 4.5h2M2 11.5h2M7.5 11.5H14M10.2 2.8v3.4M5.8 9.8v3.4",
  extension: "M2.5 6h3V3.5h5V6h3v7h-11z",
  menu: "M2.5 4h11M2.5 8h11M2.5 12h11",
  close: "M4 4l8 8M12 4l-8 8",
  sidebar: "M2.5 3h11v10h-11zM6.5 3v10",
  chevrons: "M5 6l3-3 3 3M5 10l3 3 3-3",
  search: "M7 2.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9M10.3 10.3l3.4 3.4",
  pull: "M4.5 6v8M4.5 2.5a1.75 1.75 0 1 0 0 3.5 1.75 1.75 0 0 0 0-3.5M11.5 10a1.75 1.75 0 1 0 0 3.5 1.75 1.75 0 0 0 0-3.5M11.5 10V6a2 2 0 0 0-2-2H8",
  check: "M3 8.5 6.5 12 13 4.5",
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name }: { name: IconName }): ReactNode {
  return (
    <svg className="icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d={PATHS[name]}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
