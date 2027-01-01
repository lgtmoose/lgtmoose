import type { ReactNode } from "react";
import { signInMessage } from "../format.js";

/** The GitHub mark, for the sign-in button. */
function GitHubMark(): ReactNode {
  return (
    <svg width="20" height="20" viewBox="0 0 16 16" aria-hidden="true" fill="currentColor">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
    </svg>
  );
}

/** The shell's mark: a check on the brand's lime. */
function Mark({ size }: { size: number }): ReactNode {
  return (
    <svg className="lockup__mark" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <rect width="24" height="24" rx="6" />
      <path d="M7 12.5 10.5 16 17 8.5" />
    </svg>
  );
}

/** A point's tick. */
function Tick(): ReactNode {
  return (
    <svg className="sign-in__tick" width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
      <circle cx="10" cy="10" r="10" />
      <path d="M6 10.5 8.75 13 14 7.5" />
    </svg>
  );
}

/**
 * A review as a picture, for the brand panel: lines of a diff, one with a finding on it, and an
 * approval. Drawn with CSS, so the page loads nothing from anywhere else.
 */
function ReviewSketch(): ReactNode {
  return (
    <div className="sketch" aria-hidden="true">
      <div className="sketch__bar">
        <span className="sketch__dot" />
        <span className="sketch__dot" />
        <span className="sketch__dot" />
      </div>
      <div className="sketch__line sketch__line--w70" />
      <div className="sketch__line sketch__line--w55 sketch__line--add" />
      <div className="sketch__line sketch__line--w80 sketch__line--add" />
      <div className="sketch__comment">
        <span className="sketch__chip" />
        <span className="sketch__line sketch__line--w90" />
        <span className="sketch__line sketch__line--w60" />
      </div>
      <div className="sketch__line sketch__line--w45" />
      <div className="sketch__verdict">
        <Mark size={16} />
        <span className="sketch__line sketch__line--w40" />
      </div>
    </div>
  );
}

const POINTS = [
  "Reviews your pull requests on your own infrastructure.",
  "Learns from your team's answers.",
  "You choose the models and the caps.",
];

/** The sign-in page, with what went wrong on the last try, if anything. */
export function SignIn({
  error,
  nextHref,
}: {
  error: string | undefined;
  nextHref?: string | undefined;
}): ReactNode {
  const message = signInMessage(error);
  return (
    <div className="sign-in">
      <section className="sign-in__brand" aria-labelledby="sign-in-tagline">
        <span className="lockup sign-in__lockup">
          <Mark size={32} />
          LGTMoose
        </span>
        <div className="sign-in__pitch">
          <h1 id="sign-in-tagline" className="sign-in__tagline">
            Code review that learns <span className="sign-in__accent">your team&apos;s rules</span>.
          </h1>
          <p className="sign-in__lede">
            A self-hosted, open-source AI pull request reviewer that runs on your own
            infrastructure.
          </p>
          <ul className="sign-in__points">
            {POINTS.map((point) => (
              <li key={point}>
                <Tick />
                {point}
              </li>
            ))}
          </ul>
        </div>
        <ReviewSketch />
      </section>
      <section className="sign-in__panel" aria-labelledby="sign-in-title">
        <div className="sign-in__card">
          <h2 id="sign-in-title" className="sign-in__title">
            Sign in to the dashboard
          </h2>
          <p className="sign-in__intro">
            Findings, review runs, learnings and spend for the repositories you can see.
          </p>
          {message === undefined ? undefined : (
            <p role="alert" className="sign-in__error">
              {message}
            </p>
          )}
          {/* This dashboard's own login route, with the page to return to (`signInHref`): it sends the browser on to GitHub. */}
          <a className="btn btn--primary sign-in__button" href={nextHref ?? "/api/auth/login"}>
            <GitHubMark />
            Sign in with GitHub
          </a>
          <p className="sign-in__note">
            Only members of the organizations this LGTMoose reviews for can sign in. You see the
            repositories you can see on GitHub.
          </p>
        </div>
      </section>
    </div>
  );
}
