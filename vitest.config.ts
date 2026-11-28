import { defineConfig } from "vitest/config";

// Node environment on purpose: component tests render with react-dom/server
// (renderToStaticMarkup), so no DOM emulation dependency is needed.
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/__tests__/**/*.test.{ts,tsx}"],
  },
});
