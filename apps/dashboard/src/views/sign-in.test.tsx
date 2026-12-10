// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { SignIn } from "./sign-in.js";

afterEach(cleanup);

describe("the sign-in page", () => {
  it("says what LGTMoose is, and has one button to sign in with GitHub", () => {
    const { container } = render(<SignIn error={undefined} />);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "Code review that learns your team's rules.",
    );
    expect(container.querySelector(".sign-in__lockup")?.textContent).toBe("LGTMoose");
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "Reviews your pull requests on your own infrastructure.",
      "Learns from your team's answers.",
      "You choose the models and the caps.",
    ]);
    const links = screen.getAllByRole("link");
    expect(links).toHaveLength(1);
    expect(links[0]?.textContent).toBe("Sign in with GitHub");
    expect(links[0]?.getAttribute("href")).toBe("/api/auth/login");
    expect(screen.queryByRole("alert")).toBeNull();
    // Nothing loaded from anywhere else: the dashboard's CSP allows only its own files.
    expect(container.querySelector("img, [style]")).toBeNull();
  });

  it("says what went wrong on the last try", () => {
    render(<SignIn error="denied" />);
    expect(screen.getByRole("alert").textContent).toBe("Sign-in was cancelled on GitHub.");
    expect(screen.getByRole("link", { name: "Sign in with GitHub" })).toBeTruthy();
  });
});
