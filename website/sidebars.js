/** @type {import('@docusaurus/plugin-content-docs').SidebarsConfig} */
const sidebars = {
  docs: {
    Docs: [
      "intro",
      "architecture",
      "quickstart",
      {
        type: "category",
        label: "Guides",
        collapsed: false,
        items: ["multi-review", "conversation", "self-hosted", "benchmarks", "troubleshooting"],
      },
      {
        type: "category",
        label: "Configuration reference",
        link: { type: "doc", id: "configuration" },
        collapsed: false,
        items: [
          "configuration/defaults",
          "configuration/reviews",
          "configuration/context-and-analysis",
          "configuration/budgets-and-caching",
          "configuration/feedback-and-memory",
          "templates",
          "versioning",
        ],
      },
      {
        type: "category",
        label: "Providers",
        link: { type: "doc", id: "providers/index" },
        items: [
          "providers/claude",
          "providers/openai",
          "providers/opencode-go",
          "providers/opencode-zen",
          "providers/custom",
        ],
      },
    ],
  },
};
export default sidebars;
