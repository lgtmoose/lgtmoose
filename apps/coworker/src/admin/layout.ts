import { escapeHtml } from "./http.js";

/**
 * The look of the coworker's web pages: the admin tabs and the connect pages (NIC-2220). The colours
 * are those of the reviewer's dashboard (`apps/dashboard/src/app.css`), light or dark as the system
 * asks. The pages' CSP allows inline styles and nothing else, so there is no script, font or image.
 */
const STYLES = `
:root{color-scheme:light dark;--surface:#fff;--raised:#f7f8fa;--sunken:#eef0f3;--line:#e4e7ec;--line-strong:#868d9a;--ink:#0b0d10;--muted:#4b5260;--brand:#0b0d10;--on-brand:#fff;--link:#2445c8;--ok:#1f7a3a;--warn:#b4501a;--bad:#b42318}
@media (prefers-color-scheme:dark){:root{--surface:#0b0d10;--raised:#14171c;--sunken:#060709;--line:#262b33;--line-strong:#6b7380;--ink:#f5f7fa;--muted:#a3abb8;--brand:#c6f432;--on-brand:#0b0d10;--link:#93a9ff;--ok:#5fd38a;--warn:#f0a061;--bad:#ff8f86}}
*{box-sizing:border-box}
body{margin:0;background:var(--surface);color:var(--ink);font:15px/1.55 Inter,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
h1{font-size:28px;line-height:1.2;letter-spacing:-.02em;margin:0}
h2{font-size:18px;line-height:1.4;margin:40px 0 12px}
h3{font-size:15px;margin:24px 0 8px}
p{margin:0 0 12px;max-width:70ch}
a{color:var(--link)}
code{font:.9em ui-monospace,"SFMono-Regular",Menlo,Consolas,monospace;overflow-wrap:anywhere}
ul{margin:0 0 12px;padding-left:20px;max-width:75ch}
li{margin:4px 0}
:focus-visible{outline:2px solid var(--link);outline-offset:2px}
.top{border-bottom:1px solid var(--line);background:var(--raised)}
.top>div{max-width:1280px;margin:0 auto;padding:0 20px;display:flex;flex-wrap:wrap;align-items:center;gap:4px 24px}
.name{font-weight:700;padding:14px 0}
.name::before{content:"";display:inline-block;width:12px;height:12px;border-radius:3px;background:#c6f432;border:1px solid #0b0d10;margin-right:8px}
nav{display:flex;gap:4px;margin-right:auto}
nav a,nav strong{padding:14px 12px 12px;border-bottom:2px solid transparent;color:var(--muted);text-decoration:none;font-weight:500}
nav a:hover{color:var(--ink)}
nav strong{color:var(--ink);border-color:var(--brand);font-weight:600}
.who{display:flex;flex-wrap:wrap;align-items:center;gap:4px 12px;color:var(--muted);font-size:13px;padding:8px 0}
.who p,form{margin:0}
main{max-width:1280px;margin:0 auto;padding:32px 20px 64px}
.head{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:8px 24px;margin-bottom:20px}
.head p,.panel p:last-child{margin:0}
.quiet{color:var(--muted);font-size:14px}
.card{max-width:480px;margin:12vh auto 0;padding:32px;border:1px solid var(--line);border-radius:12px;background:var(--raised)}
.card h1{font-size:22px;margin-bottom:12px}
.card p:last-child{margin:0}
.panel{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px 24px;padding:16px 20px;border:1px solid var(--line);border-radius:12px;background:var(--raised);margin:0 0 16px}
.panel h2{margin:0 0 2px;font-size:16px}
.panel h2::before{content:"";display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:8px;background:var(--ok)}
.panel.is-warn{border-color:var(--warn)}
.panel.is-warn h2::before{background:var(--warn)}
.note{padding:12px 16px;border:1px solid var(--line-strong);border-radius:8px;margin:0 0 16px;max-width:none}
button,.button{display:inline-block;min-height:40px;padding:8px 16px;border:1px solid var(--line-strong);border-radius:8px;background:var(--surface);color:var(--ink);font-family:inherit;font-size:14px;font-weight:600;line-height:22px;text-decoration:none;cursor:pointer}
button:hover,.button:hover{border-color:var(--ink)}
.main{background:var(--brand);border-color:var(--brand);color:var(--on-brand)}
.who button{min-height:32px;padding:4px 12px;font-size:13px}
.big{font-size:44px;line-height:1.1;letter-spacing:-.03em;font-weight:700;margin:0 0 4px}
.track{height:12px;border-radius:6px;background:var(--sunken);border:1px solid var(--line);overflow:hidden;margin:12px 0 20px}
.track span{display:block;height:100%;background:var(--brand)}
.track.warn span{background:var(--warn)}
.track.bad span{background:var(--bad)}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin:0 0 16px;padding:0}
.tiles div{padding:14px 16px;border:1px solid var(--line);border-radius:12px;background:var(--raised);min-width:0}
.tiles dt{color:var(--muted);font-size:13px}
.tiles dd{margin:2px 0 0;font-size:24px;line-height:1.25;font-weight:650}
.tiles dd+dd{font-size:13px;font-weight:400;color:var(--muted)}
.pair{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,320px),1fr));gap:0 32px}
.chart{margin:0 0 12px;max-width:none}
.cols{display:flex;gap:2px;height:180px;border-bottom:1px solid var(--line-strong);padding-top:28px}
.cols span{position:relative;flex:1;min-width:0;display:flex;align-items:flex-end;justify-content:center}
.cols i{width:100%;max-width:24px;background:var(--brand);border-radius:4px 4px 0 0}
.cols b{display:none;position:absolute;top:-28px;left:50%;transform:translateX(-50%);white-space:nowrap;background:var(--ink);color:var(--surface);font-size:12px;font-weight:500;line-height:1.4;padding:3px 8px;border-radius:4px;z-index:1}
.cols span:hover b{display:block}
.cols span:hover{background:var(--sunken)}
.cols span:nth-child(-n+8) b{left:0;transform:none}
.cols span:nth-last-child(-n+8) b{left:auto;right:0;transform:none}
figcaption{display:flex;justify-content:space-between;color:var(--muted);font-size:13px;padding-top:4px}
.scroll{overflow-x:auto;border:1px solid var(--line);border-radius:12px;margin:0 0 16px}
table{border-collapse:collapse;width:100%;font-size:14px;font-variant-numeric:tabular-nums}
th,td{text-align:left;vertical-align:top;padding:10px 14px;border-top:1px solid var(--line)}
thead th{border-top:0;background:var(--raised);color:var(--muted);font-size:13px;font-weight:500;white-space:nowrap}
.n{text-align:right;white-space:nowrap}
.t,td>code{white-space:nowrap}
.title{min-width:180px}
td[data-l="Tool"]{min-width:150px}
bdi{overflow-wrap:anywhere}
td>bdi+code{color:var(--muted);font-size:12px}
.stack td>code,.stack .title{white-space:normal;overflow-wrap:anywhere}
.calls td{border-top:0;padding-top:0}
.calls ul{list-style:none;padding:0;margin:0;max-width:none;display:flex;flex-wrap:wrap;gap:6px}
.calls li{margin:0;padding:2px 10px;border:1px solid var(--line);border-radius:6px;color:var(--muted);font-size:13px}
.calls code{color:var(--ink)}
.pill{display:inline-block;padding:0 9px;border:1px solid;border-radius:999px;font-size:13px;font-weight:550;white-space:nowrap;color:var(--muted)}
.pill.info{color:var(--link)}
.pill.ok{color:var(--ok)}
.pill.warn{color:var(--warn)}
.pill.bad{color:var(--bad)}
.filters{display:flex;flex-wrap:wrap;align-items:flex-end;gap:12px;margin:0 0 16px}
label{color:var(--muted);font-size:13px}
input,select{display:block;margin-top:4px;min-height:40px;width:220px;max-width:100%;padding:8px 10px;border:1px solid var(--line-strong);border-radius:8px;background:var(--surface);color:var(--ink);font-family:inherit;font-size:16px}
details{margin:24px 0 16px;color:var(--muted);font-size:14px}
summary{cursor:pointer;color:var(--ink);font-weight:600;padding:8px 0}
.stack .n{white-space:normal}
.track span,.cols i{print-color-adjust:exact;-webkit-print-color-adjust:exact}
@media (forced-colors:active){.track span,.cols i{forced-color-adjust:none;background:CanvasText}}
@media (max-width:1080px){.stack thead{display:none}.stack tr{display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:8px 16px;padding:12px 14px;border-top:1px solid var(--line)}.stack tr:first-child{border-top:0}.stack tr.calls{border-top:0;padding-top:0}.stack td{overflow-wrap:anywhere;border:0;padding:0;text-align:left;white-space:normal;min-width:0}.stack td::before{content:attr(data-l);display:block;color:var(--muted);font-size:12px}.stack .t{white-space:normal}.stack td:empty{display:none}.stack .title,.stack .calls td{grid-column:1/-1}}
`;

