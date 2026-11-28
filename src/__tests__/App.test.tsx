import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import App from "../App";

// Server rendering runs no effects, so this exercises the shell without touching IPC.
describe("App shell", () => {
  it("renders the top bar and the quote panel loading state", () => {
    const html = renderToStaticMarkup(<App />);
    expect(html).toContain("Hyper Bloom Terminal");
    expect(html).toContain("metal-text");
    expect(html).toContain(">DES<");
    expect(html).toContain("Loading AAPL…");
  });
});
