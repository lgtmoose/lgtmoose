import type { ReactNode } from "react";
import { A } from "../components.js";
import { signInMessage } from "../format.js";

/** The sign-in page, with what went wrong on the last try, if anything. */
export function SignIn({ error }: { error: string | undefined }): ReactNode {
  const message = signInMessage(error);
  return (
    <>
      <h1>LGTMoose</h1>
      {message === undefined ? undefined : <p role="alert">{message}</p>}
      <p>
        <A href="/api/auth/login">Sign in with GitHub</A>
      </p>
      <p className="muted">
        Only members of the organizations this LGTMoose reviews for can sign in. You see the
        repositories you can see on GitHub.
      </p>
    </>
  );
}