/** A tone a pill, or the monthly meter, takes. The words beside it always say the same. */
export type Tone = "" | "info" | "ok" | "warn" | "bad";

/** A state as a coloured pill. */
export function pill(text: string, tone: Tone): string {
  return `<span class="${tone === "" ? "pill" : `pill ${tone}`}">${escapeHtml(text)}</span>`;
}

/** Key figures in a row. `value` and `note` are text. */
export function tiles(
  figures: ReadonlyArray<{
    readonly label: string;
    readonly value: string;
    readonly note?: string;
  }>,
): string {
  const items = figures.map(
    ({ label, value, note }) =>
      `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd>${note === undefined ? "" : `<dd>${escapeHtml(note)}</dd>`}</div>`,
  );
  return `<dl class="tiles">${items.join("")}</dl>`;
}

/**
 * A table in its own box, which scrolls sideways when the page is too narrow. With `stack`, a narrow
 * page shows each row as a block of cells instead, each under its `data-l`, so there is nothing to
 * scroll: a reload of the Live tab would scroll the box back. HTML in, not text.
 */
export function table(
  label: string,
  headHtml: string,
  rowsHtml: readonly string[],
  stack = false,
): string {
  return `<div class="${stack ? "scroll stack" : "scroll"}" role="region" aria-label="${escapeHtml(label)}" tabindex="0"><table><thead><tr>${headHtml}</tr></thead><tbody>${rowsHtml.join("")}</tbody></table></div>`;
}

