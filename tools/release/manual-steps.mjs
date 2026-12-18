// Manual upgrade steps (docs/releasing.md): a changeset marks the steps someone upgrading must do
// by hand with a `#### Manual steps` heading in its body, after its changelog summary. Everything
// after the heading, to the end of the changeset, is the steps' text.
//
// `changeset version` copies a changeset's body into apps/cli/CHANGELOG.md as one list entry,
// every line after the first indented by two spaces, so the heading survives there. The release
// tooling reads the steps back from the version's changelog section.

/** The heading that starts a changeset's manual steps, exactly as written. */
export const MANUAL_STEPS_HEADING = "#### Manual steps";

/**
 * A line that looks meant as the manual steps heading: just "manual steps" in any case, with or
 * without leading #s, ** or __ around it, or a colon; or a heading that names manual … steps
 * ("#### Manual upgrade steps", "### Manual steps required").
 */
const JUST_MANUAL_STEPS = /^#*\s*(?:\*\*|__)?\s*manual[\s-]+steps?\s*:?\s*(?:\*\*|__)?\s*:?$/i;
const MANUAL_HEADING = /^#{1,6}\s+(?:\*\*|__)?\s*manual\b.*\bsteps?\b/i;

/** Whether a line, ignoring its indent, looks meant as the manual steps heading. */
export function looksLikeManualStepsHeading(line) {
  const text = line.trim();
  return JUST_MANUAL_STEPS.test(text) || MANUAL_HEADING.test(text);
}

/**
 * A changeset body's manual steps text, or undefined when it has none. `bumps` is whether the
 * changeset bumps a package: an empty changeset never reaches the changelog. Throws on a malformed
 * marker.
 */
export function changesetManualSteps(body, bumps) {
  const lines = body.split(/\r?\n/);
  const markers = lines
    .map((line, index) => ({ line: line.trimEnd(), index }))
    .filter(({ line }) => looksLikeManualStepsHeading(line));
  if (markers.length === 0) return undefined;
  for (const { line } of markers) {
    if (line !== MANUAL_STEPS_HEADING) {
      throw new Error(
        `has "${line}": write the heading as "${MANUAL_STEPS_HEADING}", with no indent`,
      );
    }
  }
  if (markers.length > 1) throw new Error(`has more than one "${MANUAL_STEPS_HEADING}" heading`);
  if (!bumps) {
    throw new Error(
      `has manual steps but bumps nothing, so they'd never reach the changelog: name "lgtmoose"`,
    );
  }
  const [{ index }] = markers;
  if (lines.slice(0, index).join("\n").trim() === "") {
    throw new Error(`starts with "${MANUAL_STEPS_HEADING}": write the changelog summary first`);
  }
  const text = lines
    .slice(index + 1)
    .join("\n")
    .trim();
  if (text === "") throw new Error(`has an empty "${MANUAL_STEPS_HEADING}" section`);
  return text;
}

/** A changelog entry's first line, without the `- <commit>: ` changesets puts before it. */
const ENTRY = /^- (?:[0-9a-f]{7}: )?(.*)$/;

/** A list item's marker, which a hand-edited changelog line may start with. */
const LIST_MARKER = /^\s*(?:[-*+]|\d+[.)])\s+/;

/**
 * The manual steps in a version's changelog section (`changelogSection`), in changelog order:
 * `{ summary, text }`, where summary is the entry's first line. Throws when a line looks like a
 * manual steps heading but isn't one read as an entry's steps (a hand-edited changelog, say), or
 * when an entry's steps are empty: a release with manual steps never reads as one without.
 */
export function changelogManualSteps(section) {
  const sectionLines = section.replace(/\r\n?/g, "\n").split("\n");
  const entries = [];
  let current;
  for (const line of sectionLines) {
    const start = ENTRY.exec(line);
    if (start !== null) {
      current = { summary: start[1].trim(), lines: [] };
      entries.push(current);
    } else if (current !== undefined && (line.trim() === "" || line.startsWith("  "))) {
      current.lines.push(line.slice(2));
    } else {
      // A `### Minor Changes` heading or anything else at the margin ends the entry.
      current = undefined;
    }
  }
  const steps = entries.flatMap(({ summary, lines }) => {
    const index = lines.findIndex((line) => line.trimEnd() === MANUAL_STEPS_HEADING);
    if (index === -1) return [];
    const text = lines
      .slice(index + 1)
      .map((line) => line.trimEnd())
      .join("\n")
      .trim();
    if (text === "") throw new Error(`The changelog entry "${summary}" has empty manual steps.`);
    return [{ summary, text }];
  });
  const lookalikes = sectionLines.filter((line) =>
    looksLikeManualStepsHeading(line.replace(LIST_MARKER, "")),
  );
  if (lookalikes.length !== steps.length) {
    throw new Error(
      `The changelog section has ${lookalikes.length} line(s) that look like a manual steps heading ` +
        `but ${steps.length} read as an entry's steps. Write each as "  ${MANUAL_STEPS_HEADING}", ` +
        `indented two spaces inside its "- " entry, once per entry.`,
    );
  }
  return steps;
}
