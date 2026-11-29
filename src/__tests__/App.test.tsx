import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import App from "../App";

// Server rendering runs no effects, so this exercises the shell without touching IPC.
describe("App shell", () => {
  it("renders the top bar and waits for the saved layout before mounting the dock", () => {
    const html = renderToStaticMarkup(<App />);
    expect(html).toContain("Hyper Bloom Terminal");
    expect(html).toContain("metal-text");
    expect(html).toContain("Loading workspace…");
    // The layout menu needs the workspace, so it appears only once the layout has loaded.
    expect(html).not.toContain(">Layouts<");
  });
});