export interface PageParts {
  readonly title: string;
  /** The page's HTML, already escaped. */
  readonly body: string;
  /** The signed-in header's HTML: tabs, who is signed in, sign out. Without it, the page is a card. */
  readonly header?: string | undefined;
  /** More HTML for the head, such as a refresh. */
  readonly head?: string | undefined;
}

/** A whole page. */
export function pageHtml({ title, body, header, head = "" }: PageParts): string {
  const heading = `<h1>${escapeHtml(title)}</h1>`;
  const content =
    header === undefined
      ? `<main><div class="card">${heading}${body}</div></main>`
      : `<header class="top"><div><span class="name">LGTMoose coworker</span>${header}</div></header><main>${body}</main>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${head}<title>${escapeHtml(title)} · LGTMoose coworker</title><style>${STYLES}</style></head><body>${content}</body></html>`;
}

/** The top of a tab: its name, and what it covers. HTML in `asideHtml`, not text. */
export function headingHtml(title: string, asideHtml = ""): string {
  return `<div class="head"><h1>${escapeHtml(title)}</h1>${asideHtml}</div>`;
}

/** The names of the Slack ids a page shows (`createSlackNames`). An id with no name isn't in it. */
export type Names = ReadonlyMap<string, string>;

/**
 * A Slack id, after its name when there is one. The id always shows: anyone can set their own
 * name, to someone else's too. `<bdi>` keeps a name's text direction from reordering what follows.
 */
export function idHtml(id: string, names: Names): string {
  const name = names.get(id);
  const code = `<code>${escapeHtml(id)}</code>`;
  return name === undefined ? code : `<bdi>${escapeHtml(name)}</bdi> ${code}`;
}
