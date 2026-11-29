import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { LinkChip, linkChipLabel } from "../LinkChip";

const noop = () => {};

describe("linkChipLabel", () => {
  it("names the group and symbol", () => {
    expect(linkChipLabel("red", "AAPL")).toBe("Linked: Red group (AAPL)");
    expect(linkChipLabel("blue")).toBe("Linked: Blue group");
    expect(linkChipLabel(null, "AAPL")).toBe("Not linked. Choose a link group");
  });
});

describe("LinkChip", () => {
  it("renders a closed, labelled dot button for its group", () => {
    const html = renderToStaticMarkup(<LinkChip group="green" symbol="MSFT" onChange={noop} />);
    expect(html).toContain('data-group="green"');
    expect(html).toContain('aria-label="Linked: Green group (MSFT)"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('role="menu"');
  });

  it("marks an unlinked chip as none", () => {
    const html = renderToStaticMarkup(<LinkChip group={null} onChange={noop} />);
    expect(html).toContain('data-group="none"');
  });
});
